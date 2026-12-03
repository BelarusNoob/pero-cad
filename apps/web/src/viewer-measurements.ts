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
  contains?: (world: Vector3) => boolean): ViewerMeasurementPoint {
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
    const dx = b.pixel[0] - a.pixel[0], dy = b.pixel[1] - a.pixel[1];
    const length = dx * dx + dy * dy;
    if (length < 1e-8) continue;
    const t = Math.max(0, Math.min(1, ((cursor[0] - a.pixel[0]) * dx + (cursor[1] - a.pixel[1]) * dy) / length));
    const distance = distanceSquared(cursor, [a.pixel[0] + dx * t, a.pixel[1] + dy * t]);
    if (distance < limit) {
      const world = a.world.clone().lerp(b.world, t);
      if (!contains || contains(world)) { best = world; limit = distance; }
    }
  }
  return best ? make(best, 'edge') : make(hit.point, 'surface');
}
