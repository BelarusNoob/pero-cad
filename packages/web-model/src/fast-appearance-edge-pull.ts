import type { FastPerception } from './fast-perception.js';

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

function findJoint(p: Pixels, expected: number, top: number, bottom: number, search: number) {
  const stride = Math.max(2, Math.floor((bottom - top) / 130));
  let best: { x: number; score: number } | undefined;
  for (let x = Math.max(7, Math.floor(expected - search)); x <= Math.min(p.width - 8, Math.ceil(expected + search)); x++) {
    let hits = 0, rows = 0, strength = 0;
    for (let y = top; y < bottom; y += stride) {
      const dark = luma(p, x, y);
      const side = Math.min((luma(p, x - 4, y) + luma(p, x - 6, y)) / 2, (luma(p, x + 4, y) + luma(p, x + 6, y)) / 2);
      const rise = side - dark;
      if (rise >= 11) { hits++; strength += Math.min(70, rise); }
      rows++;
    }
    const score = strength / (rows * (1 + .012 * Math.abs(x - expected)));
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
function measure(p: Pixels, left: Box, right: Box, hint: Box | undefined): {box:Box;jointWidth:number}|undefined {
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
  const widened = (row: Channel | undefined) => !!row && row.center - row.left >= normalLeft + growth &&
    row.right - row.center - 1 >= normalRight + growth && row.right - row.left >= regularWidth + 2 * growth;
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
function compatible(face: Face, edge: 'left' | 'right') {
  const p = face.pull;
  return !p || p.kind === 'recessed' && p.form !== 'projecting' && p.form !== 'seam' &&
    !(p.evidence === 'brief' && p.milling === 'face-groove') &&
    (!p.openEdge || p.openEdge === 'free' || p.openEdge === edge || p.openEdge === 'bottom' && p.evidence !== 'brief');
}

/** Keep existing measurements on ambiguous pairs, including when a per-leaf line could shorten the grip. */
export function refinePairedEdgePulls(block: Block, p: Pixels): Set<Face> {
  const handled = new Set<Face>();
  const refine = (faces: Face[], left: Box, right: Box) => {
    const grips = faces.flatMap(face => face.pull ? [face.pull] : []);
    const seam = (left[2] + right[0]) / 2, leafWidth = Math.min(width(left), width(right));
    const hints = grips.flatMap(pull => pull.bbox ? [pixels(pull.bbox, p)] : []);
    const near = hints.filter(box => height(box) >= 2 * width(box) && Math.abs((box[0] + box[2]) / 2 - seam) <= leafWidth * .24);
    if (hints.length ? near.length !== hints.length : grips.length < faces.length && !grips.some(pull => pull.openEdge === 'free')) return;
    for (const face of faces) handled.add(face);
    const observed = measure(p, left, right, near[0]);
    if (!observed) return;
    // The measured channel includes both leaves and the reveal. A pull box
    // belongs to one leaf: duplicating the full channel would double its width.
    const partWidth=Math.max(1,(width(observed.box)-observed.jointWidth)/2);
    for (const [i,face] of faces.entries()) {
      const perLeaf:Box=i===0?[left[2]-partWidth,observed.box[1],left[2],observed.box[3]]:
        [right[0],observed.box[1],right[0]+partWidth,observed.box[3]];
      const bbox=perLeaf.map((value,axis)=>Math.round(value*1000/(axis%2?p.height:p.width))) as Box;
      const pull = face.pull ?? grips[0];
      face.pull = { ...pull, bbox, milling: 'edge-open', openEdge: pull.evidence === 'brief' ? pull.openEdge ?? 'free' : 'free', form: 'recess',
        ...(pull.evidence !== 'brief' && { evidence: undefined,
          basis: 'Эскиз: связанное расширение канала по обе стороны стыка видно на фото. Сечение выборки требует подтверждения.' }) };
    }
  };
  for (const face of block.faces) if (face.kind === 'door' && face.count === 2 && face.repeat !== 'y' && face.pull?.kind === 'recessed' &&
    (compatible(face, 'left') || compatible(face, 'right'))) {
    const box = pixels(face.bbox, p), center = Math.round((box[0] + box[2]) / 2);
    refine([face], [box[0], box[1], center, box[3]], [center, box[1], box[2], box[3]]);
  }

  const doors = block.faces.filter(face => face.kind === 'door' && (face.count ?? 1) === 1).map(face => ({ face, box: pixels(face.bbox, p) }));
  const pairs = doors.flatMap(left => doors.flatMap(right => {
    if (left === right || left.box[0] >= right.box[0] || Math.abs(left.box[2] - right.box[0]) > Math.min(width(left.box), width(right.box)) * .08 ||
        !compatible(left.face, 'right') || !compatible(right.face, 'left') || !left.face.pull && !right.face.pull) return [];
    const sharedHeight = Math.min(height(left.box), height(right.box));
    return Math.abs(left.box[1] - right.box[1]) <= sharedHeight * .08 && Math.abs(left.box[3] - right.box[3]) <= sharedHeight * .08
      ? [{ left, right }] : [];
  }));
  for (const { left, right } of pairs) {
    if (pairs.filter(pair => pair.left === left || pair.right === left || pair.left === right || pair.right === right).length === 1)
      refine([left.face, right.face], left.box, right.box);
  }
  return handled;
}
