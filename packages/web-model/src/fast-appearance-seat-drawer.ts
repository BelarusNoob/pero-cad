import type { FastPerception } from './fast-perception.js';

type Box = FastPerception['blocks'][number]['bbox'];
type Raster = { data: Buffer; width: number; height: number };
type Color = { lum: number; rb: number; gb: number };
type Range = [number, number];
const toPixels = (box: Box, image: Raster) => box.map((n, i) => Math.round(n * (i % 2 ? image.height : image.width) / 1000)) as Box;

function average(image: Raster, x: number, first: number, last: number): Color {
  let r = 0, g = 0, b = 0;
  for (let y = first; y <= last; y++) {
    const i = 3 * (y * image.width + x);
    r += image.data[i]; g += image.data[i + 1]; b += image.data[i + 2];
  }
  const sum = Math.max(1, r + g + b);
  return { lum: (.299 * r + .587 * g + .114 * b) / (last - first + 1), rb: (r - b) / sum, gb: (g - b) / sum };
}

function transition(image: Raster, x: number, y: number) {
  const before = average(image, x, y - 5, y - 2), after = average(image, x, y + 2, y + 5);
  const later = average(image, x, y + 5, y + 8);
  const change = (color: Color) => [color.lum - before.lum, 130 * (color.rb - before.rb), 130 * (color.gb - before.gb)];
  const a = change(after), b = change(later);
  if (a.reduce((sum, value, i) => sum + value * b[i], 0) <= 0) return 0;
  return Math.min(Math.hypot(...a), Math.hypot(...b));
}

function horizontalEdge(image: Raster, lanes: Range[], first: number, last: number, expected: number, threshold: number, separation = 6) {
  const samples = lanes.map(([left, right]) => Array.from({ length: 24 }, (_, i) =>
    Math.round(left + (right - left) * (.12 + .76 * i / 23))));
  const candidates: { y: number; score: number }[] = [];
  for (let y = Math.max(6, Math.ceil(first)); y <= Math.min(image.height - 10, Math.floor(last)); y++) {
    const shifts = samples.map(columns => columns.map(x => transition(image, x, y)));
    if (shifts.some(values => values.filter(value => value >= threshold).length < 15)) continue;
    const score = shifts.map(values => values.reduce((sum, value) => sum + Math.min(55, value), 0) / values.length)
      .reduce((sum, value) => sum + value, 0) / (1 + .012 * Math.abs(y - expected));
    candidates.push({ y, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  const [best] = candidates;
  if (best && !candidates.some(item => Math.abs(item.y - best.y) > separation && item.score > best.score * .90)) return best.y;
}

function cushionSeam(image: Raster, [left, right]: Range, around: number) {
  const samples = Array.from({ length: 24 }, (_, i) => Math.round(left + (right - left) * (.12 + .76 * i / 23)));
  let strongest: { y: number; contrast: number } | undefined;
  for (let y = Math.max(7, around - 6); y <= Math.min(image.height - 8, around + 6); y++) {
    const readings = samples.map(x => Math.min(average(image, x, y - 6, y - 4).lum, average(image, x, y + 4, y + 6).lum) -
      average(image, x, y, y).lum);
    const contrast = readings.reduce((sum, value) => sum + Math.min(55, value), 0) / readings.length;
    if (readings.filter(value => value >= 12).length >= 15 && (!strongest || strongest.contrast < contrast))
      strongest = { y, contrast };
  }
  return strongest?.y ?? around;
}

/** Read the cushion/face and face/base transitions separately on the full image. */
export function readUnderSeatBoundaries(image: Raster, bodyBox: Box, seatBox: Box, sides: Box[], verifiedBottom?: number) {
  const body = toPixels(bodyBox, image), seat = toPixels(seatBox, image);
  const lane: Range = [Math.max(body[0], seat[0]), Math.min(body[2], seat[2])];
  const width = lane[1] - lane[0], height = body[3] - body[1];
  if (width < 50 || height < 95 || lane[0] < 0 || lane[1] >= image.width) return;
  const peer = sides.map(box => toPixels(box, image)).filter(box => box[2] - box[0] >= 34)
    .sort((a, b) => Math.abs(body[3] - a[3]) - Math.abs(body[3] - b[3]))[0];
  const pad = Math.max(5, Math.min(16, Math.round(height * .021)));
  const confirmed = verifiedBottom === undefined ? undefined : Math.round(verifiedBottom * image.height / 1000);
  const lower = confirmed ?? (peer && horizontalEdge(image, [lane, [peer[0], peer[2]]], peer[3] - pad, peer[3] + pad, peer[3], 11));
  if (lower === undefined) return;
  const edge = horizontalEdge(image, [lane], seat[1] + Math.max(8, width * .082),
    Math.min(lower - Math.max(15, width * .105), seat[3] + Math.min(18, width * .16)), seat[3], 19, 10);
  const bottom = edge === undefined ? undefined : cushionSeam(image, lane, edge);
  const normalized = (y: number) => Math.round(1000 * y / image.height);
  return { facadeBottom: normalized(lower), ...(bottom !== undefined && { seatBottom: normalized(bottom) }) };
}
