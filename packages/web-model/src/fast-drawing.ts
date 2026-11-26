import sharp, { type OutputInfo } from 'sharp';
import type { DrawingProfile } from './drawing-detail.js';

export type DrawingWord = {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  rotation?: 0 | 90 | 180 | 270;
  confidence?: number;
};

export type DrawingEnvelope = { widthMm: number; heightMm: number; depthMm?: number };
export type DrawingOptions = {
  stockThicknessMm?: number;
  envelopes?: readonly DrawingEnvelope[];
  allowIntegerLabelRounding?: boolean;
};
export type DrawingMeasurement = {
  axis: 'x' | 'y';
  fromPx: number;
  toPx: number;
  linePx: number;
  valueMm: number;
  text: string;
  confidence?: number;
};
export type DrawingShelf = { levelMm: number; toMm: number; confirmed: boolean };
export type DrawingVerticalPlane = {
  part: 'shelf' | 'tier-floor' | 'roof' | 'plinth' | 'floor';
  face: 'min' | 'center' | 'max';
  atPx: number;
  /** Index in the column's bottom-to-top shelves. */
  shelfIndex?: number;
};
export type DrawingVerticalConstraint = {
  upper: DrawingVerticalPlane;
  lower: DrawingVerticalPlane;
  valueMm: number;
  projectedMm?: number;
  linePx: number;
  interpretation?: 'integer-label-resolution';
};
export type DrawingColumn = {
  leftMm: number; rightMm: number; clearWidthMm: number;
  clearWidthSource: 'label' | 'closed-chain';
  bottomMm: number; topMm: number; shelfLevelsMm: number[]; shelves: DrawingShelf[];
  verticalConstraints?: DrawingVerticalConstraint[];
  rodLevelsMm?: number[];
};
export type DrawingShell = {
  leftMm: number; rightMm: number; widthMm: number; topMm: number;
  clearWidthMm?: number; sharedSides?: { left?: true; right?: true };
};
export type DimensionedView = DrawingEnvelope & {
  bounds: { left: number; top: number; right: number; bottom: number };
  imageSize: { width: number; height: number };
  mmPerPixel: number;
  profile: DrawingProfile;
  columns: DrawingColumn[];
  shells: DrawingShell[];
  plinthMm?: number;
  topBox?: { heightMm: number; bottomMm: number; clearHeightMm?: number };
  measurements: DrawingMeasurement[];
  unresolved: string[];
};

type Axis = DrawingMeasurement['axis'];
type Bounds = DimensionedView['bounds'];
type Run = { at: number; start: number; end: number };
type Spans = Record<Axis, Run[]>;
type Level = { at: number; mm: number };
type OutlinedView = { bounds: Bounds; steps: Run[] };
type NumberWord = DrawingWord & { axis: Axis; mm: number; along: number; min: number; max: number };
type LineMeasure = DrawingMeasurement & { outside: boolean; textSide: -1 | 1 };
type Raster = { data: Buffer; width: number; height: number };

const positive = (n: number) => Number.isFinite(n) && n > 0;
const size = (run: Run) => run.end - run.start;
const round = (n: number) => Math.round(n * 10) / 10;
const engineering = (n: number) => Math.round(n * 1000) / 1000;
const near = (a: number, b: number, eps: number) => Math.abs(a - b) <= eps;
const within = (n: number, lo: number, hi: number, margin = 0) => n >= lo - margin && n <= hi + margin;

function inkRuns(pixels: Buffer, width: number, height: number, axis: Axis) {
  const across = axis === 'x' ? width : height, down = axis === 'x' ? height : width;
  const minLength = Math.max(12, Math.floor(Math.min(width, height) * .024));
  const result: Run[] = [];
  for (let at = 0; at < down; at++) {
    let start = -1, end = -1, dark = 0;
    for (let p = 0; p <= across + 1; p++) {
      const ink = p < across && pixels[axis === 'x' ? at * width + p : p * width + at] < 236;
      if (ink) {
        if (start < 0) start = p;
        end = p;
        dark++;
      } else if (start >= 0 && p - end > 1) {
        if (end - start >= minLength && dark >= .76 * (end - start + 1)) result.push({ at, start, end });
        start = -1;
        dark = 0;
      }
    }
  }
  return result;
}

function findOutlines(pixels: Buffer, width: number, height: number, runs: Spans): OutlinedView[] {
  const columns = new Uint32Array(width);
  let white = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const n = pixels[y * width + x];
    if (n > 244) white++;
    if (n < 198) columns[x]++;
  }
  if (white < pixels.length * .81) return [];
  const clusters: Run[] = [];
  const gap = Math.max(30, width * .065);
  for (let x = 0; x < width; x++) {
    if (columns[x] < 3) continue;
    const last = clusters.at(-1);
    if (last && x - last.end < gap) last.end = x;
    else clusters.push({ at: 0, start: x, end: x });
  }
  const result: OutlinedView[] = [];
  for (const group of clusters) {
    if (size(group) < Math.max(45, width * .095)) continue;
    const supported = (x: number, y: number) => runs.y.some(run => near(run.at, x, 2) &&
      within(y, run.start, run.end, 2) && size(run) > Math.max(12, height * .062));
    const candidates = runs.x.filter(run => run.start >= group.start - 4 && run.end <= group.end + 4 &&
      size(run) >= size(group) * .09 && supported(run.start, run.at) && supported(run.end, run.at));
    const floor = candidates.filter(run => size(run) >= size(group) * .63).at(-1);
    if (!floor) continue;
    const upper = candidates.filter(run => run.at < floor.at - height * .022 && run.start >= floor.start - 3 &&
      run.end <= floor.end + 3 && (size(run) < size(floor) * .87 || (near(run.start, floor.start, 1) && near(run.end, floor.end, 1))));
    const lightness = (run: Run) => {
      let sum = 0;
      for (let p = 1; p <= 12; p++) sum += pixels[run.at * width + Math.round(run.start + size(run) * p / 13)];
      return sum / 12;
    };
    const roof = upper.filter(run => !upper.some(other => near(other.at, run.at, 4) && near(other.start, run.start, 2) &&
      near(other.end, run.end, 2) && lightness(other) + 38 < lightness(run)));
    const outline: Run[] = [];
    for (let x = floor.start; x < floor.end; x++) {
      const current = roof.find(run => within(x, run.start, run.end, 2));
      if (!current) break;
      const last = outline.at(-1);
      if (last && near(last.at, current.at, 3)) last.end = x + 1;
      else outline.push({ at: current.at, start: x, end: x + 1 });
    }
    if (outline.at(-1)?.end !== floor.end || outline.some(run => size(run) < size(floor) * .028)) continue;
    const top = Math.min(...outline.map(run => run.at));
    if (floor.at - top < Math.max(45, height * .18)) continue;
    result.push({ bounds: { left: floor.start, top, right: floor.end, bottom: floor.at }, steps: outline });
  }
  return result;
}

function locatedNumbers(words: readonly DrawingWord[]): NumberWord[] {
  const source = words.filter(word => [word.left, word.top].every(Number.isFinite) && [word.width, word.height].every(positive));
  const numerical = (word: DrawingWord): NumberWord | undefined => {
    const text = word.text.normalize('NFKC').trim().replace(/^["'‘’“”«»():;]+|["'‘’“”«»().,:;]+$/gu, '');
    if (!/^\d+(?:\s\d{3})*(?:[.,]\d+)?$/u.test(text)) return undefined;
    const mm = Number(/^\d{1,2}[.,]\d{3}$/u.test(text) ? text.replace(/[.,]/u, '') : text.replace(/\s/g, '').replace(',', '.'));
    if (!positive(mm) || mm > 40000) return undefined;
    const vertical = word.rotation === 90 || word.rotation === 270 || (word.rotation === undefined && word.height > word.width * 1.23);
    return { ...word, mm, axis: vertical ? 'y' : 'x', along: vertical ? word.top + word.height / 2 : word.left + word.width / 2,
      min: vertical ? word.left : word.top, max: vertical ? word.left + word.width : word.top + word.height };
  };
  const candidates = source.flatMap(word => numerical(word) ?? []);
  const used = new Set<NumberWord>();
  const grouped: NumberWord[] = [];
  for (const head of candidates) {
    if (used.has(head) || !/^\d{1,2}$/u.test(head.text.trim())) continue;
    const alongSize = head.axis === 'x' ? 'width' : 'height';
    const next = candidates.filter(tail => !used.has(tail) && tail.axis === head.axis && /^\d{3}$/u.test(tail.text.trim()) &&
      near(head.min, tail.min, 3) && near(head.max, tail.max, 3) &&
      within(Math.abs(head.along - tail.along) - (head[alongSize] + tail[alongSize]) / 2, 1, 8, 1));
    if (next.length !== 1) continue;
    const [tail] = next;
    if (head.axis === 'x' && head.along > tail.along) continue;
    const left = Math.min(head.left, tail.left), top = Math.min(head.top, tail.top);
    const merged = numerical({ text: head.text.trim() + ' ' + tail.text.trim(), left, top,
      width: Math.max(head.left + head.width, tail.left + tail.width) - left,
      height: Math.max(head.top + head.height, tail.top + tail.height) - top,
      rotation: head.axis === 'y' ? 90 : 0, confidence: Math.min(head.confidence ?? 100, tail.confidence ?? 100) });
    if (merged) {
      grouped.push(merged);
      used.add(head);
      used.add(tail);
    }
  }
  return [...candidates.filter(word => !used.has(word)), ...grouped].filter(word => word.mm >= 10);
}

function guides(word: NumberWord, runs: Spans) {
  const inset = Math.min(9, Math.max(2, (word.max - word.min) * .23));
  return runs[word.axis].filter(line => within(word.along, line.start, line.end, 2) &&
    (within(line.at, word.max - inset, word.max + 12) || within(line.at, word.min - 12, word.min + inset)));
}

function viewWords(words: readonly NumberWord[], box: Bounds, margin: number) {
  return words.filter(word => within(word.left + word.width / 2, box.left, box.right, margin) &&
    within(word.top + word.height / 2, box.top, box.bottom, margin));
}

function matchEnvelope(box: Bounds, words: readonly NumberWord[], runs: Spans, options: DrawingOptions):
  (Pick<DrawingEnvelope, 'widthMm'> & Partial<DrawingEnvelope>) | undefined {
  const w = box.right - box.left, h = box.bottom - box.top;
  const fullWidths = new Set(words.filter(word => word.axis === 'x' && near(word.along, (box.left + box.right) / 2, w * .12) &&
    (word.max < box.top + 2 || word.min > box.bottom - 2) && guides(word, runs).some(line =>
      near(line.start, box.left, Math.max(4, w * .018)) && near(line.end, box.right, Math.max(4, w * .018))))
    .map(word => word.mm));
  if (fullWidths.size > 1) return;
  const width = [...fullWidths][0];
  const envelopes = (options.envelopes ?? []).filter(env => positive(env.widthMm) && positive(env.heightMm) &&
    near(env.widthMm / env.heightMm, w / h, w / h * .026) && (!width || near(width, env.widthMm, .1)));
  const matching = envelopes[0];
  if (matching && envelopes.every(env => env.widthMm === matching.widthMm && env.heightMm === matching.heightMm &&
      env.depthMm === matching.depthMm)) return matching;
  return width ? { widthMm: width } : undefined;
}

function measurements(words: readonly NumberWord[], runs: Spans, bounds: Bounds, mmPerPixel: number): LineMeasure[] {
  const result: LineMeasure[] = [];
  for (const word of words) {
    const horizontal = word.axis === 'x';
    const alongLo = horizontal ? bounds.left : bounds.top, alongHi = horizontal ? bounds.right : bounds.bottom;
    const crossLo = horizontal ? bounds.top : bounds.left, crossHi = horizontal ? bounds.bottom : bounds.right;
    const outsideWord = word.max < crossLo + 1 || word.min > crossHi - 1;
    const expected = word.mm / mmPerPixel;
    if (expected > alongHi - alongLo + 5) continue;
    const lowConfidence = (word.confidence ?? 80) < 40;
    const digits = word.text.replace(/\D/gu, '').length;
    const alongSize = horizontal ? word.width : word.height;
    // OCR boxes can contain an extension tick in addition to the printed number.
    const trailingInk = lowConfidence ? Math.min(18, Math.max(0, alongSize - (word.max - word.min) * digits * .64) / 2) : 0;
    const centerTolerance = Math.max(5, expected * (lowConfidence ? .10 : .17)) + trailingInk;
    const perpendicular = runs[horizontal ? 'y' : 'x'];
    const match: { a: number; b: number; line: Run; score: number }[] = [];
    for (const line of guides(word, runs)) {
      const normalDist = Math.min(Math.abs(word.min - line.at), Math.abs(word.max - line.at));
      const extension = outsideWord ? Math.max(28, Math.min(50, crossHi - crossLo) * .95) : 5;
      const positions = [line.start, line.end, ...perpendicular.filter(mark =>
        within(line.at, mark.start, mark.end, extension) && within(mark.at, line.start, line.end, 4)).map(mark => mark.at)];
      const ends = [...new Set(positions.filter(p => within(p, alongLo, alongHi, 4)))];
      for (const a of ends) for (const b of ends) {
        if (!near(b - a, expected, Math.max(3, expected * .032)) || !near((a + b) / 2, word.along, centerTolerance)) continue;
        const detached = Math.max(0, line.start - a) + Math.max(0, b - line.end);
        const score = Math.abs(b - a - expected) * 1.9 + Math.abs((a + b) / 2 - word.along) * .5 + normalDist * .64 +
          detached * 1.4 + (line.at < (word.min + word.max) / 2 ? 3 : 0);
        match.push({ a, b, line, score });
      }
    }
    match.sort((a, b) => a.score - b.score);
    const best = match[0];
    if (!best || match.some(item => item.score < best.score + 1.2 &&
      (!near(item.a, best.a, 3) || !near(item.b, best.b, 3)))) continue;
    const m: LineMeasure = { axis: word.axis, fromPx: best.a, toPx: best.b, linePx: best.line.at, valueMm: word.mm,
      text: word.text, confidence: word.confidence,
      textSide: (word.min + word.max) / 2 < best.line.at ? -1 : 1,
      outside: horizontal ? outsideWord : best.line.at < crossLo - 7 || best.line.at > crossHi + 7 ||
        word.min >= crossHi - 8 && (word.min + word.max) / 2 > crossHi + 8 };
    const duplicate = result.findIndex(old => old.axis === m.axis && old.valueMm === m.valueMm && near(old.linePx, m.linePx, 8) &&
      near(old.fromPx, m.fromPx, 3) && near(old.toPx, m.toPx, 3));
    if (duplicate < 0) result.push(m);
    else if ((m.confidence ?? 0) > (result[duplicate].confidence ?? 0)) result[duplicate] = m;
  }
  return result;
}

function exactLevels(measured: readonly LineMeasure[], floor: number, roof: number, height: number | undefined, scale: number) {
  const levels: Level[] = [{ at: floor, mm: 0 }];
  if (height) levels.push({ at: roof, mm: height });
  const find = (at: number, tolerance = 2) => levels.filter(level => near(level.at, at, tolerance))
    .sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0];
  function propagate(segments: LineMeasure[], tolerance: number) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const { fromPx, toPx, valueMm } of segments) {
        const from = find(fromPx, tolerance), to = find(toPx, tolerance);
        if (from && !to && from.mm >= valueMm) {
          levels.push({ at: toPx, mm: from.mm - valueMm });
          changed = true;
        } else if (to && !from && (height === undefined || to.mm + valueMm <= height)) {
          levels.push({ at: fromPx, mm: to.mm + valueMm });
          changed = true;
        }
      }
    }
  }
  propagate(measured.filter(m => m.axis === 'y' && m.outside && m.valueMm / scale > 8)
    .sort((a, b) => b.valueMm - a.valueMm), 3.1);
  return { levels, find };
}

type WidthSpan = { fromPx: number; toPx: number; leftMm: number; rightMm: number; derived?: true };
type WidthRow = { spans: WidthSpan[]; gaps: number[] };

function widthLanes(measured: readonly LineMeasure[], bounds: Bounds, width: number, stock: number) {
  const horizontal = measured.filter(m => m.axis === 'x' && m.valueMm < width - stock &&
    within(m.fromPx, bounds.left, bounds.right, 2) && within(m.toPx, bounds.left, bounds.right, 2));
  const lanes: LineMeasure[][] = [];
  for (const label of horizontal.sort((a, b) => a.linePx - b.linePx)) {
    const row = lanes.at(-1);
    if (row && near(row[0].linePx, label.linePx, 4)) row.push(label);
    else lanes.push([label]);
  }
  return lanes;
}

function exactWidths(measured: readonly LineMeasure[], bounds: Bounds, width: number, stock: number | undefined, scale: number) {
  if (!stock || !positive(stock)) return [];
  return widthLanes(measured, bounds, width, stock).flatMap((lane): WidthRow[] => {
    const sorted = lane.sort((a, b) => a.fromPx - b.fromPx);
    if (sorted.some((m, i) => i > 0 && m.fromPx < sorted[i - 1].toPx - 1)) return [];
    const gapsPx = [...sorted.map((m, i) => m.fromPx - (i ? sorted[i - 1].toPx : bounds.left)), bounds.right - sorted.at(-1)!.toPx];
    const gaps = gapsPx.map(p => Math.round(p * scale / stock));
    const clearSum = sorted.reduce((sum, m) => sum + m.valueMm, 0);
    if (clearSum < width * .76 || !near(clearSum + gaps.reduce((sum, n) => sum + n, 0) * stock, width, .1) ||
        gaps.some((n, i) => n < 0 || n > 4 || !near(gapsPx[i], n * stock / scale, 2.1))) return [];
    let x = 0;
    const spans = sorted.map(({ fromPx, toPx, valueMm }, i) => {
      const leftMm = x + gaps[i] * stock;
      x = leftMm + valueMm;
      return { fromPx, toPx, leftMm, rightMm: x };
    });
    return [{ spans, gaps }];
  }).sort((a, b) => b.spans.length - a.spans.length);
}

function completeNestedColumns(rows: WidthRow[], measured: readonly LineMeasure[], bounds: Bounds, width: number,
  stock: number, scale: number, vertical: readonly Run[]) {
  const independent = rows.find(row => row.spans.length > 1 && row.gaps[0] === 1 && row.gaps.at(-1) === 1 &&
    row.gaps.slice(1, -1).every(n => n === 2));
  if (!independent || rows[0].spans.length > independent.spans.length) return rows;
  const stockPx = stock / scale;
  const structural = (x: number) => vertical.some(run => near(run.at, x, 2.6) && size(run) >= (bounds.bottom - bounds.top) * .28 &&
    within(bounds.bottom - (bounds.bottom - bounds.top) * .28, run.start, run.end));
  const alternatives = widthLanes(measured, bounds, width, stock).flatMap(lane => {
    if (lane.length < independent.spans.length) return [];
    const spans = independent.spans.flatMap(shell => {
      const cells = lane.filter(m => within((m.fromPx + m.toPx) / 2, shell.fromPx, shell.toPx) &&
        m.valueMm < shell.rightMm - shell.leftMm - stock).sort((a, b) => a.fromPx - b.fromPx);
      if (!cells.length) return [];
      const budget = shell.rightMm - shell.leftMm - cells.reduce((sum, m) => sum + m.valueMm, 0);
      let planned: {fromPx: number; toPx: number; valueMm: number; derived?: true}[] =
        cells.map(({ fromPx, toPx, valueMm }) => ({ fromPx, toPx, valueMm }));
      if (!near(budget, (cells.length - 1) * stock, .1)) {
        const missing = budget - cells.length * stock;
        if (!positive(missing) || missing < 3 * stock) return [];
        const open = [...cells.map((cell, i) => ({ from: i ? cells[i - 1].toPx : shell.fromPx, to: cell.fromPx, i })),
          { from: cells.at(-1)!.toPx, to: shell.toPx, i: cells.length }];
        const fits = open.flatMap(({ from, to, i }) => {
          const fromPx = from + (i > 0 ? stockPx : 0), toPx = to - (i < cells.length ? stockPx : 0);
          return near((toPx - fromPx) * scale, missing, scale * 2.6) && structural(fromPx) && structural(toPx)
            ? [{ fromPx, toPx, valueMm: missing, derived: true as const }] : [];
        });
        if (fits.length !== 1) return [];
        planned = [...planned, fits[0]].sort((a, b) => a.fromPx - b.fromPx);
      }
      let x = shell.leftMm;
      return planned.map(({ fromPx, toPx, valueMm, derived }) => {
        const leftMm = x, rightMm = leftMm + valueMm;
        x = rightMm + stock;
        return { fromPx, toPx, leftMm, rightMm, derived };
      });
    });
    if (spans.length <= independent.spans.length || !spans.some(s => near(s.leftMm, stock, .1)) ||
        !spans.some(s => near(s.rightMm, width - stock, .1))) return [];
    const gaps = [1, ...spans.slice(1).map((span, i) => (span.leftMm - spans[i].rightMm) / stock), 1];
    return gaps.some(n => n !== 1 && n !== 2) ? [] : [{ spans, gaps }];
  });
  if (alternatives.length !== 1) return rows;
  return [alternatives[0], ...rows];
}

function independentRow(rows: readonly WidthRow[]) {
  const primary = rows[0];
  return primary && rows.find(row => row.spans.length < primary.spans.length && row.gaps[0] === 1 && row.gaps.at(-1) === 1 &&
    row.gaps.slice(1, -1).every(n => n === 2) && primary.spans.every(span => row.spans.some(shell =>
      within((span.fromPx + span.toPx) / 2, shell.fromPx, shell.toPx))));
}

function alignColumns(rows: WidthRow[], stock: number) {
  const independent = independentRow(rows);
  if (!independent) return rows;
  const spans = independent.spans.flatMap(shell => {
    const members = rows[0].spans.filter(span => within((span.fromPx + span.toPx) / 2, shell.fromPx, shell.toPx));
    const budget = shell.rightMm - shell.leftMm;
    if (!members.length || !near(members.reduce((s, col) => s + col.rightMm - col.leftMm, 0) + (members.length - 1) * stock, budget, .1))
      return [];
    let x = shell.leftMm;
    return members.map(member => {
      const leftMm = x, rightMm = leftMm + member.rightMm - member.leftMm;
      x = rightMm + stock;
      return { ...member, leftMm, rightMm };
    });
  });
  if (spans.length !== rows[0].spans.length) return rows;
  const gaps = [1, ...spans.slice(1).map((span, i) => (span.leftMm - spans[i].rightMm) / stock), 1];
  return [{ spans, gaps }, ...rows.slice(1)];
}

type Edge = { upper: number; lower: number; mm: number };
type SignedEdge = Edge & { linePx: number; integerLabel: boolean };
type SizedDatum = DrawingVerticalPlane & Level & { confirmed: boolean };

function dimensionsAtColumn(span: WidthSpan, columns: readonly WidthSpan[], measured: readonly LineMeasure[]) {
  const distance = (column: WidthSpan, x: number) => Math.max(0, column.fromPx - x, x - column.toPx);
  const owned = measured.filter(mark => {
    if (mark.axis !== 'y') return false;
    const offset = distance(span, mark.linePx);
    return offset <= (mark.outside ? 58 : 9) && columns.every(column => column === span || offset < distance(column, mark.linePx));
  });
  return { interior: owned.filter(mark => !mark.outside), exterior: owned.filter(mark => mark.outside) };
}

function solveLevels(anchors: readonly Level[], edges: readonly Edge[]) {
  const solved = new Map(anchors.map(anchor => [anchor.at, anchor.mm]));
  for (let pass = 0; pass < edges.length; pass++) {
    const count = solved.size;
    for (const edge of edges) {
      const upper = solved.get(edge.upper), lower = solved.get(edge.lower);
      if (lower !== undefined && upper === undefined) solved.set(edge.upper, lower + edge.mm);
      else if (upper !== undefined && lower === undefined) solved.set(edge.lower, upper - edge.mm);
    }
    if (solved.size === count) break;
  }
  return solved;
}

/** Detect an offset dimension marker by contrasting its short extension with the same row next to it. */
function centerWitness(raster: Raster, mark: LineMeasure, a: number, b: number) {
  const middle = (a + b) / 2, x = Math.round(mark.linePx), side = mark.textSide;
  if (Math.min(x + 3 * side, x + 12 * side) < 0 || Math.max(x + 3 * side, x + 12 * side) >= raster.width) return false;
  let strength = 0, yPeak = 0;
  for (let y = Math.max(0, Math.ceil(Math.min(a, b))); y <= Math.min(raster.height - 1, Math.floor(Math.max(a, b))); y++) {
    const px = (offset: number) => raster.data[y * raster.width + x + side * offset];
    const contrast = (px(9) + px(10) + px(11) + px(12) - px(3) - px(4) - px(5) - px(6)) / 4;
    if (contrast > strength) { strength = contrast; yPeak = y; }
  }
  return strength >= 26 && near(yPeak, middle, .83);
}

function ceilingFaces(ceiling: SizedDatum, span: WidthSpan, rows: readonly Run[], stroke: number, stock: number): SizedDatum[] {
  const tier = ceiling.part === 'tier-floor', direction = tier ? -1 : 1;
  if (stroke < 2.8) return [ceiling];
  const peer = rows.filter(run => near(run.at - ceiling.at, direction * stroke, .9) &&
    run.start <= span.fromPx + 3 && run.end >= span.toPx - 3)
    .sort((a, b) => Math.abs(a.at - ceiling.at - direction * stroke) - Math.abs(b.at - ceiling.at - direction * stroke))[0];
  if (!peer || Math.abs(peer.at - ceiling.at) < 2.8) return [ceiling];
  const middle = (peer.at + ceiling.at) / 2;
  return [ceiling,
    { ...ceiling, at: peer.at, atPx: peer.at, mm: ceiling.mm - direction * stock, face: tier ? 'max' : 'min' },
    { ...ceiling, at: middle, atPx: middle, mm: ceiling.mm - direction * stock / 2, face: 'center' },
  ];
}

function resolveIntegerChain(dims: readonly SignedEdge[], physical: readonly Edge[], base: SizedDatum, ceiling: SizedDatum) {
  if (!base.confirmed || !ceiling.confirmed || dims.length !== physical.length + 1) return;
  const knots = [ceiling.at, ...physical.flatMap(part => [part.upper, part.lower]), base.at].sort((a, b) => a - b);
  const chain = [...dims, ...physical];
  if (knots.slice(1).some((lower, index) => chain.filter(edge => edge.upper === knots[index] && edge.lower === lower).length !== 1)) return;
  const residualMm = engineering(ceiling.mm - base.mm - chain.reduce((sum, edge) => sum + edge.mm, 0));
  if (!residualMm) return;
  const integerGroups = new Map<number, SignedEdge[]>();
  for (const edge of dims) {
    if (edge.integerLabel) integerGroups.set(edge.mm, [...(integerGroups.get(edge.mm) ?? []), edge]);
  }
  const repeating = [...integerGroups].filter(([, spans]) => spans.length > 1);
  if (repeating.length !== 1) return;
  const [[nominalMm, spans]] = repeating;
  // A separately printed decimal in the same length family cannot inherit the integer convention.
  if (dims.some(edge => edge.mm === nominalMm && !edge.integerLabel)) return;
  const count = spans.length, delta = residualMm / count;
  if (Math.abs(delta) >= .5 || !near(delta, engineering(delta), 1e-8)) return;
  const actualMm = engineering(nominalMm + delta);
  if (Math.round(actualMm) !== nominalMm || actualMm <= 0) return;
  return { nominalMm, actualMm, count, residualMm, spans: new Set(spans) };
}

function columnShelves(span: WidthSpan, rows: readonly Run[], stock: number, scale: number, measured: readonly LineMeasure[],
  raster: Raster, ceiling: SizedDatum, base: SizedDatum, allowIntegerLabelRounding?: boolean) {
  const { at: roof, mm: topMm } = ceiling, { at: floor, mm: bottomMm } = base;
  const stroke = stock / scale;
  const surfaces = rows.filter(run => within(run.at, roof + stroke * 1.6, floor - stroke * 1.8) &&
    run.start <= span.fromPx + 3 && run.end >= span.toPx - 3);
  const groups: Run[][] = [];
  for (const run of surfaces) {
    const group = groups.at(-1);
    if (group && run.at - group[0].at <= stroke + 1.3) group.push(run);
    else groups.push([run]);
  }
  const planes = groups.flatMap(group => {
    const upper = group[0].at, lower = group.at(-1)!.at;
    return lower - upper >= 1.5 && near(lower - upper, stroke, 1.8) ? [{ upper, lower, mm: stock }] : [];
  });
  const faces = ceilingFaces(ceiling, span, rows, stroke, stock);
  const roofCenter = faces.find(plane => plane.face === 'center');
  const knots = [...faces.filter(plane => plane.face !== 'center').map(plane => plane.at), floor,
    ...planes.flatMap(({ upper, lower }) => [upper, lower])];
  const snap = (p: number, mark: LineMeasure) => {
    if (roofCenter && Math.abs(p - roofCenter.at) <= Math.abs(roof - roofCenter.at) + .25 &&
        centerWitness(raster, mark, roof, faces[1].at)) return roofCenter.at;
    return [...knots].sort((a, b) => Math.abs(a - p) - Math.abs(b - p)).find(at => near(at, p, 2.5));
  };
  const dimensions: SignedEdge[] = measured.flatMap(m => {
    const upper = snap(m.fromPx, m), lower = snap(m.toPx, m);
    return upper !== undefined && lower !== undefined && upper < lower ? [{ upper, lower, mm: m.valueMm, linePx: m.linePx,
      integerLabel: /^[0-9]+[.,]?$/u.test(m.text.trim()) && Number.isInteger(m.valueMm) }] : [];
  });
  const bodyMarks = measured.filter(mark => mark.fromPx >= roof - 2.5 && mark.toPx <= floor + 2.5);
  const rounding = allowIntegerLabelRounding && bodyMarks.length === dimensions.length
    ? resolveIntegerChain(dimensions, planes, base, ceiling) : undefined;
  const edges = [...dimensions.map(edge => rounding?.spans.has(edge) ? { ...edge, mm: rounding.actualMm } : edge), ...planes];
  const fromFloor = solveLevels(base.confirmed ? [base] : [], edges);
  const fromRoof = solveLevels(ceiling.confirmed ? faces : [], edges);
  const literal = rounding ? solveLevels([base], [...dimensions, ...planes]) : undefined;
  const discrepancies = new Set<number>();
  const tops: Level[] = [];
  const resolved = planes.flatMap(({ upper, lower }) => {
    const a = fromFloor.get(lower), b = fromRoof.get(lower);
    const disagreement = a !== undefined && b !== undefined && !near(a, b, .1);
    const level = a ?? b ?? ((floor - lower) * scale + bottomMm);
    if (disagreement) discrepancies.add(round(Math.abs(a - b)));
    if (level <= bottomMm + stock * 1.3 || level + stock >= topMm + .1) return [];
    const confirmed = !disagreement && (a !== undefined || b !== undefined) && (!literal || near(literal.get(lower) ?? -Infinity, level, 1e-6));
    if (confirmed) tops.push({ at: upper, mm: level + stock });
    return [{ upper, lower, level, anchored: a !== undefined || b !== undefined,
      shelf: { levelMm: engineering(level), toMm: engineering(level + stock), confirmed } }];
  }).sort((a, b) => a.level - b.level);
  const datum = new Map<number, DrawingVerticalPlane>();
  const coordinates = new Map<number, number>();
  for (const plane of [base, ...faces]) {
    const { at, part, face } = plane;
    datum.set(at, { part, face, atPx: at });
    if (plane.confirmed) coordinates.set(at, plane.mm);
  }
  for (const [shelfIndex, panel] of resolved.entries()) {
    datum.set(panel.lower, { part: 'shelf', face: 'min', atPx: panel.lower, shelfIndex });
    datum.set(panel.upper, { part: 'shelf', face: 'max', atPx: panel.upper, shelfIndex });
    if (panel.anchored) {
      coordinates.set(panel.lower, panel.level);
      coordinates.set(panel.upper, panel.level + stock);
    }
  }
  const constraints = dimensions.flatMap(edge => {
    const upper = datum.get(edge.upper), lower = datum.get(edge.lower);
    const a = coordinates.get(edge.upper), b = coordinates.get(edge.lower);
    return upper && lower ? [{ upper, lower, valueMm: edge.mm, linePx: edge.linePx,
      ...(a !== undefined && b !== undefined ? { projectedMm: engineering(a - b) } : {}),
      ...(rounding?.spans.has(edge) && { interpretation: 'integer-label-resolution' as const }) }] : [];
  });
  return { shelves: resolved.map(panel => panel.shelf), tops, discrepancies: [...discrepancies], constraints, rounding };
}

function assembleShells(rows: readonly WidthRow[], stock: number, columns: readonly DrawingColumn[]) {
  const primary = rows[0];
  if (!primary) return [];
  const candidate = independentRow(rows);
  const coarser = candidate && primary.spans.every(span => candidate.spans.some(shell =>
    shell.leftMm <= span.leftMm && shell.rightMm >= span.rightMm)) ? candidate : undefined;
  if (coarser) return coarser.spans.map(span => {
    const leftMm = span.leftMm - stock, rightMm = span.rightMm + stock;
    const members = columns.filter(col => col.leftMm >= span.leftMm && col.rightMm <= span.rightMm);
    return { leftMm, rightMm, widthMm: rightMm - leftMm, clearWidthMm: span.rightMm - span.leftMm,
      topMm: Math.max(...members.map(col => col.topMm)) };
  });
  if (primary.gaps[0] !== 1 || primary.gaps.at(-1) !== 1 || primary.gaps.slice(1, -1).some(n => n !== 1 && n !== 2)) return [];
  const shells: DrawingShell[] = [];
  let start = 0;
  for (let i = 0; i < columns.length; i++) {
    const current = columns[i], next = columns[i + 1];
    if (next && primary.gaps[i + 1] === 1 && current.topMm === next.topMm) continue;
    const leftNeighbor = columns[start - 1];
    const sharesLeft = leftNeighbor && primary.gaps[start] === 1 && leftNeighbor.topMm > columns[start].topMm;
    const sharesRight = next && primary.gaps[i + 1] === 1 && next.topMm > current.topMm;
    const leftMm = columns[start].leftMm - (sharesLeft ? 0 : stock), rightMm = current.rightMm + (sharesRight ? 0 : stock);
    shells.push({ leftMm, rightMm, widthMm: rightMm - leftMm, topMm: current.topMm,
      clearWidthMm: current.rightMm - columns[start].leftMm,
      ...(sharesLeft || sharesRight ? { sharedSides: { ...(sharesLeft ? { left: true as const } : {}),
        ...(sharesRight ? { right: true as const } : {}) } } : {}) });
    start = i + 1;
  }
  return shells;
}

/** Read a flat orthographic view using located printed dimensions and detected physical edges. */
export async function readDimensionedViews(image: Uint8Array, words: readonly DrawingWord[], options: DrawingOptions = {}): Promise<DimensionedView[]> {
  if (!words.length && !options.envelopes?.length) return [];
  let raster: { data: Buffer; info: OutputInfo }, original: { width: number; height: number };
  try {
    const file = sharp(image, { limitInputPixels: 40_000_000 });
    const meta = await file.metadata();
    const turned = meta.orientation !== undefined && meta.orientation >= 5;
    original = { width: (turned ? meta.height : meta.width) ?? 0, height: (turned ? meta.width : meta.height) ?? 0 };
    if (Math.min(original.width, original.height) < 100) return [];
    raster = await file.rotate().flatten({ background: 'white' }).resize({ width: 2100, height: 1700, fit: 'inside',
      withoutEnlargement: true }).greyscale().raw().toBuffer({ resolveWithObject: true });
  } catch { return []; }
  const { data, info: { width, height } } = raster;
  const fx = width / original.width, fy = height / original.height;
  const numbers = locatedNumbers(words.map(word => ({ ...word, left: word.left * fx, width: word.width * fx,
    top: word.top * fy, height: word.height * fy })));
  const runs = { x: inkRuns(data, width, height, 'x'), y: inkRuns(data, width, height, 'y') };
  const views = findOutlines(data, width, height, runs);
  const result: DimensionedView[] = [];
  for (const view of views) {
    const b = view.bounds;
    const chosen = viewWords(numbers, b, Math.min(58, Math.max(32, (b.bottom - b.top) * .15)));
    const envelope = matchEnvelope(b, chosen, runs, options);
    if (!envelope) continue;
    const widthMm = envelope.widthMm, scale = widthMm / (b.right - b.left);
    const measured = measurements(chosen, runs, b, scale);
    const exact = exactLevels(measured, b.bottom, b.top, envelope.heightMm, scale);
    const heightMm = exact.find(b.top, 3)?.mm;
    if (!heightMm) continue;
    const stock = options.stockThicknessMm;
    const vertical = measured.filter(m => m.axis === 'y' && m.outside);
    const tier = vertical.filter(m => near(m.fromPx, b.top, 4) && m.valueMm < heightMm * .52 && m.valueMm > (stock ?? 0) * 2)
      .sort((a, b) => b.valueMm - a.valueMm)[0];
    const body = tier && vertical.find(m => near(m.fromPx, tier.toPx, 3) && near(m.linePx, tier.linePx, 5) &&
      near(m.toPx, b.bottom, (b.bottom - b.top) * .15) && m.valueMm > heightMm * .32);
    const remainder = tier && body ? heightMm - tier.valueMm - body.valueMm : undefined;
    const observedBase = vertical.filter(m => near(m.toPx, b.bottom, 3) && m.valueMm < heightMm * .17)
      .sort((a, b) => a.valueMm - b.valueMm)[0];
    const plinth = body && remainder && positive(remainder) && near((b.bottom - body.toPx) * scale, remainder, scale * 2.4)
      ? { at: body.toPx, mm: remainder } : observedBase ? { at: observedBase.fromPx, mm: observedBase.valueMm } : undefined;
    const tierInner = tier && measured.find(m => m.axis === 'y' && m.valueMm < tier.valueMm &&
      m.fromPx > tier.fromPx && m.toPx < tier.toPx && near(m.fromPx, tier.fromPx, 6) && near(m.toPx, tier.toPx, 6) &&
      (!stock || near(tier.valueMm - m.valueMm, stock * 2, .1)));
    const topBox = tier ? { heightMm: tier.valueMm, bottomMm: heightMm - tier.valueMm,
      ...(tierInner ? { clearHeightMm: tierInner.valueMm } : {}) } : undefined;
    const matchedWidths = exactWidths(measured, b, widthMm, stock, scale);
    const widthRows = stock ? alignColumns(completeNestedColumns(matchedWidths, measured, b, widthMm, stock, scale, runs.y), stock) : matchedWidths;
    const unresolved: string[] = [];
    const hScale = heightMm / (b.bottom - b.top);
    if (!plinth) unresolved.push('Высота цоколя не подтверждена отдельной подписью или наружной цепочкой.');
    const spans = widthRows[0]?.spans ?? [];
    const analysis = spans.map(span => {
      const mid = (span.fromPx + span.toPx) / 2;
      const skyline = view.steps.find(step => within(mid, step.start, step.end));
      const roof = skyline?.at ?? b.top;
      const known = exact.find(roof, 3);
      const topMm = known?.mm ?? round((b.bottom - roof) * hScale);
      const bottomMm = plinth?.mm ?? 0, datum = plinth?.at ?? b.bottom;
      const ceilingUnderTier = tier && topBox && topMm > topBox.bottomMm + 1 && near(roof, b.top, 3);
      const ceilingAt = ceilingUnderTier ? tier.toPx : roof;
      const local = dimensionsAtColumn(span, spans, measured);
      const separatelyPinned = local.exterior.some(mark => [mark.fromPx, mark.toPx].some(at => at > ceilingAt + 3 && at < datum - 3));
      const read = stock ? columnShelves(span, runs.x, stock, hScale, local.interior, { data, width, height },
        { at: ceilingAt, atPx: ceilingAt, mm: ceilingUnderTier ? topBox.bottomMm : topMm,
          part: ceilingUnderTier ? 'tier-floor' : 'roof', face: ceilingUnderTier ? 'min' : 'max', confirmed: Boolean(known || ceilingUnderTier) },
        { at: datum, atPx: datum, mm: bottomMm, part: plinth ? 'plinth' : 'floor', face: plinth ? 'max' : 'min', confirmed: Boolean(plinth) },
        options.allowIntegerLabelRounding && !separatelyPinned) : { shelves: [], tops: [], discrepancies: [], constraints: [], rounding: undefined };
      for (const discrepancy of read.discrepancies)
        unresolved.push('Подписанные приращения полок расходятся с наружным размером на ' + discrepancy + ' мм.');
      if (read.rounding) {
        const { nominalMm, actualMm, count, residualMm } = read.rounding;
        unresolved.push('В размерной цепочке невязка ' + Math.abs(residualMm) + ' мм. Принято чтение целых подписей как округлённых до миллиметра. ' +
          count + ' интервалов с подписью ' + nominalMm + ' мм имеют фактическую длину ' + String(actualMm).replace('.', ',') + ' мм каждый.');
      }
      const { shelves } = read;
      const verticalConstraints = read.constraints.map(c => ({ ...c, linePx: round(c.linePx / fx),
        upper: { ...c.upper, atPx: round(c.upper.atPx / fy) }, lower: { ...c.lower, atPx: round(c.lower.atPx / fy) } }));
      const column: DrawingColumn = { leftMm: span.leftMm, rightMm: span.rightMm, clearWidthMm: span.rightMm - span.leftMm,
        clearWidthSource: span.derived ? 'closed-chain' : 'label', bottomMm, topMm, shelves, shelfLevelsMm: shelves.map(s => s.levelMm),
        ...(verticalConstraints.length && { verticalConstraints }) };
      return { span, roof, known, tops: read.tops, column, interpreted: Boolean(read.rounding) };
    });
    const columns = analysis.map(({ span, roof, known, column }, index) => {
      if (known) return column;
      const adjacent = [analysis[index - 1], analysis[index + 1]].filter(item => item !== undefined);
      const adjoiningLevels = adjacent.flatMap(item => item.tops.filter(point => near(point.at, roof, 2) &&
        runs.x.some(run => near(run.at, point.at, 1) && run.start <= Math.min(span.fromPx, item.span.fromPx) + 4 &&
          run.end >= Math.max(span.toPx, item.span.toPx) - 4)));
      const inferred = adjoiningLevels[0];
      if (inferred && adjoiningLevels.every(point => near(point.mm, inferred.mm, .1))) return { ...column, topMm: inferred.mm };
      unresolved.push('Высота отсека определена по пикселям.');
      return column;
    });
    if (!columns.length) unresolved.push('Чистые ширины отсеков не подтверждены замкнутой цепочкой.');
    if (analysis.some(({ column, interpreted }) => !interpreted && column.shelves.some(s => !s.confirmed)))
      unresolved.push('Часть отметок полок не имеет согласованной размерной привязки.');
    const shells = stock ? assembleShells(widthRows, stock, columns) : [];
    if (columns.length && !shells.length) unresolved.push('Наружные границы самостоятельных корпусов не установлены.');
    const profile: DrawingProfile = { aspect: (b.right - b.left) / (b.bottom - b.top), steps: view.steps.map(step => ({
      from: (step.start - b.left) / (b.right - b.left), to: (step.end - b.left) / (b.right - b.left),
      height: (b.bottom - step.at) / (b.bottom - b.top),
    })) };
    const consistent = measured.filter(m => !(plinth && m.axis === 'y' && m.outside && near(m.fromPx, plinth.at, 3) &&
      near(m.toPx, b.bottom, 3) && !near(m.valueMm, plinth.mm, .1)));
    const marks = consistent.map(({ outside, textSide, ...m }) => ({ ...m, fromPx: round(m.fromPx / (m.axis === 'x' ? fx : fy)),
      toPx: round(m.toPx / (m.axis === 'x' ? fx : fy)), linePx: round(m.linePx / (m.axis === 'x' ? fy : fx)) }));
    result.push({ ...envelope, widthMm, heightMm, bounds: { left: round(b.left / fx), right: round(b.right / fx),
      top: round(b.top / fy), bottom: round(b.bottom / fy) }, imageSize: original, mmPerPixel: scale * fx,
      profile, columns, shells, plinthMm: plinth?.mm, topBox, measurements: marks, unresolved: [...new Set(unresolved)] });
  }
  return result;
}
