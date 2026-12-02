import { createHash } from 'node:crypto';
import { z } from 'zod';
import { framePoint } from './frames.js';
import { accessorLayout, readGlbArtifact, type GlbArtifact } from './glb-artifact.js';
import type { InteriorCatalogEntry } from './interior-catalog-types.js';
import { catalogPlacementGroupId, catalogPlacementPartId } from './planner-catalog-ids.js';
import { roomContextId } from './planner-room.js';
import { sceneBounds } from './scene-edits.js';
import type { Frame, Material, PreviewPart, Scene, Vec3 } from './spec.js';

export { catalogPlacementGroupId, catalogPlacementPartId } from './planner-catalog-ids.js';

export type PlannerCatalogGlbPlacement = {
  id: string;
  name: string;
  sha256: string;
  glb: Buffer;
  dimensionsMm: Vec3;
  originMm: Vec3;
  yawDegrees: number;
  scale?: Vec3;
  credit?: InteriorCatalogEntry['credit'];
};

const maxAssetBytes = 16 * 1024 * 1024;
const maxCombinedBytes = 96 * 1024 * 1024;
const maxTriangles = 800_000;
const toleranceMm = .1;

const index = z.number().int().nonnegative();
const count = index.positive();
const real = z.number().finite();
const fraction = real.min(0).max(1);
const name = z.string().max(512).optional();
const sampler = z.object({
  magFilter: z.union([z.literal(9728), z.literal(9729)]).optional(),
  minFilter: z.union([z.literal(9728), z.literal(9729), z.literal(9984), z.literal(9985), z.literal(9986), z.literal(9987)]).optional(),
  wrapS: z.union([z.literal(33071), z.literal(33648), z.literal(10497)]).optional(),
  wrapT: z.union([z.literal(33071), z.literal(33648), z.literal(10497)]).optional(),
  name,
}).strict();
const textureRef = z.object({ index, texCoord: z.literal(0).optional() }).strict();
const material = z.object({
  name,
  alphaMode: z.enum(['OPAQUE', 'MASK', 'BLEND']).optional(),
  alphaCutoff: real.nonnegative().optional(),
  doubleSided: z.boolean().optional(),
  emissiveFactor: z.tuple([fraction, fraction, fraction]).optional(),
  normalTexture: textureRef.extend({ scale: real.optional() }).optional(),
  occlusionTexture: textureRef.extend({ strength: fraction.optional() }).optional(),
  emissiveTexture: textureRef.optional(),
  pbrMetallicRoughness: z.object({
    baseColorFactor: z.tuple([fraction, fraction, fraction, fraction]).optional(),
    baseColorTexture: textureRef.optional(),
    metallicFactor: fraction.optional(),
    roughnessFactor: fraction.optional(),
    metallicRoughnessTexture: textureRef.optional(),
  }).strict().optional(),
}).strict();

// Контракт нормализатора каталога. Сторонние GLB этому пути не передаются.
const catalogDocument = z.object({
  asset: z.object({ version: z.literal('2.0'), generator: name, copyright: name }).strict(),
  scene: z.literal(0).optional(),
  scenes: z.tuple([z.object({ nodes: z.tuple([z.literal(0)]), name }).strict()]),
  nodes: z.tuple([z.object({ mesh: z.literal(0), name }).strict()]),
  meshes: z.tuple([z.object({ name, primitives: z.array(z.object({
    attributes: z.object({ POSITION: index, NORMAL: index.optional(), TEXCOORD_0: index.optional() }).strict(),
    material: index, indices: index.optional(), mode: z.literal(4).optional(),
  }).strict()).min(1).max(128) }).strict()]),
  materials: z.array(material).min(1).max(128),
  samplers: z.array(sampler).max(128).optional(),
  textures: z.array(z.object({ source: index, sampler: index.optional(), name }).strict()).max(128).optional(),
  images: z.array(z.object({ bufferView: index, mimeType: z.enum(['image/png', 'image/jpeg']), name }).strict()).max(128).optional(),
  buffers: z.tuple([z.object({ byteLength: count }).strict()]),
  bufferViews: z.array(z.object({
    buffer: z.literal(0), byteOffset: index.optional(), byteLength: count,
    byteStride: count.min(4).max(252).multipleOf(4).optional(), target: z.union([z.literal(34962), z.literal(34963)]).optional(), name,
  }).strict()).min(1).max(1024),
  accessors: z.array(z.object({
    type: z.enum(['SCALAR', 'VEC2', 'VEC3']), count: count.max(maxTriangles * 3), componentType: index,
    bufferView: index, byteOffset: index.optional(), min: z.array(real).max(3).optional(), max: z.array(real).max(3).optional(), name,
  }).strict()).min(1).max(1024),
}).strict();

type Asset = z.infer<typeof catalogDocument>;
type CatalogMaterial = z.infer<typeof material>;
type BaseDocument = GlbArtifact['doc'];
type MergedDocument = Omit<BaseDocument, 'nodes'> & Pick<Asset, 'images' | 'textures' | 'samplers'> & {
  nodes: (BaseDocument['nodes'][number] & { extras?: { moduleId?: string; groupId?: string } })[];
};
type PreparedPlacement = { placement: PlannerCatalogGlbPlacement; frame: Frame; scale: Vec3; bounds: Scene['bounds'] };

function invalid(detail: string): never {
  throw new Error('Не удалось добавить модель каталога. ' + detail);
}

function preparePlacements(placements: readonly PlannerCatalogGlbPlacement[]): PreparedPlacement[] {
  const ids = new Set<string>();
  return placements.map(placement => {
    const { id, name, sha256, dimensionsMm, originMm, yawDegrees } = placement;
    const scale: Vec3 = placement.scale ?? [1, 1, 1];
    if (!/^[A-Za-z0-9._~:-]{1,128}$/u.test(id) || ids.has(id) || !name.trim() || name.length > 160 || !/^[a-f0-9]{64}$/u.test(sha256))
      invalid('Проверьте идентификатор, название и версию модели.');
    ids.add(id);
    if (!Number.isFinite(yawDegrees) || !originMm.every(Number.isFinite) ||
        ![...dimensionsMm, ...scale].every(value => Number.isFinite(value) && value > 0))
      invalid('Проверьте габариты, масштаб и положение модели.');
    const angle = (yawDegrees % 360) * Math.PI / 360;
    const frame: Frame = { origin: originMm, rotation: [0, Math.sin(angle), 0, Math.cos(angle)] };
    const [width, height, depth] = dimensionsMm.map((value, i) => value * scale[i]);
    const points = [0, width].flatMap(x => [0, height].flatMap(y => [0, depth].map(z => framePoint(frame, [x, y, z]))));
    if (!points.every(point => point.every(Number.isFinite))) invalid('Габариты модели слишком велики.');
    const bounds = sceneBounds(points.map(point => ({ min: point, max: point })));
    return { placement, frame, scale, bounds };
  });
}

const catalogMaterialId = (sha256: string) => `${roomContextId}/catalog-material/${sha256}`;

export function appendPlannerCatalogScene(scene: Scene, placements: readonly PlannerCatalogGlbPlacement[]): Scene {
  if (!placements.length) return scene;
  const prepared = preparePlacements(placements);
  const groups = [...(scene.groups ?? [])];
  const groupIds = new Set(groups.map(group => group.id));
  const partIds = new Set([...scene.panels, ...(scene.solids ?? []), ...(scene.previewParts ?? [])].map(part => part.id));
  const materials = new Map(scene.materials.map(stock => [stock.id, stock]));
  const items = prepared.map(({ placement, bounds }): PreviewPart => {
    const { id, name, sha256 } = placement;
    const partId = catalogPlacementPartId(id), groupId = catalogPlacementGroupId(id), materialId = catalogMaterialId(sha256);
    if (partIds.has(partId) || groupIds.has(groupId)) invalid('Модель уже есть в сцене.');
    groups.push({ id: groupId, moduleId: roomContextId, name });
    const stock: Material = { id: materialId, name: 'Материалы модели из каталога', kind: 'component', color: '#b9b6b1', thickness: 0, unit: 'шт' };
    materials.set(materialId, stock);
    return { ...bounds, id: partId, groupId, moduleId: roomContextId, name, materialId, role: 'component', appearanceEditable: false };
  });
  const modules = scene.modules.some(module => module.id === roomContextId) ? scene.modules
    : [...scene.modules, { id: roomContextId, name: 'Помещение' }];
  return { ...scene, bounds: sceneBounds([scene.bounds, ...items]), modules, groups, materials: [...materials.values()],
    previewParts: [...(scene.previewParts ?? []), ...items] };
}

function texturesOf(stock: CatalogMaterial) {
  return [stock.pbrMetallicRoughness?.baseColorTexture, stock.pbrMetallicRoughness?.metallicRoughnessTexture,
    stock.normalTexture, stock.occlusionTexture, stock.emissiveTexture].filter(info => info !== undefined);
}

function verifyGeometry(source: GlbArtifact, doc: Asset, dimensionsMm: Vec3) {
  let triangles = 0;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const visited = new Map<number, number>();
  function attribute(index: number, components: 2 | 3, vertices?: number) {
    const { entry, at, stride } = accessorLayout(source, index, 4 * components);
    if (entry.type !== `VEC${components}` || entry.componentType !== 5126 ||
        (vertices !== undefined && entry.count !== vertices) || (at - source.start) % 4)
      invalid('Сетка содержит неподдерживаемые координаты вершин.');
    if (visited.get(index) !== components) {
      visited.set(index, components);
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let vertex = 0; vertex < entry.count; vertex++) for (let axis = 0; axis < components; axis++) {
        const value = source.bytes.readFloatLE(at + vertex * stride + axis * 4);
        if (!Number.isFinite(value)) invalid('Сетка содержит недопустимые координаты.');
        if (vertices === undefined) {
          lo[axis] = Math.min(lo[axis], value);
          hi[axis] = Math.max(hi[axis], value);
        }
      }
      if (vertices === undefined) {
        if (entry.min?.length !== 3 || entry.max?.length !== 3 || lo.some((value, i) =>
          Math.abs(value - entry.min![i]) * 1000 > toleranceMm || Math.abs(hi[i] - entry.max![i]) * 1000 > toleranceMm))
          invalid('Границы координат GLB расходятся с сеткой.');
        for (const axis of [0, 1, 2]) {
          min[axis] = Math.min(min[axis], lo[axis] * 1000);
          max[axis] = Math.max(max[axis], hi[axis] * 1000);
        }
      }
    }
    return entry.count;
  }
  const positions = new Set(doc.meshes[0].primitives.map(primitive => primitive.attributes.POSITION));
  const counts = new Map([...positions].map(index => [index, attribute(index, 3)]));
  for (const primitive of doc.meshes[0].primitives) {
    const vertices = counts.get(primitive.attributes.POSITION)!;
    const stock = doc.materials[primitive.material];
    if (!stock) invalid('Не найден материал сетки.');
    const { NORMAL, TEXCOORD_0 } = primitive.attributes;
    if (NORMAL !== undefined) attribute(NORMAL, 3, vertices);
    if (TEXCOORD_0 !== undefined) attribute(TEXCOORD_0, 2, vertices);
    else if (texturesOf(stock).length) invalid('Текстурированной поверхности не хватает координат UV.');
    let number = vertices;
    if (primitive.indices !== undefined) {
      const code = doc.accessors[primitive.indices]?.componentType;
      const width = code === 5125 ? 4 : code === 5123 ? 2 : code === 5121 ? 1 : 0;
      if (!width) invalid('Недопустимый формат индексов сетки.');
      const { entry, at, stride } = accessorLayout(source, primitive.indices, width);
      if (entry.type !== 'SCALAR' || stride !== width || (at - source.start) % width) invalid('Недопустимый формат индексов сетки.');
      number = entry.count;
      for (let i = 0; i < number; i++) if (source.bytes.readUIntLE(at + i * stride, width) >= vertices)
        invalid('Индекс выходит за границы сетки.');
    }
    triangles += number / 3;
    if (number % 3 || triangles > maxTriangles) invalid('Модель содержит слишком много треугольников или повреждённую сетку.');
  }
  if (min.some((value, i) => Math.abs(value) > toleranceMm || Math.abs(max[i] - dimensionsMm[i]) > toleranceMm))
    invalid('Габариты сетки расходятся с паспортом модели.');
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function validateAsset(placement: PlannerCatalogGlbPlacement) {
  const { glb, sha256, dimensionsMm } = placement;
  if (glb.length > maxAssetBytes || createHash('sha256').update(glb).digest('hex') !== sha256)
    invalid('Файл не совпадает с сохранённой версией модели.');
  const source = readGlbArtifact(glb);
  const parsed = catalogDocument.safeParse(source.doc);
  if (!parsed.success) return invalid('Неподдерживаемая структура GLB каталога.');
  const doc = parsed.data;
  const size = doc.buffers[0].byteLength;
  if (glb.length - source.start - size > 3 || source.start % 4 || glb.length % 4) invalid('Повреждён бинарный блок модели.');
  for (const { byteOffset = 0, byteLength } of doc.bufferViews) if (byteOffset % 4 || byteOffset + byteLength > size)
    invalid('Данные сетки выходят за границы файла.');
  for (const image of doc.images ?? []) {
    const view = doc.bufferViews[image.bufferView], offset = source.start + (view?.byteOffset ?? 0);
    if (!view || view.target !== undefined || view.byteStride !== undefined || view.byteLength < 12)
      invalid('Повреждена встроенная текстура.');
    if (image.mimeType === 'image/png' ? !glb.subarray(offset, offset + 8).equals(pngSignature)
      : glb[offset] !== 255 || glb[offset + 1] !== 216 || glb[offset + 2] !== 255)
      invalid('Формат встроенной текстуры не совпадает с паспортом.');
  }
  for (const texture of doc.textures ?? []) {
    if (!doc.images?.[texture.source] || (texture.sampler !== undefined && !doc.samplers?.[texture.sampler]))
      invalid('Не найдены данные встроенной текстуры.');
  }
  for (const material of doc.materials) if (texturesOf(material).some(info => !doc.textures?.[info.index]))
    invalid('Материал ссылается на отсутствующую текстуру.');
  verifyGeometry(source, doc, dimensionsMm);
  return { doc, binary: glb.subarray(source.start, source.start + size) };
}

function appendResources(target: MergedDocument, source: Asset, byteOffset: number, sha256: string) {
  const views = target.bufferViews.length, accessors = target.accessors.length, materials = target.materials.length;
  const images = target.images?.length ?? 0, samplers = target.samplers?.length ?? 0, textures = target.textures?.length ?? 0;
  target.bufferViews.push(...source.bufferViews.map(view => ({ ...view, byteOffset: (view.byteOffset ?? 0) + byteOffset })));
  target.accessors.push(...source.accessors.map(entry => ({ ...entry, bufferView: entry.bufferView + views })));
  if (source.images?.length) (target.images ??= []).push(...source.images.map(({ bufferView, mimeType }) => ({ bufferView: bufferView + views, mimeType })));
  if (source.samplers?.length) (target.samplers ??= []).push(...source.samplers);
  if (source.textures?.length) (target.textures ??= []).push(...source.textures.map(texture => ({
    ...texture, source: texture.source + images, sampler: texture.sampler === undefined ? undefined : texture.sampler + samplers,
  })));
  for (const stock of source.materials) {
    for (const info of texturesOf(stock)) info.index += textures;
    target.materials.push({ ...stock, extras: { materialId: catalogMaterialId(sha256) } });
  }
  return target.meshes.push({ ...source.meshes[0], primitives: source.meshes[0].primitives.map(primitive => ({
    ...primitive, material: primitive.material + materials,
    attributes: {
      POSITION: primitive.attributes.POSITION + accessors,
      ...(primitive.attributes.NORMAL === undefined ? {} : { NORMAL: primitive.attributes.NORMAL + accessors }),
      ...(primitive.attributes.TEXCOORD_0 === undefined ? {} : { TEXCOORD_0: primitive.attributes.TEXCOORD_0 + accessors }),
    },
    indices: primitive.indices === undefined ? undefined : primitive.indices + accessors,
  })) }) - 1;
}

function encodeGlb(document: MergedDocument, fragments: Buffer[], binarySize: number) {
  const json = Buffer.from(JSON.stringify(document));
  const aligned = Math.ceil(json.length / 4) * 4;
  const length = 28 + aligned + binarySize;
  if (length > maxCombinedBytes) invalid('Итоговая 3D-модель слишком велика.');
  const bytes = Buffer.alloc(length);
  bytes.write('glTF');
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(length, 8);
  bytes.writeUInt32LE(aligned, 12);
  bytes.write('JSON', 16);
  bytes.fill(32, 20, 20 + aligned);
  json.copy(bytes, 20);
  bytes.writeUInt32LE(binarySize, 20 + aligned);
  bytes.write('BIN\0', 24 + aligned);
  let at = 28 + aligned;
  for (const fragment of fragments) {
    fragment.copy(bytes, at);
    at += Math.ceil(fragment.length / 4) * 4;
  }
  return bytes;
}

export function appendPlannerCatalogGlb(base: Buffer, placements: readonly PlannerCatalogGlbPlacement[]): Buffer {
  if (!placements.length) return base;
  const prepared = preparePlacements(placements);
  const original = readGlbArtifact(base);
  const target: MergedDocument = original.doc;
  const baseSize = target.buffers[0]?.byteLength ?? 0;
  const fragments = [base.subarray(original.start, original.start + baseSize)];
  let binarySize = Math.ceil(baseSize / 4) * 4;
  const objects = new Map<string, { bytes: Buffer; mesh: number; dimensions: Vec3 }>();
  const existing = new Set(target.nodes.flatMap(node => node.extras?.partId ? [node.extras.partId] : []));
  const children: number[] = [];
  const root = { name: 'Модели из каталога', children, extras: { moduleId: roomContextId } };
  target.scenes[target.scene ?? 0].nodes.push(target.nodes.push(root) - 1);
  for (const { placement, frame, scale } of prepared) {
    const { id, name, sha256, glb, dimensionsMm } = placement;
    const partId = catalogPlacementPartId(id), groupId = catalogPlacementGroupId(id);
    if (existing.has(partId)) invalid('Модель уже есть в GLB.');
    let added = objects.get(sha256);
    if (!added) {
      const { doc, binary } = validateAsset(placement);
      const mesh = appendResources(target, doc, binarySize, sha256);
      fragments.push(binary);
      binarySize += Math.ceil(binary.length / 4) * 4;
      if (binarySize > maxCombinedBytes) invalid('Итоговая 3D-модель слишком велика.');
      added = { bytes: glb, mesh, dimensions: dimensionsMm };
      objects.set(sha256, added);
    } else if (!added.bytes.equals(glb) || added.dimensions.some((value, i) => value !== dimensionsMm[i]))
      invalid('Экземпляры одной версии модели содержат разные данные.');

    const part = { name, mesh: added.mesh, extras: { partId, moduleId: roomContextId, materialId: catalogMaterialId(sha256) } };
    const partIndex = target.nodes.push(part) - 1;
    const group = { name, children: [partIndex], extras: { moduleId: roomContextId, groupId,
      ...(placement.credit ? { catalogCredit: placement.credit } : {}) },
      translation: frame.origin.map(coordinate => coordinate / 1000) as Vec3, rotation: frame.rotation, scale };
    children.push(target.nodes.push(group) - 1);
  }
  target.buffers = [{ byteLength: binarySize }];
  return encodeGlb(target, fragments, binarySize);
}
