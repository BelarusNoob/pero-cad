import { contradictsTopGrip, drawerTopSketchNote } from './construction-evidence.js';
import type { FastPerception } from './fast-perception.js';
import type { SourceNote } from './reference-context.js';

type Block = FastPerception['blocks'][number];
type Face = Block['faces'][number];
type Box = Face['bbox'];
type Raster = { data: Buffer; width: number; height: number };
type Row = { face: Face; box: Box };
type Gap = { y: number; from: number; to: number; pixels: number; strength: number };
const width = (box: Box) => box[2] - box[0];
const height = (box: Box) => box[3] - box[1];
const scale = (values: Box, p: Raster, toPixels: boolean) => values.map((value, i) => {
  const side = i % 2 ? p.height : p.width;
  return Math.round(toPixels ? value * side / 1000 : value * 1000 / side);
}) as Box;

function luma(p: Raster, x: number, y: number) {
  const i = 3 * (y * p.width + x);
  return .299 * p.data[i] + .587 * p.data[i + 1] + .114 * p.data[i + 2];
}

function profile(p: Raster, x: number, y: number, unit: number) {
  const level = (offsets: number[]) => offsets.reduce((value, offset) => value + luma(p, x, y + offset * unit), 0) / offsets.length;
  return Math.min(level([-10, -9, -8]), level([8, 9, 10]));
}

function readGap(p: Raster, outline: Box, expected: number): Gap | undefined {
  const w = width(outline), unit = Math.max(1, Math.floor(w / 240));
  const inset = Math.round(w * .10), start = outline[0] + inset, end = outline[2] - inset;
  const stride = Math.max(1, Math.floor((end - start) / 52));
  const columns = Array.from({ length: Math.max(0, Math.ceil((end - start) / stride)) }, (_, i) => start + i * stride);
  if (columns.length < 25 || start < 0 || end > p.width || w < 64) return;
  const reach = Math.max(5 * unit, Math.min(12 * unit, Math.round(height(outline) * .12)));
  const candidates: Gap[] = [];
  for (let y = Math.max(10 * unit, Math.round(expected - reach));
    y <= Math.min(p.height - 11 * unit, Math.round(expected + reach)); y++) {
    const bases = columns.map(x => profile(p, x, y, unit));
    const depths = columns.map((x, i) => bases[i] - luma(p, x, y));
    const core = depths.flatMap((depth, i) => depth >= Math.max(14, bases[i] * .27) ? [i] : []);
    if (core.length < columns.length * .78) continue;
    const band = (offset: number, strong = false) => core.filter(i =>
      bases[i] - luma(p, columns[i], y + offset * unit) >= Math.max(strong ? 14 : 8, bases[i] * (strong ? .27 : .14))).length / core.length;
    const lowerShoulder = [1, 2, 3].every(offset => band(offset) >= .72);
    const upperShoulder = [-1, -2, -3].every(offset => band(offset) >= .72);
    const exposedSlot = band(-1, true) >= .78 && band(1, true) >= .78 &&
      Math.max(band(-2, true), band(2, true)) >= .78;
    // A one- or two-pixel stroke, including antialiasing, lacks a coherent shoulder or a broad interior.
    if (!lowerShoulder && !upperShoulder && !exposedSlot) continue;
    const extent = (direction: number) => {
      let reach = 0;
      while (reach < 6 && band((reach + 1) * direction) >= .72) reach++;
      return reach;
    };
    const from = columns[core[0]], to = columns[core.at(-1)!] + stride;
    if (to - from < w * .68) continue;
    const strength = core.reduce((sum, i) => sum + Math.min(75, depths[i]), 0) / columns.length /
      (1 + .025 * Math.abs(y - expected) / unit);
    candidates.push({ y, from, to, pixels: (1 + extent(-1) + extent(1)) * unit, strength });
  }
  candidates.sort((a, b) => b.strength - a.strength);
  const [best] = candidates;
  if (best && !candidates.some(item => Math.abs(item.y - best.y) > 5 * unit && item.strength >= best.strength * .82)) return best;
}

function sameLane(a: Row, b: Row) {
  const tolerance = Math.max(4, Math.min(width(a.box), width(b.box)) * .065);
  return Math.abs(a.box[0] - b.box[0]) <= tolerance && Math.abs(a.box[2] - b.box[2]) <= tolerance;
}

function registeredBankGaps(block: Block, image: Raster, bank: readonly Row[]) {
  const profile = block.frontCorners?.photoProfile, measured = block.drawerPhotoDatums;
  if (bank.length !== block.faces.length || measured?.aboveBottomPx.length !== bank.length ||
      profile?.widthPx !== image.width || measured.elevation?.imageHeightPx !== image.height) return;
  const bottom = measured.elevation.bottomPx;
  const [, left, right] = profile.columns;
  return bank.map(({ box }, i) => {
    const expected = bottom - measured.aboveBottomPx[i];
    if (Math.abs(expected - box[1]) > Math.max(12, height(box) * .23)) return;
    // Match a verified seam to the same drawer and still require its visible shoulder.
    return readGap(image, [left, box[1], right, box[3]], expected);
  });
}

/** Repeated openings support a proposal, while light and shadow alone cannot identify the mechanism. */
export function refinePhotoDrawerGaps(block: Block, image: Raster, brief: string, notes: readonly SourceNote[]): void {
  if (!block.faces.some(face => face.kind === 'drawer') || contradictsTopGrip(brief, notes)) return;
  const rows = block.faces.filter(face => face.kind === 'drawer' && (face.count ?? 1) === 1)
    .map(face => ({ face, box: scale(face.bbox, image, true) })).sort((a, b) => a.box[1] - b.box[1]);
  const banks: Row[][] = [];
  for (const row of rows) {
    const lanes = banks.filter(bank => sameLane(bank[0], row));
    if (lanes.length === 1) lanes[0].push(row);
    else banks.push([row]);
  }
  for (const bank of banks) {
    if (bank.length < 2 || bank.some(({ face, box }, i) => face.pull || height(box) < 22 ||
      box[0] <= 1 || box[1] <= 1 || box[2] >= image.width - 1 || box[3] >= image.height - 1 ||
      i > 0 && Math.abs(box[1] - bank[i - 1].box[3]) > Math.max(8, height(box) * .12))) continue;
    const estimated = bank.map(({ box }, i) => readGap(image, box, i === 0 ? box[1] : (box[1] + bank[i - 1].box[3]) / 2));
    const gaps = estimated.every(Boolean) ? estimated : registeredBankGaps(block, image, bank) ?? estimated;
    if (gaps.some(gap => gap === undefined)) continue;
    const visible = gaps as Gap[];
    if (Math.max(...visible.map(gap => gap.pixels)) > Math.min(...visible.map(gap => gap.pixels)) * 2.2) continue;
    for (const [index, { face, box }] of bank.entries()) {
      const gap = visible[index];
      const bbox = scale([gap.from, box[1], gap.to, box[1] + Math.min(gap.pixels, height(box) * .17)], image, false);
      face.pull = { kind: 'recessed', form: 'recess', milling: 'edge-open', openEdge: 'top', basis: drawerTopSketchNote, bbox };
    }
  }
}
