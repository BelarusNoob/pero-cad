import type { Vec2 } from './spec.js';

/** Сечение инструмента внутри заготовки, без выхода за пласть и лишних вершин. */
export function clipToolSection(points: Vec2[], thickness: number, near: (a: Vec2, b: Vec2) => boolean): Vec2[] {
  let loop = points;
  for (const [bound, direction] of [[0, 1], [thickness, -1]]) {
    const prior = loop;
    loop = prior.flatMap((a, i): Vec2[] => {
      const b = prior[(i + 1) % prior.length];
      const inside = (p: Vec2) => direction * (p[1] - bound) >= 0;
      const keep = inside(a);
      if (keep === inside(b)) return keep ? [a] : [];
      const crossing: Vec2 = [a[0] + (b[0] - a[0]) * (bound - a[1]) / (b[1] - a[1]), bound];
      return keep ? [a, crossing] : [crossing];
    });
  }
  const distinct = loop.filter((point, i) => !near(point, loop[(i + loop.length - 1) % loop.length]));
  return distinct.filter((b, i) => {
    const a = distinct[(i + distinct.length - 1) % distinct.length], c = distinct[(i + 1) % distinct.length];
    return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) >
      1e-8 * Math.max(1, Math.hypot(c[0] - a[0], c[1] - a[1]));
  });
}
