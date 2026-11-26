import { Vector3 } from 'three';
import type { WorldTriangle } from './glb-artifact.js';
import type { Vec2, Vec3 } from './spec.js';
import type { CameraMatrix } from './verify-photo-projection.js';

type Point = { xy: Vec2; depth: number };
type Face = { vertices: [Point, Point, Point]; bounds: [number, number, number, number] };
type Edge = { a: Point; b: Point; normal: Vector3; sharp: boolean };
const keyOf = (part: Vec3) => part.map(value => Math.round(value * 50)).join('/');

/** A crease joins two actual noncoplanar triangles. Reject candidates hidden by a nearer surface. */
export function photoCreaselines(camera: CameraMatrix, targets: ReadonlySet<string>) {
  const perspective = camera[2].slice(0, 3).some(value => Math.abs(value) > 1e-12);
  const axis = new Vector3(...camera[0].slice(0, 3) as Vec3)
    .cross(new Vector3(...camera[1].slice(0, 3) as Vec3)).normalize().negate();
  const faces: Face[] = [], edges = new Map<string, Map<string, Edge>>();
  const project = (point: Vec3): Point | undefined => {
    const [x, y, z] = point;
    const [u, v, w] = camera.map(row => row[0] * x + row[1] * y + row[2] * z + row[3]);
    if (w <= 1e-7) return;
    return { xy: [u / w, v / w], depth: perspective ? w : axis.x * x + axis.y * y + axis.z * z };
  };
  function add(triangle: WorldTriangle, role?: string) {
    const projected = triangle.map(project);
    if (!projected.every(point => point !== undefined)) return;
    const vertices = projected as Face['vertices'];
    const x = vertices.map(p => p.xy[0]), y = vertices.map(p => p.xy[1]);
    faces.push({ vertices, bounds: [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)] });
    if (!role || !targets.has(role)) return;
    const records = edges.get(role) ?? new Map<string, Edge>();
    edges.set(role, records);
    const a = new Vector3(...triangle[0]);
    const normal = new Vector3(...triangle[1]).sub(a).cross(new Vector3(...triangle[2]).sub(a)).normalize();
    if (normal.lengthSq() < .5) return;
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3, key = [keyOf(triangle[i]), keyOf(triangle[j])].sort().join('|');
      const prior = records.get(key);
      if (prior) {
        if (normal.dot(prior.normal) < .97) prior.sharp = true;
      } else records.set(key, { a: vertices[i], b: vertices[j], normal, sharp: false });
    }
  }
  const depth = (points: Point[], weights: number[]) => {
    const value = points.reduce((sum, p, i) => sum + weights[i] * (perspective ? 1 / p.depth : p.depth), 0);
    return perspective ? 1 / value : value;
  };
  function faceDepth(face: Face, [x, y]: Vec2): number | undefined {
    const [minX, minY, maxX, maxY] = face.bounds;
    if (x < minX - 1e-5 || x > maxX + 1e-5 || y < minY - 1e-5 || y > maxY + 1e-5) return;
    const [a, b, c] = face.vertices.map(point => point.xy);
    const dx = b[0] - a[0], dy = b[1] - a[1], ex = c[0] - a[0], ey = c[1] - a[1];
    const cross = dx * ey - dy * ex;
    if (Math.abs(cross) < 1e-8) return;
    const s = ((x - a[0]) * ey - (y - a[1]) * ex) / cross;
    const t = (dx * (y - a[1]) - dy * (x - a[0])) / cross;
    if (s >= -1e-6 && t >= -1e-6 && s + t <= 1 + 1e-6) return depth(face.vertices, [1 - s - t, s, t]);
  }
  function nearest(role: string, [x, y]: Vec2) {
    const candidates = [...edges.get(role)?.values() ?? []].flatMap(edge => {
      if (!edge.sharp) return [];
      const [a, b] = [edge.a.xy, edge.b.xy];
      const dx = b[0] - a[0], dy = b[1] - a[1], length = dx * dx + dy * dy;
      if (length < 1e-8) return [];
      const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length));
      const xy: Vec2 = [a[0] + t * dx, a[1] + t * dy];
      return [{ xy, d: depth([edge.a, edge.b], [1 - t, t]), distance: Math.hypot(x - xy[0], y - xy[1]) }];
    }).sort((a, b) => a.distance - b.distance);
    for (const candidate of candidates) {
      const epsilon = perspective ? candidate.d * 1e-5 : .025;
      if (!faces.some(face => (faceDepth(face, candidate.xy) ?? Infinity) < candidate.d - epsilon))
        return candidate;
    }
  }
  return { add, nearest };
}
