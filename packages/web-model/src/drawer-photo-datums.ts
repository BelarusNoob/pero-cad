import { topFingerGripDefaults } from './edge-recess.js';

type Pixels = { data: Buffer; width: number; height: number };
type Box = [number, number, number, number];
type DrawerElevation = { topPx: number; bottomPx: number; imageHeightPx: number };
export type DrawerPhotoDatums = { widthPx: number; aboveBottomPx: number[]; elevation?: DrawerElevation };

function luma(p: Pixels, x: number, y: number) {
  const i = (y * p.width + x) * 3;
  return .299 * p.data[i] + .587 * p.data[i + 1] + .114 * p.data[i + 2];
}

function plan(p: Pixels, center: number, left: number, right: number) {
  const positions = Array.from({ length: 43 }, (_, i) => Math.round(left + (right - left) * (i + .5) / 43));
  return (start: number, finish: number, x: number) => {
    let total = 0;
    for (let step = start; step <= finish; step++) {
      total += luma(p, positions[x], center + step);
    }
    return total / (finish - start + 1);
  };
}

export function drawerSideTermination(p: Pixels, x: number, center: number, margin: number, inward: 1 | -1, down: 1 | -1) {
  if (x < 4 || x > p.width - 5) return;
  // Measure against the actual side line. A side patch farther inside the
  // cabinet can meet the rear edge of the top several pixels earlier.
  const edge = (y: number) => (luma(p, x + inward, y) + luma(p, x + 2 * inward, y) -
    luma(p, x - 2 * inward, y) - luma(p, x - 3 * inward, y)) / 2;
  const average = (y: number, direction: number, from: number, to: number) => {
    let total = 0;
    for (let distance = from; distance <= to; distance++) total += edge(y + direction * distance);
    return total / (to - from + 1);
  };
  const candidates: { y: number; score: number }[] = [];
  for (let y = Math.max(11, Math.ceil(center - margin)); y <= Math.min(p.height - 12, center + margin); y++) {
    const interior = average(y, down, 2, 5), exterior = average(y, -down, 2, 5);
    const continued = average(y, down, 6, 11), background = average(y, -down, 6, 11);
    const step = Math.abs(interior), sign = Math.sign(interior), loss = sign * (interior - exterior);
    if (step < 13 || continued * sign < Math.max(10, step * .56) ||
        Math.max(Math.abs(exterior), Math.abs(background)) > step * .65 + 2 || loss < Math.max(9, step * .42)) continue;
    const local = sign * (average(y, down, 0, 1) - average(y, -down, 1, 2));
    const score = loss + Math.max(0, local) * .8;
    candidates.push({ y, score });
  }
  const [best, ...others] = candidates.sort((a, b) => b.score - a.score);
  if (!best || others.some(item => Math.abs(item.y - best.y) > 4 && item.score > best.score * .87)) return;
  return best.y;
}

function drawerElevation(p: Pixels, frame: Box, columns: Box, ground: number): DrawerElevation | undefined {
  const height = ground - frame[1], margin = Math.max(8, Math.min(33, height * .095));
  const at = (center: number, search: number, down: 1 | -1) => [
    drawerSideTermination(p, columns[0], center, search, 1, down),
    drawerSideTermination(p, columns[3], center, search, -1, down),
  ] as const;
  const [upperLeft, upperRight] = at(frame[1], margin, 1);
  const [lowerLeft, lowerRight] = at(ground, Math.max(5, Math.min(10, height * .026)), -1);
  const tolerance = Math.max(3, height * .017);
  if (upperLeft === undefined || upperRight === undefined || lowerLeft === undefined || lowerRight === undefined ||
      Math.abs(upperLeft - upperRight) > tolerance || Math.abs(lowerLeft - lowerRight) > tolerance ||
      Math.max(Math.abs(ground - lowerLeft), Math.abs(ground - lowerRight)) > tolerance) return;
  return { topPx: (upperLeft + upperRight) / 2, bottomPx: (lowerLeft + lowerRight) / 2, imageHeightPx: p.height };
}

/** Observe only repeated narrow gaps across a verified near-frontal run of drawers. */
export function measureDrawerPhotoDatums(p: Pixels, frame: Box, columns: Box, count: number): DrawerPhotoDatums | undefined {
  const widthPx = columns[3] - columns[0], height = frame[3] - frame[1], inside = columns[2] - columns[1];
  const left = columns[1] + inside * .09, right = columns[2] - inside * .09;
  if (height < 125 || inside < 70 || widthPx < 100 || count < 2 || count > 12 || left < 0 || right >= p.width) return;
  const margin = Math.max(7, Math.min(28, height * .084));
  let bottom: number | undefined, groundScore = 0;
  for (let y = Math.max(11, Math.ceil(frame[3] - margin)); y <= Math.min(p.height - 12, frame[3] + margin); y++) {
    const tone = plan(p, y, left, right), jumps: number[] = [];
    for (let x = 0; x < 43; x++) {
      const above = tone(-5, -2, x), below = tone(2, 5, x), jump = below - above;
      if (Math.abs(jump) >= 14 && Math.abs(tone(-10, -7, x) - above) <= 10 &&
          Math.abs(tone(7, 10, x) - below) <= Math.max(11, Math.abs(jump) * .52)) jumps.push(jump);
    }
    const consistent = Math.max(jumps.filter(value => value > 0).length, jumps.filter(value => value < 0).length);
    if (consistent < 33) continue;
    const score = jumps.reduce((sum, jump) => sum + Math.min(38, Math.abs(jump)), 0) / (1 + Math.abs(y - frame[3]) * .019);
    if (score > groundScore) { bottom = y; groundScore = score; }
  }
  if (bottom === undefined) return;
  const elevation = drawerElevation(p, frame, columns, bottom);
  const caseTop = elevation?.topPx ?? frame[1], datum = elevation?.bottomPx ?? bottom;
  const caseHeight = datum - caseTop;
  const candidates: { y: number; score: number }[] = [];
  // The approximate box can start on the first finger pull. Both independently measured side ends locate the actual top.
  const top = Math.max(11, Math.ceil(caseTop + Math.max(6, caseHeight * .018)));
  for (let y = top; y < datum - Math.max(8, caseHeight * .045); y++) {
    const tone = plan(p, y, left, right), valley: number[] = [];
    for (let x = 0; x < 43; x++) {
      const above = tone(-9, -5, x), below = tone(6, 10, x), measured = Math.min(above, below) - tone(-1, 1, x);
      if (measured >= Math.max(13, Math.min(above, below) * .20)) valley.push(measured);
    }
    if (valley.length >= 32) candidates.push({ y, score: valley.reduce((sum, amount) => sum + Math.min(55, amount), 0) / 43 });
  }
  const peaks: typeof candidates = [];
  for (const candidate of candidates.sort((a, b) => b.score - a.score)) {
    if (peaks.every(other => Math.abs(candidate.y - other.y) >= Math.max(8, caseHeight * .038))) peaks.push(candidate);
  }
  if (peaks.length !== count) return;
  const seams = peaks.sort((a, b) => a.y - b.y);
  if (seams[0].y - caseTop > caseHeight * .22 || seams.at(-1)!.y - seams[0].y < caseHeight * .45) return;
  return { widthPx, aboveBottomPx: seams.map(mark => datum - mark.y), ...(elevation && { elevation }) };
}

/** Keep the allowed J entrance and place its centre at the observed levels. */
export function locateRearGripRows(photo: DrawerPhotoDatums, width: number, height: number, stock: number, gap: number) {
  const scale = width / photo.widthPx, approach = topFingerGripDefaults.minimumGap + 1;
  const optical = photo.aboveBottomPx.map(value => value * scale);
  const rail = height - optical[0] - approach / 2;
  const cuts = optical.slice(1).reverse().map(value => value + (approach - gap) / 2);
  const levels = [0, ...cuts, height], heights = levels.slice(1).map((limit, index) => limit - levels[index]);
  const minFace = topFingerGripDefaults.drop + Math.max(20, stock) + approach + gap + 4;
  if (rail < stock || rail > height * .2 || heights.some((value, index) => value - (index === heights.length - 1 ? rail : 0) <= minFace)) return;
  return { heights, topRail: rail };
}
