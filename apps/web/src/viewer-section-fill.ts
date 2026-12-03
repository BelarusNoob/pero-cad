import { Matrix4, Plane, ShapeUtils, Vector2, Vector3 } from 'three';

export const maxSectionSegments = 800_000;
// В координатах Three.js один метр равен единице. Здесь склеиваем только швы с точностью 0,001 мм.
const joinDistance = 1e-6;
const maxPredicates = maxSectionSegments * 8;

export interface SectionSlice {
  positions: Float32Array;
  sides: Uint8Array;
  matrix: number[];
}

export interface SectionFillRequest {
  plane: { normal: readonly [number, number, number]; constant: number };
  slices: SectionSlice[];
}

export interface SectionFillBuffers {
  positions: Float32Array;
  indices: Uint32Array;
}

type Vertex = { point: Vector2; neighbours: number[] };
type Edge = { a: number; b: number; sides: number };
type Bounds = { minX: number; maxX: number; minY: number; maxY: number };
type Ring = { points: Vector2[]; area: number; bounds: Bounds };

function boundary(slices: readonly SectionSlice[], count: number, origin: Vector3, u: Vector3, v: Vector3) {
  const vertices: Vertex[] = [];
  const cells = new Map<string, number[]>();
  const edges = new Map<number, Edge>();
  const point = new Vector3();
  const matrix = new Matrix4();

  function vertex(x: number, y: number) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return -1;
    const column = Math.floor(x / joinDistance), row = Math.floor(y / joinDistance);
    if (!Number.isSafeInteger(column) || !Number.isSafeInteger(row)) return -1;
    let existing = -1;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      for (const index of cells.get(`${column + i}:${row + j}`) ?? []) {
        const { point } = vertices[index];
        if ((point.x - x) ** 2 + (point.y - y) ** 2 > joinDistance ** 2) continue;
        if (existing >= 0) return -1;
        existing = index;
      }
    }
    if (existing >= 0) return existing;
    const index = vertices.length;
    vertices.push({ point: new Vector2(x, y), neighbours: [] });
    const key = `${column}:${row}`;
    const bucket = cells.get(key);
    if (bucket) bucket.push(index);
    else cells.set(key, [index]);
    return index;
  }

  for (const { positions, matrix: transform, sides } of slices) {
    matrix.fromArray(transform);
    for (let i = 0; i < sides.length; i++) {
      point.fromArray(positions, i * 6).applyMatrix4(matrix).sub(origin);
      const a = vertex(point.dot(u), point.dot(v));
      point.fromArray(positions, i * 6 + 3).applyMatrix4(matrix).sub(origin);
      const b = vertex(point.dot(u), point.dot(v));
      if (a < 0 || b < 0) return;
      if (a === b) continue;
      // До двух новых вершин на отрезок, поэтому номер пары не теряет точность числа.
      const key = Math.min(a, b) * (count * 2) + Math.max(a, b);
      const previous = edges.get(key);
      if (previous) previous.sides |= sides[i];
      else edges.set(key, { a, b, sides: sides[i] });
    }
  }
  // Ребро на плоскости включается в контур только при наличии граней с обеих сторон.
  // Одинаковые рёбра лицевой и обратной стороны дают одну границу.
  const cut = [...edges.values()].filter(edge => edge.sides === 3);
  for (const { a, b } of cut) {
    vertices[a].neighbours.push(b);
    vertices[b].neighbours.push(a);
  }
  return { vertices, cut };
}

function ringsOf(vertices: readonly Vertex[]) {
  if (vertices.some(({ neighbours }) => neighbours.length !== 0 && neighbours.length !== 2)) return;
  const visited = new Uint8Array(vertices.length);
  const rings: Ring[] = [];
  for (let start = 0; start < vertices.length; start++) {
    if (visited[start] || !vertices[start].neighbours.length) continue;
    const points: Vector2[] = [];
    const bounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
    let current = start, previous = -1;
    do {
      if (visited[current]) return;
      visited[current] = 1;
      const { point, neighbours: [a, b] } = vertices[current];
      points.push(point);
      bounds.minX = Math.min(bounds.minX, point.x);
      bounds.maxX = Math.max(bounds.maxX, point.x);
      bounds.minY = Math.min(bounds.minY, point.y);
      bounds.maxY = Math.max(bounds.maxY, point.y);
      const next = a === previous ? b : a;
      previous = current;
      current = next;
    } while (current !== start);
    const area = Math.abs(ShapeUtils.area(points));
    if (points.length < 3 || !(area > joinDistance ** 2)) return;
    rings.push({ points, area, bounds });
  }
  return rings;
}

function sideOf(a: Vector2, b: Vector2, point: Vector2) {
  return (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x);
}

function straddles(a: Vector2, b: Vector2, p: Vector2, q: Vector2) {
  const first = sideOf(a, b, p), second = sideOf(a, b, q);
  return first === 0 || second === 0 || (first < 0) !== (second < 0);
}

function overlapAtJoint(joint: Vector2, first: Vector2, second: Vector2) {
  return sideOf(joint, first, second) === 0 &&
    (first.x - joint.x) * (second.x - joint.x) + (first.y - joint.y) * (second.y - joint.y) > 0;
}

function validBoundaries(vertices: readonly Vertex[], cut: readonly Edge[], spend: () => boolean) {
  const bounds = cut.map(({ a, b }) => {
    const first = vertices[a].point, second = vertices[b].point;
    return { a, b, minX: Math.min(first.x, second.x), maxX: Math.max(first.x, second.x),
      minY: Math.min(first.y, second.y), maxY: Math.max(first.y, second.y) };
  }).sort((a, b) => a.minX - b.minX);
  for (let i = 0; i < bounds.length; i++) {
    const left = bounds[i];
    const a = vertices[left.a].point, b = vertices[left.b].point;
    for (let j = i + 1; j < bounds.length && bounds[j].minX <= left.maxX; j++) {
      if (!spend()) return false;
      const right = bounds[j];
      if (right.maxY < left.minY || right.minY > left.maxY) continue;
      const p = vertices[right.a].point, q = vertices[right.b].point;
      const joined = a === p || a === q ? a : b === p || b === q ? b : undefined;
      if (joined ? overlapAtJoint(joined, joined === a ? b : a, joined === p ? q : p) :
        straddles(a, b, p, q) && straddles(p, q, a, b)) return false;
    }
  }
  return true;
}

function containsPoint(ring: readonly Vector2[], point: Vector2, spend: () => boolean) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    if (!spend()) return;
    const a = ring[i], b = ring[j];
    if ((a.y > point.y) !== (b.y > point.y) && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function arrangeRings(rings: Ring[], spend: () => boolean) {
  const shapes: { outer: Ring; holes: Ring[] }[] = [];
  const nesting: { depth: number; holes: Ring[] }[] = [];
  rings.sort((a, b) => b.area - a.area);
  for (let index = 0; index < rings.length; index++) {
    const ring = rings[index];
    const inner = ring.bounds;
    let parent = -1;
    for (let i = index - 1; i >= 0; i--) {
      if (!spend()) return;
      const outer = rings[i].bounds;
      if (inner.minX < outer.minX || inner.maxX > outer.maxX || inner.minY < outer.minY || inner.maxY > outer.maxY) continue;
      const inside = containsPoint(rings[i].points, ring.points[0], spend);
      if (inside === undefined) return;
      if (inside) { parent = i; break; }
    }
    const depth = parent < 0 ? 0 : nesting[parent].depth + 1;
    const holes: Ring[] = [];
    nesting.push({ depth, holes });
    if (depth % 2 === 0) shapes.push({ outer: ring, holes });
    else nesting[parent].holes.push(ring);
  }
  return shapes;
}

export function buildSectionFill(plane: SectionFillRequest['plane'], slices: readonly SectionSlice[]): SectionFillBuffers | undefined {
  const count = slices.reduce((sum, slice) => sum + slice.sides.length, 0);
  if (!count || count > maxSectionSegments || slices.some(({ positions, sides }) => positions.length !== sides.length * 6)) return;
  const normal = new Vector3(...plane.normal);
  const length = normal.length();
  if (!(length > 0) || !Number.isFinite(length) || !Number.isFinite(plane.constant)) return;
  normal.divideScalar(length);
  const u = (Math.abs(normal.x) < .75 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0)).cross(normal).normalize();
  const v = normal.clone().cross(u);
  const first = slices.find(slice => slice.positions.length)!;
  const seed = new Vector3().fromArray(first.positions).applyMatrix4(new Matrix4().fromArray(first.matrix));
  const origin = new Plane(normal, plane.constant / length).projectPoint(seed, seed);
  const graph = boundary(slices, count, origin, u, v);
  if (!graph?.cut.length) return;
  const rings = ringsOf(graph.vertices);
  if (!rings?.length) return;
  // Строгая проверка пересечений работает в Worker. Лимит сравнений ограничивает вырожденные входы.
  let remaining = maxPredicates;
  const spend = () => --remaining >= 0;
  if (!validBoundaries(graph.vertices, graph.cut, spend)) return;
  const shapes = arrangeRings(rings, spend);
  if (!shapes) return;

  const countVertices = rings.reduce((sum, ring) => sum + ring.points.length, 0);
  const positions = new Float32Array(countVertices * 3);
  const indices: number[] = [];
  const point = new Vector3();
  let offset = 0;
  for (const { outer, holes } of shapes) {
    const faces = ShapeUtils.triangulateShape(outer.points, holes.map(hole => hole.points));
    if (!faces.length) return;
    const shapeRings = [outer, ...holes];
    const points = shapeRings.flatMap(ring => ring.points);
    const expectedArea = holes.reduce((area, hole) => area - hole.area, outer.area);
    let area = 0;
    for (const [a, b, c] of faces) {
      area += Math.abs(sideOf(points[a], points[b], points[c])) * .5;
      indices.push(offset + a, offset + b, offset + c);
    }
    if (Math.abs(area - expectedArea) > Math.max(joinDistance ** 2, expectedArea * 1e-6)) return;
    for (const { x, y } of points) {
      point.copy(origin).addScaledVector(u, x).addScaledVector(v, y).toArray(positions, offset * 3);
      offset++;
    }
  }
  return { positions, indices: Uint32Array.from(indices) };
}
