import sharp from 'sharp';
import type { CompoundWrittenGroup } from './compound-group-dimensions.js';
import { compoundPhotoQuad, type CompoundPhotoNode, type CompoundPhotoPerception } from './compound-photo-perception.js';
import type { FastImageSize } from './fast-perception.js';
import type { Vec2 } from './spec.js';

type Field = NonNullable<CompoundPhotoNode['facades']>[number];
type Quad = Field['quad'];
type Sample = (x: number, y: number) => number;
type Stroke = { slope: number; at: (x: number) => number; intercept: number; error: number };
const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const blend = (a: Vec2, b: Vec2, t: number): Vec2 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const frame = (node: CompoundPhotoNode) => node.planes.find(plane => plane.face === 'front');
const horizontal = (p: Vec2, q: Vec2, x: number) => p[1] + (q[1] - p[1]) * (x - p[0]) / (q[0] - p[0]);
const width = (quad: Quad) => average([quad[1][0] - quad[0][0], quad[2][0] - quad[3][0]]);
const height = (quad: Quad) => average([quad[3][1] - quad[0][1], quad[2][1] - quad[1][1]]);
const centerY = (quad: Quad) => average(quad.map(point => point[1]));

function line(samples: Vec2[]): Stroke | undefined {
  if (samples.length < 4) return;
  const x = average(samples.map(point => point[0])), y = average(samples.map(point => point[1]));
  const variation = samples.reduce((sum, point) => sum + (point[0] - x) ** 2, 0);
  if (variation < 1) return;
  const slope = samples.reduce((sum, point) => sum + (point[0] - x) * (point[1] - y), 0) / variation;
  const intercept = y - slope * x, at = (x: number) => intercept + slope * x;
  return { slope, intercept, at, error: samples.reduce((sum, [x, y]) => sum + (y - at(x)) ** 2, 0) };
}

function topFrontEdge(node: CompoundPhotoNode, sample: Sample) {
  const observed = frame(node)?.quad;
  if (!observed || !node.facades?.length || node.facades.some(part => part.kind !== 'door' && part.kind !== 'fixed')) return;
  const [a, b] = observed, length = width(observed), reach = height(observed) * .46;
  const columns = Array.from({ length: 20 }, (_, i) => a[0] + (b[0] - a[0]) * (.08 + .84 * i / 19)).map(x => {
    const hint = horizontal(a, b, x), peaks: { point: Vec2; score: number }[] = [];
    for (let y = Math.ceil(hint - reach); y <= hint + reach * .65; y += 2) {
      const upper = average([4, 6, 9].map(d => sample(x, y - d)));
      const front = average([3, 5, 7].map(d => sample(x, y + d)));
      if (front - upper >= 5 && upper < 248 && front >= 170)
        peaks.push({ point: [x, y], score: (front - upper) / (1 + Math.abs(y - hint) / Math.max(50, reach) * .18) });
    }
    return peaks.sort((a, b) => b.score - a.score).slice(0, 6);
  });
  let best: { score: number; points: Vec2[] } | undefined;
  for (const [i, start] of columns.entries()) for (const stop of columns.slice(i + 9)) {
    for (const a of start) for (const b of stop) {
      if (Math.abs((b.point[1] - a.point[1]) / (b.point[0] - a.point[0])) > .38) continue;
      const included = columns.flatMap(points => {
        const found = points.find(point => Math.abs(point.point[1] - horizontal(a.point, b.point, point.point[0])) <= 3);
        return found ? [found] : [];
      });
      if (included.length < columns.length * .60 || included.at(-1)!.point[0] - included[0].point[0] < length * .58) continue;
      const score = included.reduce((sum, item) => sum + Math.min(16, item.score), 0);
      if (!best || score > best.score) best = { score, points: included.map(item => item.point) };
    }
  }
  return best && line(best.points);
}

function photographedCorner(node: CompoundPhotoNode, sample: Sample, size: FastImageSize) {
  const front = frame(node)?.quad, side = node.planes.find(plane => plane.face === 'right' && !plane.hidden?.length)?.quad;
  if (!front || !side) return;
  const [, , near, inward] = front, depth = height(front), span = width(front);
  const begin = Math.max(0, near[0] - span * .46), end = Math.min(size.width - 1, Math.max(near[0], ...side.map(p => p[0])) + span * .03);
  const measured: Vec2[] = [];
  for (let x = begin; x <= end; x += Math.max(3, span / 260)) {
    const expected = horizontal(inward, near, x);
    const high = Math.min(size.height - 12, Math.round(expected + depth * .34));
    for (let y = high; y >= expected - depth * .52; y -= 2) {
      const lower = average([5, 8, 10].map(d => sample(x, y + d)));
      const surface = average([4, 8, 12].map(d => sample(x, y - d)));
      if (lower >= 249 && lower - surface >= 7 && surface > 110) {
        measured.push([x, y]);
        break;
      }
    }
  }
  let best: { point: Vec2; score: number } | undefined;
  for (let i = Math.ceil(measured.length * .25); i < measured.length * .91; i++) {
    const a = line(measured.slice(0, i)), b = line(measured.slice(i));
    if (!a || !b || b.slope >= a.slope - .2 || b.slope > -.12 || measured.at(-1)![0] - measured[i][0] < 24) continue;
    const x = (b.intercept - a.intercept) / (a.slope - b.slope), y = a.at(x);
    const error = Math.sqrt((a.error + b.error) / measured.length);
    if (!Number.isFinite(x) || Math.abs(x - measured[i][0]) > span * .05 || error > depth * .026) continue;
    if (!best || error < best.score) best = { point: [x, y], score: error };
  }
  return best?.point;
}

function confirmsContinuousAperture(upper: Field, lower: Field, sample: Sample) {
  if (centerY(lower.quad) <= centerY(upper.quad)) return false;
  const together = height(upper.quad) + height(lower.quad);
  const left = blend(upper.quad[3], lower.quad[0], .5), right = blend(upper.quad[2], lower.quad[1], .5);
  if (Math.abs(width(upper.quad) - width(lower.quad)) > width(upper.quad) * .12 ||
      Math.hypot(...upper.quad[3].map((v, i) => v - lower.quad[0][i])) > together * .075 ||
      Math.hypot(...upper.quad[2].map((v, i) => v - lower.quad[1][i])) > together * .075) return false;
  const strip = Array.from({ length: 18 }, (_, i) => blend(left, right, .17 + .66 * i / 17));
  const reach = Math.max(6, Math.round(together * .055));
  for (let delta = -reach; delta <= reach; delta += 2) {
    const contrast = strip.map(([x, y]) => sample(x, y + delta + 4) - sample(x, y + delta - 4));
    const center = median(contrast), sign = Math.sign(center);
    if (Math.abs(center) >= 6 && contrast.filter(value => sign * value >= 4).length >= strip.length * .72) return false;
  }
  const continuity = strip.map(([x, y]) => {
    const shades = [-reach, -reach / 2, 0, reach / 2, reach].map(offset => sample(x, y + offset));
    return Math.max(...shades) - Math.min(...shades);
  });
  return continuity.filter(value => value <= 15).length >= strip.length * .80;
}

function mergeOpenCells(node: CompoundPhotoNode, sample: Sample) {
  const fields = node.facades;
  if (fields?.length !== 2 || fields.some(part => part.kind !== 'open')) return;
  const [upper, lower] = [...fields].sort((a, b) => centerY(a.quad) - centerY(b.quad));
  if (!confirmsContinuousAperture(upper, lower, sample)) return;
  const joint = blend(upper.quad[3], lower.quad[0], .5);
  node.facades = [{ ...upper, quad: [upper.quad[0], upper.quad[1], lower.quad[2], lower.quad[3]] }];
  node.shelves = node.shelves?.flatMap(shelf => {
    if (shelf.faceId !== upper.id && shelf.faceId !== lower.id) return [shelf];
    const expected = horizontal(joint, blend(upper.quad[2], lower.quad[1], .5), shelf.edge[0][0]);
    return Math.abs(shelf.edge[0][1] - expected) <= height(node.facades![0].quad) * .08 ? [] : [{ ...shelf, faceId: upper.id }];
  });
}

function sharedOpenOverDrawers(node: CompoundPhotoNode) {
  const openings = node.facades?.filter(face => face.kind === 'open') ?? [];
  const drawers = node.facades?.filter(face => face.kind === 'drawer') ?? [];
  if (openings.length !== 1 || drawers.length !== 2) return;
  const [opening] = openings;
  const [left, right] = drawers.sort((a, b) => a.quad[0][0] - b.quad[0][0]);
  const seam = average([left.quad[1][0], left.quad[2][0], right.quad[0][0], right.quad[3][0]]);
  const [a, b] = opening.quad;
  if (seam <= a[0] + (b[0] - a[0]) * .18 || seam >= b[0] - (b[0] - a[0]) * .18 ||
      Math.abs(centerY(left.quad) - centerY(right.quad)) > Math.min(height(left.quad), height(right.quad)) * .4) return;
  return { opening, left, right, seam };
}

function apertureDivider(opening: Quad, expected: number, sample: Sample) {
  const span = width(opening), apertureHeight = height(opening);
  if (span < 80 || apertureHeight < 24) return;
  const radius = Math.max(8, span * .035), increment = Math.max(1, span / 700);
  let best: { x: number; top: number; bottom: number; score: number } | undefined;
  for (let x = expected - radius; x <= expected + radius; x += increment) {
    const roof = horizontal(opening[0], opening[1], x), sill = horizontal(opening[3], opening[2], x);
    if (sill - roof < 24) continue;
    const lo = Math.round(roof - .40 * apertureHeight), hi = Math.round(sill + .12 * apertureHeight);
    const stripe: { y: number; value: number }[] = [];
    function accept() {
      if (stripe.length < Math.max(8, apertureHeight * .13)) return;
      const score = stripe.reduce((total, hit) => total + Math.min(34, hit.value), 0) / (1 + Math.abs(x - expected) / radius * .22);
      if (!best || score > best.score) best = { x, top: stripe[0].y, bottom: stripe.at(-1)!.y, score };
    }
    for (let y = lo; y <= hi; y += 2) {
      const value = average([-2, 0, 2].map(dx => sample(x + dx, y)));
      const left = average([.8, 1, 1.24].map(k => sample(x - radius * k, y)));
      const right = average([.8, 1, 1.24].map(k => sample(x + radius * k, y)));
      const contrast = value - Math.max(left, right);
      if (contrast >= 8) stripe.push({ y, value: contrast });
      else { accept(); stripe.length = 0; }
    }
    accept();
  }
  return best;
}

function separateLowerOpenings(members: CompoundPhotoNode[], sample: Sample, size: FastImageSize) {
  const sorted = [...members].sort((a, b) => (frame(a)?.quad[0][0] ?? 0) - (frame(b)?.quad[0][0] ?? 0));
  const target = sorted.find(node => sharedOpenOverDrawers(node));
  if (!target) return;
  const source = sharedOpenOverDrawers(target)!;
  const divide = apertureDivider(source.opening.quad, source.seam, sample);
  if (!divide) return;
  const leftmost = sorted[0], roof = topFrontEdge(leftmost, sample);
  const last = sorted.at(-1)!, knee = photographedCorner(last, sample, size);
  if (roof) for (const node of sorted) {
    const plane = frame(node);
    if (!plane) continue;
    const [a, b, c, d] = plane.quad;
    const far = node === last && knee ? knee[0] : b[0];
    const corrected: Quad = [[a[0], roof.at(a[0])], [far, roof.at(far)], node === last && knee ? knee : c, d];
    if (compoundPhotoQuad(corrected) && height(corrected) > height(plane.quad) * .60) plane.quad = corrected;
  }
  const front = frame(target)?.quad;
  if (!front) return;
  const [tl, tr, br, bl] = front, x0 = average([tl[0], bl[0]]), x2 = average([tr[0], br[0]]), x1 = divide.x;
  if (x1 - x0 < (x2 - x0) * .20 || x2 - x1 < (x2 - x0) * .20) return;
  const top = (x: number) => horizontal(tl, tr, x), base = (x: number) => horizontal(bl, br, x);
  const localHeight = base(x1) - top(x1);
  const detectedUpper = Math.max(top(x1) + localHeight * .025, divide.top - localHeight * .025);
  const detectedLower = Math.min(base(x1) - localHeight * .20, divide.bottom + localHeight * .05);
  if (detectedLower - detectedUpper < localHeight * .12) return;
  const up = (x: number) => top(x) + detectedUpper - top(x1), low = (x: number) => top(x) + detectedLower - top(x1);
  const strip = (a: number, b: number, lo: (x: number) => number, hi: (x: number) => number): Quad => [[a, lo(a)], [b, lo(b)], [b, hi(b)], [a, hi(a)]];
  const original = source.opening, second = original.id.slice(0, 25) + '-right';
  if (target.facades?.some(face => face.id === second)) return;
  target.facades = target.facades?.flatMap(face => face.id === original.id ?
    [{ ...face, quad: strip(x0, x1, up, low) }, { ...face, id: second, quad: strip(x1, x2, up, low) }] :
    [{ ...face, ...(face.id === source.left.id && { quad: strip(x0, x1, low, base) }),
      ...(face.id === source.right.id && { quad: strip(x1, x2, low, base) }) }]);
  target.shelves = target.shelves?.filter(shelf => shelf.faceId !== original.id);
}

/** Reconcile compound cabinet disclosures against local visible seams in their own image regions. */
export async function readCompoundGroupPixels(observation: CompoundPhotoPerception, groups: CompoundWrittenGroup[], bytes: Buffer, size: FastImageSize) {
  const copy = structuredClone(observation), nodes = new Map(copy.assembly.nodes.map(node => [node.id, node]));
  const { data, info } = await sharp(bytes, { limitInputPixels: 40_000_000 }).rotate().resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: 'white' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const sample: Sample = (x, y) => {
    const a = Math.round(x * info.width / size.width), b = Math.round(y * info.height / size.height);
    return a >= 0 && a < info.width && b >= 0 && b < info.height ? data[b * info.width + a] : NaN;
  };
  for (const group of groups) {
    const members = group.nodeIds.map(id => nodes.get(id)!).filter(Boolean);
    if (group.kind === 'row') separateLowerOpenings(members, sample, size);
    else for (const node of members) mergeOpenCells(node, sample);
  }
  return copy;
}
