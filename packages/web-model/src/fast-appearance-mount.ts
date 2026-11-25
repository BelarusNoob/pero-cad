import type { FastPerception } from './fast-perception.js';
import { visiblePlinthJoint } from './construction-evidence.js';

type Block = FastPerception['blocks'][number];
type Box = Block['bbox'];
type Raster = { data: Buffer; width: number; height: number };
type Color = { light: number; red: number; green: number };

function scanColor(pixels: Raster, x: number, from: number, to: number): Color {
  let r = 0, g = 0, b = 0;
  for (let y = from; y <= to; y++) {
    const offset = (y * pixels.width + x) * 3;
    r += pixels.data[offset]; g += pixels.data[offset + 1]; b += pixels.data[offset + 2];
  }
  const total = Math.max(1, r + g + b);
  return { light: (r + g + b) / (3 * (to - from + 1)), red: (r - b) / total, green: (g - b) / total };
}

function step(pixels: Raster, x: number, y: number, span: number): Color {
  const above = scanColor(pixels, x, y - span - 2, y - 2), below = scanColor(pixels, x, y + 2, y + span + 2);
  return { light: below.light - above.light, red: below.red - above.red, green: below.green - above.green };
}

const boxInPixels = (box: Box, { width, height }: Raster) => box.map((n, i) => Math.round(n * (i % 2 ? height : width) / 1000)) as Box;
const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const chromaDistance = (a: Color, b: Color) => Math.hypot(a.red - b.red, a.green - b.green);

/** Locate two material boundaries in the original projected elevation. This says nothing about the hidden support. */
function floorBand(block: Block, pixels: Raster): Box | undefined {
  const [outerLeft, top, outerRight, bottom] = boxInPixels(block.bbox, pixels);
  const height = bottom - top;
  if (height < 110) return;
  const faces = block.faces.filter(face => face.kind !== 'open').map(face => boxInPixels(face.bbox, pixels))
    .filter(box => box[3] >= bottom - height * .055 && box[3] <= bottom + height * .025);
  if (!faces.length) return;
  // Use the lower fronts for the sampling span. A loose overview may include a wall jamb on one side.
  const left = Math.max(outerLeft, Math.min(...faces.map(box => box[0])));
  const right = Math.min(outerRight, Math.max(...faces.map(box => box[2])));
  const width = right - left;
  if (width < Math.max(80, (outerRight - outerLeft) * .60) || left < 0 || right >= pixels.width) return;
  const zones: [number[], number[]] = [[], []];
  for (let i = 2; i < 62; i++) {
    const x = Math.round(left + (i + .5) * width / 64);
    if (faces.some(box => x >= box[0] + 3 && x <= box[2] - 3)) zones[i < 32 ? 0 : 1].push(x);
  }
  if (zones.some(xs => xs.length < 10)) return;
  const frontDatum = median(faces.map(box => box[3]));
  let upper = -1, score = 0;
  const pad = Math.max(4, Math.min(14, Math.round(height * .02)));
  for (let y = Math.max(6, frontDatum - pad); y <= Math.min(pixels.height - 8, frontDatum + pad); y++) {
    const measurements = zones.map(xs => xs.map(x => Math.abs(step(pixels, x, y, 1).light)));
    if (measurements.some(rows => rows.filter(value => value >= 10).length < rows.length * .65)) continue;
    const broad = measurements.flat().reduce((sum, n) => sum + Math.min(42, n), 0);
    const sharp = zones.flat().reduce((sum, x) => sum + Math.min(42,
      Math.abs(scanColor(pixels, x, y - 1, y - 1).light - scanColor(pixels, x, y, y).light)), 0);
    const strength = broad + sharp * .35;
    if (strength > score) { upper = y; score = strength; }
  }
  if (upper < 0) return;

  const first = upper + Math.max(7, Math.round(height * .017));
  const last = Math.min(pixels.height - 15, upper + Math.round(height * .085));
  const candidates: { y: number; strength: number }[] = [];
  for (let y = first; y <= last; y++) {
    const shifts = zones.map(xs => xs.map(x => step(pixels, x, y, 3)));
    const contrast = shifts.map(rows => ({ light: median(rows.map(v => v.light)), red: median(rows.map(v => v.red)),
      green: median(rows.map(v => v.green)), coverage: rows.filter(v => {
        const chroma = Math.hypot(v.red, v.green);
        return chroma >= .045 || Math.abs(v.light) >= 8 && chroma >= .017;
      }).length / rows.length }));
    const [a, b] = contrast;
    const chroma = Math.min(Math.hypot(a.red, a.green), Math.hypot(b.red, b.green));
    if (contrast.some(c => c.coverage < .52) || chroma < .017 || a.red * b.red + a.green * b.green <= 0 ||
        chroma < .045 && (Math.min(Math.abs(a.light), Math.abs(b.light)) < 7 || a.light * b.light <= 0)) continue;
    // Across both halves, the change has to lead into a surface with a
    // persistent color. A narrow trim line or a shadow on that surface fails.
    const persists = zones.map(xs => xs.filter(x => {
      const before = scanColor(pixels, x, y - 6, y - 3);
      const near = scanColor(pixels, x, y + 2, y + 5), far = scanColor(pixels, x, y + 9, y + 14);
      const shift = chromaDistance(before, near);
      return shift >= .019 && chromaDistance(before, far) >= .02 && chromaDistance(near, far) <= shift * .65 + .012;
    }).length / xs.length);
    // An occupied portion, for example footwear, may obscure one half of the seam.
    // A material jump still has to be visible along both halves of the same bay.
    if (Math.min(...persists) < .36 || Math.max(...persists) < .60) continue;
    candidates.push({ y, strength: chroma * Math.sqrt(persists[0] * persists[1]) });
  }
  const [best, ...rest] = candidates.sort((a, b) => b.strength - a.strength);
  if (!best || rest.some(mark => Math.abs(mark.y - best.y) > Math.max(5, height * .015) && mark.strength > best.strength * .88)) return;
  return [zones[0][0], upper, zones[1].at(-1)!, best.y].map((n, i) =>
    Math.round(n * 1000 / (i % 2 ? pixels.height : pixels.width))) as Box;
}

export function unverifiedPhotoPlinth(mount: Block['mounting']): boolean {
  return mount?.support === 'plinth' && mount.evidence !== 'brief' && (!!mount.gap || !visiblePlinthJoint(mount.basis));
}

export function refinePhotographicMounting(layout: FastPerception, source: FastPerception, pixels: Raster) {
  for (const block of layout.blocks) {
    if (block.dimensions?.plinthMm !== undefined) continue;
    if (block.mounting && unverifiedPhotoPlinth(block.mounting)) block.mounting = { ...block.mounting, support: 'unknown' };
    if (block.mounting?.gap || block.mounting?.floorBand ||
        block.mounting && block.mounting.support !== 'unknown' && block.mounting.support !== 'wall') continue;
    const initial = source.blocks.find(item => item.id === block.id);
    if (!initial) continue;
    const observed = floorBand(initial, pixels);
    if (observed) block.mounting = { ...block.mounting, support: block.mounting?.support ?? 'unknown', floorBand: observed };
  }
}

export function estimatePhotoFloorBand(block: Block, heightMm: number): number | undefined {
  const band = block.mounting?.floorBand;
  if (!band || !(heightMm > 0)) return;
  const [left, top, right, bottom] = block.bbox;
  const span = band[1] - top;
  if (span <= 0 || Math.abs(band[1] - bottom) > span * .055 || Math.min(right, band[2]) - Math.max(left, band[0]) < (right - left) * .55) return;
  const estimate = (band[3] - band[1]) * heightMm / span;
  if (estimate >= 10 && estimate <= heightMm * .10) return Math.round(estimate / 5) * 5;
}

export function photoMountingQuestion(layout: FastPerception, heightMm?: number): string | undefined {
  if (layout.blocks.length !== 1) return;
  const [block] = layout.blocks;
  if (!block.mounting?.floorBand || block.mounting.support !== 'unknown' || block.dimensions?.plinthMm !== undefined) return;
  const estimate = estimatePhotoFloorBand(block, heightMm ?? block.dimensions?.heightMm ?? 0);
  const mark = estimate === undefined ? 'Под фасадами видна отдельная нижняя полоса.' :
    'Для эскиза низ корпуса принят примерно в ' + estimate + ' мм над полом по высоте видимой полосы.';
  return mark + ' Уточните, корпус подвесной со свободным пространством под ним или стоит на заглублённом цоколе. Можно указать точную отметку от пола.';
}
