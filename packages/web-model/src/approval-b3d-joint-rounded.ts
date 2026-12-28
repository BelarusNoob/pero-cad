import { minimumTravel, roundoff, type Stock } from './approval-b3d-axes-clip.js';
import { coordinate } from './approval-b3d-bounds.js';
import { nativeContour, nativeValue, type NativeNode } from './native-artifact.js';
import type { Frame, Vec2, Vec3 } from './spec.js';

function close(a: Vec2, b: Vec2) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]) <= roundoff;
}

// Углы скруглены только в плоскости панели. Храним исходные локальные координаты,
// в том числе отрицательные. До прямой части торца нужен отдельный запас под сверло.
export function roundedStock(uid: number, node: NativeNode, world: Frame): { stock: Stock; radius: number } {
  const fail = (): never => { throw new Error('Не подтверждено скругление панели ' + uid + '.'); };
  const path = nativeContour(node, 'Contour', 8);
  const thickness = nativeValue(node, 'Thick');
  const arcs = path.filter(s => s.type === 'arc');
  if (path.length !== 8 || arcs.length !== 4 || !coordinate(thickness) || thickness <= minimumTravel) return fail();
  const points = path.flatMap(s => s.type === 'circle' ? [] : [s.start, s.end]);
  if (points.length !== 16 || !points.every(p => p.every(coordinate))) return fail();
  const u = points.map(p => p[0]), v = points.map(p => p[1]);
  const x = Math.min(...u), y = Math.min(...v), w = Math.max(...u), h = Math.max(...v);
  const { center, start, clockwise } = arcs[0];
  const r = Math.hypot(start[0] - center[0], start[1] - center[1]);
  if (!coordinate(r) || r <= minimumTravel || Math.min(w - x, h - y) - 2 * r <= minimumTravel) return fail();
  const tangent: Vec2[] = [[x + r, y], [w - r, y], [w, y + r], [w, h - r],
    [w - r, h], [x + r, h], [x, h - r], [x, y + r]];
  const centers: Vec2[] = [[w - r, y + r], [w - r, h - r], [x + r, h - r], [x + r, y + r]];
  // Сопоставляем весь обход с точным шаблоном, допуская смену начала и направления.
  const forward = clockwise ? path.reverse() : path;
  const matches = tangent.some((_, offset) => forward.every((s, i) => {
    const j = (i + offset) % 8;
    if (s.type === 'circle' || !close(clockwise ? s.end : s.start, tangent[j]) ||
        !close(clockwise ? s.start : s.end, tangent[(j + 1) % 8])) return false;
    return j % 2 === 0 ? s.type === 'line' : s.type === 'arc' && s.clockwise === clockwise &&
      s.center.every(coordinate) && close(s.center, centers[(j - 1) / 2]);
  }));
  if (!matches) return fail();
  const min: Vec3 = [x, y, 0], max: Vec3 = [w, h, thickness];
  return { radius: r, stock: { panel: { uid, min, max, ...world, processed: false }, adjusted: [] } };
}
