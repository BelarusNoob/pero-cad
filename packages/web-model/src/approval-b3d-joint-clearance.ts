import { minimumTravel, roundoff, type Axis, type Panel } from './approval-b3d-axes-clip.js';
import type { JointProjection } from './approval-b3d-joint-projection.js';
import { framePoint, identity } from './frames.js';
import type { Frame, Vec3 } from './spec.js';

type Bounds = { min: Vec3; max: Vec3 };
type Box = { center: Vec3; half: Vec3; basis: Vec3[] };
type Board = Box & { uid: number; radius: number };
const world: Frame = { origin: [0, 0, 0], rotation: identity };
const unit: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const subtract = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

function box({ min, max }: Bounds, frame: Frame): Box {
  const half = max.map((x, i) => (x - min[i]) / 2) as Vec3;
  const center = framePoint(frame, min.map((x, i) => x + half[i]) as Vec3);
  const basis = unit.map(axis => framePoint({ ...world, rotation: frame.rotation }, axis));
  return { center, half, basis };
}

function board(panel: Panel, radius: number): Board {
  return { ...box(panel, panel), uid: panel.uid, radius };
}

// Торец должен лежать на той же плоскости по всей прямой части. Наклон,
// заметный лишь на дальнем конце панели, может дать объёмное перекрытие.
function flush(face: Box, edge: Box, i: number) {
  const normal = face.basis[2];
  const distance = Math.abs(dot(normal, subtract(edge.center, face.center)));
  const extent = Math.abs(dot(normal, edge.basis[i])) * edge.half[i];
  const tilt = Math.abs(dot(normal, edge.basis[1 - i])) * edge.half[1 - i] +
    Math.abs(dot(normal, edge.basis[2])) * edge.half[2];
  return Math.abs(distance - face.half[2] - extent) + tilt <= roundoff;
}

// Пласть со скруглениями есть сумма внутреннего прямоугольника и диска.
// Для прямоугольников в общей плоскости проверяем четыре разделяющие оси.
// Если они разошлись, кратчайшее расстояние достигается в вершине одного из них.
function contact(face: Board, edge: Board) {
  const n = face.basis[2];
  const i = Math.abs(dot(n, edge.basis[0])) > .5 ? 0 : 1;
  if (Math.abs(dot(n, edge.basis[i])) < 1 - roundoff || !flush(face, edge, i)) return false;
  const a = [face.half[0] - face.radius, face.half[1] - face.radius];
  const b = [edge.half[1 - i] - edge.radius, edge.half[2]];
  const u = face.basis, v = [edge.basis[1 - i], edge.basis[2]];
  const shift = subtract(edge.center, face.center);
  let separating = false, nearest = Infinity;
  function project(from: Vec3[], h: number[], to: Vec3[], k: number[]) {
    const x = dot(to[0], shift), y = dot(to[1], shift);
    const ux = dot(from[0], to[0]) * h[0], uy = dot(from[0], to[1]) * h[0];
    const vx = dot(from[1], to[0]) * h[1], vy = dot(from[1], to[1]) * h[1];
    if (Math.abs(x) >= k[0] + Math.abs(ux) + Math.abs(vx) - roundoff ||
        Math.abs(y) >= k[1] + Math.abs(uy) + Math.abs(vy) - roundoff) separating = true;
    if (face.radius > 0) for (const s of [-1, 1]) for (const t of [-1, 1]) {
      const dx = Math.max(0, Math.abs(x + s * ux + t * vx) - k[0]);
      const dy = Math.max(0, Math.abs(y + s * uy + t * vy) - k[1]);
      nearest = Math.min(nearest, Math.hypot(dx, dy));
    }
  }
  project(u, a, v, b);
  project(v, b, u, a);
  return !separating || nearest < face.radius - roundoff;
}

type Pair = { faceUid: number; edgeUid: number };

export function uncheckedJointContacts(projection: JointProjection, checked: readonly Pair[]): Pair[] {
  const n = projection.panels.length;
  if (n * (n - 1) / 2 > 1_000_000) throw new Error('Превышен предел числа пар панелей.');
  const result: Pair[] = [], selected = new Set(checked.map(p => p.faceUid + '/' + p.edgeUid));
  const panels = projection.panels.map(p => {
    const r = projection.corners.get(p.uid);
    if (!validCorner(p, r)) throw new Error('Нет однозначной формы панели.');
    return board(p, r);
  });
  function add(face: Board, edge: Board) {
    if (!contact(face, edge) || selected.has(face.uid + '/' + edge.uid)) return;
    if (result.length >= 4096) throw new Error('Превышен предел числа непроверенных стыков.');
    result.push({ faceUid: face.uid, edgeUid: edge.uid });
  }
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) {
    add(panels[j], panels[i]);
    add(panels[i], panels[j]);
  }
  return result;
}

function validCorner(panel: Panel, r: number | undefined): r is number {
  return r !== undefined && r >= 0 && !panel.processed &&
    panel.max.every((x, i) => x - panel.min[i] > minimumTravel + (i === 2 ? 0 : 2 * r));
}

function validBounds({ min, max }: Bounds) {
  return min.length === 3 && max.length === 3 &&
    min.every((x, i) => Number.isFinite(x) && Number.isFinite(max[i]) && x <= max[i]);
}

function contains(bounds: Bounds, frame: Frame, p: Vec3) {
  const [x, y, z, w] = frame.rotation;
  const local = framePoint({ ...world, rotation: [-x, -y, -z, w] }, subtract(p, frame.origin));
  return local.every((v, i) => v >= bounds.min[i] - roundoff && v <= bounds.max[i] + roundoff);
}

export function completeBounds(p: JointProjection) {
  if (!(p.corners instanceof Map) || !(p.envelopes instanceof Map) || !(p.frames instanceof Map) ||
      !Array.isArray(p.obstacles) || p.envelopes.size !== p.frames.size || p.panels.some(panel => !validCorner(panel, p.corners.get(panel.uid))) ||
      p.obstacles.some(body => !validBounds(body))) return false;
  for (const [uid, bounds] of p.envelopes) {
    const frame = p.frames.get(uid);
    if (!frame || !frame.origin.every(Number.isFinite) || !(Math.abs(Math.hypot(...frame.rotation) - 1) <= roundoff) ||
        !validBounds(bounds)) return false;
  }
  return p.axes.every(a => {
    const bounds = p.envelopes.get(a.ownerUid), frame = p.frames.get(a.ownerUid);
    return bounds && frame && a.diameter > 0 && Number.isFinite(a.diameter) &&
      contains(bounds, frame, a.start) && contains(bounds, frame, a.end);
  });
}

function reach(box: Box, n: Vec3) {
  return box.half[0] * Math.abs(dot(n, box.basis[0])) +
    box.half[1] * Math.abs(dot(n, box.basis[1])) +
    box.half[2] * Math.abs(dot(n, box.basis[2]));
}

// Для двух ориентированных параллелепипедов достаточно нормалей граней
// и девяти векторных произведений рёбер. Касание не даёт общего объёма.
function penetrates(a: Box, b: Box) {
  const offset = subtract(b.center, a.center);
  const separates = (n: Vec3) => Math.abs(dot(offset, n)) >= reach(a, n) + reach(b, n) - roundoff;
  if (a.basis.some(separates) || b.basis.some(separates)) return false;
  for (const [x, y, z] of a.basis) for (const [u, v, w] of b.basis) {
    const i = y * w - z * v, j = z * u - x * w, k = x * v - y * u;
    const length = Math.hypot(i, j, k);
    if (length > 0 && separates([i / length, j / length, k / length])) return false;
  }
  return true;
}

// Все интервалы отсчитываем от центра панели, вдоль её собственных осей.
// Сохраняем полную ширину даже у скруглённых посторонних панелей.
function projected(part: Box, panel: Box): Bounds {
  const delta = subtract(part.center, panel.center);
  const min: Vec3 = [0, 0, 0], max: Vec3 = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const n = panel.basis[i], center = dot(n, delta);
    const r = reach(part, n);
    min[i] = center - r;
    max[i] = center + r;
  }
  return { min, max };
}

function channel(axis: Axis, panel: Box): Bounds {
  const start = subtract(axis.start, panel.center), end = subtract(axis.end, panel.center);
  const min: Vec3 = [0, 0, 0], max: Vec3 = [0, 0, 0];
  const delta = subtract(end, start), length = Math.hypot(...delta);
  for (let i = 0; i < 3; i++) {
    const n = panel.basis[i], a = dot(start, n), b = dot(end, n);
    const radius = axis.diameter / 2 * Math.hypot(dot(delta, panel.basis[(i + 1) % 3]),
      dot(delta, panel.basis[(i + 2) % 3])) / length;
    min[i] = Math.min(a, b) - radius;
    max[i] = Math.max(a, b) + radius;
  }
  return { min, max };
}

function inside(panel: Board, bounds: Bounds) {
  const margin = (i: number) => panel.half[i] - Math.max(Math.abs(bounds.min[i]), Math.abs(bounds.max[i]));
  const x = margin(0), y = margin(1), r = panel.radius;
  return Math.min(x, y) > roundoff && (r === 0 || Math.hypot(Math.max(0, r - x), Math.max(0, r - y)) < r - roundoff);
}

const incomplete = (message: string) => ({ status: 'incomplete' as const, message });

export function checkClearance(p: JointProjection, front: Panel, side: Panel, along: number, first: Axis, second: Axis) {
  const face = board(front, p.corners.get(front.uid)!), edge = board(side, p.corners.get(side.uid)!);
  if (!flush(face, edge, along)) return incomplete('Плоскость торца не совпадает с пластью по всей ширине.');
  const uid = first.ownerUid, owner = box(p.envelopes.get(uid)!, p.frames.get(uid)!);
  const path = projected(owner, face);
  for (const axis of [first, second]) {
    const hole = channel(axis, face);
    for (let i = 0; i < 3; i++) {
      path.min[i] = Math.min(path.min[i], hole.min[i]);
      path.max[i] = Math.max(path.max[i], hole.max[i]);
    }
  }
  if (!inside(face, path)) return incomplete('Габарит крепежа или канала слишком близок к границе пласти.');
  const tangent = 1 - along, bore = channel(second, edge);
  const body = projected(owner, edge), direction = subtract(second.end, second.start);
  // Сетка может описывать одну головку. Не предполагаем, что на глубине
  // корпус уже, чем общая огибающая каталога и каналов.
  const extent = (i: number) => Math.max(-bore.min[i], bore.max[i], -body.min[i], body.max[i]);
  if (extent(tangent) >= edge.half[tangent] - edge.radius - roundoff || extent(2) >= edge.half[2] - roundoff)
    return incomplete('Габарит крепежа или канала затрагивает границу прямого участка торца.');
  const tip = dot(direction, edge.basis[along]) > 0 ? body.max[along] : -body.min[along];
  if (tip >= edge.half[along] - roundoff) return incomplete('Нет зазора до противоположного торца для габарита крепежа.');

  // Продление огибающей наружу до бесконечности проверяет прямой вход
  // среди тел модели. Габариты инструмента и порядок сборки неизвестны.
  if (dot(direction, face.basis[2]) > 0) path.min[2] = -Infinity;
  else path.max[2] = Infinity;
  const blocked = (b: Bounds) => !b.min.some((x, i) => x > path.max[i] + roundoff || b.max[i] < path.min[i] - roundoff);
  for (const panel of p.panels) {
    if (panel.uid === face.uid || panel.uid === edge.uid) continue;
    const other = board(panel, p.corners.get(panel.uid)!);
    for (const selected of [face, edge]) {
      if (!penetrates(selected, other)) continue;
      const pair = selected.uid + ' и ' + other.uid;
      if (selected.radius || other.radius)
        return incomplete('Перекрываются огибающие панелей ' + pair + '. Требуется проверка скруглений.');
      return { status: 'different' as const, message: 'Пересекаются объёмы панелей ' + pair + '.' };
    }
    if (blocked(projected(other, face)))
      return incomplete('Вход или габарит крепежа перекрывает огибающая панели ' + panel.uid + '.');
  }
  for (const solid of p.obstacles)
    if (blocked(projected(box(solid, world), face))) return incomplete('Вход или габарит крепежа перекрывает огибающая тела ' + solid.uid + '.');
  for (const axis of p.axes)
    if (axis.ownerUid !== uid && blocked(channel(axis, face))) return incomplete('Вход или габарит крепежа пересекается с огибающей канала ' + axis.ownerUid + '.');
  for (const [other, bounds] of p.envelopes)
    if (other !== uid && blocked(projected(box(bounds, p.frames.get(other)!), face)))
      return incomplete('Вход или габарит крепежа пересекается с огибающей крепежа ' + other + '.');
}
