import {
  modelError,
  type FreePanel,
  type Plane,
  type Segment,
  type Vec2,
  type Vec3,
} from './spec.js';

export const axes: Record<Plane, [number, number, number]> = {
  xy: [0, 1, 2],
  xz: [0, 2, 1],
  yz: [1, 2, 0],
};
export const line = (
  start: Vec2,
  end: Vec2,
): Extract<Segment, { type: 'line' }> => ({ type: 'line', start, end });
export const arc = (start: Vec2, end: Vec2, center: Vec2): Segment => ({
  type: 'arc',
  start,
  end,
  center,
  clockwise: false,
});
export function roundedRect(u: number, v: number, r: number): Segment[] {
  if (!r) return rectangle(u, v);
  if (!(r > 0 && r <= Math.min(u, v) / 2))
    throw modelError(
      'MODEL_INVALID',
      'Радиус скругления выходит из габарита детали.',
    );
  const segments = [
    line([r, 0], [u - r, 0]),
    arc([u - r, 0], [u, r], [u - r, r]),
    line([u, r], [u, v - r]),
    arc([u, v - r], [u - r, v], [u - r, v - r]),
    line([u - r, v], [r, v]),
    arc([r, v], [0, v - r], [r, v - r]),
    line([0, v - r], [0, r]),
    arc([0, r], [r, 0], [r, r]),
  ];
  return segments.filter(
    (s) => s.type === 'circle' || distance(s.start, s.end) > 0.001,
  );
}
export function rectangle(
  u: number,
  v: number,
): Extract<Segment, { type: 'line' }>[] {
  return [
    line([0, 0], [u, 0]),
    line([u, 0], [u, v]),
    line([u, v], [0, v]),
    line([0, v], [0, 0]),
  ];
}
export function outline(panel: FreePanel): Segment[][] {
  const { uSize: u, vSize: v } = panel;
  if (panel.outline === 'custom') {
    if (!panel.contours?.length)
      throw modelError(
        'MODEL_INVALID',
        panel.name + ' — задайте замкнутый контур.',
      );
    return panel.contours;
  }
  if (panel.outline === 'ellipse') {
    const a = u / 2,
      b = v / 2;
    if (Math.abs(a - b) < 0.001)
      return [
        [
          arc([u, b], [a, v], [a, b]),
          arc([a, v], [0, b], [a, b]),
          arc([0, b], [a, 0], [a, b]),
          arc([a, 0], [u, b], [a, b]),
        ],
      ];
    throw modelError(
      'MODEL_INVALID',
      panel.name +
        ' — для диска укажите одинаковые диаметры или задайте точный контур.',
    );
  }
  if (panel.outline === 'rounded') {
    return [roundedRect(u, v, panel.radius)];
  }
  return [rectangle(u, v)];
}
export function distance(a: Vec2, b: Vec2): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}
export function sweep(s: Extract<Segment, { type: 'arc' }>): number {
  const a = Math.atan2(s.start[1] - s.center[1], s.start[0] - s.center[0]);
  const b = Math.atan2(s.end[1] - s.center[1], s.end[0] - s.center[0]);
  let delta = (b - a) % (Math.PI * 2);
  if (s.clockwise && delta >= 0) delta -= Math.PI * 2;
  if (!s.clockwise && delta <= 0) delta += Math.PI * 2;
  return delta;
}
export function segmentLength(s: Segment): number {
  return s.type === 'circle'
    ? Math.PI * 2 * s.radius
    : s.type === 'line'
      ? distance(s.start, s.end)
      : distance(s.start, s.center) * Math.abs(sweep(s));
}
export function endpoint(s: Segment, end: boolean): Vec2 {
  return s.type === 'circle'
    ? [s.center[0] + s.radius, s.center[1]]
    : end
      ? s.end
      : s.start;
}

// Extrema of u*x + v*y on the original curves, regardless of mesh tessellation.
export function projectedRange(path: Segment[], [u, v]: Vec2): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  const direction = Math.atan2(v, u);
  const magnitude = Math.hypot(u, v);
  const projection = ([x, y]: Vec2) => u * x + v * y;
  const include = (value: number) => {
    min = Math.min(min, value);
    max = Math.max(max, value);
  };
  for (const segment of path) {
    if (segment.type === 'circle') {
      const center = projection(segment.center);
      include(center - segment.radius * magnitude);
      include(center + segment.radius * magnitude);
      continue;
    }
    include(projection(segment.start));
    include(projection(segment.end));
    if (segment.type === 'arc') {
      const center = projection(segment.center);
      const excursion = distance(segment.start, segment.center) * magnitude;
      const start = Math.atan2(segment.start[1] - segment.center[1], segment.start[0] - segment.center[0]);
      const change = sweep(segment);
      const full = 2 * Math.PI;
      const inside = (angle: number) => {
        const difference = Math.sign(change) * (angle - start);
        const offset = ((difference % full) + full) % full;
        return offset <= Math.abs(change) + 1e-10 || full - offset <= 1e-10;
      };
      if (inside(direction)) include(center + excursion);
      if (inside(direction + Math.PI)) include(center - excursion);
    }
  }
  return [min, max];
}

export function transformPath(
  path: Segment[], project: (point: Vec2) => Vec2, reflected = false,
): Segment[] {
  return path.flatMap((s): Segment[] => {
    if (s.type === 'circle') {
      const center = project(s.center);
      if (!reflected) return [{ ...s, center }];
      const [x, y] = s.center, r = s.radius;
      const points: Vec2[] = [[x + r, y], [x, y + r], [x - r, y], [x, y - r]];
      return points.map((p, i) => ({
        type: 'arc', start: project(p), end: project(points[(i + 1) % 4]), center, clockwise: true,
      }));
    }
    const start = project(s.start), end = project(s.end);
    return s.type === 'line' ? [line(start, end)] : [{
      ...s, start, end, center: project(s.center), clockwise: s.clockwise !== reflected,
    }];
  });
}
export function area(loop: Segment[]): number {
  return loop.reduce((a, s) => {
    if (s.type === 'circle') return a + Math.PI * s.radius * s.radius;
    const [x, y] = s.start,
      [xx, yy] = s.end;
    if (s.type === 'line') return a + (x * yy - xx * y) / 2;
    const [cx, cy] = s.center;
    return (
      a +
      (cx * (yy - y) -
        cy * (xx - x) +
        distance(s.start, s.center) ** 2 * sweep(s)) /
        2
    );
  }, 0);
}
export function sample(loop: Segment[]): Vec2[] {
  return sampleAtSag(loop,0.1);
}

export function sampleAtSag(loop: Segment[], maxSagMm: number): Vec2[] {
  const pts: Vec2[] = [];
  for (const s of loop) {
    if (s.type === 'circle') {
      const count = Math.max(
        12,
        Math.ceil(
          Math.PI / Math.acos(1 - Math.min(maxSagMm, s.radius / 8) / s.radius),
        ),
      );
      for (let i = 0; i < count; i++) {
        const a = (i * Math.PI * 2) / count;
        pts.push([
          s.center[0] + s.radius * Math.cos(a),
          s.center[1] + s.radius * Math.sin(a),
        ]);
      }
      continue;
    }
    pts.push(s.start);
    if (s.type === 'arc') {
      const r = distance(s.start, s.center),
        angle = sweep(s);
      const steps = Math.min(
        1024,
        Math.max(
          2,
          Math.ceil(
            Math.abs(angle) / (2 * Math.acos(Math.max(-1, 1 - maxSagMm / r))),
          ),
        ),
      );
      const a = Math.atan2(s.start[1] - s.center[1], s.start[0] - s.center[0]);
      for (let j = 1; j < steps; j++)
        pts.push([
          s.center[0] + r * Math.cos(a + (angle * j) / steps),
          s.center[1] + r * Math.sin(a + (angle * j) / steps),
        ]);
    }
  }
  return pts;
}

function invalidOffsetPath(message: string): never {
  throw modelError('MODEL_INVALID', message);
}

export function offsetPath(path: Segment[], offset: number, reject = invalidOffsetPath): Vec2[] {
  const points = sample(path);
  const end = endpoint(path[path.length - 1], true);
  const closed = distance(end, points[0]) < 0.01;
  if (!closed) points.push(end);
  const normal = ([ax, ay]: Vec2, [bx, by]: Vec2): Vec2 => {
    const length = Math.hypot(bx - ax, by - ay);
    if (length < 1e-8) return reject('Траектория фрезеровки содержит нулевой участок.');
    return [(ay - by) / length, (bx - ax) / length];
  };
  return points.map(([x, y], i) => {
    const previous = !closed && i === 0 ? null : normal(points.at(i - 1)!, points[i]);
    const next = !closed && i === points.length - 1 ? null : normal(points[i], points[(i + 1) % points.length]);
    if (!previous || !next) {
      const n = previous ?? next!;
      return [x + offset * n[0], y + offset * n[1]];
    }
    const dot = previous[0] * next[0] + previous[1] * next[1];
    if (dot < -0.98) return reject('Траектория фрезеровки разворачивается на месте.');
    return [
      x + offset * (previous[0] + next[0]) / (1 + dot),
      y + offset * (previous[1] + next[1]) / (1 + dot),
    ];
  });
}
export function inLoop(point: Vec2, loop: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const a = loop[i],
      b = loop[j];
    if (
      a[1] > point[1] !== b[1] > point[1] &&
      point[0] < ((b[0] - a[0]) * (point[1] - a[1])) / (b[1] - a[1]) + a[0]
    )
      inside = !inside;
  }
  return inside;
}
export function flatPoint(
  plane: Plane,
  min: Vec3,
  u: number,
  v: number,
  t: number,
): Vec3 {
  const [a, b, c] = axes[plane],
    p: Vec3 = [...min];
  p[a] += u;
  p[b] += v;
  p[c] += t;
  return p;
}
