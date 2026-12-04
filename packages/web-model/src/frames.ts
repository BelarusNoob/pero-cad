import { endpoint, projectedRange, sweep } from './contours.js';
import { modelError, type ExtrusionGeometry, type Frame, type Segment, type Solid, type Vec2, type Vec3 } from './spec.js';

type Quaternion = Frame['rotation'];
export const identity: Quaternion = [0, 0, 0, 1];

export function unitQuaternion(rotation: Quaternion, name: string): Quaternion {
  const length = Math.hypot(...rotation);
  if (!Number.isFinite(length) || length < 1e-8)
    throw modelError('MODEL_INVALID', name + ' — укажите ненулевой quaternion.');
  return rotation.map((n) => n / length) as Quaternion;
}

export function framePoint({ origin, rotation }: Frame, [x, y, z]: Vec3): Vec3 {
  const [a, b, c, w] = rotation;
  const kx = 2 * (b * z - c * y), ky = 2 * (c * x - a * z), kz = 2 * (a * y - b * x);
  return [
    origin[0] + x + w * kx + b * kz - c * ky,
    origin[1] + y + w * ky + c * kx - a * kz,
    origin[2] + z + w * kz + a * ky - b * kx,
  ];
}

export function multiplyRotation(a: Quaternion, b: Quaternion): Quaternion {
  const [x, y, z, w] = a, [u, v, q, r] = b;
  return [
    w * u + x * r + y * q - z * v,
    w * v - x * q + y * r + z * u,
    w * q + x * v - y * u + z * r,
    w * r - x * u - y * v - z * q,
  ];
}

export function extrusionComponents({ contours, componentStarts }: ExtrusionGeometry): Segment[][][] {
  return componentStarts?.map((start, index) => contours.slice(start, componentStarts[index + 1])) ?? [contours];
}

export function geometryBounds(geometry: Solid['geometry'], frame: Frame) {
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const add = (u: number, v: number, t: number) => {
    const point = framePoint(frame, [u, v, t]);
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], point[i]);
      max[i] = Math.max(max[i], point[i]);
    }
  };
  const u = framePoint({ ...frame, origin: [0, 0, 0] }, [1, 0, 0]);
  const v = framePoint({ ...frame, origin: [0, 0, 0] }, [0, 1, 0]);
  if (geometry.kind === 'turned') {
    const normal = framePoint({ ...frame, origin: [0, 0, 0] }, [0, 0, 1]);
    for (let axis = 0; axis < 3; axis++) {
      const spread = Math.hypot(u[axis], v[axis]);
      min[axis] = frame.origin[axis] + projectedRange(geometry.profile, [-spread, normal[axis]])[0];
      max[axis] = frame.origin[axis] + projectedRange(geometry.profile, [spread, normal[axis]])[1];
    }
    return { min, max };
  }
  const extrema = u.flatMap((x, i) => {
    const a = Math.atan2(v[i], x);
    return [a, a + Math.PI];
  });
  function rim(center: Vec2, r: number, z: number, range?: [number, number]) {
    for (const angle of extrema) {
      if (range) {
        const full = Math.PI * 2, [start, change] = range;
        const delta = Math.sign(change) * (angle - start);
        if (((delta % full) + full) % full > Math.abs(change) + 1e-9) continue;
      }
      add(center[0] + r * Math.cos(angle), center[1] + r * Math.sin(angle), z);
    }
  }
  if (geometry.kind === 'revolution') {
    rim([0, 0], geometry.bottomRadius, 0);
    rim([0, 0], geometry.topRadius, geometry.height);
  } else {
    for (const start of geometry.componentStarts ?? [0]) for (const segment of geometry.contours[start])
      for (const depth of [0, geometry.height]) {
        if (segment.type === 'circle') {
          rim(segment.center, segment.radius, depth);
          continue;
        }
        add(...endpoint(segment, false), depth);
        add(...endpoint(segment, true), depth);
        if (segment.type === 'arc') {
          const [x, y] = segment.center, [a, b] = segment.start;
          rim(segment.center, Math.hypot(a - x, b - y), depth, [Math.atan2(b - y, a - x), sweep(segment)]);
        }
      }
  }
  return { min, max };
}

export function framedPanelBounds(loops: Segment[][], height: number, frame: Frame) {
  return geometryBounds({ kind: 'extrusion', contours: loops, height }, frame);
}
