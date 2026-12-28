import { minimumTravel, roundoff, type Axis, type Hit, type Panel } from './approval-b3d-axes-clip.js';
import { checkClearance, completeBounds } from './approval-b3d-joint-clearance.js';
import type { JointSample } from './approval-b3d-joint-job.js';
import type { JointProjection } from './approval-b3d-joint-projection.js';
import { framePoint } from './frames.js';
import type { Vec3 } from './spec.js';

export { uncheckedJointContacts } from './approval-b3d-joint-clearance.js';

type Segment = { entry: Vec3; exit: Vec3; diameterMm: number; depthMm: number; thicknessMm: number };
export type JointMeasurement = {
  entry: Vec3;
  direction: Vec3;
  face: Segment;
  edge: Segment;
  secondaryStart: 'face' | 'edge';
};
export type GeometryResult =
  | { status: 'different' | 'incomplete'; message: string }
  | { status: 'matched'; measurement: JointMeasurement };

const different = (message: string): GeometryResult => ({ status: 'different', message });
const incomplete = (message: string): GeometryResult => ({ status: 'incomplete', message });
const same = (a: number, b: number) => Math.abs(a - b) <= roundoff;
const delta = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const coincident = (a: Vec3, b: Vec3) => Math.hypot(...delta(a, b)) <= roundoff;
const thickness = (p: Panel) => p.max[2] - p.min[2];

function direction(axis: Axis) {
  const d = delta(axis.end, axis.start), length = Math.hypot(...d);
  return d.map(x => x / length) as Vec3;
}

function segment(panel: Panel, hit: Hit, axis: Axis): Segment {
  return { entry: hit.entry, exit: hit.exit, diameterMm: axis.diameter, depthMm: hit.length, thicknessMm: thickness(panel) };
}

function normal(panel: Panel, hit: Hit, i: number): Vec3 {
  const unit: Vec3 = [0, 0, 0];
  unit[i] = Math.sign(hit.exit[i] - hit.entry[i]);
  return framePoint({ rotation: panel.rotation, origin: [0, 0, 0] }, unit);
}

export function checkJointGeometry(p: JointProjection, target: JointSample, expectedEntry?: Vec3): GeometryResult {
  const { ownerUid, faceUid, edgeUid } = target;
  const face = p.panels.find(panel => panel.uid === faceUid), edge = p.panels.find(panel => panel.uid === edgeUid);
  const own = p.axes.filter(a => a.ownerUid === ownerUid);
  if (!face || !edge || face === edge) return different('Не найдена заданная пара панелей.');
  if (own.length !== 2) return different('Для крепежа не найдены ровно две оси.');
  const first = own.find(a => a.mode === 1), second = own.find(a => a.mode === 2);
  if (!first || !second || first.index === second.index) return different('Нужны разные оси режимов 1 и 2.');
  if (expectedEntry && !coincident(first.start, expectedEntry)) return different('Мировая точка входа отличается от заданной.');
  const repeated = p.axes.find(a => a.ownerUid !== ownerUid && a.mode === 1 && coincident(a.start, first.start));
  if (repeated) return different('Точка входа совпадает с точкой входа крепежа ' + repeated.ownerUid + '.');
  const dir = direction(first);
  if (!coincident(dir, direction(second))) return different('Направления осей различаются.');
  const nested = coincident(first.start, second.start);
  if (!nested && !coincident(first.end, second.start)) return different('Вторая ось начинается вне входа или стыка.');
  if (nested && second.diameter >= first.diameter - roundoff) return different('Вложенный канал должен иметь меньший диаметр.');
  if (!same(Math.hypot(...delta(first.start, first.end)), thickness(face)))
    return different('Длина первой оси отличается от толщины панели.');

  const hits = p.hits.filter(h => h.ownerUid === ownerUid);
  const hit = (axis: Axis, panel: Panel) => hits.find(h => h.index === axis.index && h.panelUid === panel.uid);
  const front = hit(first, face), side = hit(second, edge);
  if (!front || !side) return different('Оси не входят в обе заданные панели.');
  if (hits.some(h => h.panelUid !== faceUid && h.panelUid !== edgeUid))
    return different('Ось задевает третью панель.');
  if (hits.some(h => h.kind === 'uncertain')) return incomplete('Неоднозначное попадание оси, глубина или расстояние до края.');
  if (front.kind !== 'crossing' || !front.through || !same(front.length, thickness(face)) ||
      !coincident(framePoint(face, front.entry), first.start) || !coincident(framePoint(face, front.exit), first.end) ||
      !coincident(dir, normal(face, front, 2)))
    return different('Первая ось должна пройти по нормали от внешней пласти до стыка.');
  if (side.kind !== 'crossing' || side.through || !coincident(framePoint(edge, side.entry), first.end) ||
      !coincident(framePoint(edge, side.exit), second.end))
    return different('Вторая ось должна войти у стыка и закончиться внутри второй панели.');
  const along = Math.abs(side.exit[0] - side.entry[0]) > roundoff ? 0 : 1;
  const mid = (edge.min[2] + edge.max[2]) / 2;
  if (!coincident(dir, normal(edge, side, along)) || !same(side.entry[2], mid) || !same(side.exit[2], mid))
    return different('Ось отклонена от нормали к торцу или смещена от середины толщины.');
  if (Math.min(side.exit[along] - edge.min[along], edge.max[along] - side.exit[along]) <= minimumTravel)
    return incomplete('Не подтверждён зазор внутри второй панели.');

  // Помимо двух участков должна быть ровно одна запись для каждой из
  // оставшихся пар. У стыка это касания либо вложенный проход по пласти.
  const touch = hit(first, edge), overlap = hit(second, face);
  if (hits.length !== 4 || touch?.kind !== 'touch' || !coincident(touch.entry, side.entry) || !overlap ||
      (nested ? overlap.kind !== 'crossing' || !overlap.through || !coincident(overlap.entry, front.entry) ||
        !coincident(overlap.exit, front.exit) : overlap.kind !== 'touch' || !coincident(overlap.entry, front.exit)))
    return different('Касания или вложенный участок не совпали с границами стыка.');
  if (!completeBounds(p)) return incomplete('Не подтверждены контуры панелей, положения или огибающие крепежа и тел.');
  const reason = checkClearance(p, face, edge, along, first, second);
  if (reason) return reason;
  return { status: 'matched', measurement: {
    entry: first.start, direction: dir, face: segment(face, front, first), edge: segment(edge, side, second),
    secondaryStart: nested ? 'face' : 'edge',
  } };
}

// Положение в плане и мировая ориентация выбираются заново. В обоих
// измерениях выше уже проверена нормаль от наружной пласти к центру торца.
export function measuredJointMatches(a: JointMeasurement, b: JointMeasurement) {
  const matches = (x: Segment, y: Segment) => same(x.depthMm, y.depthMm) &&
    same(x.thicknessMm, y.thicknessMm) && same(x.diameterMm, y.diameterMm);
  return a.secondaryStart === b.secondaryStart && matches(a.face, b.face) && matches(a.edge, b.edge);
}
