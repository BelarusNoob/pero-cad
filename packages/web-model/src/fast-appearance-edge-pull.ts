import type { FastPerception } from './fast-perception.js';
import { documentedDoorPushSides, readConstructionInstructions } from './construction-evidence.js';

type Block = FastPerception['blocks'][number];
type Face = Block['faces'][number];
type Box = Face['bbox'];
type Pixels = { data: Buffer; width: number; height: number };
type Channel = { left: number; right: number; center: number };

const width = (box: Box) => box[2] - box[0];
const height = (box: Box) => box[3] - box[1];
function quantile(values: number[], fraction: number) {
  values.sort((a, b) => a - b);
  return values[Math.floor((values.length - 1) * fraction)];
}
function luma(p: Pixels, x: number, y: number) {
  const i = (y * p.width + x) * 3;
  return (299 * p.data[i] + 587 * p.data[i + 1] + 114 * p.data[i + 2]) / 1000;
}

function findJoint(p: Pixels, expected: number, top: number, bottom: number, search: number, axis: 0 | 1 = 0, continuous = false) {
  const stride = Math.max(2, Math.floor((bottom - top) / 130));
  const limit = axis === 0 ? p.width : p.height;
  const sample = axis === 0 ? (at: number, along: number) => luma(p, at, along) : (at: number, along: number) => luma(p, along, at);
  let best: { x: number; score: number } | undefined;
  for (let x = Math.max(7, Math.floor(expected - search)); x <= Math.min(limit - 8, Math.ceil(expected + search)); x++) {
    let hits = 0, rows = 0, strength = 0;
    const bands = [0, 0, 0], scanned = [0, 0, 0];
    for (let y = top; y < bottom; y += stride) {
      const dark = sample(x, y);
      const side = Math.min((sample(x - 4, y) + sample(x - 6, y)) / 2, (sample(x + 4, y) + sample(x + 6, y)) / 2);
      const rise = side - dark;
      const third = Math.min(2, Math.floor(3 * (y - top) / (bottom - top)));
      if (rise >= 11) { hits++; strength += Math.min(70, rise); bands[third]++; }
      scanned[third]++;
      rows++;
    }
    const score = strength / (rows * (1 + .012 * Math.abs(x - expected)));
    if (continuous && (hits < rows * .57 || bands.some((n, i) => n < scanned[i] * .34))) continue;
    if (hits >= rows * .40 && score >= 8 && (!best || score > best.score)) best = { x, score };
  }
  return best?.x;
}

function readChannel(p: Pixels, x: number, y: number, reach: number): Channel | undefined {
  const side = (direction: number) => quantile([reach + 3, reach + 5, reach + 8, reach + 10, reach + 13]
    .map(offset => luma(p, x + direction * offset, y)), .5);
  const left = side(-1), right = side(1);
  const drop = (column: number) => (column < x ? left : column > x ? right : Math.min(left, right)) - luma(p, column, y);
  const limit = Math.max(10, Math.min(left, right) * .08);
  const center = [x, x - 1, x + 1, x - 2, x + 2].find(column => drop(column) >= limit);
  if (center === undefined) return;
  let start = center, end = center;
  // Follow a dark band directly connected to the joint. An isolated weak edge
  // pixel may be antialiasing; a light strip separates an internal groove.
  const connected = (column: number, step: number) => drop(column) >= limit ||
    (drop(column) >= limit * .6 && drop(column + step) >= limit);
  while (start > x - reach && connected(start - 1, -1)) start--;
  while (end < x + reach && connected(end + 1, 1)) end++;
  if (start === x - reach || end === x + reach) return;
  return { left: start, right: end + 1, center };
}

function horizontalBoundary(p: Pixels, x: number, y: number, leafWidth: number, reach: number) {
  if (y < 4 || y > p.height - 5) return false;
  const offsets = [.23, .29, .35, .42, .50, .53].map(fraction => Math.max(reach + 6, Math.round(leafWidth * fraction)));
  return [1, -1].every(direction => {
    const changes = offsets.flatMap(offset => {
      const column = x + direction * offset;
      return column < 0 || column >= p.width ? [] : [luma(p, column, y + 3) - luma(p, column, y - 3)];
    });
    return changes.length >= 4 && [1, -1].some(sign => changes.filter(value => sign * value >= 17).length >= .67 * changes.length);
  });
}

/** Measure a bilateral widening along a pre-identified meeting joint in source pixels. */
function measure(p: Pixels, left: Box, right: Box, hint: Box | undefined, unmarked = false): {box:Box;jointWidth:number}|undefined {
  const top = Math.max(left[1], right[1]), bottom = Math.min(left[3], right[3]);
  const h = bottom - top, w = Math.min(width(left), width(right));
  if (h < 55 || w < 34) return;
  const search = Math.max(4, Math.min(27, Math.ceil(w * .115)));
  const x = findJoint(p, (left[2] + right[0]) / 2, Math.max(1, top + 2), Math.min(p.height - 2, bottom - 2), search);
  if (x === undefined) return;
  const reach = Math.max(6, Math.min(28, Math.floor(w * .13)));
  if (x <= reach + 13 || x >= p.width - reach - 13) return;
  const first = Math.max(1, top + 1), last = Math.min(p.height - 2, bottom - 1);
  const rows = Array.from({ length: last - first + 1 }, (_, i) => readChannel(p, x, i + first, reach));
  const visible = rows.filter((row): row is Channel => !!row);
  if (visible.length < h * .58) return;
  const regularWidth = quantile(visible.map(row => row.right - row.left), .34);
  const narrow = (row: Channel | undefined) => !!row && row.right - row.left <= regularWidth + 2;
  const baseline = visible.filter(narrow);
  if (baseline.length < h * .22 || regularWidth >= reach * .46) return;
  const normalLeft = quantile(baseline.map(row => row.center - row.left), .7);
  const normalRight = quantile(baseline.map(row => row.right - row.center - 1), .7);
  const growth = Math.max(2, Math.floor(w * .012));
  const widened = (row: Channel | undefined) => {
    if (!row) return false;
    const l = row.center - row.left - normalLeft, r = row.right - row.center - 1 - normalRight;
    return l >= growth && r >= growth && row.right - row.left >= regularWidth + 2 * growth &&
      (!unmarked || Math.min(l, r) * 2.25 >= Math.max(l, r));
  };
  const interval = Math.max(7, Math.round(h * .034));
  const narrowEnd = (from: number, to: number) => rows.slice(Math.max(0, from), Math.min(rows.length, to)).filter(narrow).length >= interval * .64;
  function meetsBoundary(y: number, boundary: number) {
    if (Math.abs(y - boundary) <= Math.max(3, h * .012)) return true;
    if (Math.abs(y - boundary) > h * .085) return false;
    return [-2, -1, 0, 1, 2].some(offset => horizontalBoundary(p, x!, y + offset, w, reach));
  }
  const found: Box[] = [];
  let start = -1, end = -1, count = 0;
  for (let i = 0; i <= rows.length + 3; i++) {
    if (widened(rows[i])) {
      if (start < 0) start = i;
      end = i;
      count++;
    } else if (start >= 0 && i - end > 3) {
      const length = end - start + 1, y0 = first + start, y1 = first + end + 1;
      const before = narrowEnd(start - interval - 2, start - 2), after = narrowEnd(end + 3, end + 3 + interval);
      if (length >= Math.max(14, h * .105) && length <= h * .71 && count >= length * .84 &&
          (before && after || before && meetsBoundary(y1, bottom) || after && meetsBoundary(y0, top))) {
        const inside = rows.slice(start + Math.floor(length * .16), end - Math.floor(length * .16) + 1)
          .filter((row): row is Channel => widened(row));
        if (inside.length) found.push([quantile(inside.map(row => row.left), .5), y0,
          quantile(inside.map(row => row.right), .5), y1]);
      }
      start = -1; end = -1; count = 0;
    }
  }
  if (found.length === 1) return {box:found[0],jointWidth:regularWidth};
  if (hint) {
    const supported = found.filter(box => Math.min(box[3], hint[3]) - Math.max(box[1], hint[1]) >= Math.min(height(box), height(hint)) * .35);
    if (supported.length === 1) return {box:supported[0],jointWidth:regularWidth};
  }
}

function pixels(box: Box, p: Pixels): Box {
  return box.map((value, i) => Math.round(value / 1000 * (i % 2 ? p.height : p.width))) as Box;
}

const intersection = (a: Box, b: Box, axis: 0 | 1) => Math.max(0, Math.min(a[axis + 2], b[axis + 2]) - Math.max(a[axis], b[axis]));
type ObservedFace = { face: Face; box: Box };

function sameDoorRow(a: Box, b: Box) {
  const h = Math.min(height(a), height(b));
  return Math.abs(a[1] - b[1]) <= h * .08 && Math.abs(a[3] - b[3]) <= h * .08;
}

function sameFacing(p: Pixels, a: Box, b: Box, top: number, bottom: number) {
  const color = (box: Box, y: number) => {
    const samples = [.24, .49, .74].map(t => ((y * p.width + Math.round(box[0] + width(box) * t)) * 3));
    return [0, 1, 2].map(channel => samples.reduce((sum, index) => sum + p.data[index + channel], 0) / samples.length);
  };
  let support = 0, rows = 0;
  for (let y = top; y < bottom; y += Math.max(3, Math.floor((bottom - top) / 65))) {
    const [ar, ag, ab] = color(a, y), [br, bg, bb] = color(b, y);
    if (Math.abs(.3 * (ar - br) + .59 * (ag - bg) + .11 * (ab - bb)) <= 34 &&
        Math.abs(ar - ag - br + bg) <= 12 && Math.abs(ag - ab - bg + bb) <= 12) support++;
    rows++;
  }
  return rows > 0 && support >= rows * .69;
}

function separatingEdge(p: Pixels, edge: number, top: number, bottom: number, radius: number) {
  if (findJoint(p, edge, top, bottom, radius) !== undefined) return true;
  for (let x = Math.max(6, edge - radius); x <= Math.min(p.width - 7, edge + radius); x++) {
    let positive = 0, negative = 0, rows = 0;
    for (let y = top; y < bottom; y += Math.max(3, Math.floor((bottom - top) / 80))) {
      const delta = (luma(p, x + 4, y) + luma(p, x + 6, y) - luma(p, x - 4, y) - luma(p, x - 6, y)) / 2;
      if (delta >= 15) positive++;
      if (delta <= -15) negative++;
      rows++;
    }
    if (rows && Math.max(positive, negative) >= rows * .57) return true;
  }
  return false;
}

function sharedHorizontalEdge(p: Pixels, joint: number, box: Box, w: number) {
  const radius = Math.max(4, Math.min(21, Math.ceil(height(box) * .025)));
  for (const at of [box[1], box[3]]) for (let y = at - radius; y <= at + radius; y++)
    if (horizontalBoundary(p, joint, y, w, Math.max(6, Math.min(25, Math.floor(w * .11))))) return true;
  return false;
}

function pullFitsLeaf(pull: Face['pull'], leaf: Face) {
  if (!pull?.bbox || pull.kind === 'recessed') return true;
  const center = (pull.bbox[0] + pull.bbox[2]) / 2;
  return center >= leaf.bbox[0] && center < leaf.bbox[2];
}

function inheritDoorPresentation(leaf: Face, pair: Face) {
  if (!leaf.finish && pair.finish) leaf.finish = pair.finish;
  if (!leaf.pull && pair.pull && pullFitsLeaf(pair.pull, leaf)) leaf.pull = { ...pair.pull };
}

function requestedDoorRepeat(brief: string) {
  const directions = new Set<'x' | 'y'>();
  for (const clause of brief.split(/[.;!?\n]/u)) {
    if (!/двер|створк|фасад|\bdoors?\b/iu.test(clause) || /(?:^|\s)не\s/iu.test(clause)) continue;
    if (/друг\s+над\s+друг\p{L}*|од(?:ин|на)\s+над\s+друг\p{L}*|в\s+два\s+яруса|\bstacked\b/iu.test(clause)) directions.add('y');
    if (/друг\s+рядом\s+с\s+друг\p{L}*|бок\s+о\s+бок|в\s+один\s+горизонтальн\p{L}*\s+ряд|\bside[- ]by[- ]side\b/iu.test(clause)) directions.add('x');
  }
  return directions.size === 1 ? [...directions][0] : undefined;
}

function transverseJoint(p: Pixels, box: Box) {
  const inset = Math.max(3, Math.round(width(box) * .08));
  return findJoint(p, (box[1] + box[3]) / 2, box[0] + inset, box[2] - inset,
    Math.max(4, Math.min(24, Math.ceil(height(box) * .07))), 1, true);
}

/** A repeat can describe the whole group or just its representative leaf. Recover the latter only with independent borders. */
function normalizeRepeatedDoorPairs(block: Block, p: Pixels, brief: string) {
  const housing = pixels(block.bbox, p);
  const requested = requestedDoorRepeat(brief);
  for (const face of [...block.faces]) {
    if (face.kind !== 'door' || face.count !== 2) continue;
    const box = pixels(face.bbox, p), w = width(box), h = height(box);
    if (w < 36 || h < 60 || box[0] < 0 || box[2] > p.width) continue;
    const stacked = face.repeat === 'y', cross = transverseJoint(p, box);
    if (stacked && (requested === 'y' || cross !== undefined)) continue;
    const top = Math.max(1, box[1] + Math.round(h * .04)), bottom = Math.min(p.height - 2, box[3] - Math.round(h * .04));
    const peers = block.faces.filter(other => other !== face).map(other => ({ face: other, box: pixels(other.bbox, p) }));
    const single = peers.filter(peer => peer.face.kind === 'door' && (peer.face.count ?? 1) === 1 && sameDoorRow(box, peer.box));
    const center = (box[0] + box[2]) / 2;
    const inner = findJoint(p, center, top, bottom, Math.max(3, Math.min(18, Math.ceil(w * .065))), 0, stacked || cross !== undefined);
    if (inner !== undefined && (!stacked || sameFacing(p, [box[0], box[1], inner, box[3]], [inner, box[1], box[2], box[3]], top, bottom) &&
        sharedHorizontalEdge(p, inner, box, Math.min(inner - box[0], box[2] - inner)))) {
      if (stacked) face.repeat = 'x';
      // Independently labeled halves take precedence over a redundant group annotation.
      const margin = Math.max(3, w * .055);
      const left = single.filter(peer => Math.abs(peer.box[0] - box[0]) <= margin && Math.abs(peer.box[2] - inner) <= margin);
      const right = single.filter(peer => Math.abs(peer.box[0] - inner) <= margin && Math.abs(peer.box[2] - box[2]) <= margin);
      if (left.length <= 1 && right.length <= 1 && (left.length || right.length)) {
        for (const peer of [...left, ...right]) inheritDoorPresentation(peer.face, face);
        if (left.length && right.length) {
          block.faces = block.faces.filter(other => other !== face);
        } else {
          face.count = 1;
          delete face.repeat;
          const declaredEdge = left.length ? left[0].box[2] : right[0].box[0];
          face.bbox[left.length ? 0 : 2] = Math.round(declaredEdge * 1000 / p.width);
          if (!pullFitsLeaf(face.pull, face)) delete face.pull;
        }
      }
      continue;
    }

    const margin = Math.max(3, w * .035), search = Math.max(4, Math.min(17, Math.ceil(w * .075)));
    const fits: { edge: 0 | 2; far: number; declared?: ObservedFace }[] = [];
    for (const edge of [0, 2] as const) {
      const direction = edge === 2 ? 1 : -1, start = box[edge];
      if (direction * (housing[edge] - start) < w * .72) continue;
      const joint = findJoint(p, start, top, bottom, search, 0, stacked || cross !== undefined);
      if (joint === undefined) continue;
      const nearby = single.filter(peer => Math.abs(peer.box[2 - edge] - joint) <= search &&
        width(peer.box) >= w * .76 && width(peer.box) <= w * 1.24);
      if (nearby.length > 1) continue;
      const declared = nearby[0];
      const occupied = peers.filter(peer => peer !== declared && intersection(peer.box, box, 1) > Math.min(height(peer.box), h) * .58 &&
        direction * (peer.box[2 - edge] - joint) >= -margin);
      const distances = occupied.map(peer => direction * (peer.box[2 - edge] - joint));
      const distance = declared ? direction * (declared.box[edge] - joint) : Math.min(direction * (housing[edge] - joint), ...distances);
      if (distance < w * .76 || distance > w * 1.24) continue;
      const far = joint + direction * distance;
      if (far < 0 || far > p.width || direction * (far - housing[edge]) > margin) continue;
      const mate: Box = edge === 2 ? [joint, box[1], far, box[3]] : [far, box[1], joint, box[3]];
      const overlap = (area: Box) => intersection(mate, area, 0) > margin && intersection(mate, area, 1) > Math.min(height(area), h) * .5;
      if (peers.some(peer => peer !== declared && overlap(peer.box)) || block.pockets?.some(pocket => overlap(pixels(pocket.opening, p)))) continue;
      if (!sameFacing(p, box, mate, top, bottom)) continue;
      if (!declared && (!separatingEdge(p, far, top, bottom, search) || !sharedHorizontalEdge(p, joint, box, Math.min(w, distance)))) continue;
      fits.push({ edge, far, declared });
    }
    if (fits.length !== 1) {
      if (!stacked && !fits.length && cross !== undefined && requested !== 'x') face.repeat = 'y';
      continue;
    }
    const { edge, far, declared } = fits[0];
    if (declared) {
      face.count = 1;
      delete face.repeat;
      inheritDoorPresentation(declared.face, face);
    } else {
      face.bbox[edge] = Math.round(far * 1000 / p.width);
      if (stacked) face.repeat = 'x';
    }
  }
}

function compatible(face: Face, edge: 'left' | 'right') {
  const p = face.pull;
  return !p || p.kind === 'recessed' && p.form !== 'projecting' && p.form !== 'seam' &&
    !(p.evidence === 'brief' && p.milling === 'face-groove') &&
    (!p.openEdge || p.openEdge === 'free' || p.openEdge === edge || p.openEdge === 'bottom' && p.evidence !== 'brief');
}

export function requestsPhotographicDoorMilling(brief: string) {
  if (/без\s+фрезеровк|не\s+фрезеру|\bno\s+milling\b/iu.test(brief)) return false;
  const demand = readConstructionInstructions(brief).pulls.filter(pull => pull.target !== 'drawers').at(-1);
  if (demand) return demand.milling !== 'face-groove' && (!demand.openEdge || demand.openEdge === 'free');
  // A mixed brief can name milling and push-to-open without assigning either to a specific door.
  const drawerPull = /(?:у|на|для)\s+(?:(?:выдвижн|верхн|нижн|вс)\p{L}*\s+){0,2}ящик|ящик\p{L}*\s+с\s+(?:фрезер|ручк|захват)|\bdrawer\s+pull/iu;
  return brief.split(/[.;!?\n]/u).some(clause => /ручк|захват|\bpulls?\b/iu.test(clause) && /фрезер|\bmilled\b/iu.test(clause) &&
    !drawerPull.test(clause) && !/(?:^|\s)не\s/iu.test(clause));
}

/** Contrast on an independently located handle or groove, with its own background on both sides. */
function visiblePullMark(p: Pixels, box: Box) {
  const vertical = height(box) >= width(box), axis = vertical ? 0 : 1;
  const thickness = box[axis + 2] - box[axis], across = axis === 0 ? p.width : p.height, along = axis === 0 ? p.height : p.width;
  if (thickness < 2 || box[axis] < 4 || box[axis + 2] + 4 >= across || box[1 - axis] < 0 || box[3 - axis] > along) return false;
  const lo = box[1 - axis], hi = box[3 - axis], stride = Math.max(1, Math.floor((hi - lo) / 50));
  const sample = vertical ? (a: number, b: number) => luma(p, a, b) : (a: number, b: number) => luma(p, b, a);
  let rows = 0, hits = 0;
  for (let s = lo + Math.floor((hi - lo) * .12); s < hi - Math.floor((hi - lo) * .12); s += stride) {
    const first = sample(box[axis] - 3, s), last = sample(box[axis + 2] + 3, s);
    const inside = [.22, .50, .78].map(t => sample(box[axis] + Math.floor(t * thickness), s));
    if (Math.min(first, last) - Math.min(...inside) >= 12 || Math.max(...inside) - Math.max(first, last) >= 16) hits++;
    rows++;
  }
  return rows >= 3 && hits >= rows * .60;
}

function independentPull(p: Pixels, leaf: ObservedFace, meetingEdge: 'left' | 'right', channel: Box) {
  const pull = leaf.face.pull;
  if (!pull?.bbox || pull.kind === 'push') return false;
  const inRelief = pull.kind !== 'recessed' && pull.form === 'projecting';
  const elsewhere = pull.kind === 'recessed' && pull.form !== 'projecting' &&
    (pull.milling === 'face-groove' || pull.openEdge && pull.openEdge !== 'free' && pull.openEdge !== meetingEdge);
  if (!inRelief && !elsewhere) return false;
  const mark = pixels(pull.bbox, p);
  const separated = mark[2] + 2 <= channel[0] || channel[2] + 2 <= mark[0] || mark[3] + 2 <= channel[1] || channel[3] + 2 <= mark[1];
  return separated && intersection(mark, leaf.box, 0) >= width(mark) * .70 &&
    intersection(mark, leaf.box, 1) >= height(mark) * .70 && visiblePullMark(p, mark);
}

/** Geometry nominates the joints. Unassigned annotations cannot prevent a positive optical check. */
export function refinePairedEdgePulls(block: Block, p: Pixels, brief = ''): Set<Face> {
  normalizeRepeatedDoorPairs(block, p, brief);
  const handled = new Set<Face>();
  const required = requestsPhotographicDoorMilling(brief);
  const pushSides = documentedDoorPushSides(brief);
  const mixedPush=required&&brief.split(/[.;!?\n]/u).some(clause=>/фрезер|\bmilled\b/iu.test(clause)&&
    /нажати|push[- ]?to[- ]?open|tip[- ]?on/iu.test(clause)&&/(?:или|либо|и\s+без\s+них|часть)/iu.test(clause));
  const probe = (left: ObservedFace, right: ObservedFace) => {
    const faces = [...new Set([left.face, right.face])];
    const sides = [{ leaf:left, edge:'right' },{ leaf:right, edge:'left' }] as const;
    const grips = faces.flatMap(face => face.pull ? [face.pull] : []);
    const protectedByBrief = sides.some(({leaf,edge}) => pushSides.has(edge === 'right' ? 'left' : 'right') ||
      leaf.face.pull?.evidence === 'brief' && !compatible(leaf.face, edge) && !(mixedPush&&leaf.face.pull.kind==='push'));
    if (protectedByBrief) {
      for (const face of faces) handled.add(face);
      return;
    }
    let hint: Box | undefined;
    if (!required) {
      const eligible = ({leaf,edge}:typeof sides[number]) => compatible(leaf.face,edge);
      if (!(faces.length === 1 ? sides.some(eligible) : sides.every(eligible))) return;
      const seam = (left.box[2] + right.box[0]) / 2, leafWidth = Math.min(width(left.box), width(right.box));
      const hints = grips.flatMap(pull => pull.bbox ? [pixels(pull.bbox,p)] : []);
      const near = hints.filter(box => height(box) >= 2 * width(box) && Math.abs((box[0] + box[2]) / 2 - seam) <= leafWidth * .24);
      if (hints.length ? near.length !== hints.length : grips.length < faces.length && !grips.some(pull => pull.openEdge === 'free')) return;
      [hint] = near;
      for (const face of faces) handled.add(face);
    }
    // Under a milling request the pixels alone must yield one unique, bilateral channel.
    const observed = measure(p, left.box, right.box, hint, required);
    if (!observed) return;
    if (sides.some(({leaf,edge}) => independentPull(p,leaf,edge,observed.box))) {
      for (const face of faces) handled.add(face);
      return;
    }
    return { left, right, faces, observed };
  };
  const apply = ({left,right,faces,observed}:NonNullable<ReturnType<typeof probe>>) => {
    // The measured channel includes both leaves and the reveal. A pull box
    // belongs to one leaf: duplicating the full channel would double its width.
    const partWidth=Math.max(1,(width(observed.box)-observed.jointWidth)/2);
    for (const [i,face] of faces.entries()) {
      const perLeaf:Box=i===0?[left.box[2]-partWidth,observed.box[1],left.box[2],observed.box[3]]:
        [right.box[0],observed.box[1],right.box[0]+partWidth,observed.box[3]];
      const bbox=perLeaf.map((value,axis)=>Math.round(value*1000/(axis%2?p.height:p.width))) as Box;
      const authored = face.pull?.evidence === 'brief' && face.pull.kind!=='push' ? face.pull : undefined;
      const openEdge = authored?.openEdge && authored.openEdge!=='free' ? authored.openEdge :
        required && faces.length === 2 ? (i===0?'right':'left') : 'free';
      face.pull = { ...authored, kind:'recessed', bbox, milling:'edge-open', openEdge, form:'recess',
        ...(!authored && {basis:'Эскиз: связанное расширение канала по обе стороны стыка видно на фото. Сечение выборки требует подтверждения.'}) };
      handled.add(face);
    }
  };
  for (const face of block.faces) if (face.kind === 'door' && face.count === 2 && face.repeat !== 'y' &&
    (required || face.pull?.kind === 'recessed')) {
    const box = pixels(face.bbox, p), center = Math.round((box[0] + box[2]) / 2);
    const measured=probe({face,box:[box[0],box[1],center,box[3]]},{face,box:[center,box[1],box[2],box[3]]});
    if (measured) apply(measured);
  }

  const doors = block.faces.filter(face => face.kind === 'door' && (face.count ?? 1) === 1).map(face => ({ face, box: pixels(face.bbox, p) }));
  const pairs = doors.flatMap(left => doors.flatMap(right => {
    if (left === right || left.box[0] >= right.box[0] || Math.abs(left.box[2] - right.box[0]) > Math.min(width(left.box), width(right.box)) * .08 ||
        !sameDoorRow(left.box,right.box)) return [];
    return [{ left, right }];
  }));
  const unique = ({left,right}:{left:ObservedFace;right:ObservedFace}, others:typeof pairs) =>
    others.filter(pair => [pair.left.face,pair.right.face].some(face=>face===left.face||face===right.face)).length === 1;
  const measured = (required ? pairs : pairs.filter(pair => unique(pair,pairs)))
    .flatMap(({left,right}) => {
      const direct = probe(left,right);
      if (direct) return [direct];
      const w1=width(left.box), w2=width(right.box);
      if (!required || handled.has(left.face) || handled.has(right.face) || Math.max(w1,w2)<Math.min(w1,w2)*1.65) return [];
      const box:Box=[left.box[0],Math.max(left.box[1],right.box[1]),right.box[2],Math.min(left.box[3],right.box[3])];
      const total=width(box), span=height(box), top=box[1]+Math.round(span*.05), bottom=box[3]-Math.round(span*.05);
      // The two leaves already cover the complete photographed opening. An
      // unrelated line on a face can have been mistaken for their meeting seam.
      const joint=findJoint(p,(box[0]+box[2])/2,top,bottom,Math.min(45,Math.max(6,Math.round(total*.105))),0,true);
      if(joint===undefined || Math.abs(joint-(left.box[2]+right.box[0])/2)<total*.075) return [];
      const a:Box=[left.box[0],left.box[1],joint,left.box[3]], b:Box=[joint,right.box[1],right.box[2],right.box[3]];
      if(!sameFacing(p,a,b,top,bottom)||!sharedHorizontalEdge(p,joint,box,Math.min(width(a),width(b))))return [];
      const candidate=probe({face:left.face,box:a},{face:right.face,box:b});
      return candidate?[{...candidate,correctedJoint:joint}]:[];
    });
  for (const hit of measured) {
    if (!unique(hit,measured)) {
      for (const face of hit.faces) handled.add(face);
      continue;
    }
    if ('correctedJoint' in hit && typeof hit.correctedJoint === 'number') {
      const joint=Math.round(hit.correctedJoint*1000/p.width);
      hit.left.face.bbox[2]=joint;
      hit.right.face.bbox[0]=joint;
    }
    apply(hit);
  }
  return handled;
}
