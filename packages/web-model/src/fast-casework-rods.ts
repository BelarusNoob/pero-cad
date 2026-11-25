import sharp from 'sharp';
import type { FastCaseworkView } from './fast-casework.js';

type Column = NonNullable<FastCaseworkView['columns']>[number];
type Raster = { data: Buffer; width: number; height: number };

function closedRing(pixels: Uint8Array, width: number, height: number) {
  const center = Math.floor(height / 2) * width + Math.floor(width / 2);
  if (pixels[center]) return false;
  const pending = [center];
  pixels[center] = 2;
  let area = 0;
  while (pending.length) {
    const p = pending.pop()!, x = p % width, y = Math.floor(p / width);
    if (x === 0 || y === 0 || x === width - 1 || y === height - 1) return false;
    area++;
    for (const next of [p - 1, p + 1, p - width, p + width]) if (!pixels[next]) {
      pixels[next] = 2;
      pending.push(next);
    }
  }
  return area >= width * height * .15;
}

function ringsInColumn(image: Raster, view: FastCaseworkView, column: Column) {
  const xScale = (view.bounds.right - view.bounds.left) / view.widthMm;
  const yScale = (view.bounds.bottom - view.bounds.top) / view.heightMm;
  if (!(xScale > 0) || !(yScale > 0)) return [];
  const middle = (column.leftMm + column.rightMm) / 2;
  const window = (column.rightMm - column.leftMm) * .22;
  const px = (mm: number) => Math.round(view.bounds.left + mm * xScale);
  const py = (mm: number) => Math.round(view.bounds.bottom - mm * yScale);
  const left = Math.max(0, px(middle - window)), right = Math.min(image.width - 1, px(middle + window));
  const top = Math.max(0, py(Math.min(column.topMm, view.topBox?.bottomMm ?? view.heightMm) - 20));
  const bottom = Math.min(image.height - 1, py(column.bottomMm + 30));
  if (right < left || bottom < top) return [];
  const width = right - left + 1, height = bottom - top + 1, visited = new Uint8Array(width * height);
  const dark = (x: number, y: number) => image.data[(top + y) * image.width + left + x] < 210;
  const levels: number[] = [];
  for (let seed = 0; seed < visited.length; seed++) {
    const sx = seed % width, sy = Math.floor(seed / width);
    if (visited[seed] || !dark(sx, sy)) continue;
    visited[seed] = 1;
    const pending = [seed];
    let minX = sx, minY = sy, maxX = sx, maxY = sy, area = 0;
    while (pending.length) {
      const p = pending.pop()!, x = p % width, y = Math.floor(p / width);
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
      area++;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const next = ny * width + nx;
          if (!visited[next] && dark(nx, ny)) { visited[next] = 1; pending.push(next); }
        }
      }
    }
    const w = maxX - minX + 1, h = maxY - minY + 1, ratio = w / h;
    const diameter = (w / xScale + h / yScale) / 2;
    if (minX === 0 || maxX === width - 1 || minY === 0 || maxY === height - 1 || w < 5 || h < 5 || ratio < .8 || ratio > 1.25 ||
        diameter < 16 || diameter > 80 || area < .15 * w * h || area > .7 * w * h) continue;
    const mask = Uint8Array.from({ length: w * h }, (_, i) => Number(dark(minX + i % w, minY + Math.floor(i / w))));
    if (!closedRing(mask, w, h)) continue;
    const position = Math.round((view.bounds.bottom - top - (minY + maxY) / 2) / yScale);
    if (!column.shelfLevelsMm.some(level => Math.abs(position - level) < 35)) levels.push(position);
  }
  return levels.sort((a, b) => a - b);
}

/** Accept isolated drawing symbols as rod positions only when the literal count closes. */
export async function attachFastDrawingRods<T extends FastCaseworkView>(
  input: Uint8Array, views: readonly T[], expectedCount: number,
): Promise<T[]> {
  if (!Number.isSafeInteger(expectedCount) || expectedCount <= 0 || !views.some(view => view.columns?.length)) return [...views];
  const { data, info } = await sharp(input, { limitInputPixels: 40_000_000 }).rotate().flatten({ background: 'white' }).greyscale()
    .raw().toBuffer({ resolveWithObject: true });
  let counted = 0;
  const enriched = views.map(view => ({ ...view, columns: view.columns?.map(column => {
    const levels = column.rodLevelsMm ?? ringsInColumn({ data, width: info.width, height: info.height }, view, column);
    counted += levels.length;
    return { ...column, rodLevelsMm: levels };
  }) }));
  return counted === expectedCount ? enriched : [...views];
}
