import {
  area, distance, endpoint, inLoop, offsetPath, roundedRect, sample, segmentLength, transformPath,
} from './contours.js';
import { modelError, type Hole, type Milling, type Module, type Segment, type Vec2 } from './spec.js';

const EPS = 0.01;
function invalid(name: string, problem: string): never {
  throw modelError('MODEL_INVALID', name + ' — ' + problem);
}

export function validatePath(path: Segment[], name: string, closed: boolean) {
  if (path.length > 1 && path.some((s) => s.type === 'circle'))
    invalid(name, 'окружность должна задавать отдельный контур.');
  for (let i = 0; i < path.length; i++) {
    const segment = path[i], next = path[i + 1] ?? (closed ? path[0] : undefined);
    if (segmentLength(segment) < EPS ||
        (segment.type === 'arc' && (
          distance(segment.start, segment.end) < EPS ||
          Math.abs(distance(segment.start, segment.center) - distance(segment.end, segment.center)) > 0.05
        ))) invalid(name, 'проверьте длину участка или радиус дуги.');
    if (next && distance(endpoint(segment, true), endpoint(next, false)) > EPS)
      invalid(name, 'концы соседних участков траектории должны совпадать.');
  }
}

function crosses(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const skew = (p: Vec2, q: Vec2, r: Vec2) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  return skew(a, b, c) * skew(a, b, d) < -1e-7 && skew(c, d, a) * skew(c, d, b) < -1e-7;
}

function profileBounds(profile: Vec2[], thickness: number, name: string): [number, number] {
  if (profile.some(([, depth]) => depth < 0 || depth > thickness + EPS) ||
      !profile.some(([, depth]) => depth > EPS) ||
      profile.filter(([, depth]) => depth < EPS).length < 2)
    invalid(name, 'сечение должно начинаться у поверхности и оставаться в толщине детали.');
  let signedArea = 0;
  for (let i = 0; i < profile.length; i++) {
    const a = profile[i], b = profile[(i + 1) % profile.length];
    if (profile.slice(i + 1).some((point) => distance(a, point) < EPS))
      invalid(name, 'повторяется вершина сечения.');
    signedArea += a[0] * b[1] - a[1] * b[0];
    for (let j = i + 2; j < profile.length; j++)
      if (crosses(a, b, profile[j], profile[(j + 1) % profile.length]))
        invalid(name, 'сечение пересекает само себя.');
  }
  if (Math.abs(signedArea) < EPS) invalid(name, 'сечение не имеет площади.');
  return [Math.min(...profile.map(([offset]) => offset)), Math.max(...profile.map(([offset]) => offset))];
}

const edges = (loop: Vec2[], closed: boolean) => {
  const last = closed ? loop.length : loop.length - 1;
  return loop.slice(0, last).map((point, i): [Vec2, Vec2] => [point, loop[(i + 1) % loop.length]]);
};

function trackDistance(p: Vec2, from: Vec2, to: Vec2) {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const ratio = Math.max(0, Math.min(1, ((p[0] - from[0]) * dx + (p[1] - from[1]) * dy) / (dx * dx + dy * dy)));
  return distance(p, [from[0] + ratio * dx, from[1] + ratio * dy]);
}

function openEdge(operation: Milling, contour: Segment[], loop: Vec2[], footprint: Vec2[], rails: [Vec2, Vec2][]) {
  const path = operation.path[0];
  if (operation.path.length !== 1 || path.type !== 'line' ||
      !footprint.some(point => inLoop(point, loop)) || footprint.every(point => inLoop(point, loop))) return;
  const hits = contour.flatMap((segment, index) => {
    const points = [...sample([segment]), endpoint(segment, true)];
    return edges(points, false).some(([a, b]) => rails.some(([c, d]) => crosses(a, b, c, d))) ? [index] : [];
  });
  if (hits.length !== 1) return;
  const edge = contour[hits[0]];
  if (edge.type !== 'line') return;
  const dx = path.end[0] - path.start[0], dy = path.end[1] - path.start[1];
  const length = Math.hypot(dx, dy);
  if (Math.abs(dx * (edge.end[1] - edge.start[1]) - dy * (edge.end[0] - edge.start[0])) > EPS * length) return;
  const offset = (dx * (edge.start[1] - path.start[1]) - dy * (edge.start[0] - path.start[0])) / length;
  // The tool must cut the side below the face, not merely touch the stock at depth zero.
  const cavity = edges(operation.profile, true).some(([a, b]) => {
    if (offset < Math.min(a[0], b[0]) || offset > Math.max(a[0], b[0])) return false;
    if (Math.abs(a[0] - b[0]) < 1e-8) return Math.max(a[1], b[1]) > EPS;
    return a[1] + (offset - a[0]) / (b[0] - a[0]) * (b[1] - a[1]) > EPS;
  });
  return cavity ? hits[0] : undefined;
}

export function validateMilling(
  operations: Milling[], contours: Segment[][], thickness: number, holes: Hole[], panelName: string,
) {
  const loops = contours.map(sample);
  const outside = edges(loops[0], true), cutoutEdges = loops.slice(1).flatMap(loop => edges(loop, true));
  const ids = new Set<string>();
  const names = new Set<string>();
  const openedEdges = new Set<number>();
  for (const operation of operations) {
    const name = panelName + ' · ' + operation.name;
    if (ids.has(operation.id) || names.has(operation.name))
      invalid(name, 'повторяется название или идентификатор фрезеровки.');
    ids.add(operation.id);
    names.add(operation.name);
    validatePath(operation.path, name, false);
    const [lo, hi] = profileBounds(operation.profile, thickness, name);
    for (const segment of operation.path) {
      if (segment.type === 'circle' && hi >= segment.radius - EPS ||
          segment.type === 'arc' &&
            (segment.clockwise ? -lo : hi) >= distance(segment.start, segment.center) - EPS)
        invalid(name, 'ширина сечения превышает доступный радиус поворота.');
    }
    const path = operation.path;
    const closed = distance(endpoint(path[0], false), endpoint(path[path.length - 1], true)) < EPS;
    const low = offsetPath(path, lo), high = offsetPath(path, hi);
    const footprint = closed ? [low, high] : [[...low, ...high.slice().reverse()]];
    const rails = footprint.flatMap((loop) => edges(loop, true));
    const depth = Math.max(...operation.profile.map(([, d]) => d));
    if (operation.boundary === 'edge-open') {
      const edge = !closed && openEdge(operation, contours[0], loops[0], footprint[0], rails);
      if (edge === false || edge === undefined || thickness - depth <= EPS)
        invalid(name, 'торцевая выборка должна заходить в один прямой край и сохранять материал по толщине детали.');
      openedEdges.add(edge);
    } else if (footprint.some(loop => loop.some(point => !inLoop(point, loops[0]))) ||
      rails.some(([a, b]) => outside.some(([c, d]) => crosses(a, b, c, d))))
      invalid(name, 'фрезеровка выходит на торец детали или пересекает вырез.');
    if (footprint.some(loop => loop.some(point => loops.slice(1).some(cutout => inLoop(point, cutout)))) ||
        rails.some(([a, b]) => cutoutEdges.some(([c, d]) => crosses(a, b, c, d))) ||
        loops.slice(1).some(([point]) => closed
          ? inLoop(point, low) !== inLoop(point, high)
          : inLoop(point, footprint[0])))
      invalid(name, 'фрезеровка выходит на торец детали или пересекает вырез.');
    if (holes.some((hole) =>
      (hole.face === operation.face || hole.depth + depth >= thickness) &&
      ((closed ? inLoop(hole.center, low) !== inLoop(hole.center, high) : inLoop(hole.center, footprint[0])) ||
       rails.some(([a, b]) => trackDistance(hole.center, a, b) < hole.diameter / 2 - EPS))))
      invalid(name, 'пояс фрезеровки пересекает крепёжное отверстие.');
  }
  return openedEdges;
}

export function frontMilling(
  options: NonNullable<Module['frontMilling']>, width: number, height: number, thickness: number, name: string,
): Milling[] {
  const { inset, spacing, count, cornerRadius, face, profile } = options;
  const [lo, hi] = profileBounds(profile, thickness, name);
  if (count > 1 && spacing < hi - lo + 0.2)
    invalid(name, 'увеличьте расстояние между поясами фрезеровки.');
  return Array.from({ length: count }, (_, index): Milling => {
    const margin = inset + index * spacing;
    if (width - 2 * (margin + Math.max(hi, 0)) <= EPS ||
        height - 2 * (margin + Math.max(hi, 0)) <= EPS)
      invalid(name, 'пояса фрезеровки не помещаются на фасаде.');
    const path = transformPath(roundedRect(width - 2 * margin, height - 2 * margin, cornerRadius),
      ([u, v]) => [u + margin, v + margin]);
    return { id: `belt-${index + 1}`, name: `Пояс ${index + 1}`, face, profile, path };
  });
}
