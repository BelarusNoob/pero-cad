import { Vector3 } from 'three';
import type { BufferGeometry, Intersection, LineSegments, Mesh, Object3D } from 'three';
import type { Vec3 } from './types';

export interface ViewerMeasurementPoint {
  partId: string;
  point: Vec3;
  snap: 'vertex' | 'edge' | 'surface';
}

export interface ViewerMeasurementOptions {
  enabled: boolean;
  showAuthored: boolean;
  points: readonly ViewerMeasurementPoint[];
  onPick?: (point: ViewerMeasurementPoint) => void;
}

export function measurementDistance(first: ViewerMeasurementPoint, second: ViewerMeasurementPoint) {
  return Math.hypot(first.point[0] - second.point[0], first.point[1] - second.point[1], first.point[2] - second.point[2]);
}

type ScreenPoint = readonly [number, number];
type ProjectedPoint = { world: Vector3; pixel: ScreenPoint };
type PerspectiveRange = { near: number; far: number; depth: (point: Vector3) => number };
const indexedEdges = new WeakMap<BufferGeometry, ReadonlySet<string>>();

function vertexKey(x: number, y: number, z: number) {
  // Та же точность сваривания совпавших вершин, что у EdgesGeometry.
  return `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
}

function edgeKey(a: string, b: string) {
  return a < b ? `${a}/${b}` : `${b}/${a}`;
}

function edgeIndex(outline: BufferGeometry) {
  const cached = indexedEdges.get(outline);
  if (cached) return cached;
  const position = outline.getAttribute('position');
  const key = (i: number) => vertexKey(position.getX(i), position.getY(i), position.getZ(i));
  const edges = new Set<string>();
  for (let i = 0; i + 1 < position.count; i += 2) edges.add(edgeKey(key(i), key(i + 1)));
  indexedEdges.set(outline, edges);
  return edges;
}

const distanceSquared = (a: ScreenPoint, b: ScreenPoint) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;

function nearestProjectedEdge(a: ProjectedPoint, b: ProjectedPoint, cursor: ScreenPoint, project: (point: Vector3) => ScreenPoint,
  limit: number, perspective?: PerspectiveRange) {
  let start = a, end = b;
  let startDepth = 1, endDepth = 1;
  if (perspective) {
    const aDepth = perspective.depth(a.world), bDepth = perspective.depth(b.world);
    const { near, far } = perspective;
    if (!Number.isFinite(aDepth) || !Number.isFinite(bDepth) ||
        Math.max(aDepth, bDepth) < near || Math.min(aDepth, bDepth) > far) return;
    startDepth = Math.max(near, Math.min(far, aDepth));
    endDepth = Math.max(near, Math.min(far, bDepth));
    if (startDepth !== aDepth) {
      const world = a.world.clone().lerp(b.world, (startDepth - aDepth) / (bDepth - aDepth));
      start = { world, pixel: project(world) };
    }
    if (endDepth !== bDepth) {
      const world = a.world.clone().lerp(b.world, (endDepth - aDepth) / (bDepth - aDepth));
      end = { world, pixel: project(world) };
    }
  }
  const dx = end.pixel[0] - start.pixel[0], dy = end.pixel[1] - start.pixel[1];
  const length = dx * dx + dy * dy;
  if (!Number.isFinite(length) || (!perspective && length < 1e-8)) return;
  const t = length < 1e-8 ? Number(endDepth < startDepth) :
    Math.max(0, Math.min(1, ((cursor[0] - start.pixel[0]) * dx + (cursor[1] - start.pixel[1]) * dy) / length));
  const distance = distanceSquared(cursor, [start.pixel[0] + dx * t, start.pixel[1] + dy * t]);
  if (!(distance <= limit)) return;
  // Переводим экранную долю в мировую через глубины обоих концов ребра.
  const fraction = perspective ? t * startDepth / ((1 - t) * endDepth + t * startDepth) : t;
  return { world: start.world.clone().lerp(end.world, fraction), distance };
}

export function perspectiveLinePoint(line: LineSegments, index: number, cursor: ScreenPoint, tolerance: number,
  project: (point: Vector3) => ScreenPoint, perspective: PerspectiveRange): Vector3 | undefined {
  const { geometry, matrixWorld } = line;
  const position = geometry.getAttribute('position');
  const first = geometry.index?.getX(index) ?? index;
  const last = geometry.index?.getX(index + 1) ?? index + 1;
  if (first < 0 || last < 0 || first >= position.count || last >= position.count) return;
  const a = new Vector3().fromBufferAttribute(position, first).applyMatrix4(matrixWorld);
  const b = new Vector3().fromBufferAttribute(position, last).applyMatrix4(matrixWorld);
  return nearestProjectedEdge({ world: a, pixel: project(a) }, { world: b, pixel: project(b) }, cursor,
    project, tolerance ** 2, perspective)?.world;
}

export function snapLineMeasurement(partId: string, hit: Intersection, line: LineSegments, cursor: ScreenPoint,
  tolerance: number, project: (point: Vector3) => ScreenPoint, frame: Object3D,
  contains?: (world: Vector3) => boolean): ViewerMeasurementPoint {
  const { geometry, matrixWorld } = line;
  const position = geometry.getAttribute('position');
  let point = hit.point;
  let snap: ViewerMeasurementPoint['snap'] = 'edge';
  let limit = tolerance ** 2;
  if (hit.index !== undefined) for (const offset of [hit.index, hit.index + 1]) {
    const vertex = geometry.index?.getX(offset) ?? offset;
    if (vertex >= position.count) continue;
    const world = new Vector3().fromBufferAttribute(position, vertex).applyMatrix4(matrixWorld);
    if (contains && !contains(world)) continue;
    const distance = distanceSquared(cursor, project(world));
    if (distance < limit) { point = world; snap = 'vertex'; limit = distance; }
  }
  return { partId, point: frame.worldToLocal(point.clone()).multiplyScalar(1000).toArray(), snap };
}

export function snapMeasurement(partId: string, hit: Intersection<Mesh>, cursor: ScreenPoint, tolerance: number,
  project: (point: Vector3) => ScreenPoint, frame: Object3D, outline: () => BufferGeometry | undefined,
  contains?: (world: Vector3) => boolean, perspective?: PerspectiveRange): ViewerMeasurementPoint {
  const make = (world: Vector3, snap: ViewerMeasurementPoint['snap']): ViewerMeasurementPoint => ({
    partId, point: frame.worldToLocal(world.clone()).multiplyScalar(1000).toArray(), snap,
  });
  const { face, object } = hit;
  if (!face) return make(hit.point, 'surface');
  const position = object.geometry.getAttribute('position');
  const corners = [face.a, face.b, face.c].map(index => {
    const world = object.getVertexPosition(index, new Vector3()).applyMatrix4(object.matrixWorld);
    const key = vertexKey(position.getX(index), position.getY(index), position.getZ(index));
    return { world, key, pixel: project(world) };
  });
  let best: Vector3 | undefined;
  let limit = tolerance ** 2;
  for (const { world, pixel } of corners) {
    if (contains && !contains(world)) continue;
    const distance = distanceSquared(cursor, pixel);
    if (distance < limit) { best = world; limit = distance; }
  }
  if (best) return make(best, 'vertex');

  const geometry = outline();
  if (!geometry) return make(hit.point, 'surface');
  const edges = edgeIndex(geometry);
  for (let i = 0; i < corners.length; i++) {
    const a = corners[i], b = corners[(i + 1) % corners.length];
    if (!edges.has(edgeKey(a.key, b.key))) continue;
    const candidate = nearestProjectedEdge(a, b, cursor, project, limit, perspective);
    if (candidate && candidate.distance < limit && (!contains || contains(candidate.world))) {
      best = candidate.world;
      limit = candidate.distance;
    }
  }
  return best ? make(best, 'edge') : make(hit.point, 'surface');
}
