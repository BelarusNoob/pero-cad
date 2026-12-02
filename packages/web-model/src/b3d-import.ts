import { checkImportBounds, readPanelGeometry, readSolidGeometry, type GeometryBudget } from './b3d-import-geometry.js';
import { inferB3dDrawerMotions } from './b3d-import-motion.js';
import { framePoint, identity, multiplyRotation, unitQuaternion } from './frames.js';
import { badNative, nativeChild, nativeFrame, nativeProperties, nativeValue, readNativeModel,
  type NativeNode } from './native-artifact.js';
import type { Frame, Group, Material, Scene, ScenePanel, Solid } from './spec.js';
import { getTextureAsset } from './texture-library.js';

const moduleId = 'b3d-model';
const knownMaterials: Record<string, Pick<Material, 'kind' | 'color'>> = {
  BAZIS_AUTO_DRAWER_OAK: { kind: 'front', color: '#92704a' },
  BAZIS_AUTO_DRAWER_PLYWOOD: { kind: 'board', color: '#1e1d1c' },
  BAZIS_AUTO_DRAWER_CONCRETE: { kind: 'component', color: '#b3b2ac' },
  BAZIS_AUTO_DRAWER_STEEL: { kind: 'metal', color: '#1b1b1c' },
  BAZIS_AUTO_DRAWER_PLASTIC: { kind: 'component', color: '#35393d' },
  BAZIS_AUTO_DRAWER_LEATHER: { kind: 'finish', color: '#1d1b19' },
};

type NativeObject = {
  id?: number;
  path: string;
  node: NativeNode;
  type: 4001 | 4002 | 2001 | 2004;
  frame: Frame;
  properties: ReadonlyMap<string, string>;
  parent?: NativeObject;
};

function label(value: unknown, fallback: string) {
  return (typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/gu, ' ').trim().slice(0, 180) : '') || fallback;
}

function readMaterialId(value?: string) {
  return value && /^[A-Z0-9._~:/-]{1,200}$/iu.test(value) ? value : undefined;
}

function materialTexture(properties: ReadonlyMap<string, string>): Material['texture'] {
  const image = properties.get('PERO_TEXTURE_IMAGE');
  if (!image || !/^[a-z0-9][a-z0-9-]{0,80}$/iu.test(image)) return;
  const scaleMm = Number(properties.get('PERO_TEXTURE_SCALE_MM'));
  const scaleMmY = Number(properties.get('PERO_TEXTURE_SCALE_MM_Y'));
  const rotationDeg = Number(properties.get('PERO_TEXTURE_ROTATION_DEG'));
  return { image, scaleMm: scaleMm >= .001 && scaleMm <= 1_000_000 ? scaleMm : undefined,
    scaleMmY: scaleMmY >= .001 && scaleMmY <= 1_000_000 ? scaleMmY : undefined,
    rotationDeg: Number.isFinite(rotationDeg) ? rotationDeg % 360 : undefined };
}

function collectObjects(model: NativeNode) {
  const objects: NativeObject[] = [], idCounts = new Map<number, number>();
  const rootFrame: Frame = { origin: [0, 0, 0], rotation: identity };
  function collect(nodes: NativeNode[], frame: Frame, parent?: NativeObject) {
    for (const [index, node] of nodes.entries()) {
      if (objects.length === 3000) badNative('в модели слишком много объектов.');
      const type = nativeValue(node, 'Type');
      if (type !== 4001 && type !== 4002 && type !== 2001 && type !== 2004)
        return badNative('неподдерживаемый тип объекта ' + (typeof type === 'number' ? type : 'без номера') + '.');
      const idValue = nativeValue(node, 'ID');
      const id = typeof idValue === 'number' && Number.isSafeInteger(idValue) && idValue > 0 ? idValue : undefined;
      if (id !== undefined) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
      const local = nativeFrame(node);
      const world: Frame = {
        origin: framePoint(frame, local.origin),
        rotation: unitQuaternion(multiplyRotation(frame.rotation, local.rotation), 'Поворот объекта B3D'),
      };
      if (world.origin.some(value => Math.abs(value) > 1_000_000))
        badNative('некорректное положение объекта.');
      const path = parent ? parent.path + '.' + index : String(index);
      const object: NativeObject = { id, path, node, type, frame: world, properties: nativeProperties(node), parent };
      objects.push(object);
      const children = nativeChild(node, 'Objs')?.children;
      if (!children?.length) continue;
      if (type !== 4001) badNative('деталь содержит неподдерживаемые вложенные объекты.');
      collect(children, world, object);
    }
  }
  collect(model.children, rootFrame);
  const objectId = ({ id, path }: NativeObject) =>
    id !== undefined && idCounts.get(id) === 1 ? 'b3d-' + id : 'b3d-path-' + path;
  return { objects, objectId };
}

/** Собирает сцену просмотра из нативных деталей БАЗИС 10.6. */
export function importB3d(bytes: Buffer, name: string): Scene {
  if (bytes.length > 250 * 1024 * 1024) badNative('файл превышает допустимый размер 250 МиБ.');
  const model = readNativeModel(bytes, 200_000);
  const { objects, objectId } = collectObjects(model);
  const title = label(name, 'Импортированная модель');
  const materials = new Map<string, Material>();
  const checkedTextures = new Map<string, boolean>();
  let textureBytesRemaining = 16 * 1024 * 1024;
  const panels: ScenePanel[] = [], solids: Solid[] = [], groups: Group[] = [];
  const importWarnings: NonNullable<Scene['importWarnings']> = [];
  const budget: GeometryBudget = { segments: 80_000, triangles: 800_000, holeChecks: 2_000_000, contourChecks: 4_000_000 };
  const bounds: Scene['bounds'] = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  function hasTexture(image: string) {
    if (image === 'none') return true;
    const cached = checkedTextures.get(image);
    if (cached !== undefined) return cached;
    if (checkedTextures.size >= 64) return false;
    const bytes = getTextureAsset(image)?.bytes.length;
    const available = bytes !== undefined && bytes <= textureBytesRemaining;
    if (available) textureBytesRemaining -= bytes;
    checkedTextures.set(image, available);
    return available;
  }
  function materialFor(node: NativeNode, fallback: Material['kind'], thickness: number, properties = nativeProperties(node)) {
    const name = label(nativeValue(node, 'Mat'), 'Материал не задан');
    const known = Object.hasOwn(knownMaterials, name) ? knownMaterials[name] : undefined;
    const kind = fallback === 'edge' ? fallback : known?.kind ?? fallback;
    const sourceMaterialId = readMaterialId(properties.get('PERO_MATERIAL_ID'));
    const baseMaterialId = readMaterialId(properties.get('PERO_MATERIAL_BASE_ID'));
    const nativeColor = properties.get('PERO_MATERIAL_COLOR');
    const sourceColor = nativeColor && /^#[a-f0-9]{6}$/iu.test(nativeColor) ? nativeColor.toLowerCase() : undefined;
    const color = sourceColor ?? known?.color;
    const sourceTexture = materialTexture(properties);
    const texture = sourceTexture && hasTexture(sourceTexture.image) ? sourceTexture : undefined;
    const appearanceEstimate = !sourceColor || Boolean(properties.get('PERO_TEXTURE_IMAGE') && !texture);
    const key = JSON.stringify([name, kind, color, thickness, texture, appearanceEstimate, sourceMaterialId, baseMaterialId]);
    const cached = materials.get(key);
    if (cached) return cached;
    const material: Material = {
      id: 'b3d-material-' + (materials.size + 1), name, kind, color: color ?? '#b9b6b1', thickness,
      appearanceEstimate, texture, sourceMaterialId, baseMaterialId,
      unit: kind === 'edge' ? 'м' : kind === 'component' ? 'шт' : 'м²',
    };
    materials.set(key, material);
    return material;
  }
  for (const object of objects) {
    const { node, type, frame, properties, parent } = object;
    const id = objectId(object);
    const name = label(nativeValue(node, 'Name'), type === 4001 ? 'Группа' : 'Деталь');
    const groupId = parent && objectId(parent);
    if (type === 4001) {
      groups.push({ id, name, moduleId, parentId: groupId });
      continue;
    }
    let part: ScenePanel | Solid;
    if (type === 4002) {
      const { shape, unsupportedCuts } = readPanelGeometry(node, frame, budget,
        (edge, thickness) => materialFor(edge, 'edge', thickness).id);
      if (unsupportedCuts) importWarnings.push({ partId: id, code: 'UNSUPPORTED_B3D_MACHINING', count: unsupportedCuts });
      const material = materialFor(node, 'board', shape.frame?.thickness ?? shape.bend!.thickness, properties);
      part = { id, name, moduleId, groupId, materialId: material.id, role: material.kind === 'front' ? 'front' : 'loose', ...shape };
      panels.push(part);
    } else {
      const shape = readSolidGeometry(node, type, frame, budget);
      const material = materialFor(node, 'component', 0, properties);
      part = { id, name, moduleId, groupId, materialId: material.id, ...shape };
      solids.push(part);
    }
    for (let i = 0; i < 3; i++) {
      bounds.min[i] = Math.min(bounds.min[i], part.min[i]);
      bounds.max[i] = Math.max(bounds.max[i], part.max[i]);
    }
  }
  if (!panels.length && !solids.length) badNative('в модели нет деталей для просмотра.');
  checkImportBounds(bounds);
  const scene: Scene = { name: title, units: 'mm', bounds, modules: [{ id: moduleId, name: title }],
    materials: [...materials.values()], groups, panels, solids, ...(importWarnings.length && { importWarnings }) };
  const motions = inferB3dDrawerMotions(scene, objects.map(object => ({ id: objectId(object),
    parentId: object.parent && objectId(object.parent), properties: object.properties })));
  return motions.length ? { ...scene, motions, estimatedMotionIds: motions.map(motion => motion.id) } : scene;
}
