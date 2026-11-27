import type { Vec2 } from './spec.js';

type Point = readonly [number, number];
type Pair<T> = [T, T];
export type PhotoVanishingEdge = readonly [Point, Point];

type Line = {
  axis: 0 | 1;
  normal: Vec2;
  center: Vec2;
  halfLengthPx: number;
};
type LevelFrame = { along: Pair<number>; horizon: number };

function residual(line: Line, along: number, horizon: number) {
  const dx = along - line.center[0], dy = horizon - line.center[1];
  const distance = Math.hypot(dx, dy);
  const incidence = (line.normal[0] * dx + line.normal[1] * dy) / Math.max(1e-9, distance);
  return { distance, incidence, pixels: incidence * line.halfLengthPx };
}

function makeLines(edges: readonly PhotoVanishingEdge[], seeds: Pair<Vec2>, origin: Vec2, span: number): Line[] {
  const seen = new Set<string>();
  const lines: Line[] = [];
  for (const [a, b] of edges) {
    const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
    if (!Number.isFinite(length) || length < Math.max(12, span * .009)) continue;
    const ends = [a, b].map(point => point.map(value => Math.round(value * 4)).join(',')).sort();
    const key = ends.join('/');
    if (seen.has(key)) continue;
    seen.add(key);
    const line: Line = { axis: 0, normal: [-dy / length, dx / length],
      center: [((a[0] + b[0]) / 2 - origin[0]) / span, ((a[1] + b[1]) / 2 - origin[1]) / span], halfLengthPx: length / 2 };
    const errors = seeds.map(([x, y]) => Math.abs(residual(line, x, y).incidence));
    const axis = errors[0] <= errors[1] ? 0 : 1;
    if (errors[axis] > .06 || errors[1 - axis] - errors[axis] < .01) continue;
    lines.push({ ...line, axis });
  }
  return lines;
}

function counts(lines: readonly Line[]): Pair<number> {
  const x = lines.filter(line => line.axis === 0).length;
  return [x, lines.length - x];
}

/** Eliminate the two independent vanishing abscissae before solving for the shared horizon. */
function leastSquares(lines: readonly Line[], weights: readonly number[]): LevelFrame | undefined {
  const sums = Array.from({ length: 2 }, () => ({ aa: 0, ab: 0, ac: 0, weight: 0 }));
  for (const [i, line] of lines.entries()) {
    const [a, b] = line.normal, c = a * line.center[0] + b * line.center[1], w = weights[i];
    const sum = sums[line.axis];
    sum.aa += w * a * a;
    sum.ab += w * a * b;
    sum.ac += w * a * c;
    sum.weight += w;
  }
  if (sums.some(sum => sum.aa <= sum.weight * 1e-9)) return;
  const projected = sums.map(({ aa, ab, ac }) => ({ b: ab / aa, c: ac / aa }));
  let bb = 0, bc = 0, total = 0;
  for (const [i, line] of lines.entries()) {
    const [a, b] = line.normal, c = a * line.center[0] + b * line.center[1], w = weights[i];
    const reducedB = b - a * projected[line.axis].b, reducedC = c - a * projected[line.axis].c;
    bb += w * reducedB * reducedB;
    bc += w * reducedB * reducedC;
    total += w * b * b;
  }
  if (!(bb > total * 1e-7)) return;
  const horizon = bc / bb;
  const along: Pair<number> = [projected[0].c - projected[0].b * horizon, projected[1].c - projected[1].b * horizon];
  if (![...along, horizon].every(Number.isFinite)) return;
  return { along, horizon };
}

function error(line: Line, frame: LevelFrame) {
  return residual(line, frame.along[line.axis], frame.horizon).pixels;
}

function score(lines: readonly Line[], weights: Pair<number>, frame: LevelFrame, threshold: number) {
  return lines.reduce((sum, line) => sum + Math.min(error(line, frame) ** 2, threshold ** 2) / weights[line.axis], 0);
}

/** Refine a level perspective camera from the two horizontal line families in the source photo. */
export function fitLevelVanishing(seedsPx: readonly [Point, Point], edges: readonly PhotoVanishingEdge[],
  imageSize: { width: number; height: number }) {
  const { width, height } = imageSize, span = Math.max(width, height);
  if (!(width > 0 && height > 0 && Number.isFinite(span))) return;
  const origin: Vec2 = [width / 2, height / 2];
  const normalized = ([u, v]: Point): Vec2 => [(u - origin[0]) / span, (v - origin[1]) / span];
  const seeds: Pair<Vec2> = [normalized(seedsPx[0]), normalized(seedsPx[1])];
  if (!seeds.flat().every(Number.isFinite) || seeds[0][0] * seeds[1][0] >= 0) return;
  const before: LevelFrame = { along: [seeds[0][0], seeds[1][0]], horizon: (seeds[0][1] + seeds[1][1]) / 2 };
  const lines = makeLines(edges, seeds, origin, span), perFamily = counts(lines);
  if (perFamily.some(count => count < 2)) return;
  const threshold = 3 * Math.max(1, span / 1280);
  const nearby = ({ along, horizon }: LevelFrame) => Math.abs(horizon - before.horizon) <= .1 &&
    along.every((value, i) => value * before.along[i] > 0 && Math.abs(value - before.along[i]) <= .55 * Math.max(.4, Math.abs(before.along[i])));
  const closeToSeed = lines.filter(line => Math.abs(error(line, before)) <= threshold * 1.5);
  const active = counts(closeToSeed).every(count => count >= 2) ? closeToSeed : lines;
  const activeCounts = counts(active);

  let fit = before;
  for (let pass = 0; pass < 8; pass++) {
    const weights = active.map(line => {
      const trial = residual(line, fit.along[line.axis], fit.horizon);
      const distance = Math.max(.04, trial.distance);
      const robust = Math.min(1, threshold / Math.max(threshold, Math.abs(trial.pixels)));
      return (line.halfLengthPx / distance) ** 2 * robust / activeCounts[line.axis];
    });
    const next = leastSquares(active, weights);
    if (!next || !nearby(next)) return;
    const change = Math.max(Math.abs(next.horizon - fit.horizon), ...next.along.map((value, i) => Math.abs(value - fit.along[i])));
    fit = next;
    if (change * span < .05) break;
  }

  const agreed = lines.filter(line => Math.abs(error(line, fit)) <= threshold * 1.5), inliers = counts(agreed);
  if (inliers.some((count, axis) => count < 2 || count * 2 < perFamily[axis])) return;
  const weights = agreed.map(line => {
    const distance = Math.max(.04, residual(line, fit.along[line.axis], fit.horizon).distance);
    return (line.halfLengthPx / distance) ** 2 / inliers[line.axis];
  });
  const refined = leastSquares(agreed, weights);
  if (refined && nearby(refined) && agreed.every(line => Math.abs(error(line, refined)) <= threshold * 1.5) &&
      score(agreed, inliers, refined, threshold) <= score(agreed, inliers, fit, threshold)) fit = refined;
  const rms = (frame: LevelFrame) => Math.hypot(...agreed.map(line => error(line, frame))) / Math.sqrt(agreed.length);
  const beforeRmsPx = rms(before), afterRmsPx = rms(fit);
  if (afterRmsPx >= beforeRmsPx || score(lines, perFamily, fit, threshold) >= score(lines, perFamily, before, threshold)) return;
  const fittedY = fit.horizon * span + origin[1];
  const pixel = (axis: 0 | 1): Vec2 => [fit.along[axis] * span + origin[0], fittedY];
  return { x: pixel(0), z: pixel(1), beforeRmsPx, afterRmsPx, inliers };
}
