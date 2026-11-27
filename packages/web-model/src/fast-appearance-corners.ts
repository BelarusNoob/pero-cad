import sharp from 'sharp';
import type { FastPerception } from './fast-perception.js';
import { drawerSideTermination, measureDrawerPhotoDatums } from './drawer-photo-datums.js';
import { refinePhotoDrawerGaps } from './fast-appearance-drawer.js';
import type { SourceNote } from './reference-context.js';

type Block = FastPerception['blocks'][number];
type Box = Block['bbox'];
type Profile = NonNullable<NonNullable<Block['frontCorners']>['photoProfile']>;
type Raster = { data: Buffer; width: number; height: number };
type RegisteredProfile = { profile: Profile; drawerPhotoDatums?: Block['drawerPhotoDatums'] };

const width = (box: Box) => box[2] - box[0];
const height = (box: Box) => box[3] - box[1];
const toPixels = (box: Box, raster: Raster) => box.map((n, i) => Math.round(n * (i % 2 ? raster.height : raster.width) / 1000)) as Box;
const middle = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

function light(pixels: Raster, x: number, y: number) {
  const i = (y * pixels.width + x) * 3;
  return (pixels.data[i] + pixels.data[i + 1] + pixels.data[i + 2]) / 3;
}

function verticalBoundary(pixels: Raster, rows: number[][], window: [number, number], kind: 'outline' | 'joint', expected?: number,
  verify?: (x: number) => boolean) {
  const candidates: { x: number; score: number }[] = [];
  for (let x = Math.max(3, Math.ceil(window[0])); x <= Math.min(pixels.width - 4, Math.floor(window[1])); x++) {
    const byQuarter = rows.map(region => region.reduce((total, y) => {
      const before = (light(pixels, x - 3, y) + light(pixels, x - 2, y)) / 2;
      const after = (light(pixels, x + 2, y) + light(pixels, x + 3, y)) / 2;
      const step = Math.abs(before - after);
      const center = Math.min(light(pixels, x, y), light(pixels, x - 1, y));
      const sharpEdge = Math.abs(light(pixels, x, y) - light(pixels, x - 1, y));
      const energy = kind === 'outline' ? step + sharpEdge * .35 : Math.max(step * .56, (Math.min(before, after) - center) * 1.3);
      return total + Math.min(65, energy);
    }, 0) / region.length);
    const score = byQuarter.reduce((a, b) => a + b, 0) / byQuarter.length;
    const minimum = kind === 'outline' ? 9 : 6;
    if (score < minimum || byQuarter.filter(n => n >= minimum * .65).length < 3 || verify && !verify(x)) continue;
    candidates.push({ x, score: score / (1 + (expected === undefined ? 0 : Math.abs(x - expected) * .018)) });
  }
  const [best, ...rest] = candidates.sort((a, b) => b.score - a.score);
  if (!best || rest.some(candidate => Math.abs(candidate.x - best.x) > 4 && candidate.score > best.score * .91)) return;
  if (kind === 'joint') {
    const samples = rows.flat();
    const from = Math.max(0, best.x - 5), to = Math.min(pixels.width - 1, best.x + 5);
    const values = Array.from({ length: to - from + 1 }, (_, i) => {
      const x = from + i;
      return samples.reduce((total, y) => total + light(pixels, x, y), 0) / samples.length;
    });
    const low = Math.min(...values), contrast = Math.min(values[0], values.at(-1)!) - low;
    if (contrast >= 4) {
      const at = values.flatMap((value, i) => value <= low + contrast * .19 ? [from + i] : []);
      return Math.round((at[0] + at.at(-1)!) / 2);
    }
  }
  return best.x;
}

function visibleCornerProfile(block: Block, pixels: Raster, image: number): RegisteredProfile | undefined {
  const drawers = block.faces.filter(face => face.kind === 'drawer');
  const count = drawers.reduce((n, face) => n + (face.count ?? 1), 0);
  if (drawers.length !== block.faces.length || count < 2 ||
      drawers.some(face => (face.count ?? 1) > 1 && face.repeat === 'x')) return;
  const incompleteRepeat = drawers.some(face => (face.count ?? 1) > 1 && !face.repeat);
  const bounds = toPixels(block.bbox, pixels);
  const wide = width(bounds), high = height(bounds);
  if (wide < 90 || high < 75) return;
  const leaves = drawers.map(face => toPixels(face.bbox, pixels));
  const leftHint = middle(leaves.map(box => box[0])), rightHint = middle(leaves.map(box => box[2]));
  if (rightHint - leftHint < wide * .48 || leaves.some(box =>
    Math.abs(box[0] - leftHint) > wide * .057 || Math.abs(box[2] - rightHint) > wide * .057)) return;
  const bankTop = Math.max(bounds[1], Math.min(...leaves.map(box => box[1])));
  const bankBottom = Math.min(bounds[3], Math.max(...leaves.map(box => box[3]))), bankHeight = bankBottom - bankTop;
  if (bankHeight < high * .63) return;
  const rows = Array.from({ length: 4 }, (_, part) => Array.from({ length: 21 }, (_, i) =>
    Math.round(bankTop + bankHeight * (part + (i + .5) / 21) / 4)).filter(y => y >= 0 && y < pixels.height &&
      leaves.some(leaf => y >= leaf[1] + height(leaf) * .10 && y <= leaf[3] - height(leaf) * .10)));
  if (rows.some(quarter => quarter.length < 5)) return;

  const register = (extended: boolean): RegisteredProfile | undefined => {
    const pad = Math.max(5, Math.round(wide * (extended ? .14 : .064)));
    const terminators = (inward: 1 | -1) => extended ? (x: number) => {
      const margin = Math.max(7, Math.min(30, high * .09));
      return drawerSideTermination(pixels, x, bounds[1], margin, inward, 1) !== undefined &&
        drawerSideTermination(pixels, x, bounds[3], margin, inward, -1) !== undefined;
    } : undefined;
    const hintAllowance = extended ? pad : 0;
    const outerLeft = verticalBoundary(pixels, rows, [bounds[0] - pad, Math.min(bounds[0] + pad, leftHint + hintAllowance - 4)],
      'outline', bounds[0], terminators(1));
    const outerRight = verticalBoundary(pixels, rows, [Math.max(bounds[2] - pad, rightHint - hintAllowance + 4), bounds[2] + pad],
      'outline', bounds[2], terminators(-1));
    if (outerLeft === undefined || outerRight === undefined || outerRight - outerLeft < wide * (extended ? .7 : .8)) return;
    const outside = outerRight - outerLeft, insetMin = Math.max(5, outside * .023), insetMax = outside * .23;
    const inner = (side: 'left' | 'right', hint: number) => {
      const from = side === 'left' ? outerLeft + insetMin : outerRight - insetMax;
      const to = side === 'left' ? outerLeft + insetMax : outerRight - insetMin;
      const trustHint = hint >= from && hint <= to;
      const near = Math.max(7, outside * (extended ? .092 : .045));
      const window: [number, number] = trustHint ? [Math.max(from, hint - near), Math.min(to, hint + near)] : [from, to];
      return verticalBoundary(pixels, rows, window, 'joint', trustHint ? hint : undefined);
    };
    const innerLeft = inner('left', leftHint), innerRight = inner('right', rightHint);
    if (innerLeft === undefined || innerRight === undefined || innerRight - innerLeft < outside * .54) return;
    const columns: Box = [outerLeft, innerLeft, innerRight, outerRight];
    const drawerPhotoDatums = measureDrawerPhotoDatums(pixels, bounds, columns, count);
    return { profile: { image, widthPx: pixels.width, columns }, drawerPhotoDatums };
  };
  const initial = register(false);
  if (initial?.drawerPhotoDatums?.elevation) return initial;
  // A loose region may include adjoining furniture, or only hint at the repeat
  // axis. In either case accept the wider search only when both vertical edges
  // end at the same verified elevation and the full stack of gaps is visible.
  const extended = register(true);
  return extended?.drawerPhotoDatums?.elevation ? extended : incompleteRepeat ? undefined : initial;
}

function hasAppearance(layout: FastPerception) {
  return layout.sources.some(source => source.image === layout.visualImage && source.role === 'appearance');
}

export function applyRasterCornerProfiles(layout: FastPerception, pixels: Raster): FastPerception {
  if (!hasAppearance(layout)) return layout;
  const blocks = layout.blocks.map(block => {
    if (block.frontCorners?.kind !== 'front-to-side') return block;
    const corner = visibleCornerProfile(block, pixels, layout.visualImage);
    if (!corner || block.drawerPhotoDatums?.elevation && !corner.drawerPhotoDatums?.elevation) return block;
    const { profile, drawerPhotoDatums } = corner;
    return { ...block, drawerPhotoDatums, frontCorners: { ...block.frontCorners, photoProfile: profile } };
  });
  return blocks.some((block, i) => block !== layout.blocks[i]) ? { ...layout, blocks } : layout;
}

async function cornerRaster(image: Buffer): Promise<Raster> {
  const result = await sharp(image, { limitInputPixels: 40_000_000 }).rotate().resize({ width: 1500, height: 1300,
    fit: 'inside', withoutEnlargement: true }).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  return { data: result.data, width: result.info.width, height: result.info.height };
}

/** Read a saved drawer bank's fixed sides from its original view without changing any other feature. */
export async function refineCaseworkCornerProfile(layout: FastPerception, image: Buffer): Promise<FastPerception> {
  if (!hasAppearance(layout) || !layout.blocks.some(block => block.frontCorners?.kind === 'front-to-side')) return layout;
  return applyRasterCornerProfiles(layout, await cornerRaster(image));
}

/** Only a complete photographed drawer bank can settle an otherwise redundant close-up. */
export async function verifyPhotographedDrawerBank(layout: FastPerception, image: Buffer, brief: string, notes: readonly SourceNote[]) {
  const [block] = layout.blocks;
  if (layout.blocks.length !== 1 || block.frontCorners?.kind !== 'front-to-side' || block.frontCorners?.sides?.length === 1 ||
      block.faces.length < 2 || block.faces.some(face => face.kind !== 'drawer' || (face.count ?? 1) !== 1)) return;
  if (block.faces.some(({ pull }) => pull && (pull.evidence === 'brief' || pull.kind !== 'recessed' ||
      pull.form === 'projecting' || pull.form === 'seam' || pull.milling === 'face-groove' || pull.openEdge && pull.openEdge !== 'top'))) return;
  const raster = await cornerRaster(image);
  const [registered] = applyRasterCornerProfiles(layout, raster).blocks;
  if (!registered.frontCorners?.photoProfile || !registered.drawerPhotoDatums?.elevation ||
      registered.drawerPhotoDatums.aboveBottomPx.length !== block.faces.length) return;
  const checked: Block = { ...registered, faces: registered.faces.map(face => ({ ...face, pull: undefined })) };
  refinePhotoDrawerGaps(checked, raster, brief, notes);
  if (checked.faces.some(({ pull }) => pull?.kind !== 'recessed' || pull.milling !== 'edge-open' || pull.openEdge !== 'top' || !pull.bbox)) return;
  return checked;
}

export function photographedCornerBands(block: Block, widthMm: number, image: number) {
  const profile = block.frontCorners?.photoProfile;
  if (!profile || profile.image !== image) return;
  const [outerLeft, innerLeft, innerRight, outerRight] = profile.columns;
  const scale = widthMm / (outerRight - outerLeft);
  return { left: (innerLeft - outerLeft) * scale, right: (outerRight - innerRight) * scale, mmPerPixel: scale };
}
