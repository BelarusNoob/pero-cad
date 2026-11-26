import { Quaternion, Vector3 } from 'three';
import { distance, inLoop, rectangle, sample, segmentLength, sweep } from './contours.js';
import { badGlb, type WorldTriangle } from './glb-artifact.js';
import type { Milling, ScenePanel, Segment, Vec2, Vec3 } from './spec.js';

type Interval = [number, number];
const cycle = 2 * Math.PI;
const wrap = (angle: number) => ((angle % cycle) + cycle) % cycle;

function developed(panel: ScenePanel) {
  const [u, v, n] = panel.plane === 'xy' ? [0, 1, 2] : panel.plane === 'xz' ? [0, 2, 1] : [1, 2, 0];
  const { bend, frame } = panel;
  const size = panel.max.map((coordinate, axis) => coordinate - panel.min[axis]);
  let local: (p: Vec3) => Vec3;
  if (bend) {
    const start = bend.startDegrees * Math.PI / 180;
    local = ([x, y, z]) => {
      const dx = x - bend.center[0], dz = z - bend.center[1];
      let angle = wrap(Math.atan2(dz, dx) - start);
      if (angle > cycle - 1e-5) angle -= cycle;
      return [bend.outerRadius * angle, y - panel.min[1], bend.outerRadius - Math.hypot(dx, dz)];
    };
  } else if (frame) {
    const inverse = new Quaternion(...frame.rotation).invert(), origin = new Vector3(...frame.origin);
    const point = new Vector3();
    local = p => point.fromArray(p).sub(origin).applyQuaternion(inverse).toArray();
  } else {
    local = p => [p[u] - panel.min[u], p[v] - panel.min[v], p[n] - panel.min[n]];
  }
  const width = bend ? bend.outerRadius * bend.arcDegrees * Math.PI / 180 : frame?.width ?? size[u];
  const height = bend ? size[1] : frame?.height ?? size[v];
  const thickness = bend?.thickness ?? frame?.thickness ?? size[n];
  return { local, thickness, loops: (panel.contours ?? [rectangle(width, height)]).map(sample), tolerance: bend ? .32 : .12 };
}

function pathPoint(segment: Segment, t: number, offset: number): Vec2 {
  if (segment.type === 'line') {
    const [x, y] = segment.start, dx = segment.end[0] - x, dy = segment.end[1] - y, length = Math.hypot(dx, dy);
    return [x + dx * t - dy * offset / length, y + dy * t + dx * offset / length];
  }
  const direction = segment.type === 'arc' && segment.clockwise ? -1 : 1;
  const start = segment.type === 'circle' ? 0 :
    Math.atan2(segment.start[1] - segment.center[1], segment.start[0] - segment.center[0]);
  const angle = start + direction * (segment.type === 'circle' ? cycle : Math.abs(sweep(segment))) * t;
  const radius = (segment.type === 'circle' ? segment.radius : distance(segment.start, segment.center)) - direction * offset;
  return [segment.center[0] + Math.cos(angle) * radius, segment.center[1] + Math.sin(angle) * radius];
}

function offsetAt(segment: Segment, [x, y]: Vec2): number | undefined {
  if (segment.type === 'line') {
    const dx = segment.end[0] - segment.start[0], dy = segment.end[1] - segment.start[1], length = Math.hypot(dx, dy);
    const a = x - segment.start[0], b = y - segment.start[1];
    const along = (dx * a + dy * b) / length;
    if (along > 0 && along < length) return (dx * b - dy * a) / length;
    return;
  }
  const [cx, cy] = segment.center;
  const radius = Math.hypot(x - cx, y - cy);
  if (segment.type === 'circle') return segment.radius - radius;
  const start = Math.atan2(segment.start[1] - cy, segment.start[0] - cx);
  const direction = segment.clockwise ? -1 : 1;
  const at = wrap((Math.atan2(y - cy, x - cx) - start) * direction);
  if (at < Math.abs(sweep(segment))) return (distance(segment.start, segment.center) - radius) * direction;
}

function profileDepths(cut: Milling, offset: number, thickness: number): Interval[] | undefined {
  const hits: number[] = [];
  for (let i = 0; i < cut.profile.length; i++) {
    const [x, y] = cut.profile[i], [nextX, nextY] = cut.profile[(i + 1) % cut.profile.length];
    // Vertices and nearly vertical tool walls are unsuitable for a test ray.
    if (Math.abs(offset - x) < .02) return;
    if ((x > offset) !== (nextX > offset)) {
      const depth = y + (nextY - y) * (offset - x) / (nextX - x);
      hits.push(Math.max(0, Math.min(thickness, cut.face === 'min' ? depth : thickness - depth)));
    }
  }
  hits.sort((a, b) => a - b);
  return hits.flatMap((value, i): Interval[] => i % 2 === 0 ? [[value, hits[i + 1]]] : []);
}

function getProbeDepths(panel: ScenePanel, uv: Vec2, thickness: number) {
  const removal: Interval[] = [];
  for (const operation of panel.milling ?? []) {
    const limit = Math.max(...operation.profile.map(([offset]) => Math.abs(offset)));
    for (const segment of operation.path) {
      // A toolpath joint follows its offset miter rather than a raw straight/arc projection.
      if (segment.type !== 'circle' && [segment.start, segment.end].some(p => distance(p, uv) < 1.5 * limit + .5))
        return;
      const offset = offsetAt(segment, uv);
      if (offset === undefined || Math.abs(offset) > limit) continue;
      const intervals = profileDepths(operation, offset, thickness);
      if (!intervals) return;
      removal.push(...intervals);
    }
  }
  for (const hole of panel.holes) {
    const fromCenter = distance(hole.center, uv), radius = hole.diameter / 2;
    if (Math.abs(fromCenter - radius) < .08) return;
    if (fromCenter < radius) removal.push(hole.face === 'min' ? [0, hole.depth] : [thickness - hole.depth, thickness]);
  }
  removal.sort((a, b) => a[0] - b[0]);
  const surfaces: number[] = [];
  let at = 0;
  for (const [start, end] of removal) {
    if (start > at + .01) surfaces.push(at, start);
    at = Math.max(at, end);
  }
  if (at < thickness - .01) surfaces.push(at, thickness);
  return surfaces;
}

function triangleDepth([a, b, c]: WorldTriangle, [u, v]: Vec2) {
  const dx = b[0] - a[0], dy = b[1] - a[1], ex = c[0] - a[0], ey = c[1] - a[1];
  const det = dx * ey - dy * ex;
  if (Math.abs(det) < 1e-8) return;
  const x = u - a[0], y = v - a[1];
  const s = (x * ey - y * ex) / det, t = (dx * y - dy * x) / det;
  if (s >= -1e-7 && t >= -1e-7 && s + t <= 1 + 1e-7)
    return a[2] + s * (b[2] - a[2]) + t * (c[2] - a[2]);
}

export function verifyGlbMachining(panel: ScenePanel, mesh: Iterable<WorldTriangle>) {
  const { local, thickness, loops, tolerance } = developed(panel);
  const triangles = Array.from(mesh, triangle => triangle.map(local) as WorldTriangle);
  const probes = new Map<string, { uv: Vec2; depths: number[] }>();
  function schedule(uv: Vec2) {
    if (!inLoop(uv, loops[0]) || loops.slice(1).some(loop => inLoop(uv, loop))) return;
    const depths = getProbeDepths(panel, uv, thickness);
    if (depths) probes.set(uv.map(value => value.toFixed(4)).join('/'), { uv, depths });
  }
  for (const cut of panel.milling ?? []) {
    const offsets = [...new Set(cut.profile.map(([offset]) => offset))].sort((a, b) => a - b);
    const interior = offsets.slice(1).map((offset, i) => (offset + offsets[i]) / 2);
    const longest = [...cut.path].sort((a, b) => segmentLength(b) - segmentLength(a)).slice(0, 4);
    for (const segment of longest) for (const along of [.29, .61]) {
      for (const offset of interior) schedule(pathPoint(segment, along, offset));
      schedule(pathPoint(segment, along, offsets[0] - .65));
      schedule(pathPoint(segment, along, offsets.at(-1)! + .65));
    }
  }
  for (const hole of panel.holes) schedule(hole.center);
  for (const { uv, depths } of probes.values()) {
    const hits: number[] = [];
    for (const triangle of triangles) {
      const hit = triangleDepth(triangle, uv);
      if (hit !== undefined && !hits.some(prior => Math.abs(prior - hit) <= .025)) hits.push(hit);
    }
    hits.sort((a, b) => a - b);
    if (hits.length !== depths.length || depths.some((depth, i) => Math.abs(depth - hits[i]) > tolerance))
      badGlb('Сечение обработки детали «' + panel.id + '» не совпадает при ' + uv.map(value => value.toFixed(2)).join(' / ') + ' мм.');
  }
}
