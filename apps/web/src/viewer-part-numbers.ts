import { pero } from './pero-colors';
import type { ScreenRect } from './viewer-measurement-overlay';

export interface ViewerPartNumberCandidate {
  id: string;
  number: string;
  x: number;
  y: number;
  /** Меньшая глубина соответствует ближайшей детали. */
  depth: number;
  selected?: boolean;
}

interface PartNumberOptions {
  candidates: readonly ViewerPartNumberCandidate[];
  width: number;
  height: number;
  obstacles: readonly ScreenRect[];
  occluded?: ReadonlySet<string>;
  visitLayout?: (candidate: ViewerPartNumberCandidate) => void | 'occluded' | 'pause';
  dark: boolean;
}

const labelHalfHeight = 8;
const labelPadding = 4;
const edgeMargin = 2;
const collisionGap = 2;
const maxLabels = 128;
const maxCachedWidths = 2_048;
type NumberLayoutCache = {
  cells: Uint8Array;
  widths: Map<string, number>;
  visible: ViewerPartNumberCandidate[];
  drawn: Set<string>;
};
const overlayCache = new WeakMap<CanvasRenderingContext2D, NumberLayoutCache>();

export function drawViewerPartNumbers(context: CanvasRenderingContext2D, {
  candidates, width, height, obstacles, occluded, visitLayout, dark,
}: PartNumberOptions): void {
  if (!candidates.length || !Number.isFinite(width) || !Number.isFinite(height) ||
      width <= (labelPadding + edgeMargin) * 2 || height < (labelHalfHeight + edgeMargin) * 2) return;

  // Сетка коллизий ограничена 256 ячейками на сторону при любом размере окна.
  const cellSize = Math.max(6, Math.ceil(Math.max(width, height) / 256));
  const columns = Math.ceil(width / cellSize), rows = Math.ceil(height / cellSize);
  const size = columns * rows;
  let cache = overlayCache.get(context);
  if (!cache) {
    cache = { cells: new Uint8Array(size), widths: new Map(), visible: [], drawn: new Set() };
    overlayCache.set(context, cache);
  } else if (cache.cells.length !== size) {
    cache.cells = new Uint8Array(size);
  } else {
    cache.cells.fill(0);
  }
  const { cells, widths, visible, drawn } = cache;
  function visitCells(left: number, top: number, right: number, bottom: number, reserve: boolean): boolean {
    const gap = reserve ? collisionGap : 0;
    const firstColumn = Math.max(0, Math.floor((left - gap) / cellSize));
    const lastColumn = Math.min(columns, Math.ceil((right + gap) / cellSize));
    const firstRow = Math.max(0, Math.floor((top - gap) / cellSize));
    const lastRow = Math.min(rows, Math.ceil((bottom + gap) / cellSize));
    if (firstColumn >= lastColumn) return false;
    for (let row = firstRow; row < lastRow; row++) {
      const start = row * columns + firstColumn;
      const end = row * columns + lastColumn;
      if (reserve) {
        cells.fill(1, start, end);
      } else {
        for (let index = start; index < end; index++) if (cells[index]) return true;
      }
    }
    return false;
  }
  for (const { left, top, right, bottom } of obstacles) {
    if (left < right && top < bottom) visitCells(left, top, right, bottom, true);
  }
  const anchorOccupied = (x: number, y: number) => cells[Math.floor(y / cellSize) * columns + Math.floor(x / cellSize)];
  for (const candidate of candidates) {
    const { id, number, x, y, depth } = candidate;
    if (occluded?.has(id)) continue;
    if (number.length > 0 && Number.isFinite(depth) && x >= edgeMargin && x <= width - edgeMargin &&
        y >= labelHalfHeight + edgeMargin && y <= height - labelHalfHeight - edgeMargin && !anchorOccupied(x, y)) {
      visible.push(candidate);
    }
  }
  if (!visible.length) return;
  visible.sort((a, b) => Number(!!b.selected) - Number(!!a.selected) || a.depth - b.depth);

  const background = dark ? pero[8] : pero[0];
  const ink = dark ? pero[0] : pero[9];
  const maxTextWidth = width - (edgeMargin + labelPadding) * 2;
  context.save();
  try {
    context.font = '600 11px ui-monospace, Consolas, monospace';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    for (const candidate of visible) {
      const { id, number, x, y, selected } = candidate;
      if (drawn.has(id) || anchorOccupied(x, y)) continue;
      let measuredWidth = widths.get(number);
      if (measuredWidth === undefined) {
        measuredWidth = context.measureText(number).width;
        if (widths.size < maxCachedWidths) widths.set(number, measuredWidth);
      }
      const textWidth = Math.min(measuredWidth, maxTextWidth);
      const halfWidth = textWidth / 2 + labelPadding;
      const left = x - halfWidth, right = x + halfWidth;
      const top = y - labelHalfHeight, bottom = y + labelHalfHeight;
      if (left < edgeMargin || right > width - edgeMargin || visitCells(left, top, right, bottom, false)) continue;
      const outcome = visitLayout?.(candidate);
      if (outcome === 'occluded') continue;
      if (outcome === 'pause') break;
      visitCells(left, top, right, bottom, true);
      drawn.add(id);
      if (!visitLayout) {
        context.fillStyle = selected ? ink : background;
        context.beginPath();
        context.roundRect(left, top, halfWidth * 2, labelHalfHeight * 2, 3);
        context.fill();
        context.fillStyle = selected ? background : ink;
        context.fillText(number, x, y, textWidth);
      }
      if (drawn.size >= maxLabels) break;
    }
  } finally {
    visible.length = 0;
    drawn.clear();
    context.restore();
  }
}
