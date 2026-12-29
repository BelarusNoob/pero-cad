import { createHash } from 'node:crypto';
import { Euler, Vector3 } from 'three';
import { readApproval } from '../../../../packages/web-model/src/approval-b3d-model.js';
import { recoverApprovalSketch } from '../../../../packages/web-model/src/approval-b3d-motion.js';
import { rectangle, transformPath } from '../../../../packages/web-model/src/contours.js';
import { framePoint, geometryBounds, identity } from '../../../../packages/web-model/src/frames.js';
import {
  nativeChild, nativeContour, nativeFrame, nativeProperties, nativeValue, readNativeApprovalModel, type NativeNode,
} from '../../../../packages/web-model/src/native-artifact.js';
import type { Frame, Scene, ScenePanel, Segment, Solid } from '../../../../packages/web-model/src/spec.js';
import { verifyB3dParts } from '../../../../packages/web-model/src/verify-b3d.js';
import { overallSize, type ApprovalScene, type CarcassMember } from '../../../../scripts/approval3d/geometry.mjs';
import { measureControlDimensions } from '../../../../scripts/approval3d/geometry-controls.mjs';
import { initialView } from '../../../../scripts/approval3d/initial-view.mjs';
import type { SectionAxis } from '../../../../scripts/approval3d/section-axes.mjs';
import { measureSectionAxes } from './approval3d-section.js';
import type { CarcassAssembly } from './approval3d-carcass.js';
import { WebError } from './types.js';

function ensure(valid: unknown): asserts valid {
  if (!valid) throw new Error('Содержимое эскиза B3D расходится с редакцией.');
}
const near = (a: number, b: number, tolerance = 1e-6) => Math.abs(a - b) <= tolerance;
const same = (a: number[], b: number[], tolerance?: number) =>
  a.length === b.length && a.every((v, i) => near(v, b[i], tolerance));

// Проверяется узкий формат нового эскиза. Посторонние узлы, включая обработки
// внутри свойств, должны приводить к отказу даже при совпадающем силуэте.
function fields(node: NativeNode, names: string[], nested: string[] = []) {
  ensure(node.value === undefined && node.children.length === names.length);
  for (const name of names) {
    const field = nativeChild(node, name);
    ensure(field && (nested.includes(name) ? field.value === undefined : !field.children.length));
  }
}

// Штатный Rust встраивает неизменное crates/b3d-export/src/preview.png.
const thumbnailHash = '3141cf3d5e638ec9b1a34d96ffa63d804b6953ea15541ee1cb328a0fcdd1b63e';

function checkEnvelope(node: NativeNode, scene: Scene, source: ApprovalScene) {
  if (node.name === 'Header') {
    fields(node, ['Version', 'Thumbnail', 'Article'], ['Article']);
    const png = nativeValue(node, 'Thumbnail');
    ensure(Buffer.isBuffer(png) && createHash('sha256').update(png).digest('hex') === thumbnailHash);
    const article = nativeChild(node, 'Article')!;
    fields(article, ['Name', 'ID', 'LDistance', 'LDistance.Min', 'LDistance.Max', 'Furniture', 'FileType', 'ExtraInfo', 'RotationList']);
    ensure(nativeValue(article, 'Name') === scene.name && nativeValue(article, 'ID') === 5 &&
      nativeValue(article, 'Furniture') === true && nativeValue(article, 'FileType') === 1);
    for (const key of ['LDistance', 'LDistance.Min', 'LDistance.Max']) ensure(nativeValue(article, key) === 0);
    for (const key of ['ExtraInfo', 'RotationList']) ensure(nativeValue(article, key) === undefined);
    return;
  }
  fields(node, ['VersionMajor', 'VersionMinor', 'Estimate', 'FurnList', 'Model', 'ModelParams', 'Camera'],
    ['Model', 'ModelParams', 'Camera']);
  ensure(nativeValue(node, 'Estimate') === undefined && nativeValue(node, 'FurnList') === undefined);
  const params = nativeChild(node, 'ModelParams')!;
  fields(params, ['Name']);
  ensure(nativeValue(params, 'Name') === 'Model');
  const camera = nativeChild(node, 'Camera')!;
  fields(camera, ['Trackball', 'AngleX', 'AngleY', 'MoveX', 'MoveY', 'Scale', 'FixedPos', 'PerspAspect',
    'NavPos', 'NavAngleOfView', 'NavRot'], ['NavPos', 'FixedPos', 'NavRot']);
  const { min, max } = scene.bounds;
  const span = Math.max(...max.map((v, i) => v - min[i]));
  const center = min.map((v, i) => (v + max[i]) / 2);
  for (const [key, expected] of Object.entries({ Trackball: false,
    MoveX: 0, MoveY: 0, PerspAspect: 5, NavAngleOfView: 60 })) ensure(nativeValue(camera, key) === expected);
  function number(n: NativeNode, key: string, expected: number, tolerance = 1e-12 * Math.max(1, Math.abs(expected))) {
    const value = nativeValue(n, key);
    ensure(typeof value === 'number' && near(value, expected, tolerance));
  }
  // Восстанавливаем ракурс по редакции независимо от sketchView, переданного экспортёру.
  const { elevation, azimuth } = initialView(source);
  number(camera, 'AngleX', elevation * 180 / Math.PI, 1e-12);
  number(camera, 'AngleY', -azimuth * 180 / Math.PI, 1e-12);
  number(camera, 'Scale', .7 / span);
  for (const key of ['NavPos', 'FixedPos']) {
    const point = nativeChild(camera, key)!;
    fields(point, ['x', 'y', 'z']);
    center.forEach((value, i) => number(point, 'xyz'[i], value));
  }
  const rotation = nativeChild(camera, 'NavRot')!;
  fields(rotation, ['x', 'y', 'z', 'q']);
  const a = elevation / 2, b = -azimuth / 2;
  [Math.sin(a) * Math.cos(b), Math.cos(a) * Math.sin(b), Math.sin(a) * Math.sin(b), Math.cos(a) * Math.cos(b)]
    .forEach((value, i) => number(rotation, 'xyzq'[i], value));
}

function properties(node: NativeNode, expected: Record<string, string>) {
  const params = nativeChild(node, 'Params')!;
  fields(params, ['User'], ['User']);
  const rows = nativeChild(params, 'User')!.children;
  for (const row of rows) {
    ensure(row.name === 'Var');
    fields(row, ['Name', 'Value']);
  }
  const actual = nativeProperties(node);
  ensure(actual.size === rows.length && actual.size === Object.keys(expected).length);
  for (const [key, value] of Object.entries(expected)) ensure(actual.get(key) === value);
}

function checkPose(node: NativeNode, expected: Frame) {
  const frame = nativeFrame(node);
  ensure(same(frame.origin, expected.origin) && same(frame.rotation, expected.rotation, 1e-12));
}

function sameSegment(a: Segment, b: Segment, reverse: boolean) {
  if (a.type === 'circle' || b.type === 'circle')
    return a.type === 'circle' && b.type === 'circle' && near(a.radius, b.radius) && same(a.center, b.center);
  return a.type === b.type && same(a.start, reverse ? b.end : b.start) && same(a.end, reverse ? b.start : b.end) &&
    (a.type !== 'arc' || b.type === 'arc' && same(a.center, b.center) && a.clockwise === (b.clockwise !== reverse));
}

// Rust нормализует направление обхода кольца. Проверяем каждую координату
// с более строгим допуском, чем в общей проверке производственных моделей.
function checkRing(actual: Segment[], expected: Segment[]) {
  ensure(actual.length === expected.length && [false, true].some(reverse =>
    actual.every((s, i) => sameSegment(s, expected[reverse ? expected.length - i - 1 : i], reverse))));
}

export function measure(node: NativeNode, part: ScenePanel | Solid, frame: Frame) {
  const contour = nativeContour(node, 'Contour', 4096);
  const shape = 'geometry' in part ? part.geometry : {
    kind: 'extrusion' as const, height: part.frame!.thickness, contours: part.contours!,
  };
  if (shape.kind === 'extrusion') {
    const height = nativeValue(node, 'geometry' in part ? 'Thickness' : 'Thick');
    ensure(typeof height === 'number' && near(height, shape.height));
    checkRing(contour, shape.contours[0]);
    return geometryBounds({ kind: 'extrusion', contours: [contour], height }, frame);
  }
  const [sweep] = nativeContour(node, 'Trajectory', 1);
  ensure(sweep.type === 'circle' && same(sweep.center, [0, 0]));
  const expected = shape.kind === 'turned' ? shape.profile : rectangle(shape.bottomRadius, shape.height);
  const radius = Math.max(...expected.map(p => p.type === 'line' ? p.start[0] : NaN));
  ensure(near(sweep.radius, radius));
  const profile = transformPath(contour, ([x, y]) => [sweep.radius - x, y], true);
  checkRing(profile, expected);
  return geometryBounds({ kind: 'turned', profile }, frame);
}

export function verifySketch(bytes: Buffer, scene: Scene, source: ApprovalScene, carcass?: CarcassAssembly,
    sections?: { recipe: unknown; confirmed?: SectionAxis[] }) {
  const original = source.motions.length ? recoverApprovalSketch(bytes, source) : bytes;
  return verifyStaticSketch(original, scene, source, carcass, sections);
}

// На входе от Rust допустим только исходный формат, даже при совпадающем ходе.
export function verifyStaticSketch(bytes: Buffer, scene: Scene, source: ApprovalScene, carcass?: CarcassAssembly,
    sections?: { recipe: unknown; confirmed?: SectionAxis[] }) {
  // Чтение с бюджетом узлов и проверкой конца потока предшествует общей проверке.
  readNativeApprovalModel(bytes, node => checkEnvelope(node, scene, source), true);
  const { members, summary, findings, tree } = readApproval(bytes, 'measurement');
  const groups = scene.groups ?? [];
  const parts = [...scene.panels, ...scene.solids ?? []];
  ensure(summary.profile === '10.13' && tree.valid && summary.panels === scene.panels.length);
  // Модель только из тел вращения или выдавливания вправе не содержать панелей.
  ensure(!summary.issues || (!scene.panels.length && summary.issues === 1 && findings[0]?.field === 'Panels'));
  ensure(!summary.placements && !summary.holes && !summary.butts && !summary.cuts && !summary.catalogEntries);
  ensure(parts.length === source.parts.length && summary.objects === parts.length + groups.length + 1);
  const common = ['Type', 'Name', 'ID', 'Trans', 'Params'];

  // Штатный экспортёр назначает UID панелям, затем телам, группам и модулю.
  const firstGroup = 101 + parts.length;
  const root = firstGroup + groups.length;
  const groupIds = new Map(groups.map((group, i) => [group.id, firstGroup + i]));
  function checkGroup(uid: number, parent: number | undefined, name: string, props: Record<string, string>) {
    const member = members.get(uid);
    ensure(member && member.parent === parent);
    const { node } = member;
    fields(node, [...common, 'Objs'], ['Trans', 'Params', 'Objs']);
    ensure(nativeValue(node, 'Type') === 4001 && nativeValue(node, 'Name') === name && nativeChild(node, 'Objs')!.children.length);
    checkPose(node, { origin: [0, 0, 0], rotation: identity });
    properties(node, props);
  }
  checkGroup(root, undefined, scene.name, { PERO_MODULE_ID: scene.modules[0].id });
  groups.forEach((g, i) => {
    ensure(g.properties?.PERO_SKETCH_ONLY === '1');
    checkGroup(firstGroup + i, root, g.name, { PERO_GROUP_ID: g.id, ...g.properties });
  });

  const originals = new Map(source.parts.map(p => [p.id, p]));
  const targets = new Map(carcass?.members.map(m => [m.partId, m]));
  const plates: Array<CarcassMember & { uid: number; world: Frame; thicknessMm: number }> = [];
  if (carcass) ensure(targets.size > 0 && targets.size === carcass.panelCount && targets.size === carcass.members.length);
  const bounds = new Map<string, ReturnType<typeof measure>>();
  ensure(originals.size === source.parts.length);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const bodyMin = [...min], bodyMax = [...max];
  parts.forEach((part, i) => {
    const member = members.get(101 + i);
    const original = originals.get(part.id);
    ensure(member?.world && original && part.frame && !bounds.has(original.id));
    const group = original.motion ? 'motion.' + original.motion : 'fixed';
    ensure(member.parent !== undefined && member.parent === groupIds.get(group));
    const { node, world } = member;
    const panel = !('geometry' in part);
    const extra = panel ? ['ArtPos', 'Thick'] : part.geometry.kind === 'extrusion' ? ['Thickness', 'ClipPlanes'] : ['Trajectory'];
    fields(node, [...common, 'Mat', 'Contour', ...extra], ['Trans', 'Params']);
    ensure(nativeValue(node, 'ClipPlanes') === undefined);
    ensure(nativeValue(node, 'Name') === original.name);
    if (panel) ensure(nativeValue(node, 'ArtPos') === String(i + 1));
    properties(node, {
      [panel ? 'PERO_PANEL_ID' : 'PERO_SOLID_ID']: original.id,
      PERO_MATERIAL_ID: original.material,
      PERO_MATERIAL_COLOR: source.materials[original.material].color,
      PERO_MATERIAL_APPEARANCE_ESTIMATED: 'true',
      ...(part.sourcePartId !== undefined && { PERO_ORIGIN_PART_ID: original.id }),
    });
    checkPose(node, part.frame);
    const actual = measure(node, part, world);
    ensure(same(actual.min, part.min) && same(actual.max, part.max));
    const target = targets.get(original.id);
    if (target && carcass) {
      const thicknessMm = nativeValue(node, 'Thick');
      ensure(panel && group === 'fixed' && nativeValue(node, 'Type') === 4002 &&
        thicknessMm === carcass.thicknessMm && thicknessMm === original.size[target.axis]);
      // Направление локальной Z панели читаем с учётом всех родителей.
      // Выбор лицевой стороны меняет знак, но не ось толщины.
      const normal = framePoint({ origin: [0, 0, 0], rotation: world.rotation }, [0, 0, 1]);
      const expected = new Vector3().setComponent(target.axis, 1)
        .applyEuler(new Euler(...(original.rotation ?? [0, 0, 0]), 'XYZ'));
      ensure(same(normal, expected.toArray(), 1e-12) || same(normal, expected.negate().toArray(), 1e-12));
      ensure(same(original.center, actual.min.map((v, j) => (v + actual.max[j]) / 2)));
      plates.push({ ...target, uid: 101 + i, world, thicknessMm });
    }
    bounds.set(original.id, actual);
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis], actual.min[axis]);
      max[axis] = Math.max(max[axis], actual.max[axis]);
      if (original.role !== 'handle') {
        bodyMin[axis] = Math.min(bodyMin[axis], actual.min[axis]);
        bodyMax[axis] = Math.max(bodyMax[axis], actual.max[axis]);
      }
    }
  });
  ensure(plates.length === targets.size);
  verifyB3dParts(bytes, scene);
  ensure(same(min, scene.bounds.min) && same(max, scene.bounds.max));
  const size = max.map((v, i) => v - min[i]);
  ensure(same(size, overallSize(source), 0.001));
  const body = bodyMax.map((v, i) => v - bodyMin[i]);
  (['width', 'height', 'depth'] as const).forEach((key, i) => {
    // Только ручки могут выступать за переднюю плоскость. Длина сама
    // по себе не обнаружит одинаковый сдвиг обеих граней.
    ensure(min[i] >= -0.001 && (i === 2 ? bodyMax[i] : max[i]) <= source.size[i] + 0.001);
    if (source.dimensionSources[key] === 'confirmed') {
      ensure(near(bodyMin[i], 0, 0.001) && near(bodyMax[i], source.size[i], 0.001) && near(body[i], source.size[i], 0.001));
    }
  });
  // Для контрольных отрезков нужны считанные границы до округления габарита.
  let controlDimensions;
  try {
    controlDimensions = measureControlDimensions(source, bounds);
  } catch (error) {
    throw new WebError(422, 'Проверьте контрольные размеры эскиза B3D. ' + (error instanceof Error ? error.message : ''));
  }
  const sectionAxes = sections && measureSectionAxes(sections.recipe, source, sections.confirmed, bounds);
  // Убираем шум вычисления поворотов за пределами миллионной доли миллиметра.
  const [width, height, depth] = size.map(v => Number(v.toFixed(9)));
  return { dimensions: { width, height, depth }, bodyDepth: body[2], min, max,
    ...(carcass && { carcass: { thicknessMm: carcass.thicknessMm, panelCount: plates.length, members: plates } }),
    ...(sectionAxes && { sectionAxes }),
    ...(controlDimensions.length && { controlDimensions }) };
}
