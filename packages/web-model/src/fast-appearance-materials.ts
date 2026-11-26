import type { FastPerception } from './fast-perception.js';
import type { SourceNote } from './reference-context.js';
import { storageOrder } from './storage-order.js';
import { materialOptions } from './spec.js';

type Raster = { data: Buffer; width: number; height: number };
type Face = FastPerception['blocks'][number]['faces'][number];

function panelSample(pixels: Raster, bbox: Face['bbox']) {
  const { data, width, height } = pixels;
  const lightness = (i: number) => .2126 * data[i] + .7152 * data[i + 1] + .0722 * data[i + 2];
  const chroma: number[] = [], relief: number[] = [];
  let warm = 0, stable = 0;
  for (let row = 0; row < 17; row++) for (let column = 0; column < 23; column++) {
    const x = Math.round((bbox[0] + (bbox[2] - bbox[0]) * (.18 + column * .028)) * width / 1000);
    const y = Math.round((bbox[1] + (bbox[3] - bbox[1]) * (.15 + row * .031)) * height / 1000);
    if (x < 3 || y < 3 || x + 3 >= width || y + 3 >= height) continue;
    const i = 3 * (y * width + x), luma = lightness(i);
    if (luma < 72 || luma > 231) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const horizontal = Math.abs(luma - (lightness(i - 9) + lightness(i + 9)) / 2);
    const vertical = Math.abs(luma - (lightness(i - 9 * width) + lightness(i + 9 * width)) / 2);
    const texture = Math.max(horizontal, vertical);
    if (r >= g && g >= b && r - b >= 7) warm++;
    if (texture <= 7) stable++;
    chroma.push((r - b) / luma);
    relief.push(texture);
  }
  if (chroma.length < 250) return;
  chroma.sort((a, b) => a - b);
  relief.sort((a, b) => a - b);
  return { warm: warm / chroma.length, stable: stable / chroma.length,
    chroma: chroma[Math.floor(chroma.length / 2)], texture: relief[Math.floor(relief.length / 2)] };
}

function hasSpecifiedLining(brief: string, notes: readonly SourceNote[]) {
  return [brief, ...notes.filter(note => note.role === 'specification').flatMap(note => note.requirements)]
    .some(text => /(?:облицовк\p{L}*|задн\p{L}*\s+(?:плоскост|стенк)\p{L}*)\s+(?:в\s+)?ниш\p{L}*.{0,35}(?:лдсп|мдф|шпон|эмал|декор)|(?:^|[;\n.])\s*ниш\p{L}*\s*[:—–-]\s*(?:лдсп|мдф|шпон|эмал)/iu.test(text));
}

/** Select a visual lining only when the captured bay is visibly smoother and less saturated than its identified wood. */
export function refineNicheLining(layout: FastPerception, pixels: Raster, brief: string, notes: readonly SourceNote[]) {
  if (layout.finishes?.wall || layout.blocks.length !== 1 || hasSpecifiedLining(brief, notes) ||
      layout.accessories.some(accessory => accessory.kind === 'panel' || accessory.kind === 'slats')) return;
  const order = storageOrder(brief, notes);
  if (order.boardMaterial !== 'board-wood-light-preview-16') return;
  const smoothStock = materialOptions().find(item => item.id === order.frontMaterial);
  if (!smoothStock || smoothStock.texture || (!smoothStock.product && !smoothStock.appearanceEstimate)) return;
  const block = layout.blocks[0], [left, top, right, bottom] = block.bbox;
  const span = (face: Face, axis: 0 | 1) => face.bbox[axis + 2] - face.bbox[axis];
  const [bay, alternate] = block.faces.filter(face => face.kind === 'open' && span(face, 1) >= .28 * (bottom - top) &&
    span(face, 0) >= .15 * (right - left) && !/(?:венге|древесн|под\s+дерев|шпон)/iu.test(face.finish ?? ''));
  if (!bay || alternate) return;
  const observed = panelSample(pixels, bay.bbox);
  if (!observed || observed.warm < .82 || observed.stable < .71 || observed.chroma < .05 || observed.chroma > .215) return;
  const comparison = block.faces.filter(face => face.kind !== 'open' && /древесн|светл\p{L}*\s+дерев|wood/iu.test(face.finish ?? ''))
    .some(face => {
      const sample = panelSample(pixels, face.bbox);
      return sample && sample.chroma >= observed.chroma + .047 && sample.texture >= observed.texture + 1.3;
    });
  if (comparison) layout.finishes = { ...layout.finishes, wall: 'board-beige-matte-preview-16' };
}
