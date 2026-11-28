import { Matrix4, Quaternion, Vector3 } from 'three';
import type { CompoundAssemblyInput } from './compound-geometry.js';
import { line, rectangle } from './contours.js';
import { compileScene } from './scene.js';
import { modelError, type Frame, type Scene, type Vec2, type Vec3 } from './spec.js';
import { buildStorageComposition } from './storage-composition.js';

type Bounds = { min: Vec3; max: Vec3 };
export type DeskUnderframeSource = {
  worktopId: string;
  caseworkId: string;
  ribSourceId: string;
  supportSourceId: string;
  removeIds: string[];
  along: 0 | 2;
  topBounds: Bounds;
  caseBounds: Bounds;
  floorCenters: [Vec3, Vec3];
  ribBottomMm: number;
  ribSampleSpan: [number, number];
  upperSeats?: [Vec3, Vec3];
};

export type DeskUnderframeProof = {
  worktopId: string;
  caseworkId: string;
  ribId: string;
  ribExtensionId?: string;
  /** Fixed external shell panels named by an explicit revision of the original rib joint. */
  ribWallPartIds?: string[];
  lowerIds: [string, string];
  upperIds: [string, string];
  worktopCoreId?: string;
  rightBearingId: string;
  along: 0 | 2;
};

type Node = CompoundAssemblyInput['nodes'][number];
type Solid = Extract<Node, { kind: 'solid' }>;
type Casework = Extract<Node, { kind: 'casework' }>;
type Relation = NonNullable<CompoundAssemblyInput['relations']>[number];
type Horizontal = 0 | 2;
type Interval = [number, number];
type AlongFrame = {
  axis: Horizontal;
  across: Horizontal;
  sign: 1 | -1;
  point: (u: number, y: number, v: number) => Vec3;
  at: (world: number) => number;
  range: (bounds: Bounds) => Interval;
};

const steel = 'metal-stainless';
const ribWall = 3;
const mm = (value: number) => Math.round(value * 1000) / 1000;
const middle = (a: number, b: number) => (a + b) / 2;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const interval = (a: number, b: number): Interval => [Math.min(a, b), Math.max(a, b)];
const overlap = ([a, b]: Interval, [c, d]: Interval) => Math.min(b, d) - Math.max(a, c);
const fail = (message: string): never => { throw modelError('MODEL_INVALID', message); };
const span = (bounds: Bounds, axis: number) => bounds.max[axis] - bounds.min[axis];

function alongFrame(source: DeskUnderframeSource): AlongFrame {
  const axis = source.along, across = axis === 0 ? 2 : 0;
  const { topBounds: top, caseBounds: cabinet } = source;
  const sign = middle(cabinet.min[axis], cabinet.max[axis]) >= middle(top.min[axis], top.max[axis]) ? 1 : -1;
  const origin = (sign === 1 ? top.min : top.max)[axis];
  const at = (world: number) => sign * (world - origin);
  const point = (u: number, y: number, v: number): Vec3 => axis === 0 ? [mm(origin + sign * u), mm(y), mm(v)] : [mm(v), mm(y), mm(origin + sign * u)];
  return { axis, across, sign, point, at, range: bounds => interval(at(bounds.min[axis]), at(bounds.max[axis])) };
}

function reserve(used: Set<string>, owner: string, suffix: string) {
  let name = owner.slice(0, 63 - suffix.length) + '-' + suffix;
  for (let i = 2; used.has(name); i++) name = owner.slice(0, 62 - suffix.length - String(i).length) + '-' + suffix + '-' + i;
  used.add(name);
  return name;
}

function solid(id: string, name: string, role: string, origin: Vec3, rotation: Frame['rotation'], path: Vec2[], depth: number,
  appearance?: Node['appearance'], materialId = steel, openings: Vec2[][] = []): Solid {
  return { id, name, kind: 'solid', ...(appearance && { appearance }), solid: {
    x: origin[0], y: origin[1], z: origin[2], rotation, materialId, role, geometry: {
      kind: 'extrusion', height: depth, contours: [path, ...openings].map(loop => loop.map((start, i) => line(start, loop[(i + 1) % loop.length]))),
    },
  } };
}

const upright = new Vector3(0, 1, 0);
function sectionFrame(direction: Vector3) {
  const normal = direction.clone().cross(upright);
  const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(direction, upright, normal)).normalize().toArray();
  return { normal, rotation };
}

function longitudinal(id: string, name: string, role: string, frame: AlongFrame, u: Interval, y: Interval, v: Interval,
  appearance?: Node['appearance']): Solid {
  const direction = new Vector3();
  direction.setComponent(frame.axis, frame.sign);
  const { normal, rotation } = sectionFrame(direction);
  const depth = mm(v[1] - v[0]), start = normal.getComponent(frame.across) > 0 ? v[0] : v[1];
  return solid(id, name, role, frame.point(u[0], y[0], start), rotation,
    rectangle(mm(u[1] - u[0]), mm(y[1] - y[0])).map(segment => segment.start), depth, appearance);
}

/** The longitudinal extrusion retains the tube wall and the through opening in both native and viewer files. */
function closedSection(id: string, name: string, role: string, frame: AlongFrame, u: Interval, y: Interval, v: Interval,
  appearance?: Node['appearance']): Solid {
  const direction = new Vector3().setComponent(frame.axis, frame.sign);
  const lateral = upright.clone().cross(direction);
  const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(lateral, upright, direction)).normalize().toArray();
  const width = mm(v[1] - v[0]), height = mm(y[1] - y[0]);
  if (width <= 2 * ribWall || height <= 2 * ribWall) return fail('Сечение ребра не вмещает замкнутый профиль со стенкой 3 мм.');
  const outer = rectangle(width, height).map(segment => segment.start);
  const inner = rectangle(width - 2 * ribWall, height - 2 * ribWall)
    .map(({ start }): Vec2 => [mm(start[0] + ribWall), mm(start[1] + ribWall)]).reverse();
  const start = lateral.getComponent(frame.across) > 0 ? v[0] : v[1];
  return solid(id, name, role, frame.point(u[0], y[0], start), rotation, outer, mm(u[1] - u[0]), appearance, steel, [inner]);
}

/** The section keeps finite horizontal faces at the floor and the actual seating datum. */
function splayed(id: string, name: string, role: string, from: Vec3, to: Vec3, width: number, depth: number, appearance?: Node['appearance']): Solid {
  const delta = new Vector3(...to).sub(new Vector3(...from));
  const rise = mm(delta.y);
  delta.y = 0;
  const run = delta.length();
  const direction = run > .001 ? delta.multiplyScalar(1 / run) : new Vector3(1, 0, 0);
  const { normal, rotation } = sectionFrame(direction);
  const capSpan = role === 'floor-support' ? width * Math.hypot(run, rise) / rise : width;
  const origin = new Vector3(...from).addScaledVector(direction, -capSpan / 2).addScaledVector(normal, -depth / 2).toArray();
  return solid(id, name, role, origin, rotation, [[0, 0], [capSpan, 0], [run + capSpan, rise], [run, rise]], depth, appearance);
}

function cabinetScene(cabinet: Casework): Scene {
  const { id, name, block } = cabinet;
  return compileScene(buildStorageComposition({ name, blocks: [{ ...block, id, name }] }).spec);
}

/** Reserve the closed cabinet's measured slider travel and the existing full door swing. */
function forwardKeepOut(scene: Scene, frame: AlongFrame, depth: Interval, height: Interval) {
  const parts = new Map([...scene.panels, ...scene.solids ?? []].map(part => [part.id, part]));
  let stop = Infinity;
  for (const motion of scene.motions ?? []) for (const track of motion.tracks) for (const id of track.partIds) {
    const part = parts.get(id);
    if (!part) continue;
    const u = frame.range(part), y: Interval = [part.min[1], part.max[1]], v: Interval = [part.min[frame.across], part.max[frame.across]];
    if (track.type === 'slide') {
      const offset = track.offset.map((value, axis) => value * (motion.base ? -1 : 1) * (axis === frame.axis ? frame.sign : 1));
      const swept = ([a, b]: Interval, axis: number): Interval => [Math.min(a, a + offset[axis]), Math.max(b, b + offset[axis])];
      if (overlap(depth, swept(v, frame.across)) > 0 && overlap(height, swept(y, 1)) > 0) stop = Math.min(stop, swept(u, frame.axis)[0]);
      continue;
    }
    const pivotU = frame.at(track.pivot[frame.axis]), pivotV = track.pivot[frame.across], pivotY = track.pivot[1];
    const reach = ([a, b]: Interval, pivot: number) => Math.max(Math.abs(a - pivot), Math.abs(b - pivot));
    const vertical = Math.abs(track.axis[1]) > .9999;
    const radius = Math.hypot(reach(u, pivotU), reach(v, pivotV), vertical ? 0 : reach(y, pivotY));
    if (overlap(height, vertical ? y : [pivotY - radius, pivotY + radius]) <= 0) continue;
    const side = Math.max(0, depth[0] - pivotV, pivotV - depth[1]);
    if (side >= radius) continue;
    stop = Math.min(stop, pivotU - Math.sqrt(radius ** 2 - side ** 2));
  }
  return stop;
}

function corePlate(id: string, top: Bounds, inset: number, depth: number, materialId: string, appearance?: Node['appearance']) {
  const x = mm(top.min[0] + inset), z = mm(top.max[2] - inset), floor = mm(top.min[1] - depth);
  const width = mm(top.max[0] - inset - x), length = mm(z - top.min[2] - inset);
  const actual = solid(id, 'Подстольная плита под лицевым слоем', 'worktop-core', [x, floor, z], [-Math.SQRT1_2, 0, 0, Math.SQRT1_2],
    rectangle(width, length).map(segment => segment.start), depth, appearance, materialId);
  const bounds: Bounds = { min: [x, floor, mm(z - length)], max: [mm(x + width), mm(top.min[1]), z] };
  return { actual, bounds };
}

export function buildCompoundDeskUnderframe(input: CompoundAssemblyInput, source: DeskUnderframeSource):
  { input: CompoundAssemblyInput; proof: DeskUnderframeProof } {
  const { topBounds: top, caseBounds: cabinetBounds, floorCenters, ribSampleSpan, worktopId, caseworkId, supportSourceId, ribSourceId } = source;
  const measures = [...top.min, ...top.max, ...cabinetBounds.min, ...cabinetBounds.max, ...floorCenters.flat(), ...ribSampleSpan,
    ...(source.upperSeats?.flat() ?? []), source.ribBottomMm];
  if (measures.some(value => !Number.isFinite(value))) fail('Не удалось восстановить оси ребра и отметки опор по исходному виду.');
  const worktop = input.nodes.find(node => node.id === worktopId && node.kind === 'panel');
  const cabinet = input.nodes.find(node => node.id === caseworkId && node.kind === 'casework');
  const support = input.nodes.find(node => node.id === supportSourceId), sourceRib = input.nodes.find(node => node.id === ribSourceId);
  if (worktop?.kind !== 'panel' || worktop.panel.plane !== 'xz' || worktop.panel.rotation || worktop.panel.bend ||
      cabinet?.kind !== 'casework' || !support || !sourceRib) return fail('Не найдены горизонтальная столешница, центральное ребро или отдельная тумба.');
  const frame = alongFrame(source), length = span(top, frame.axis), tableDepth = span(top, frame.across);
  const vCenter = mm(middle(top.min[frame.across], top.max[frame.across]));
  const ribDepth = mm(clamp(tableDepth * .09, 60, 75));
  const v: Interval = [mm(vCenter - ribDepth / 2), mm(vCenter + ribDepth / 2)];
  const faceY = mm(top.min[1]), caseY = mm(cabinetBounds.max[1]), ribBottom = mm(source.ribBottomMm);
  if (length < 360 || tableDepth < 230 || ribBottom < 90 || faceY - Math.max(caseY, ribBottom) < 54)
    return fail('В заданных отметках не хватает места для отдельного ребра и верхних опор.');

  const removed = new Set([...source.removeIds, ribSourceId, supportSourceId]);
  if (removed.has(worktopId) || removed.has(caseworkId)) return fail('Столешница и тумба должны сохраняться целиком.');
  const retained = input.nodes.filter(node => !removed.has(node.id)), used = new Set(retained.map(node => node.id));
  const canCore = (worktop.panel.outline ?? 'rectangle') === 'rectangle' && span(top, 1) <= 8;
  const inset = mm(clamp(tableDepth * .03, 16, 27)), coreDepth = canCore ? 18 : 0;
  const core = canCore ? corePlate(reserve(used, worktopId, 'core'), top, inset, coreDepth, worktop.panel.materialId, worktop.appearance) : undefined;
  const bearingTop = core?.bounds ?? top, seatY = mm(bearingTop.min[1]);
  const cabinetProof = cabinetScene(cabinet);
  const cap = cabinetProof.panels.find(part => part.moduleId === caseworkId && part.role === 'top' && Math.abs(part.max[1] - caseY) < .1 &&
    part.min[frame.across] <= v[0] && part.max[frame.across] >= v[1]);
  if (!cap) return fail('На тумбе не найдена опорная пласть под центральным ребром.');
  const [deckMin, deckMax] = frame.range(bearingTop), [caseMin, caseMax] = frame.range(cap);
  const rightStart = mm(Math.max(deckMin + 12, caseMin + 12)), rightLimit = mm(Math.min(deckMax - 12, caseMax - 12));
  const supportLength = mm(clamp((rightLimit - rightStart) * .40, 36, 68));
  if (rightLimit - rightStart < supportLength || seatY - caseY < 36)
    return fail('Опора над тумбой не помещается на её верхней пласти.');
  const right: Interval = [rightStart, mm(rightStart + supportLength)];

  const [sampleStart, sampleEnd] = interval(frame.at(ribSampleSpan[0]), frame.at(ribSampleSpan[1]));
  const start = mm(Math.max(16, sampleStart - ribDepth * 1.36));
  const raisedBottom = mm(Math.max(ribBottom, caseY + Math.max(2, (seatY - caseY) * .18)));
  const ribTop = mm(raisedBottom + clamp((seatY - caseY) * .28, 15, 26));
  if (seatY - ribTop < 15) return fail('Между ребром и столешницей не помещаются отдельные верхние опоры.');
  const swept = forwardKeepOut(cabinetProof, frame, v, [ribBottom, ribTop]);
  const clearEnd = Math.min(right[0], swept - 2, ribBottom < caseY ? caseMin - 2 : Infinity);
  const end = mm(clearEnd >= right[0] - .01 ? right[0] : Math.min(sampleEnd, clearEnd));
  if (end - start < Math.max(170, length * .25)) return fail('Ребро пересекает зону открывания тумбы. Уточните его стык с правой опорой.');
  const rib: Interval = [start, end];
  const ribId = reserve(used, ribSourceId, 'rib');
  const extensionId = end < right[0] - .1 ? reserve(used, ribId, 'extension') : undefined;
  const rightBearingId = reserve(used, worktopId, 'bearing');
  const lowerIds: [string, string] = [reserve(used, supportSourceId, 'floor-1'), reserve(used, supportSourceId, 'floor-2')];
  const upperIds: [string, string] = [reserve(used, supportSourceId, 'upper-1'), reserve(used, supportSourceId, 'upper-2')];
  const finish = support.appearance ?? sourceRib.appearance ?? { color: '#332d29' };
  const lower = [...floorCenters].sort((a, b) => a[frame.across] - b[frame.across]);
  if (lower[1][frame.across] - lower[0][frame.across] < ribDepth * 2 || lower.some(point => Math.abs(point[1]) > 1 ||
    frame.at(point[frame.axis]) < -35 || frame.at(point[frame.axis]) > end || point[frame.across] < top.min[frame.across] - 50 ||
    point[frame.across] > top.max[frame.across] + 110)) return fail('Пятна двух напольных ножек не образуют опору у торца стола.');
  const legSection = mm(clamp(tableDepth * .0475, 32, 42));
  const joinFirst = mm(start + ribDepth * .4), joinSecond = mm(joinFirst + ribDepth * .6);
  const anchors = source.upperSeats ? [...source.upperSeats].sort((a, b) => frame.at(a[frame.axis]) - frame.at(b[frame.axis])) :
    [frame.point(joinFirst - 0.11 * length, seatY, vCenter - tableDepth * .22),
      frame.point(joinSecond - 0.08 * length, seatY, vCenter + tableDepth * .22)];
  const upperWidth = mm(clamp(tableDepth * .023, 14, 18)), upperDepth = mm(clamp(tableDepth * .027, 17, 21));
  const margin = Math.max(upperWidth, upperDepth);
  const lowParts = lower.map((from, i) => {
    const seat = frame.point(i ? joinSecond : joinFirst, ribBottom, vCenter + (i ? .28 : -.28) * ribDepth);
    return splayed(lowerIds[i], 'Напольная ножка ' + (i + 1), 'floor-support', [mm(from[0]), 0, mm(from[2])], seat, legSection, legSection, finish);
  });
  const upperParts = anchors.map((point, i) => {
    const seat = frame.point(i ? joinSecond : joinFirst, ribTop, vCenter + (i ? .16 : -.16) * ribDepth);
    const finishAt = frame.point(clamp(frame.at(point[frame.axis]), deckMin + margin, Math.min(deckMax - margin, end - margin)), seatY,
      clamp(point[frame.across], bearingTop.min[frame.across] + margin, bearingTop.max[frame.across] - margin));
    return splayed(upperIds[i], 'Верхняя декоративная опора ' + (i + 1), 'upper-support', seat, finishAt, upperWidth, upperDepth, finish);
  });
  const parts: Node[] = [closedSection(ribId, 'Коробчатое ребро жёсткости', 'stiffening-rib', frame, rib, [ribBottom, ribTop], v, finish),
    ...lowParts, ...upperParts, longitudinal(rightBearingId, 'Правая опора над тумбой', 'right-bearing', frame, right, [caseY, seatY], v, finish)];
  if (core) parts.push(core.actual);
  if (extensionId) parts.push(closedSection(extensionId, 'Верхнее продолжение коробчатого ребра', 'stiffening-rib-extension',
    frame, [end, right[0]], [raisedBottom, ribTop], v, finish));

  const old = input.relations?.filter(relation => {
    const ids = relation.kind === 'ground' ? [relation.nodeId] : relation.kind === 'contact' ?
      [relation.lowerId, relation.upperId] : [relation.firstId, relation.secondId];
    return ids.every(id => !removed.has(id));
  }) ?? [];
  const yContact = (lowerId: string, upperId: string): Relation => ({ kind: 'contact', lowerId, upperId, axis: 'y', minAreaMm2: 1 });
  const uContact = (a: string, b: string): Relation => ({ kind: 'contact', lowerId: frame.sign > 0 ? a : b,
    upperId: frame.sign > 0 ? b : a, axis: frame.axis === 0 ? 'x' : 'z', minAreaMm2: 1 });
  const deckId = core?.actual.id ?? worktopId;
  const graph: Relation[] = [...old, ...lowerIds.flatMap(id => [
    { kind: 'ground' as const, nodeId: id, y: 0, minAreaMm2: 1 }, yContact(id, ribId),
    { kind: 'clearance' as const, firstId: id, secondId: deckId, axis: 'y' as const, minMm: mm(seatY - ribBottom) },
  ]), ...upperIds.flatMap(id => [yContact(ribId, id), yContact(id, deckId)]), yContact(caseworkId, rightBearingId), yContact(rightBearingId, deckId)];
  if (extensionId) graph.push(uContact(ribId, extensionId), uContact(extensionId, rightBearingId));
  else graph.push(uContact(ribId, rightBearingId));
  if (core) graph.push(yContact(core.actual.id, worktopId));
  const designNotes = ['Для эскиза принято полое коробчатое ребро со стенкой 3 мм и квадратное сечение ножек. Марка стали и стыки требуют уточнения.'];
  if (core) designNotes.push('Под видимой кромкой столешницы добавлена отдельная внутренняя плита; её конструкция требует уточнения.');
  if (extensionId) designNotes.push('Продольное ребро собрано из двух частей. Верхнее продолжение проходит над зоной открывания тумбы.');
  const assumptions = [...new Set([...(input.assumptions ?? []).filter(note => !/связующая опора показана|диагонального раскоса|детали «[^»]*экран/iu.test(note)),
    ...designNotes])].slice(-18);
  return { input: { ...input, nodes: [...retained, ...parts], relations: graph, assumptions },
    proof: { worktopId, caseworkId, ribId, lowerIds, upperIds, rightBearingId, along: frame.axis,
      ...(extensionId && { ribExtensionId: extensionId }), ...(core && { worktopCoreId: core.actual.id }) } };
}
