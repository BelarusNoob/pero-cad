import sharp from 'sharp';
import { compoundPhotoQuad, type CompoundPhotoBrace, type CompoundPhotoNode, type CompoundPhotoPerception,
  type CompoundPhotoPlane, type CompoundPhotoPoint, type CompoundPhotoRelation } from './compound-photo-perception.js';
import { openCv } from './facade-line-plane.js';
import type { FastImageSize } from './fast-perception.js';

type Point = CompoundPhotoPoint;
type Line = { a: Point; b: Point; quality: number };
type Raster = { data: Buffer; width: number; height: number; scale: Point };
type Sample = { along: number; peaks: { offset: number; strength: number }[] };

function lumaAt(raster: Raster, x: number, y: number) {
  x = Math.round(x);
  y = Math.round(y);
  if (x < 0 || y < 0 || x >= raster.width || y >= raster.height) return;
  const start = (y * raster.width + x) * 3;
  return (raster.data[start] + raster.data[start + 1] * 2 + raster.data[start + 2]) / 4;
}

function interval(a: Point, b: Point) {
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const direction: Point = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
  const across: Point = [-direction[1], direction[0]];
  return { length, direction, across };
}

function brightnessDelta(raster: Raster, a: Point, across: Point) {
  const [x, y] = a;
  const sample = (distance: number) => {
    const atX = Math.round(x + across[0] * distance), atY = Math.round(y + across[1] * distance);
    return atX >= 0 && atY >= 0 && atX < raster.width && atY < raster.height ? (atY * raster.width + atX) * 3 : -1;
  };
  const a0 = sample(-2.25), a1 = sample(-1.25), b0 = sample(1.25), b1 = sample(2.25);
  if (a0 < 0 || a1 < 0 || b0 < 0 || b1 < 0) return 0;
  return [0, 1, 2].reduce((sum, channel) => sum + Math.abs((raster.data[a0 + channel] + raster.data[a1 + channel]) -
    (raster.data[b0 + channel] + raster.data[b1 + channel])), 0) / 6;
}

function samplesAlong(raster: Raster, a: Point, b: Point, radius: number, inward?: number) {
  const { length, direction, across } = interval(a, b);
  const count = Math.min(23, Math.max(7, Math.floor(length / 12)));
  const samples: Sample[] = [];
  for (let i = 0; i < count; i++) {
    const along = length * (.08 + .84 * i / (count - 1));
    const alongX = a[0] + direction[0] * along, alongY = a[1] + direction[1] * along;
    const at = (offset: number) => lumaAt(raster, alongX + across[0] * offset, alongY + across[1] * offset);
    // A floor shadow can form a second, stronger edge outside the cabinet. Pick the transition whose inner samples are still on the furniture.
    const body = inward && at(inward * (radius + 10));
    const observed: Sample['peaks'] = [];
    for (let offset = -radius; offset <= radius; offset++) {
      const delta = brightnessDelta(raster, [alongX + across[0] * offset, alongY + across[1] * offset], across);
      const inside = inward && at(offset + inward * 4);
      const outside = inward && at(offset - inward * 4);
      const shade = body === undefined || inside === undefined || outside === undefined ? 1 :
        Math.abs(inside - body) > Math.max(14, Math.abs(outside - body) * .42) ? .25 : 1;
      observed.push({ offset, strength: delta * shade });
    }
    const peaks = observed.flatMap((p, i) => {
      const left = observed[i - 1]?.strength ?? 0, right = observed[i + 1]?.strength ?? 0;
      if (p.strength < 5 || p.strength < left || p.strength <= right) return [];
      const subpixel = .5 * (left - right) / (left + right - 2 * p.strength);
      return [{ ...p, offset: p.offset + subpixel }];
    });
    peaks.sort((a, b) => peakWeight(b, radius) - peakWeight(a, radius));
    samples.push({ along, peaks: peaks.slice(0, 6) });
  }
  return samples;
}

function peakWeight(peak: Sample['peaks'][number], radius: number) {
  return (4 + Math.min(60, peak.strength)) / (1 + .32 * Math.abs(peak.offset) / radius);
}

function readLine(raster: Raster, a: Point, b: Point, radius: number, inward?: number) {
  const { length, across } = interval(a, b);
  if (length < 15) return;
  const samples = samplesAlong(raster, a, b, radius, inward);
  const minCoverage = Math.ceil(samples.length * .42);
  let best: { slope: number; intercept: number; score: number; matches: { x: number; y: number; weight: number }[] } | undefined;
  for (let i = 0; i < samples.length - 1; i++) for (let j = i + 1; j < samples.length; j++) {
    const left = samples[i], right = samples[j], run = right.along - left.along;
    if (run < length * .41) continue;
    for (const p of left.peaks) for (const q of right.peaks) {
      const slope = (q.offset - p.offset) / run, intercept = p.offset - slope * left.along;
      if (Math.abs(slope) > .55 || Math.max(Math.abs(intercept), Math.abs(intercept + slope * length)) > radius * 1.55) continue;
      let score = 0;
      const matches: NonNullable<typeof best>['matches'] = [];
      for (const sample of samples) {
        const expected = intercept + slope * sample.along;
        const peak = sample.peaks.find(p => Math.abs(p.offset - expected) <= 2.15);
        if (!peak) continue;
        const weight = peakWeight(peak, radius);
        matches.push({ x: sample.along, y: peak.offset, weight });
        score += weight;
      }
      if (matches.length < minCoverage || matches.at(-1)!.x - matches[0].x < length * .53) continue;
      score *= matches.length / samples.length;
      score /= 1 + Math.abs(slope) * .6 + Math.abs(intercept + slope * length / 2) / radius * .27;
      if (!best || score > best.score) best = { slope, intercept, score, matches };
    }
  }
  if (!best || best.score < samples.length * 4) return;
  const weight = best.matches.reduce((sum, p) => sum + p.weight, 0);
  const x = best.matches.reduce((sum, p) => sum + p.x * p.weight, 0) / weight;
  const y = best.matches.reduce((sum, p) => sum + p.y * p.weight, 0) / weight;
  const covariance = best.matches.reduce((sum, p) => sum + (p.x - x) * (p.y - y) * p.weight, 0);
  const deviation = best.matches.reduce((sum, p) => sum + (p.x - x) ** 2 * p.weight, 0);
  const slope = covariance / deviation, intercept = y - slope * x;
  return { a: [a[0] + across[0] * intercept, a[1] + across[1] * intercept] as Point,
    b: [b[0] + across[0] * (intercept + slope * length), b[1] + across[1] * (intercept + slope * length)] as Point,
    quality: best.score / samples.length };
}

function intersects(a: Line, b: Line): Point | undefined {
  const dx = a.b[0] - a.a[0], dy = a.b[1] - a.a[1];
  const ex = b.b[0] - b.a[0], ey = b.b[1] - b.a[1];
  const d = dx * ey - dy * ex;
  if (Math.abs(d) < Math.hypot(dx, dy) * Math.hypot(ex, ey) * .08) return;
  const k = ((b.a[0] - a.a[0]) * ey - (b.a[1] - a.a[1]) * ex) / d;
  return [a.a[0] + dx * k, a.a[1] + dy * k];
}

function turnShape(points: readonly Point[]) {
  return points.reduce((sum, p, i) => {
    const q = points[(i + 1) % points.length];
    return sum + p[0] * q[1] - p[1] * q[0];
  }, 0);
}

function fitStroke(points: Point[]) {
  const mx = points.reduce((sum, p) => sum + p[0], 0) / points.length;
  const my = points.reduce((sum, p) => sum + p[1], 0) / points.length;
  const slope = points.reduce((sum, p) => sum + (p[0] - mx) * (p[1] - my), 0) / points.reduce((sum, p) => sum + (p[0] - mx) ** 2, 0);
  const at = (x: number) => my + (x - mx) * slope;
  return { at, slope, error: points.reduce((sum, p) => sum + (p[1] - at(p[0])) ** 2, 0) };
}

/** Locate four real sides from a high-contrast slender work surface on a continuous backdrop. */
function worktopFromSilhouette(raster: Raster, native: Point[]) {
  const points = native.map(([x, y]): Point => [x * raster.scale[0], y * raster.scale[1]]);
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys), width = right - left;
  if (width < raster.width * .24 || bottom - top > width * .34) return;
  const pad = Math.max(16, width * .09), rowBase = Math.round(top - pad);
  const bands: { top: Point; bottom: Point }[][] = [];
  let band: typeof bands[number] = [];
  for (let x = Math.max(5, Math.round(left - pad / 2)); x < Math.min(raster.width - 5, right + pad / 2); x += 2) {
    const background = [rowBase - 4, rowBase, rowBase + 4].map(y => lumaAt(raster, x, y));
    if (!background.every((value): value is number => value !== undefined) || Math.max(...background) - Math.min(...background) > 20) continue;
    const mean = background.reduce((sum, value) => sum + value, 0) / background.length;
    const dark = (y: number) => Math.abs((lumaAt(raster, x, y) ?? mean) - mean) >= 51;
    const low = Math.min(raster.height - 4, Math.round(bottom + pad));
    let first = rowBase + 6;
    while (first < low && !(dark(first) && (dark(first + 1) || dark(first + 2)))) first++;
    if (first >= low) continue;
    let last = first + 1;
    while (last < low && (dark(last) || dark(last + 1))) last++;
    const previous = band.at(-1)?.top;
    if (previous && (x - previous[0] >= 6 || Math.abs(first - previous[1]) >= 10)) {
      bands.push(band);
      band = [];
    }
    band.push({ top: [x, first], bottom: [x, last] });
  }
  bands.push(band);
  const dominant = bands.sort((a, b) => b.length - a.length)[0];
  if (dominant.length < width * .35) return;
  const ridge = dominant.map(value => value.top), underside = dominant.map(value => value.bottom);
  const n = ridge.length, widthObserved = ridge[n - 1][0] - ridge[0][0];
  if (widthObserved < width * .79 || widthObserved > width * 1.16) return;
  let elbow: { left: ReturnType<typeof fitStroke>; right: ReturnType<typeof fitStroke>; cut: number } | undefined;
  for (let i = Math.floor(n * .12); i < n * .88; i += 2) {
    const a = fitStroke(ridge.slice(2, i)), b = fitStroke(ridge.slice(i, -2));
    if (Math.abs(a.slope - b.slope) < .075) continue;
    if (!elbow || a.error + b.error < elbow.left.error + elbow.right.error) elbow = { left: a, right: b, cut: i };
  }
  if (!elbow || (elbow.left.error + elbow.right.error) / n > 9) return;
  const first = ridge[0], last = ridge.at(-1)!;
  const rear: Point = [ridge[elbow.cut][0], (elbow.left.at(ridge[elbow.cut][0]) + elbow.right.at(ridge[elbow.cut][0])) / 2];
  const leftHigher = first[1] > last[1];
  const origin = leftHigher ? first : last, longTip = leftHigher ? last : first;
  const fromOrigin = leftHigher ? underside : [...underside].reverse();
  const short = fitStroke(fromOrigin.slice(3, Math.max(10, Math.round(n * .115))));
  if (Math.abs(short.slope) < .12 || short.error / (n * .115) > 9) return;
  const corner = fromOrigin.slice(Math.floor(n * .115), Math.floor(n * .4)).find((sample, i, scan) =>
    i > 2 && Math.abs(sample[1] - short.at(sample[0])) >= 2.65 &&
      scan.slice(i, i + 4).filter(p => Math.abs(p[1] - short.at(p[0])) >= 2.65).length >= 3);
  if (!corner) return;
  const firstGuess: Point = [corner[0], short.at(corner[0])];
  const front = readLine(raster, firstGuess, longTip, Math.max(6, Math.round(pad * .27)));
  const shortLine = { a: origin, b: firstGuess, quality: 1 };
  const close = front && intersects(front, shortLine);
  const near: Point = close && Math.abs(close[0] - firstGuess[0]) < Math.max(4, widthObserved * .005) ? close : firstGuess;
  const quad = leftHigher ? [near, longTip, rear, origin] : [longTip, near, origin, rear];
  if (!compoundPhotoQuad(quad)) return;
  return quad.map(([x, y]): Point => [x / raster.scale[0], y / raster.scale[1]]);
}

function visibleWorktopRim(raster: Raster, quad: Point[], radius = 5) {
  const project = ([x, y]: Point): Point => [x * raster.scale[0], y * raster.scale[1]];
  const native = ([x, y]: Point): Point => [x / raster.scale[0], y / raster.scale[1]];
  const [a, b] = quad.slice(0, 2).map(project);
  const thickness: number[] = [], front: Point[] = [];
  for (const tip of [a, b]) {
    const mate = tip === a ? b : a;
    for (const t of [.025,.035,.045,.055,.065,.075,.085]) {
      const x = Math.round(tip[0] + (mate[0] - tip[0]) * t);
      const y = Math.round(slopeAt(a, b, x));
      const sample = (at: number) => lumaAt(raster, x, at) ?? 0;
      const lower = Array.from({ length: radius * 2 + 1 }, (_, i) => y - radius + 1 + i)
        .filter(row => sample(row + 1) - sample(row - 1) > 75).sort((a, b) => Math.abs(a-y) - Math.abs(b-y))[0];
      if (!lower) continue;
      const limits = Array.from({ length: 5 }, (_, i) => lower - 5 + i).map(row => ({ row, diff: sample(row - 1) - sample(row + 1) }));
      const upper = limits.sort((a, b) => b.diff - a.diff)[0];
      if (upper.diff < 16) continue;
      thickness.push(lower - upper.row);
      front.push([x, upper.row + .25]);
    }
  }
  if (thickness.length < 4) return;
  const pixels = median(thickness);
  if (pixels < 1 || pixels > 7) return;
  const shift = median(front.map(([x, y]) => y - slopeAt(a, b, x)));
  const q0: Point = [a[0], a[1] + shift], q1: Point = [b[0], b[1] + shift];
  return [native(q0), native(q1), native([q1[0], q1[1] + pixels]), native([q0[0], q0[1] + pixels])] as [Point, Point, Point, Point];
}

/** At a rounded worktop tip, intersecting nearly parallel edge lines can extrapolate past the first foreground column. */
function registerWorktopTips(raster: Raster, points: Point[]) {
  const x = points.map(p => p[0]);
  if (Math.max(...x) - Math.min(...x) < raster.width * .13) return points;
  const corrected = [...points];
  for (const sign of [-1, 1]) {
    const index = x.indexOf(sign < 0 ? Math.min(...x) : Math.max(...x));
    const p = points[index], travel = Math.round(Math.max(raster.width, raster.height) * .033);
    const high = Math.round(p[1]);
    const surrounding = [-8, -4, 0, 4, 8].flatMap(d => [lumaAt(raster, p[0] + sign * travel, high + d),
      lumaAt(raster, p[0] + sign * (travel + 6), high + d)]).filter((value): value is number => value !== undefined);
    if (surrounding.length < 8 || Math.max(...surrounding) - Math.min(...surrounding) > 20) continue;
    const backdrop = surrounding.reduce((sum, value) => sum + value, 0) / surrounding.length;
    const first = Math.round(p[0]) + sign * travel;
    let qualifying = 0;
    for (let k = 0; k <= 2 * travel; k++) {
      const at = first - sign * k;
      const hits: number[] = [];
      for (let row = high - Math.min(24, travel); row <= high + Math.min(24, travel); row++) {
        const value = lumaAt(raster, at, row);
        if (value !== undefined && Math.abs(value - backdrop) >= 52) hits.push(row);
      }
      qualifying = hits.length && hits.at(-1)! - hits[0] <= 14 ? qualifying + 1 : 0;
      if (qualifying >= 3) {
        corrected[index] = [at + sign * 2, (hits[0] + hits.at(-1)!) / 2];
        break;
      }
    }
  }
  return compoundPhotoQuad(corrected) ? corrected : points;
}

function alignPolygon(raster: Raster, native: Point[], major: boolean, cabinetBase = false, worktop = false) {
  const points = native.map(([x, y]): Point => [x * raster.scale[0], y * raster.scale[1]]);
  const maxDrift = Math.max(8, Math.max(raster.width, raster.height) * (major ? .052 : .015));
  const turn = Math.sign(turnShape(points));
  const lines = points.map((a, i): Line => {
    const b = points[(i + 1) % points.length];
    const radius = Math.round(Math.min(maxDrift, Math.max(5, interval(a, b).length * (major ? .44 : .15))));
    return readLine(raster, a, b, radius, cabinetBase && i === 2 ? turn : undefined) ?? { a, b, quality: 0 };
  });
  const snapped = points.map((p, i) => {
    const a = lines[(i - 1 + lines.length) % lines.length], b = lines[i];
    if (!a.quality && !b.quality) return p;
    const corner = intersects(a, b);
    return corner && Math.hypot(corner[0] - p[0], corner[1] - p[1]) <= maxDrift * 1.9 &&
      corner[0] >= 0 && corner[0] <= raster.width && corner[1] >= 0 && corner[1] <= raster.height ? corner : p;
  });
  const area = turnShape(snapped) / turnShape(points);
  if (points.length === 4 && !compoundPhotoQuad(snapped) || area < .48 || area > 1.75) return native;
  const measured = worktop ? registerWorktopTips(raster, snapped) : snapped;
  return measured.map(([x, y]): Point => [x / raster.scale[0], y / raster.scale[1]]);
}

function alignSharedCorners(from: CompoundPhotoPerception['assembly']['nodes'][number],
  into: CompoundPhotoPerception['assembly']['nodes'][number], span: number) {
  // Top and front/side planes describe one cuboid. Keep their common edges as shared source vertices.
  for (const [i, plane] of into.planes.entries()) for (const [j, point] of from.planes[i].quad.entries()) {
    for (let k = 0; k < i; k++) {
      const other = from.planes[k].quad.findIndex(corner => Math.hypot(point[0] - corner[0], point[1] - corner[1]) < span * .003);
      if (other === -1) continue;
      plane.quad[j] = into.planes[k].quad[other];
      break;
    }
  }
}

function median(values: number[]) {
  return [...values].sort((a,b) => a - b)[Math.floor(values.length / 2)];
}

function slopeAt(a: Point, b: Point, x: number) {
  return a[1] + (x - a[0]) * (b[1] - a[1]) / (b[0] - a[0]);
}

function readApronBottom(points: Point[], span: number) {
  let observed: Point[] = [];
  for (const [index, left] of points.entries()) for (const right of points.slice(index + 1)) {
    if (right[0] - left[0] < span * .32 || Math.abs((right[1] - left[1]) / (right[0] - left[0])) >= .49) continue;
    const agreeing = points.filter(point => Math.abs(point[1] - slopeAt(left, right, point[0])) <= 5);
    if (agreeing.length > observed.length) observed = agreeing;
  }
  if (observed.length < 16 || observed.at(-1)![0] - observed[0][0] < span * .39) return;
  const line = fitStroke(observed);
  if (line.error / observed.length < 10) return { ...line, end: observed.at(-1)![0] };
}

function repairRegisteredScreen(observation: CompoundPhotoPerception, original: CompoundPhotoPerception, raster: Raster) {
  const { nodes, relations } = observation.assembly;
  for (const node of nodes.filter(node => node.kind === 'screen')) {
    const front = node.planes.find(plane => plane.face === 'front');
    const old = original.assembly.nodes.find(value => value.id === node.id)?.planes.find(plane => plane.face === 'front');
    if (!front || !old) continue;
    const join = screenTopJoin(node, front, observation, raster);
    if (!join) continue;
    const top = nodes.find(value => value.id === join.upperId && value.kind === 'worktop')?.planes.find(plane => plane.face === 'top');
    if (!top) continue;
    const [a,b,c,d] = front.quad;
    const x1 = Math.max(Math.min(old.quad[0][0], old.quad[3][0]), Math.min(a[0], d[0]));
    let x2 = (b[0] + c[0]) / 2;
    const at = (x: number) => slopeAt(top.quad[0], top.quad[1], x) + 1;
    if (x2 - x1 < 35) continue;
    const f = (x: number, y: number) => lumaAt(raster, x * raster.scale[0], y * raster.scale[1]) ?? 0;
    const landmarks: Point[] = [];
    for (let i = 0; i < 34; i++) {
      const x = x1 + (x2 - x1) * (.17 + .75 * i / 33), y = Math.round(at(x));
      if (f(x, y + 9) > 115 || f(x, y + 17) > 115) continue;
      for (let row = y + 19; row < y + raster.height / raster.scale[1] * .29; row++) {
        if (f(x, row - 3) > 90 || f(x, row + 2) < 140 || f(x, row + 5) < 140) continue;
        landmarks.push([x, row]);
        break;
      }
    }
    const bottom = readApronBottom(landmarks, x2 - x1);
    if (!bottom && (at(x1) >= d[1] - 6 || at(x2) >= c[1] - 6 ||
      Math.abs(a[1] - at(a[0])) + Math.abs(b[1] - at(b[0])) < Math.max(d[1] - a[1], c[1] - b[1]) * .28)) continue;
    if (bottom) {
      const limit = Math.min(Math.max(top.quad[0][0], top.quad[1][0]), x2 + (x2 - x1) * .34);
      let last = bottom.end;
      for (let x = last + 2; x <= limit && x - last < 12; x += 2) {
        const y = bottom.at(x);
        const edge = [-4, -2, 0, 2, 4].some(offset => f(x, y + offset - 4) <= 88 &&
          f(x, y + offset + 3) >= 135 && f(x, y + offset + 7) >= 142);
        if (edge) last = x;
      }
      if (Math.abs(last - x2) >= 8 && last - x1 >= 55) x2 = last;
    }
    front.quad = [[x1, at(x1)], [x2, at(x2)], [x2, bottom?.at(x2) ?? c[1]], [x1, bottom?.at(x1) ?? d[1]]];
    if (join.point) join.point = [join.point[0], at(join.point[0])];
  }
}

function screenTopJoin(node: CompoundPhotoNode, front: CompoundPhotoPlane, observation: CompoundPhotoPerception, raster: Raster) {
  const { nodes, relations } = observation.assembly;
  const worktops = nodes.filter(value => value.kind === 'worktop');
  const existing = relations.find(relation => relation.kind === 'contact' && relation.lowerId === node.id &&
    worktops.some(top => top.id === relation.upperId));
  if (existing?.kind === 'contact') return existing;
  const neighbors = relations.flatMap(relation => relation.kind !== 'contact' ? [] : relation.lowerId === node.id ? [relation.upperId] :
    relation.upperId === node.id ? [relation.lowerId] : []);
  const connected = worktops.filter(top => relations.some(relation => relation.kind === 'contact' && relation.upperId === top.id &&
    neighbors.includes(relation.lowerId)));
  if (connected.length !== 1) return;
  const top = connected[0].planes.find(plane => plane.face === 'top');
  const [a,b,c,d] = front.quad;
  if (!top || b[0] - a[0] < 45 || Math.abs(top.quad[0][0] - top.quad[1][0]) < 45) return;
  const luma = (x: number, y: number) => lumaAt(raster, x * raster.scale[0], y * raster.scale[1]) ?? NaN;
  const matching = Array.from({ length: 15 }, (_, index) => a[0] + (b[0] - a[0]) * (.18 + .044 * index)).filter(x => {
    const upper = slopeAt(a,b,x), lower = slopeAt(d,c,x), rim = slopeAt(top.quad[0],top.quad[1],x);
    const height = lower - upper;
    if (height < 26 || Math.abs(rim - upper) > Math.max(18, height * .33)) return false;
    const attached = luma(x,rim + 10), field = luma(x,Math.max(upper,rim) + Math.min(27,height * .22));
    return Math.abs(attached - field) < 24 && Math.abs(attached - luma(x,lower + 13)) > 30;
  });
  if (matching.length < 8) return;
  const x = median(matching);
  const join: Extract<CompoundPhotoRelation, { kind: 'contact' }> = { kind: 'contact', lowerId: node.id,
    upperId: connected[0].id, axis: 'y', point: [x,slopeAt(top.quad[0],top.quad[1],x)] };
  relations.push(join);
  return join;
}

function readSupportFoot(raster: Raster, hint: Point, height: number, hostWidth: number): Point | undefined {
  if (height < 65 || hostWidth < 120) return;
  const margin = Math.min(60, Math.max(18, hostWidth * .075));
  const x0 = Math.max(22, Math.round(hint[0] - margin)), x1 = Math.min(raster.width - 23, Math.round(hint[0] + margin));
  const y1 = Math.min(raster.height - 9, Math.round(hint[1] + Math.max(height * .37, hostWidth * .38)));
  const stride = Math.round(Math.max(16, hostWidth * .026));
  for (let y = y1; y >= hint[1] - 10; y--) {
    const ends: number[] = [];
    for (let x = x0; x <= x1; x += 2) {
      const stock = lumaAt(raster,x,y-2) ?? 255, beneath = lumaAt(raster,x,y+5) ?? 0;
      if (stock > 100 || beneath - stock < 44) continue;
      const witness = [10,22,36,51].filter(dy => {
        const along = y-dy;
        const solid = Math.min(...[-4,0,4].map(dx => lumaAt(raster,x+dx,along) ?? 255));
        const sides = Math.min(lumaAt(raster,x-stride,along) ?? 0,lumaAt(raster,x+stride,along) ?? 0);
        return solid <= 105 && sides - solid >= 45;
      });
      if (witness.length >= 3) ends.push(x);
    }
    if (ends.length >= 2) return [median(ends), y];
  }
}

async function groundSupportSilhouette(observation: CompoundPhotoPerception, raster: Raster) {
  const { nodes, relations } = observation.assembly;
  const asRaster = ([x, y]: Point): Point => [x * raster.scale[0], y * raster.scale[1]];
  const native = ([x, y]: Point): Point => [x / raster.scale[0], y / raster.scale[1]];
  for (const ground of relations) {
    if (ground.kind !== 'ground' || !ground.points?.length) continue;
    const node = nodes.find(node => node.id === ground.nodeId), profile = node?.profile;
    const join = relations.find(relation => relation.kind === 'contact' && relation.lowerId === ground.nodeId &&
      nodes.some(node => node.id === relation.upperId && node.kind === 'worktop'));
    if (!profile || node.kind !== 'support' || join?.kind !== 'contact') continue;
    const top = nodes.find(node => node.id === join.upperId)?.planes.find(p => p.face === 'top');
    if (!top) continue;
    const q = top.quad.map(asRaster);
    const edge = (x: number) => x < Math.min(q[0][0], q[1][0]) ? slopeAt(q[3], q[0], x) : slopeAt(q[0], q[1], x);
    const rim = nodes.find(value => value.id === join.upperId)?.planes.find(p => p.face === 'front');
    const rimPx = rim ? Math.min(4, Math.abs(rim.quad[1][1] - rim.quad[2][1]) * raster.scale[1]) : 1;
    let marked = ground.points!.map(asRaster);
    const lowest = marked.reduce((a,b)=>a[1]>b[1]?a:b);
    const verified = readSupportFoot(raster, lowest, lowest[1] - edge(lowest[0]), Math.abs(q[0][0]-q[1][0]));
    const displaced = verified && verified[1] - lowest[1] > 14;
    if (displaced) {
      const dx = verified[0] - lowest[0], dy = verified[1] - lowest[1];
      marked = marked.map(([x,y]): Point => [x + dx, y + dy]);
    }
    const areaHeight = Math.max(...marked.map(p => p[1])) - edge(median(marked.map(p => p[0])));
    const feet = marked.filter((point,i) => !marked.slice(0,i).some(previous =>
      Math.hypot(point[0]-previous[0],point[1]-previous[1]) < Math.max(8,areaHeight*.055)));
    const footX = feet.map(p => p[0]), footY = feet.map(p => p[1]);
    const floor = Math.max(...footY), height = floor - edge(median(footX));
    const xSeparated = Math.max(...footX) - Math.min(...footX) >= height * .18 && Math.max(...footY) - Math.min(...footY) <= height * .11;
    const reach = Math.min(Math.max(24, height * (feet.length === 1 ? .52 : .41)), raster.width * (feet.length === 1 ? .14 : .11));
    const left = Math.max(0, Math.floor(Math.min(...footX) - reach));
    const right = Math.min(raster.width - 1, Math.ceil(Math.max(...footX) + Math.min(reach, height * .145)));
    const y0 = Math.max(0, Math.floor(Math.min(edge(left), edge(right)) - 6)), y1 = Math.min(raster.height - 1, Math.ceil(floor + 12));
    if (height < 80 || right - left < 38 || y1 <= y0) continue;
    const screens = nodes.filter(node => node.kind === 'screen').flatMap(node => {
      const plane = node.planes.find(p => p.face === 'front');
      return plane ? [plane.quad.map(asRaster)] : [];
    });
    const surround = Array.from({ length: 15 }, (_, i) => lumaAt(raster, left + 1, y0 + (y1 - y0) * i / 14)).filter((x): x is number => x !== undefined);
    const backdrop = median(surround);
    if (!Number.isFinite(backdrop) || backdrop < 100 || surround.filter(x => Math.abs(x - backdrop) <= 36).length < surround.length * .73) continue;
    const shadeLimit = Math.min(115, backdrop - 62);
    const visibleTips = feet.flatMap(foot => {
      const width = height * .146;
      const begin = Math.max(left, Math.round(foot[0] - width)), end = Math.min(right, Math.round(foot[0] + width));
      for (let y = y1; y >= Math.max(y0, floor - height * .19); y--) {
        const dark = [];
        for (let x = begin; x <= end; x++) if ((lumaAt(raster, x, y) ?? 255) <= shadeLimit) dark.push(x);
        if (dark.length >= 4 && dark.at(-1)! - dark[0] <= height * .08) return [[median(dark), y] as Point];
      }
      return [];
    });
    const main = visibleTips.length ? visibleTips.reduce((a, b) => a[1] >= b[1] ? a : b) : feet.reduce((a, b) => a[1] >= b[1] ? a : b);
    const spine = Array.from({ length: 20 }, (_, i) => Math.round(floor - height * (.085 + i * .017))).flatMap(y => {
      const targets: number[] = [];
      for (let x = Math.max(left, Math.round(main[0] - height * .1)); x <= Math.min(right, Math.round(main[0] + height * .12)); x++) {
        const color = lumaAt(raster, x, y);
        if (color !== undefined && color <= shadeLimit) targets.push(x);
      }
      return targets.length && targets.length <= height * .103 ? [{ y, right: Math.max(...targets), center: (Math.max(...targets) + Math.min(...targets)) / 2 }] : [];
    });
    const legEdge = spine.length >= 7 ? fitStroke(spine.map(row => [row.y, row.right])) : undefined;
    const cropWidth = right - left + 1, cropHeight = y1 - y0 + 1;
    const mask = new Uint8Array(cropWidth * cropHeight);
    for (let y = y0; y <= y1; y++) for (let x = left; x <= right; x++) {
      if (y < edge(x) + rimPx + .4) continue;
      const shade = lumaAt(raster, x, y);
      if (shade === undefined || shade > shadeLimit) continue;
      const behind = screens.some(p => {
        const [a,,, d] = p;
        const y1 = Math.min(a[1], d[1]), y2 = Math.max(a[1], d[1]);
        const screenEdge = a[0] + (d[0] - a[0]) * (y - a[1]) / (d[1] - a[1]);
        const foregroundEdge = legEdge && legEdge.error / spine.length < 15 ? legEdge.at(y) : Math.max(screenEdge, main[0] + height * .052);
        return y <= Math.max(y2, floor - height * .41) && x > foregroundEdge + 3;
      });
      if (!behind) mask[(y - y0) * cropWidth + x - left] = 255;
    }
    const { cv } = await openCv();
    const source = cv.matFromArray(cropHeight, cropWidth, cv.CV_8UC1, mask);
    const contours = new cv.MatVector(), hierarchy = new cv.Mat(), simple = new cv.Mat();
    const near = (foot: Point, p: Point) => {
      const dx = Math.abs(p[0] - foot[0]), dy = Math.abs(p[1] - foot[1]);
      if (xSeparated) return dx < height * .16 && dy < height * .28;
      return dx < height * .36 && dy < Math.max(16, height * .079) || dx < height * .19 && dy < height * .295;
    };
    const distinctMarks = Math.min(feet.length, Math.max(2, feet.length - 1));
    const minimumMarks = displaced ? 1 : distinctMarks;
    let chosen: Point[] | undefined, area = 0;
    try {
      cv.findContours(source, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < contours.size(); i++) {
        const contour = contours.get(i);
        try {
          cv.approxPolyDP(contour, simple, 1.65, true);
          const points: Point[] = [];
          for (let j = 0; j < simple.data32S.length; j += 2) points.push([simple.data32S[j] + left, simple.data32S[j + 1] + y0]);
          const areaPx = Math.abs(turnShape(points)) / 2;
          if (points.length < 6 || points.length > 48 || area <= areaPx && areaPx < height * 3) continue;
          if (points.some(p => p[0] === right || p[0] === left) || feet.filter(foot => points.some(p => near(foot, p))).length < minimumMarks) continue;
          if (areaPx > area) { chosen = points; area = areaPx; }
        } finally { contour.delete(); }
      }
    } finally { source.delete(); contours.delete(); hierarchy.delete(); simple.delete(); }
    if (!chosen) continue;
    const traced: Point[] = [];
    for (const foot of feet) {
      const candidates = chosen!.filter((p, i) => {
        const q = chosen![(i + 1) % chosen!.length], previous = chosen![(i + chosen!.length - 1) % chosen!.length];
        return p[1] >= q[1] - 2 && p[1] >= previous[1] - 2 && near(foot, p) &&
          !traced.some(other => Math.hypot(p[0] - other[0], p[1] - other[1]) <= 13);
      });
      const score = (p: Point) => Math.abs(p[0] - foot[0]) * (xSeparated ? 2 : .16) + Math.abs(p[1] - foot[1]) * (xSeparated ? .44 : 2);
      const winner = candidates.sort((a, b) => score(a) - score(b))[0];
      if (winner) traced.push(winner);
    }
    if (traced.length < minimumMarks) continue;
    if (traced.length === 1 && (feet.length === 1 || displaced)) {
      const duplicate = traced[0], contour = chosen;
      const otherToe = contour.filter((point,i) => {
        const before = contour[(i+contour.length-1)%contour.length], after=contour[(i+1)%contour.length];
        return Math.abs(point[0]-duplicate[0]) >= height*.19 && point[1] >= edge(point[0])+height*.57 &&
          point[1] >= before[1]-2 && point[1] >= after[1]-2 && (lumaAt(raster,point[0],point[1]+4) ?? 0) >= backdrop-58;
      }).sort((a,b)=>b[1]-a[1])[0];
      if (otherToe) traced.push(otherToe);
    }
    if (traced.length < distinctMarks) continue;
    profile.polygon = chosen.map(native);
    ground.points = traced.map(native);
    const cap = chosen.filter(p => Math.abs(p[1] - edge(p[0])) < 8);
    const centerLine = spine.length >= 7 ? fitStroke(spine.map(row => [row.y, row.center])) : undefined;
    const center = centerLine && centerLine.error / spine.length < 11 ? centerLine.at(edge(main[0])) : undefined;
    const x = center ?? (join.point && asRaster(join.point)[0]);
    const mount = x === undefined ? cap[0] : [...cap].sort((a, b) => Math.abs(a[0] - x) - Math.abs(b[0] - x))[0];
    if (mount) join.point = native(mount);
  }
}

function farFrontBase(raster: Raster, near: Point, hint: Point, height: number, sign: number, compressed = false): Point | undefined {
  const span = (near[0] - hint[0]) * sign;
  if (span < 120 || height < 75) return;
  const luma = (x: number, y: number) => lumaAt(raster, x, y) ?? NaN;
  const groundContrast = (x: number, y: number) => (luma(x,y+4) + luma(x,y+8) - luma(x,y-3) - luma(x,y-7)) / 2;
  const initialSlope = (near[1] - hint[1]) / (near[0] - hint[0]);
  let best: { at: (x: number) => number; polarity: number; score: number } | undefined;
  const slopeSearch = compressed ? Math.max(60, Math.min(140, Math.round(Math.abs(initialSlope) * 205))) : 27;
  for (let i = -slopeSearch; i <= slopeSearch; i++) for (const shift of [-3, 0, 3]) {
    const slope = initialSlope + i * .004;
    const at = (x: number) => near[1] + shift + slope * (x - near[0]);
    const samples = Array.from({ length: 23 }, (_, j) => near[0] - sign * span * (.08 + j * .037)).map(x => groundContrast(x, at(x)));
    const level = median(samples), polarity = Math.sign(level);
    const coverage = samples.filter(sample => sample * polarity >= 9).length / samples.length;
    if (coverage < .65 || Math.abs(level) < 12) continue;
    const score = Math.abs(level) * coverage - Math.abs(i) * (compressed ? .015 : .08);
    if (!best || score > best.score) best = { at, polarity, score };
  }
  if (!best) return;
  const { at, polarity } = best;
  let edge: { point: Point; score: number } | undefined;
  for (let x = Math.max(7, Math.round(hint[0] - span * .49)); x <= Math.min(raster.width - 8, hint[0] + span * .49); x++) {
    const y = at(x), run = (near[0] - x) * sign;
    const vertical = Array.from({ length: 13 }, (_, i) => y - height * (.025 + i * .022)).map(level =>
      polarity * (luma(x - sign * 4, level) - luma(x + sign * 4, level)));
    const strength = median(vertical);
    if (strength < 35 || vertical.filter(value => value >= 25).length < 9) continue;
    // Both edges must bound the same visible piece of stock. Ignore an isolated vertical edge behind it.
    const bottom = Array.from({ length: 12 }, (_, i) => x + sign * run * (.035 + .075 * i)).map(u => polarity * groundContrast(u, at(u)));
    if (bottom.filter(value => value >= 8).length < 8 || bottom.slice(0, 3).every(value => value < 10)) continue;
    const score = Math.min(180, strength) + median(bottom) * .4 - Math.abs(x - hint[0]) * .09;
    if (!edge || score > edge.score) edge = { point: [x, y], score };
  }
  return edge?.point;
}

type ContinuousFlank = { x: number; first: number; last: number; quality: number };

/** Track an outside stock edge through the image before trusting its reported vertical extent. */
function observeContinuousStockFlank(raster: Raster, exterior: number, top: number, bottom: number, width: number, sign: number,
  minimumFraction = 1.24) {
  const luma = (x: number, y: number) => lumaAt(raster, x, y) ?? NaN;
  const search = Math.min(raster.width * .091, width * .125);
  const y0 = Math.max(7, Math.round(top - width * .14));
  const y1 = Math.min(raster.height - 8, Math.round(bottom + width * .62));
  const minimum = Math.max(50, width * .175, (bottom - top) * minimumFraction);
  let best: ContinuousFlank | undefined;
  for (let x = Math.max(8, Math.round(exterior - search)); x <= Math.min(raster.width - 9, exterior + search); x++) {
    const runs: { y: number; inner: number; outer: number; polarity: number }[][] = [];
    let active: typeof runs[number] = [];
    for (let y = y0; y <= y1; y++) {
      const inner = (luma(x - sign * 4,y) + luma(x - sign * 2,y)) / 2;
      const outer = (luma(x + sign * 4,y) + luma(x + sign * 6,y)) / 2;
      const contrast = outer - inner;
      if (!Number.isFinite(contrast) || Math.abs(contrast) < 43 ||
        Math.abs(luma(x-sign*4,y)-luma(x-sign*2,y)) > Math.max(19,Math.abs(contrast)*.27) ||
        Math.abs(luma(x+sign*6,y)-luma(x+sign*4,y)) > Math.max(18,Math.abs(contrast)*.22)) continue;
      const polarity = Math.sign(contrast), previous=active.at(-1);
      if (previous && (y - previous.y > 7 || previous.polarity !== polarity)) { runs.push(active); active=[]; }
      active.push({y,inner,outer,polarity});
    }
    if (active.length) runs.push(active);
    for (const run of runs) {
      const first = run[0].y, last = run.at(-1)!.y, extent = last - first;
      if (extent < minimum || first <= y0+1 || last >= y1-1 || run.length < extent * .85) continue;
      const inside = median(run.map(row=>row.inner)), beyond = median(run.map(row=>row.outer));
      const steady = run.filter(row=>Math.abs(row.inner-inside)<=24 && Math.abs(row.outer-beyond)<=32);
      if (steady.length < run.length * .76) continue;
      const quality = extent * (Math.min(185,Math.abs(beyond-inside)) + 30) - Math.abs(x-exterior)*27;
      if (!best || quality>best.quality) best={x,first,last,quality};
    }
  }
  return best;
}

function findCoveredFarTop(raster: Raster, near: Point, nearBottom: Point, farBottom: Point) {
  const span = near[0] - farBottom[0], height = nearBottom[1] - near[1];
  const at = (x: number, y: number) => lumaAt(raster, x,y) ?? NaN;
  const baseSlope = (nearBottom[1]-farBottom[1])/span;
  let best: {slope:number; score:number} | undefined;
  for (let delta = -56; delta <= 56; delta++) {
    const slope = baseSlope*.63 + delta*.005;
    const signals = Array.from({length:25},(_,i)=>{
      const x=near[0]-span*(.045+.44*i/24), y=near[1]+slope*(x-near[0]);
      return (at(x,y-4)+at(x,y-2)-at(x,y+2)-at(x,y+4))/2;
    });
    const change = median(signals), polarity = Math.sign(change), coverage=signals.filter(value=>polarity*value>=6).length/signals.length;
    if (coverage<.73 || Math.abs(change)<9) continue;
    const score = Math.abs(change)*coverage-Math.abs(delta)*.035;
    if (!best||score>best.score) best={slope,score};
  }
  const y=near[1]+(best?.slope??baseSlope*.68)*(farBottom[0]-near[0]);
  return [farBottom[0],Math.min(farBottom[1]-height*.30,y)] as Point;
}

type PhotoFacade = NonNullable<CompoundPhotoNode['facades']>[number];
type FaceFrame = CompoundPhotoNode['planes'][number]['quad'];

function frontSpans(frame: FaceFrame) {
  return {
    left: (frame[0][0]+frame[3][0])/2,
    right: (frame[1][0]+frame[2][0])/2,
    top: (x:number)=>slopeAt(frame[0],frame[1],x),
    bottom: (x:number)=>slopeAt(frame[3],frame[2],x),
  };
}

function transferFrontFields(node: CompoundPhotoNode, previous: FaceFrame, registered: FaceFrame) {
  const from=frontSpans(previous), to=frontSpans(registered);
  const width=from.right-from.left;
  if (width<80) return;
  const map = ([x,y]: Point): Point => {
    const u=Math.max(-.05,Math.min(1.05,(x-from.left)/width));
    const v=Math.max(-.06,Math.min(1.06,(y-from.top(x))/Math.max(12,from.bottom(x)-from.top(x))));
    const destination=to.left+u*(to.right-to.left);
    return [destination,to.top(destination)+v*(to.bottom(destination)-to.top(destination))];
  };
  for (const field of node.facades ?? []) {
    const next=field.quad.map(map) as FaceFrame;
    if (compoundPhotoQuad(next)) field.quad=next;
    if (field.pull) field.pull.edge=field.pull.edge.map(map) as [Point,Point];
  }
  for (const shelf of node.shelves ?? []) shelf.edge=shelf.edge.map(map) as [Point,Point];
}

type FrontSeam = { x: number; polarity: number; score: number };

function readVerticalFacadeSeam(raster: Raster, frame: FaceFrame, lo: number, hi: number, hint: number, polarity?: number): FrontSeam | undefined {
  const view=frontSpans(frame), luma=(x:number,y:number)=>lumaAt(raster,x*raster.scale[0],y*raster.scale[1]) ?? NaN;
  const span=view.right-view.left;
  let best: FrontSeam | undefined;
  for (let x=Math.ceil(lo);x<=hi;x++) {
    const roof=view.top(x), base=view.bottom(x);
    const contrast=Array.from({length:25},(_,i)=>{
      const y=roof+(base-roof)*(.23+i*.65/24);
      return (luma(x+2,y)+luma(x+4,y)-luma(x-2,y)-luma(x-4,y))/2;
    });
    const typical=median(contrast), direction=Math.sign(typical);
    if (polarity!==undefined && polarity!==direction) continue;
    if (Math.abs(typical)<8 || contrast.filter(value=>value*direction>=5.5).length < contrast.length*.75) continue;
    const score=Math.abs(typical)-Math.abs(x-hint)/span*6;
    if (!best || score>best.score) best={x,polarity:direction,score};
  }
  return best;
}

/** Recover the visible shared drawer column and open bay after moving an inaccurate frontal frame. */
function recoverFrontColumns(raster:Raster,node:CompoundPhotoNode,frame:FaceFrame) {
  const fields = node.facades ?? [], drawers=fields.filter(field=>field.kind==='drawer');
  const voids=fields.filter(field=>field.kind==='open'), other=fields.filter(field=>field.kind!=='drawer'&&field.kind!=='open');
  if (drawers.length<2 || !voids.length || other.length>1 || other.some(field=>field.kind!=='door'&&field.kind!=='fixed')) return;
  const center = (field:PhotoFacade)=>median(field.quad.map(p=>p[0]));
  const extent = (field:PhotoFacade)=>Math.max(...field.quad.map(p=>p[0]))-Math.min(...field.quad.map(p=>p[0]));
  const drawer = median(drawers.map(center)), open = median(voids.map(center));
  const drawerWidth = median(drawers.map(extent)), openWidth = median(voids.map(extent));
  if (Math.abs(drawer-open)<28 || drawers.some(field=>Math.abs(center(field)-drawer)>drawerWidth*.20) ||
      voids.some(field=>Math.abs(center(field)-open)>openWidth*.20)) return;
  const view=frontSpans(frame), width=view.right-view.left;
  const drawerRight=drawer>open;
  const flow=drawerRight?1:-1, start=drawerRight?view.left:view.right, finish=drawerRight?view.right:view.left;
  const coordinate = (t:number)=>start+flow*width*t;
  const between = (lo:number,hi:number,hint:number,polarity?:number)=>readVerticalFacadeSeam(raster,frame,
    Math.min(coordinate(lo),coordinate(hi)),Math.max(coordinate(lo),coordinate(hi)),hint,polarity);
  const drawerEdge=between(.38,.82,(drawer+open)/2);
  if (!drawerEdge) return;
  const split=(drawerEdge.x-start)*flow/width;
  const bayEdge=between(.13,split-.11,open-flow*openWidth/2,-drawerEdge.polarity);
  if (!bayEdge || (drawerEdge.x-bayEdge.x)*flow<width*.16) return;
  const fieldAt=(a:number,b:number,y0=0,y1=1):FaceFrame=>{
    const lo=Math.min(a,b),hi=Math.max(a,b);
    const at=(x:number,t:number):Point=>[x,view.top(x)+(view.bottom(x)-view.top(x))*t];
    return [at(lo,y0),at(hi,y0),at(hi,y1),at(lo,y1)];
  };
  const current = drawers.map((field)=>{
    const local=field.quad.map(p=>(p[1]-view.top(p[0]))/Math.max(12,view.bottom(p[0])-view.top(p[0])));
    return {field,top:median(local.slice(0,2)),bottom:median(local.slice(2))};
  }).sort((a,b)=>a.top-b.top);
  const full = current[0].top<=.22 && current.at(-1)!.bottom>=.73;
  if (!full) return;
  const positions=[0,...current.slice(1).map((entry,i)=>median([entry.top,current[i].bottom])),1];
  const stable = positions.slice(1).every((cut,i)=>cut-positions[i]>=.055);
  if (!stable) return;
  for (const [i,field] of current.entries()) field.field.quad=fieldAt(drawerEdge.x,finish,positions[i],positions[i+1]);
  const owner=voids[0], old = new Set(voids.map(field=>field.id));
  owner.quad=fieldAt(bayEdge.x,drawerEdge.x,.02,.99);
  for (const shelf of node.shelves ?? []) if(old.has(shelf.faceId)) shelf.faceId=owner.id;
  node.facades=fields.filter(field=>!old.has(field.id)||field.id===owner.id);
  if (other[0]) other[0].quad=fieldAt(start,bayEdge.x);
}

function registerOpenBayBoundary(raster: Raster, fields: NonNullable<CompoundPhotoNode['facades']>, frame: CompoundPhotoPlane['quad'],
  sign: number) {
  const near = sign > 0 ? 1 : 0;
  const [frontTop, frontBottom] = near ? [1,2] : [0,3];
  const [farTop, farBottom] = near ? [0,3] : [1,2];
  const ordered = [...fields].sort((a,b) => sign * (median(a.quad.map(point => point[0])) - median(b.quad.map(point => point[0]))));
  const [opaque, opening, ...neighbors] = ordered;
  if (opaque?.kind !== 'fixed' || opening?.kind !== 'open' || !neighbors.length || neighbors.some(field => field.kind !== 'drawer')) return;
  const width = sign * (frame[frontBottom][0] - frame[farBottom][0]);
  const hint = (opening.quad[farTop][0] + opening.quad[farBottom][0]) / 2;
  const outer = (frame[farTop][0] + frame[farBottom][0]) / 2;
  const inner = (opening.quad[frontTop][0] + opening.quad[frontBottom][0]) / 2;
  const [y0,y1] = [opening.quad[farTop][1], opening.quad[farBottom][1]];
  if (width < 140 || y1 - y0 < 35) return;
  const luma = (x: number, y: number) => lumaAt(raster,x * raster.scale[0],y * raster.scale[1]) ?? NaN;
  const rows = Array.from({length: 25}, (_,i) => y0 + (y1-y0) * (.18 + i * .024));
  let edge: { x: number; score: number } | undefined;
  for (let x=Math.round(hint-width*.24); x<=hint+width*.24; x++) {
    if ((x-outer)*sign < width*.14 || (inner-x)*sign < width*.12) continue;
    const contrasts = rows.map(y => (luma(x-sign*5,y)+luma(x-sign*3,y)-luma(x+sign*3,y)-luma(x+sign*5,y))/2);
    const strength = median(contrasts);
    if (strength < 8 || contrasts.filter(value=>value >= 6).length < rows.length*.75) continue;
    const score = strength - Math.abs(x-hint)/width*8;
    if (!edge || score > edge.score) edge = {x,score};
  }
  if (!edge) return;
  const x = edge.x, topY = slopeAt(frame[0],frame[1],x), bottomY = slopeAt(frame[3],frame[2],x);
  const closed: typeof frame = near ? [frame[0],[x,topY],[x,bottomY],frame[3]] : [[x,topY],frame[1],frame[2],[x,bottomY]];
  const aperture = [...opening.quad] as typeof frame;
  aperture[farTop] = [x,aperture[farTop][1]];
  aperture[farBottom] = [x,aperture[farBottom][1]];
  if (!compoundPhotoQuad(closed) || !compoundPhotoQuad(aperture)) return;
  opaque.quad = closed;
  opaque.kind = 'door';
  opaque.inferredDoor = true;
  opening.quad = aperture;
}

function readCaseworkSide(raster: Raster, node: CompoundPhotoPerception['assembly']['nodes'][number], flank: 'left' | 'right') {
  const knownSide = node.planes.find(plane => plane.face === flank);
  const front = node.planes.find(plane => plane.face === 'front');
  if (!front || !node.facades?.length) return;
  const asRaster = ([x, y]: Point): Point => [x * raster.scale[0], y * raster.scale[1]];
  const native = ([x, y]: Point): Point => [x / raster.scale[0], y / raster.scale[1]];
  const [tl, tr, br, bl] = front.quad.map(asRaster);
  const width = Math.max(tr[0] - tl[0], br[0] - bl[0]);
  const right = flank === 'right', sign = right ? 1 : -1;
  const margin = node.facades.find(field => {
    const x = field.quad.map(p => p[0] * raster.scale[0]);
    const min = Math.min(...x), max = Math.max(...x);
    return field.kind === 'fixed' && max - min < width * .31 && (right ? max >= br[0] - width * .09 : min <= bl[0] + width * .09);
  });
  if (!knownSide && !margin || width < 130) return;
  const edgeXs = margin?.quad.map(p => p[0] * raster.scale[0]) ?? [];
  const exteriorHint = knownSide ? (knownSide.quad[1][0] + knownSide.quad[2][0]) * raster.scale[0] / 2 : right ? Math.max(...edgeXs) : Math.min(...edgeXs);
  const sideHint = knownSide ? (knownSide.quad[0][0] + knownSide.quad[3][0]) * raster.scale[0] / 2 : right ? Math.min(...edgeXs) : Math.max(...edgeXs);
  const guessedHeight = Math.max(br[1] - tr[1], bl[1] - tl[1]);
  const guessedTop = right ? tr[1] : tl[1], guessedBottom = right ? br[1] : bl[1];
  const luma = (x: number, y: number) => lumaAt(raster, x, y) ?? 0;
  const apparentFlank = (exteriorHint - sideHint) * sign;
  const lowerRows = [.77, .83, .89, .95].map(fraction => guessedTop + fraction * (guessedBottom - guessedTop));
  const extendsIntoBackground = knownSide && apparentFlank >= width * .09 && lowerRows.every(y => {
    const outside = lumaAt(raster, exteriorHint + sign * 8, y);
    return outside !== undefined && [.24, .60].every(fraction =>
      Math.abs((lumaAt(raster, exteriorHint - sign * apparentFlank * fraction, y) ?? NaN) - outside) <= 18);
  });
  const confirmedTallFlank = knownSide && guessedHeight < width * .54 &&
    observeContinuousStockFlank(raster, exteriorHint, guessedTop, guessedBottom, width, sign);
  const traced = confirmedTallFlank || (extendsIntoBackground &&
    observeContinuousStockFlank(raster, exteriorHint, guessedTop, guessedBottom, width, sign, .44));
  const compressed = !!traced && traced.last-traced.first > Math.max(guessedHeight*1.46,width*.18) &&
    Math.max(Math.abs(traced.first-guessedTop),Math.abs(traced.last-guessedBottom)) > width*.067;
  const extended = !!traced && !confirmedTallFlank && extendsIntoBackground && guessedBottom - traced.last > Math.max(width * .09, guessedHeight * .18) &&
    Math.abs(guessedTop - traced.first) < width * .18 && traced.last - traced.first < guessedHeight * .84;
  const resized = compressed || extended;
  const yTop = resized ? traced!.first : guessedTop;
  const yBottom = resized ? traced!.last : guessedBottom;
  const height = resized ? yBottom-yTop : guessedHeight;
  const rows = Array.from({ length: 24 }, (_, i) => yTop + (yBottom - yTop) * (.24 + i * .50 / 23));
  const stockExit = (x: number) => {
    const shifts = rows.map(y => luma(x + sign*4,y) - luma(x-sign*4,y));
    const typical = median(shifts), polarity = Math.sign(typical);
    return shifts.filter(value=>value*polarity>=32).length >=rows.length*.82 ? Math.abs(typical) : 0;
  };
  let outside=resized?traced!.x:exteriorHint, misplaced=resized;
  if (!resized && knownSide && stockExit(exteriorHint)<38) {
    const candidates = Array.from({length:Math.round(width*.56)},(_,i)=>Math.round(exteriorHint-width*.28+i))
      .filter(x=>x>=6&&x<raster.width-6).map(x=>({x,quality:stockExit(x)})).sort((a,b)=>b.quality-a.quality);
    const ext=candidates[0];
    if (ext && ext.quality>=54 && Math.abs(ext.x-exteriorHint)>width*.031) { outside=ext.x; misplaced=true; }
  }
  const thinHint = compressed || (outside - sideHint)*sign < width * .065;
  const marginInner = thinHint ? outside - sign * width * .194 : sideHint;
  const search = width * (thinHint ? .168 : .114);
  const projected = (x: number, y: number) => (luma(x + sign * 4, y) + luma(x + sign * 2, y)) / 2;
  const diff = (x: number, y: number) => projected(x, y) - (luma(x - sign * 2, y) + luma(x - sign * 1, y)) / 2;
  let seamX: number | undefined, seamStrength = 7;
  for (let x = Math.round(marginInner - search); x <= marginInner + search; x++) {
    if ((outside - x) * sign < width * .055 || (outside - x) * sign > width * (knownSide ? .49 : .36)) continue;
    const changes = rows.map(y => diff(x, y)), typical = median(changes), polarity = Math.sign(typical);
    if (changes.filter(change => change * polarity >= 5).length < rows.length * .84) continue;
    const strength = Math.abs(typical) / (1 + Math.abs(x - marginInner) / width);
    if (strength > seamStrength) { seamX = x; seamStrength = strength; }
  }
  if (seamX === undefined) return;
  const seam = seamX, sideColor = median(rows.map(y => projected(seam, y))), difference = median(rows.map(y => diff(seam, y)));
  const join = (y: number) => Math.abs(projected(seam, y) - sideColor) <= Math.max(10, Math.min(28, Math.abs(difference) * .55)) &&
    diff(seam, y) * Math.sign(difference) >= Math.max(5, Math.abs(difference) * .45);
  const continuous = (test: (y: number) => boolean) => {
    const runs: number[][] = [];
    let current: number[] = [];
    for (let y = Math.max(2, Math.round(yTop - height * .26)); y <= Math.min(raster.height - 3, yBottom + (misplaced ? Math.max(height*.2,width*.26) : height*.2)); y++) {
      if (!test(y)) continue;
      if (current.length && y - current.at(-1)! > 9) { runs.push(current); current = []; }
      current.push(y);
    }
    runs.push(current);
    const run = runs.sort((a, b) => b.length - a.length)[0];
    return run.length > height * .55 ? [run[0], run.at(-1)!] as [number, number] : undefined;
  };
  const seamRun = continuous(join);
  if (!seamRun) return;
  let edgeX = Math.round(outside), quality = 40;
  if (!resized) {
    for (let x = Math.round(outside - width * .056); x <= outside + width * .056; x++) {
      const delta = median(rows.map(y => Math.abs(luma(x - sign * 3, y) - luma(x + sign * 3, y))));
      if (delta > quality) { edgeX = x; quality = delta; }
    }
  }
  const stock = median(rows.map(y => luma(edgeX - sign * 3, y)));
  const outer = resized ? [traced!.first,traced!.last] as [number,number] : continuous(y => Math.abs(luma(edgeX - sign * 3, y) - stock) <= 20 &&
    Math.abs(luma(edgeX + sign * 5, y) - stock) >= 46);
  if (!outer) return;
  const nearTop = native([seam + sign * .5, seamRun[0] - .5]), nearBottom = native([seam + sign * .5, seamRun[1] + .75]);
  const farTop = native([edgeX + sign * .75, outer[0] - .5]), farBottom = native([edgeX + sign * .75, outer[1] + .75]);
  const otherTop = right ? front.quad[0] : front.quad[1];
  let otherBase = right ? front.quad[3] : front.quad[2];
  const [baseX, baseY] = asRaster(otherBase);
  const baseRows = Array.from({ length: 16 }, (_, i) => baseY - height * (.09 + i * .012));
  let outsideStockX = Math.round(baseX), edgeQuality = 50;
  for (let x = Math.round(baseX - width * .045); x <= baseX + width * .045; x++) {
    const evidence = median(baseRows.map(y => Math.abs(luma(x - sign * 4, y) - luma(x + sign * 4, y))));
    if (evidence > edgeQuality) { outsideStockX = x; edgeQuality = evidence; }
  }
  let baseObserved = false;
  if (!resized && edgeQuality > 56) {
    const stock = median(baseRows.map(y => luma(outsideStockX + sign * 4, y)));
    const contrasts = Array.from({ length: Math.round(height * .27) }, (_, j) => Math.round(baseY - height * .14 + j)).filter(y =>
      Math.abs(luma(outsideStockX + sign * 4, y) - stock) <= 20 &&
      Math.abs(luma(outsideStockX - sign * 4, y) - stock) > 53);
    if (contrasts.length > height * .063) {
      otherBase = native([outsideStockX + sign * .5, contrasts.at(-1)! + .25]);
      baseObserved = true;
    }
  }
  if (!resized && !baseObserved) {
    const top = asRaster(otherTop)[1];
    const from = Math.max(0, Math.round(Math.max(top, seamRun[0] - height * .2) + height * .20));
    const to = Math.min(raster.height - 1, Math.round(seamRun[1] + height * .08));
    let best: { x: number; y: number; confidence: number } | undefined;
    for (let x = Math.round(baseX - width * .057); x <= baseX + width * .057; x++) {
      const rows = Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
      const good = rows.filter(y => Math.abs(luma(x - sign * 3, y) - luma(x + sign * 3, y)) >= 59);
      const stock = median(good.map(y => luma(x + sign * 3, y)));
      const evidence = good.filter(y => Math.abs(luma(x + sign * 3, y) - stock) <= 19);
      const base = evidence.at(-1);
      if (base === undefined || evidence.length < height * .22 || base <= top + height * .43 ||
        evidence.length < (base - evidence[0]) * .81) continue;
      const confidence = evidence.length * median(evidence.map(y => Math.abs(luma(x - sign * 3, y) - luma(x + sign * 3, y))));
      if (!best || confidence > best.confidence) best = { x, y: base, confidence };
    }
    if (best) otherBase = native([best.x + sign * .5, best.y + .25]);
  }
  if (!baseObserved) {
    const near = asRaster(nearBottom);
    const hint = asRaster(otherBase);
    if (extended) hint[1] -= guessedBottom - near[1];
    const registered = farFrontBase(raster, near, hint, height, sign, resized);
    if (resized && !registered) return;
    if (registered) otherBase = native(registered);
  }
  const occluded = resized || Math.abs(otherTop[0] - otherBase[0]) * raster.scale[0] > height * .08;
  const usableTop: Point = resized ? native(findCoveredFarTop(raster,asRaster(nearTop),asRaster(nearBottom),asRaster(otherBase))) :
    occluded ? [otherBase[0], otherTop[1]] : otherTop;
  const newFront: typeof front.quad = right ? [usableTop, nearTop, nearBottom, otherBase] : [nearTop, usableTop, otherBase, nearBottom];
  const side: typeof front.quad = [nearTop, farTop, farBottom, nearBottom];
  if (!compoundPhotoQuad(newFront) || !compoundPhotoQuad(side)) return;
  if (resized) {
    transferFrontFields(node,front.quad,newFront);
    recoverFrontColumns(raster,node,newFront);
  }
  front.quad = newFront;
  if (occluded) front.hidden = [...new Set([...(front.hidden ?? []), right ? 0 as const : 1 as const])];
  node.planes = [front, { face: right ? 'right' : 'left', quad: side }];
  node.facades = node.facades.filter(field => {
    if (field.kind !== 'fixed') return true;
    const u = field.quad.map(p => (p[0] * raster.scale[0] - seam) * sign);
    const outer = Math.max(...u), inner = Math.min(...u);
    return outer < 5 || outer < .68 * (outer - inner);
  }).map(field => {
    const crossesSide = field.quad.some(p => (p[0] * raster.scale[0] - seam) * sign >= -3);
    const quad = crossesSide ? field.quad.map(p => (p[0] * raster.scale[0] - seam) * sign >= -3 ? [nearTop[0], p[1]] as Point : p) as typeof field.quad : field.quad;
    return { ...field, quad };
  });
  const frontWidth = Math.max(newFront[1][0], newFront[2][0]) - Math.min(newFront[0][0], newFront[3][0]);
  const frontHeight = Math.max(newFront[2][1] - newFront[1][1], newFront[3][1] - newFront[0][1]);
  if (node.facades.some(field => field.kind === 'drawer') && node.facades.some(field => field.kind === 'open') && !node.facades.some(field => field.kind === 'door')) {
    registerOpenBayBoundary(raster, node.facades, newFront, sign);
    const opaque = node.facades.filter(field => {
      const width = Math.abs(field.quad[1][0] - field.quad[0][0]), height = Math.max(field.quad[2][1] - field.quad[1][1], field.quad[3][1] - field.quad[0][1]);
      return field.kind === 'fixed' && width >= frontWidth * .19 && height >= frontHeight * .65;
    });
    if (opaque.length === 1 && !node.facades.some(field => field.kind === 'door')) { opaque[0].kind = 'door'; opaque[0].inferredDoor = true; }
    if (!opaque.length && thinHint && !node.facades.some(field => field.kind === 'door')) {
      const scene = [...node.facades].sort((a, b) => a.quad[0][0] - b.quad[0][0]);
      const nearby = right ? scene[0] : scene.at(-1)!;
      const start = right ? newFront[0] : newFront[1], base = right ? newFront[3] : newFront[2];
      const seamTop = right ? nearby.quad[0] : nearby.quad[1], seamBase = right ? nearby.quad[3] : nearby.quad[2];
      const gap = Math.abs(seamBase[0] - base[0]);
      if (nearby.kind === 'open' && gap >= frontWidth * .16 && gap <= frontWidth * .43) {
        const rows = Array.from({ length: 12 }, (_, i) => .16 + i * .62 / 11).flatMap(fraction => {
          const left = [start[0] + fraction * (base[0] - start[0]), start[1] + fraction * (base[1] - start[1])];
          const right = [seamTop[0] + fraction * (seamBase[0] - seamTop[0]), seamTop[1] + fraction * (seamBase[1] - seamTop[1])];
          return [.25,.50,.75].map(t => luma((left[0] + t * (right[0] - left[0])) * raster.scale[0],
            (left[1] + t * (right[1] - left[1])) * raster.scale[1]));
        });
        const average = median(rows);
        const slab: typeof front.quad = right ? [start, seamTop, seamBase, base] : [seamTop, start, base, seamBase];
        if (compoundPhotoQuad(slab) && rows.filter(value => Math.abs(value - average) <= 12).length >= rows.length * .84) {
          let id = 'outer-door';
          for (let i = 2; node.facades.some(field => field.id === id); i++) id = 'outer-door-' + i;
          node.facades.push({ id, kind: 'door', quad: slab, inferredDoor: true });
        }
      }
    }
  }
  return (seamRun[1] - seamRun[0]) / height + (outer[1] - outer[0]) / height + Math.min(seamStrength, 35) / 60;
}

function cabinetVisibleSide(raster: Raster, node: CompoundPhotoPerception['assembly']['nodes'][number]) {
  if (node.kind !== 'casework') return false;
  const sides = (['left', 'right'] as const).flatMap(flank => {
    const candidate = structuredClone(node), measured = readCaseworkSide(raster, candidate, flank);
    return measured ? [{ candidate, measured }] : [];
  }).sort((a, b) => b.measured - a.measured);
  if (!sides[0]) return false;
  node.planes = sides[0].candidate.planes;
  node.facades = sides[0].candidate.facades;
  node.shelves = sides[0].candidate.shelves;
  return true;
}

function readOpenShelfEdges(raster: Raster, node: CompoundPhotoPerception['assembly']['nodes'][number]) {
  if (!node.shelves?.length) return;
  const blend = (a: Point, b: Point, t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const luma = (x: number, y: number) => lumaAt(raster, x * raster.scale[0], y * raster.scale[1]);
  for (const field of node.facades?.filter(field => field.kind === 'open') ?? []) {
    if (!node.shelves.some(shelf => shelf.faceId === field.id)) continue;
    let aperture = field.quad;
    const lines: { left: Point; right: Point; score: number; level: number; sign: number }[] = [];
    const examine = (left: Point, right: Point, level: number) => {
      const rows = Array.from({ length: 19 }, (_, j) => blend(left, right, .22 + j * .04)).flatMap(([x, y]) => {
        const samples = [-4, -2, 2, 4].map(d => luma(x, y + d));
        return samples.every(value => value !== undefined) ? [(samples[0]! + samples[1]! - samples[2]! - samples[3]!) / 2] : [];
      });
      const center = median(rows), sign = Math.sign(center);
      const coverage = rows.filter(v => v * sign >= 3).length / rows.length;
      if (coverage >= .63 && Math.abs(center) >= 6) lines.push({ left, right, score: Math.abs(center) * coverage, level, sign });
    };
    const scan = (adjust?: (left: Point, right: Point, level: number) => number[]) => {
      for (let i = 12; i <= 84; i++) {
        const t = i / 100, left = blend(aperture[0], aperture[3], t), right = blend(aperture[1], aperture[2], t);
        for (const y of adjust ? adjust(left, right, t) : [left[1]]) examine([left[0], y], right, t);
      }
    };
    const paired = () => {
      const shelves: typeof lines = [];
      for (const candidate of [...lines].sort((a, b) => b.score - a.score)) {
        if (shelves.some(shelf => Math.abs(shelf.level - candidate.level) <= .075)) continue;
        if (!lines.some(other => other.sign !== candidate.sign && Math.abs(other.level - candidate.level) <= .06 && other.score >= candidate.score * .35 &&
          Math.abs((other.right[1] - other.left[1]) - (candidate.right[1] - candidate.left[1])) <= 6)) continue;
        shelves.push(candidate);
      }
      return shelves;
    };
    scan();
    let shelves = paired();
    const cabinet = node.planes.find(plane => plane.face === 'front');
    if (!shelves.length && cabinet) {
      const [tl, tr, br, bl] = cabinet.quad;
      const left = median([field.quad[0][0], field.quad[3][0]]), right = median([field.quad[1][0], field.quad[2][0]]);
      const divided = node.facades?.some(other => {
        if (other.id === field.id) return false;
        const xs = other.quad.map(point => point[0]);
        return Math.min(right, Math.max(...xs)) - Math.max(left, Math.min(...xs)) > (right - left) * .5;
      });
      if (!divided && right - left > 35 && tr[0] - tl[0] > 70 && br[0] - bl[0] > 70) {
        // A solitary open bay spans the cabinet height. The visible shelf can be mistaken for the top of the bay.
        aperture = [[left, slopeAt(tl, tr, left)], [right, slopeAt(tl, tr, right)],
          [right, slopeAt(bl, br, right)], [left, slopeAt(bl, br, left)]];
        scan();
        shelves = paired();
      }
      if (br[0] - bl[0] >= 100) {
        const slope = (br[1] - bl[1]) / (br[0] - bl[0]);
        if (!shelves.length) scan((a, b, level) => {
          const escape = Math.abs(aperture[3][1] - aperture[0][1]) * .18;
          return [.12,.23,.34,.45,.56,.67,.78,.89,1].map(step => b[1] - (b[0] - a[0]) * slope * (step + level * .15))
            .filter(y => Math.abs(y - a[1]) <= escape);
        });
        shelves = paired();
      }
    }
    if (shelves.length) node.shelves = [...node.shelves.filter(shelf => shelf.faceId !== field.id), ...shelves.map(shelf => ({
      faceId: field.id, edge: [shelf.left, shelf.right] as [Point, Point],
    }))];
  }
}

function registerDrawerSeams(raster: Raster, node: CompoundPhotoPerception['assembly']['nodes'][number]) {
  const frame = node.planes.find(plane => plane.face === 'front')?.quad;
  const faces = node.facades?.filter(field => field.kind === 'drawer') ?? [];
  if (!frame || faces.length < 2 || faces.length > 8) return;
  const blend = (a: Point, b: Point, t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const width = frame[1][0] - frame[0][0];
  const columns = faces.map(face => [Math.min(face.quad[0][0], face.quad[3][0]), Math.max(face.quad[1][0], face.quad[2][0])]);
  const left = median(columns.map(x => x[0])), right = median(columns.map(x => x[1]));
  if (width < 100 || right - left < 45 || columns.some(column => Math.abs(column[0] - left) + Math.abs(column[1] - right) > (right - left) * .35)) return;
  const from = Math.max(0, (left - frame[0][0]) / width), to = Math.min(1, (right - frame[0][0]) / width);
  const top = [blend(frame[0], frame[1], from), blend(frame[0], frame[1], to)];
  const bottom = [blend(frame[3], frame[2], from), blend(frame[3], frame[2], to)];
  const byY = [...faces].sort((a, b) => a.quad[0][1] - b.quad[0][1]);
  const another = node.facades?.some(field => {
    if (field.kind === 'drawer') return false;
    const xs = field.quad.map(point => point[0]);
    return Math.min(right, Math.max(...xs)) - Math.max(left, Math.min(...xs)) > (right - left) * .47;
  });
  if (Math.abs(byY[0].quad[0][1] - top[0][1]) > (bottom[0][1] - top[0][1]) * .20 ||
    Math.abs(byY.at(-1)!.quad[3][1] - bottom[0][1]) > (bottom[0][1] - top[0][1]) * (another ? .14 : .35)) return;
  const dark = (x: number, y: number) => lumaAt(raster, x * raster.scale[0], y * raster.scale[1]) ?? NaN;
  const lines: { level: number; score: number }[] = [];
  for (let i = 19; i <= 181; i++) {
    const level = i / 200, a = blend(top[0], bottom[0], level), b = blend(top[1], bottom[1], level);
    const signals = Array.from({ length: 22 }, (_, j) => {
      const [x, y] = blend(a, b, .08 + j * .8 / 21);
      return (dark(x, y - 5) + dark(x, y + 5)) / 2 - dark(x, y);
    });
    const score = median(signals), coverage = signals.filter(signal => signal > 4).length / signals.length;
    if (score >= 5 && coverage >= .60) lines.push({ level, score: score * coverage });
  }
  const seams: number[] = [];
  for (const line of lines.sort((a, b) => b.score - a.score)) {
    if (!seams.some(level => Math.abs(line.level - level) < .07)) seams.push(line.level);
    if (seams.length === faces.length - 1) break;
  }
  if (seams.length !== faces.length - 1) return;
  const positions = [0, ...seams.sort((a, b) => a - b), 1];
  for (const [i, face] of byY.entries()) {
    const a = positions[i], b = positions[i + 1];
    face.quad = [blend(top[0], bottom[0], a), blend(top[1], bottom[1], a), blend(top[1], bottom[1], b), blend(top[0], bottom[0], b)];
  }
}

function registerBearingStrip(raster: Raster, observation: CompoundPhotoPerception) {
  const { nodes, relations } = observation.assembly;
  const grounded = new Set(relations.flatMap(relation => relation.kind === 'ground' ? [relation.nodeId] : []));
  const mounts = relations.filter((relation): relation is Extract<CompoundPhotoRelation, { kind: 'contact' }> =>
    relation.kind === 'contact' && (relation.axis ?? 'y') === 'y');
  const cases = nodes.filter(node => node.kind === 'casework');
  const candidates = nodes.filter(node => node.kind === 'worktop').flatMap(upper => {
    const anchored = mounts.some(link => link.upperId === upper.id && nodes.some(support =>
      support.kind === 'support' && support.id === link.lowerId && grounded.has(support.id)));
    return cases.flatMap(lower => {
      const known = mounts.find(link => link.upperId === upper.id && link.lowerId === lower.id);
      return known || anchored && grounded.has(lower.id) ? [{ lower, upper, known }] : [];
    });
  });
  for (const { lower, upper, known } of candidates) {
    const casework = lower?.planes.find(plane => plane.face === 'front'), worktop = upper?.planes.find(plane => plane.face === 'front');
    if (!casework || !worktop) continue;
    const left = Math.round(Math.min(casework.quad[0][0], casework.quad[3][0]));
    const end = Math.round(Math.max(worktop.quad[2][0], worktop.quad[3][0]));
    const run = end - left;
    if (run < 65) continue;
    const at = (x: number) => slopeAt(worktop.quad[3], worktop.quad[2], x);
    const nearBand = (x: number) => median([3,5,7,9,11].map(d => lumaAt(raster, x * raster.scale[0], (at(x) + d) * raster.scale[1]) ?? NaN));
    let darkRun = 0;
    for (let x = left; x < end - 8; x += 2) {
      if (nearBand(x) < 105) { darkRun += 2; continue; }
      if (darkRun >= run * .28 && [x + 2, x + 5, x + 8].every(q => nearBand(q) >= 165)) {
        const right = x - 1;
        const visibleBearing: [Point, Point] = [[left, at(left)], [right, at(right)]];
        if (known) known.visibleBearing = visibleBearing;
        else {
          const center = (left + right) / 2, bottom = slopeAt(casework.quad[0], casework.quad[1], center);
          const height = bottom - at(center);
          const continuous = height >= 6 && height < run * .7 && [0.3, 0.55, 0.8].every(fraction =>
            (lumaAt(raster, center * raster.scale[0], (at(center) + fraction * height) * raster.scale[1]) ?? 255) < 116);
          const joinsThroughRail = nodes.some(rail => rail.kind === 'screen' &&
            mounts.some(link => link.lowerId === rail.id && link.upperId === upper.id) &&
            relations.some(link => link.kind === 'contact' && link.axis !== undefined && link.axis !== 'y' &&
              (link.lowerId === rail.id && link.upperId === lower.id || link.lowerId === lower.id && link.upperId === rail.id)));
          if (continuous || joinsThroughRail) relations.push({ kind: 'contact', lowerId: lower.id, upperId: upper.id, axis: 'y',
            point: [center, at(center)], visibleBearing });
        }
        break;
      }
      darkRun = 0;
    }
  }
}

function markCoveredCabinetCorners(observation: CompoundPhotoPerception) {
  for (const join of observation.assembly.relations) {
    if (join.kind !== 'contact' || (join.axis ?? 'y') !== 'y') continue;
    const lower = observation.assembly.nodes.find(node => node.id === join.lowerId && node.kind === 'casework');
    const upper = observation.assembly.nodes.find(node => node.id === join.upperId && node.kind === 'worktop');
    const front = lower?.planes.find(plane => plane.face === 'front'), top = upper?.planes.find(plane => plane.face === 'top');
    if (!front || !top) continue;
    for (const index of [0, 1] as const) {
      const [x,y] = front.quad[index];
      const ridge = top.quad.map(p => p[0]);
      if (x < Math.min(...ridge) || x > Math.max(...ridge)) continue;
      const slopes = top.quad.flatMap((p, i) => {
        const next = top.quad[(i + 1) % 4];
        return x >= Math.min(p[0], next[0]) && x <= Math.max(p[0], next[0]) && Math.abs(p[0] - next[0]) >= 1 ? [slopeAt(p, next, x)] : [];
      });
      if (slopes.length >= 2 && y >= Math.min(...slopes) - 3 && y <= Math.max(...slopes) + 6)
        front.hidden = [...new Set([...(front.hidden ?? []), index])];
    }
  }
}

function measureApronJunctions(raster: Raster, observation: CompoundPhotoPerception) {
  const { nodes, relations } = observation.assembly;
  const links = relations.filter(link => link.kind === 'contact');
  for (const screen of nodes.filter(node => node.kind === 'screen')) {
    const face = screen.planes.find(plane => plane.face === 'front');
    const top = links.find(link => link.lowerId === screen.id &&
      nodes.some(node => node.id === link.upperId && node.kind === 'worktop'));
    if (!face || !top) continue;
    const neighbors = nodes.filter(node => node.kind === 'support' && node.profile &&
      links.some(link => link.lowerId === node.id && link.upperId === top.upperId));
    const [upperLeft, upperRight, lowerRight, lowerLeft] = face.quad;
    const width = Math.abs(lowerRight[0] - lowerLeft[0]);
    if (width < 100) continue;
    const bottomY = (x: number) => slopeAt(lowerLeft, lowerRight, x);
    const topY = (x: number) => slopeAt(upperLeft, upperRight, x);
    for (const end of [{ lower: 3, upper: 0, direction: -1 }, { lower: 2, upper: 1, direction: 1 }] as const) {
      const edge = face.quad[end.lower][0];
      const candidates = neighbors.flatMap(node => node.profile!.polygon.map(point => ({ point, supportId: node.id }))).filter(({point:[x, y]}) => {
        const change = (x - edge) * end.direction;
        return change >= -3 && change <= width * .10 && Math.abs(bottomY(x) - y) <= 7;
      }).sort((a, b) => Math.abs(a.point[0] - edge) - Math.abs(b.point[0] - edge));
      const candidate = candidates.find(({point:[x]}) => {
        const inside = Math.abs(x - edge) < 6 ? x - end.direction * 12 : edge;
        const contrasts = Array.from({ length: 7 }, (_, i) => {
          const sample = inside + (x - inside) * (i + 1) / 8;
          const y = bottomY(sample);
          const above = lumaAt(raster, sample * raster.scale[0], (y - 4) * raster.scale[1]) ?? NaN;
          const below = lumaAt(raster, sample * raster.scale[0], (y + 4) * raster.scale[1]) ?? NaN;
          return below - above;
        });
        return contrasts.filter(value => value >= 28).length >= 5;
      });
      if (candidate) {
        const x = candidate.point[0];
        face.quad[end.upper] = [x, topY(x)];
        face.quad[end.lower] = [x, bottomY(x)];
        screen.apronJunctions ??= [];
        screen.apronJunctions.push({ supportId:candidate.supportId, side:end.direction < 0 ? 'left' : 'right',
          point:face.quad[end.lower] });
      }
    }
  }
}

type Stripe = { point: Point; width: number; side: -1 | 1; strength: number };
type StripeColumn = { x: number; marks: Stripe[] };

/** A raised narrow member has a dark relief edge and a bright edge of its own against the same surface. */
function stripeColumn(raster: Raster, x: number, from: number, to: number, faceHeight: number): Stripe[] {
  const offset = Math.max(5, Math.min(10, Math.round(faceHeight * .09)));
  const reach = Math.max(2, Math.min(7, Math.round(faceHeight * .072)));
  const data = new Map<number, number>();
  const read = (y: number) => {
    if (!data.has(y)) data.set(y, lumaAt(raster, x, y) ?? NaN);
    return data.get(y)!;
  };
  const marks: Stripe[] = [];
  for (let y = Math.ceil(from); y <= Math.floor(to); y++) {
    const core = read(y);
    if (core > Math.min(read(y - 1), read(y + 1)) + 1) continue;
    for (const side of [-1, 1] as const) {
      const candidates = Array.from({ length: reach }, (_, i) => y + side * (i + 1));
      const crest = candidates.reduce((best, sample) => read(sample) > read(best) ? sample : best);
      const before = median([0, 1, 2].map(i => read(y - side * (offset + i))));
      const after = median([0, 1, 2].map(i => read(crest + side * (offset + i))));
      const surface = (before + after) / 2, shadow = surface - core, highlight = read(crest) - surface;
      if (Math.abs(before - after) > Math.max(11, surface * .26) || shadow < Math.max(7, surface * .17) ||
        highlight < Math.max(13, surface * .27) || shadow + highlight < 27 || !Number.isFinite(surface)) continue;
      let head = y, tail = crest;
      for (let i = 0; i < reach && read(head - side) < surface - 3.5; i++) head -= side;
      for (let i = 0; i < reach && read(tail + side) > surface + 7; i++) tail += side;
      const width = Math.abs(tail - head) + .65;
      if (width >= 1.65 && width <= Math.max(4.75, faceHeight * .14))
        marks.push({ point: [x, (head + tail) / 2], width, side, strength: Math.min(38, shadow) + Math.min(55, highlight) });
    }
  }
  const distinct: Stripe[] = [];
  for (const mark of marks.sort((a, b) => b.strength - a.strength)) {
    if (distinct.every(other => Math.abs(other.point[1] - mark.point[1]) > 1.7)) distinct.push(mark);
    if (distinct.length >= 5) break;
  }
  return distinct;
}

function followDiagonal(raster: Raster, columns: StripeColumn[], settings: {
  start: number; end: number; direction: -1 | 1; underside: [Point, Point]; height: number; step: number;
  shape: Point[];
}) {
  const { start, end, direction, underside, height, step, shape } = settings;
  const extent = Math.abs(end - start), at = (x: number) => (x - start) * direction;
  const undersideSlope = (underside[1][1] - underside[0][1]) / (underside[1][0] - underside[0][0]);
  const undersideY = (x: number) => slopeAt(...underside, x);
  const limit = Math.max(12, extent * .105);
  const ordered = direction === 1 ? columns : [...columns].reverse();
  let best: { marks: Stripe[]; side: Stripe['side']; score: number } | undefined;
  for (const [index, column] of ordered.entries()) {
    if (at(column.x) > extent * .34) break;
    for (const next of ordered.slice(index + 1)) {
      const dx = next.x - column.x;
      if (Math.abs(dx) < extent * .21) continue;
      for (const a of column.marks) for (const b of next.marks) {
        if (a.side !== b.side) continue;
        const slope = (b.point[1] - a.point[1]) / dx;
        if (Math.abs(slope) > 1.25 || (slope - undersideSlope) * direction >= -Math.max(.048, height / extent * .19)) continue;
        const lineY = (x: number) => a.point[1] + slope * (x - a.point[0]);
        const seat = start + (undersideY(start) - lineY(start)) / (slope - undersideSlope);
        if (at(seat) < extent * .28 || at(seat) > extent * 1.03 || !shape.some(point =>
          Math.abs(point[0] - start) <= limit && Math.abs(point[1] - lineY(point[0])) <= height * .49)) continue;
        const track = ordered.flatMap(column => {
          if (at(column.x) > at(seat) + step) return [];
          const mark = column.marks.find(mark => mark.side === a.side && Math.abs(mark.point[1] - lineY(column.x)) <= 1.85);
          return mark ? [mark] : [];
        });
        if (track.length < 9) continue;
        const covered = at(track.at(-1)!.point[0]) - at(track[0].point[0]);
        if (at(track[0].point[0]) > limit || covered < extent * .30 || at(seat) - at(track.at(-1)!.point[0]) > extent * .23 ||
          track.length < .76 * (covered / step + 1) || track.slice(1).some((mark, i) => at(mark.point[0]) - at(track[i].point[0]) > step * 3.25)) continue;
        const score = track.length * median(track.map(mark => mark.strength));
        if (!best || score > best.score) best = { marks: track, side: a.side, score };
      }
    }
  }
  if (!best) return;
  const line = fitStroke(best.marks.map(mark => mark.point)), width = median(best.marks.map(mark => mark.width));
  if (line.error / best.marks.length > 2.25 || median(best.marks.map(mark => Math.abs(mark.width - width))) > 1.65) return;
  const topX = start + (undersideY(start) - line.at(start)) / (line.slope - undersideSlope);
  if (at(topX) < extent * .28 || at(topX) > extent * 1.03) return;
  let startX = best.marks[0].point[0];
  for (let x = Math.round(startX); at(x) >= -limit; x -= direction) {
    const [first, second, third] = [0, 1, 2].map(step => {
      const column = x + direction * step, y = line.at(column);
      return stripeColumn(raster, column, y - 1.8, y + 1.8, height).some(mark => mark.side === best!.side && Math.abs(mark.point[1] - y) <= 2.1);
    });
    if (first && (second || third)) startX = x;
    if (Math.abs(x - startX) > 5) break;
  }
  const from: Point = [startX, line.at(startX)];
  const to: Point = [topX, undersideY(topX)];
  // Anchor the visible stripe to the actual support at that level, not to the nearest cabinet or a background seam.
  const intersects = shape.flatMap((a, i) => {
    const b = shape[(i + 1) % shape.length], y = from[1];
    return (a[1] < y) !== (b[1] < y) ? [a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1])] : [];
  });
  if (!intersects.length || Math.min(...intersects.map(x => Math.abs(x - startX))) > Math.max(8, extent * .053)) return;
  return { points: [from, to] as [Point, Point], width: width / Math.hypot(1, line.slope) };
}

function registerDiagonalBraces(raster: Raster, observation: CompoundPhotoPerception) {
  const { nodes, relations } = observation.assembly;
  const toRaster = ([x, y]: Point): Point => [x * raster.scale[0], y * raster.scale[1]];
  const toNative = ([x, y]: Point): Point => [x / raster.scale[0], y / raster.scale[1]];
  const links = relations.filter(link => link.kind === 'contact').filter(link => (link.axis ?? 'y') === 'y');
  for (const screen of nodes.filter(node => node.kind === 'screen')) {
    delete screen.braces;
    const front = screen.planes.find(plane => plane.face === 'front');
    const link = links.find(link => link.lowerId === screen.id && nodes.some(node => node.kind === 'worktop' && node.id === link.upperId));
    if (!front || !link) continue;
    const worktop = nodes.find(node => node.id === link.upperId)!;
    const rim = worktop.planes.find(plane => plane.face === 'front');
    const [a, b, c, d] = front.quad.map(toRaster);
    const underside = rim ? [toRaster(rim.quad[3]), toRaster(rim.quad[2])] as [Point, Point] : [a, b] as [Point, Point];
    const left = Math.max(a[0], d[0]), right = Math.min(b[0], c[0]), extent = right - left;
    const midpoint = (left + right) / 2, height = slopeAt(d, c, midpoint) - slopeAt(a, b, midpoint);
    if (extent < 100 || height < 20 || Math.abs(underside[1][0] - underside[0][0]) < 25) continue;
    const step = Math.max(3, Math.round(extent / 58));
    const columns: StripeColumn[] = [];
    for (let x = Math.ceil(left + step); x <= right - step; x += step) {
      const pad = Math.max(5, height * .063);
      columns.push({ x, marks: stripeColumn(raster, x, slopeAt(a, b, x) + pad, slopeAt(d, c, x) - pad, height) });
    }
    const braces: CompoundPhotoBrace[] = [];
    const supports = nodes.filter(node => node.kind === 'support' && node.profile &&
      links.some(link => link.lowerId === node.id && link.upperId === worktop.id));
    for (const support of supports) {
      const shape = support.profile!.polygon.map(toRaster);
      const refs = shape.filter(([x,y]) => y >= slopeAt(a,b,x) - 15 && y <= slopeAt(d,c,x) + 15);
      if (!refs.length) continue;
      const base = median(refs.map(point => point[0])), direction = base <= midpoint ? 1 : -1;
      const start = direction === 1 ? left : right, end = direction === 1 ? right : left;
      if (Math.abs(base - start) > extent * .22) continue;
      const proposal = followDiagonal(raster, columns, { start, end, direction, underside, height, step, shape });
      if (!proposal) continue;
      const [from, to] = proposal.points.map(toNative);
      const axis = interval(...proposal.points).across;
      const widthPx = proposal.width * Math.hypot(axis[0] / raster.scale[0], axis[1] / raster.scale[1]);
      braces.push({ source: 'raster', supportId: support.id, worktopId: worktop.id, endpoints: [from, to], widthPx });
      if (braces.length >= 4) break;
    }
    if (braces.length) screen.braces = braces;
  }
}

export async function registerCompoundPhoto(observation: CompoundPhotoPerception, bytes: Buffer, native: FastImageSize) {
  const frame = await sharp(bytes, { limitInputPixels: 40_000_000 }).rotate()
    .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: 'white' }).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const raster: Raster = { data: frame.data, width: frame.info.width, height: frame.info.height,
    scale: [frame.info.width / native.width, frame.info.height / native.height] };
  const span = Math.max(native.width, native.height);
  const result = structuredClone(observation);
  for (const [index, node] of result.assembly.nodes.entries()) {
    let worktopFromPixels = false;
    for (const plane of node.planes) {
      const original = plane.quad;
      const worktop = node.kind === 'worktop' && plane.face === 'top', cabinet = node.kind === 'casework';
      const silhouette = worktop ? worktopFromSilhouette(raster, original) : undefined;
      if (silhouette) worktopFromPixels = true;
      const measured = silhouette ?? alignPolygon(raster, original, worktop || cabinet || node.kind === 'screen', cabinet && plane.face !== 'top', worktop);
      // A guessed hidden vertex may be propagated to a physical edge, but cannot claim new pixel evidence.
      plane.quad = measured as typeof plane.quad;
    }
    alignSharedCorners(observation.assembly.nodes[index], node, span);
    for (const [i, plane] of node.planes.entries()) {
      if (!compoundPhotoQuad(plane.quad)) plane.quad = observation.assembly.nodes[index].planes[i].quad;
    }
    if (worktopFromPixels) {
      const top = node.planes.find(plane => plane.face === 'top')!;
      node.planes = node.planes.filter(plane => {
        if (plane.face === 'top') return true;
        const edge = plane.face === 'front' ? [top.quad[0], top.quad[1]] : plane.face === 'left' ? [top.quad[0], top.quad[3]] : [top.quad[1], top.quad[2]];
        return edge.every((corner, i) => Math.hypot(corner[0] - plane.quad[i][0], corner[1] - plane.quad[i][1]) <= span * .018);
      });
      let rim = visibleWorktopRim(raster, top.quad);
      if (!rim) {
        const tips = registerWorktopTips(raster, top.quad.map(([x,y]): Point => [x * raster.scale[0], y * raster.scale[1]]));
        const measured = tips.map(([x,y]): Point => [x / raster.scale[0], y / raster.scale[1]]) as typeof top.quad;
        if (compoundPhotoQuad(measured)) {
          rim = visibleWorktopRim(raster, measured, 12);
          if (rim) top.quad = measured;
        }
      }
      if (rim && compoundPhotoQuad([rim[0], rim[1], top.quad[2], top.quad[3]])) {
        top.quad[0] = rim[0];
        top.quad[1] = rim[1];
        node.planes = node.planes.filter(plane => plane.face !== 'front');
        node.planes.push({ face: 'front', quad: rim });
      } else {
        node.planes = node.planes.filter(plane => {
          if (plane.face === 'top') return true;
          const [a, b, c, d] = plane.quad;
          const first = Math.hypot(a[0]-d[0],a[1]-d[1]), second = Math.hypot(b[0]-c[0],b[1]-c[1]);
          return Math.max(first,second) < Math.max(8,Math.min(first,second)*2.5);
        });
      }
    }
    if (node.profile) node.profile.polygon = alignPolygon(raster, node.profile.polygon, false);
    for (const field of node.facades ?? []) field.quad = alignPolygon(raster, field.quad, false) as typeof field.quad;
    const verifiedCabinet = cabinetVisibleSide(raster, node);
    if (verifiedCabinet) {
      const coupled = result.assembly.relations.some(link => link.kind === 'contact' && link.lowerId === node.id &&
        result.assembly.nodes.some(top => top.id === link.upperId && top.kind === 'worktop'));
      const grounded = result.assembly.relations.some(link => link.kind === 'ground' && link.nodeId === node.id);
      if (coupled && !grounded && !/подвес|настенн|wall.mounted/iu.test(node.name + ' ' + (node.finish.description ?? '')))
        result.assembly.relations.push({ kind: 'ground', nodeId: node.id });
    }
    registerDrawerSeams(raster, node);
    readOpenShelfEdges(raster, node);
  }
  repairRegisteredScreen(result, observation, raster);
  await groundSupportSilhouette(result, raster);
  measureApronJunctions(raster, result);
  registerDiagonalBraces(raster, result);
  registerBearingStrip(raster, result);
  markCoveredCabinetCorners(result);
  return result;
}
