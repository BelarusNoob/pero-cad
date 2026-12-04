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
  dark: boolean;
}

const labelHalfHeight = 8;
const labelPadding = 4;
const edgeMargin = 2;
const collisionGap = 2;
const maxLabels = 128;
const maxCachedWidths = 2_048;
const overlayCache = new WeakMap<CanvasRenderingContext2D, { cells: Uint8Array; widths: Map<string, number> }>();

export function drawViewerPartNumbers(context: CanvasRenderingContext2D, {
  candidates, width, height, obstacles, dark,
}: PartNumberOptions): void {
  if (!candidates.length || !Number.isFinite(width) || !Number.isFinite(height) ||
      width <= (labelPadding + edgeMargin) * 2 || height < (labelHalfHeight + edgeMargin) * 2) return;

  // Сетка коллизий ограничена 256 ячейками на сторону при любом размере окна.
  const cellSize = Math.max(6, Math.ceil(Math.max(width, height) / 256));
  const columns = Math.ceil(width / cellSize), rows = Math.ceil(height / cellSize);
  const size = columns * rows;
  let cache = overlayCache.get(context);
  if (!cache) {
    cache = { cells: new Uint8Array(size), widths: new Map() };
    overlayCache.set(context, cache);
  } else if (cache.cells.length !== size) {
    cache.cells = new Uint8Array(size);
  } else {
    cache.cells.fill(0);
  }
  const { cells, widths } = cache;
  function visitCells(box: ScreenRect, reserve: boolean): boolean {
    const gap = reserve ? collisionGap : 0;
    const firstColumn = Math.max(0, Math.floor((box.left - gap) / cellSize));
    const lastColumn = Math.min(columns, Math.ceil((box.right + gap) / cellSize));
    const firstRow = Math.max(0, Math.floor((box.top - gap) / cellSize));
    const lastRow = Math.min(rows, Math.ceil((box.bottom + gap) / cellSize));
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
  for (const obstacle of obstacles) {
    if (obstacle.left < obstacle.right && obstacle.top < obstacle.bottom) visitCells(obstacle, true);
  }
  const anchorOccupied = (x: number, y: number) => cells[Math.floor(y / cellSize) * columns + Math.floor(x / cellSize)];
  const visible = candidates.filter(({ number, x, y, depth }) => number.length > 0 && Number.isFinite(depth) &&
    x >= edgeMargin && x <= width - edgeMargin &&
    y >= labelHalfHeight + edgeMargin && y <= height - labelHalfHeight - edgeMargin && !anchorOccupied(x, y));
  if (!visible.length) return;
  visible.sort((a, b) => Number(!!b.selected) - Number(!!a.selected) || a.depth - b.depth);

  const background = dark ? pero[8] : pero[0];
  const ink = dark ? pero[0] : pero[9];
  const maxTextWidth = width - (edgeMargin + labelPadding) * 2;
  const drawn = new Set<string>();
  context.save();
  context.font = '600 11px ui-monospace, Consolas, monospace';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  for (const { id, number, x, y, selected } of visible) {
    if (drawn.has(id) || anchorOccupied(x, y)) continue;
    let measuredWidth = widths.get(number);
    if (measuredWidth === undefined) {
      measuredWidth = context.measureText(number).width;
      if (widths.size < maxCachedWidths) widths.set(number, measuredWidth);
    }
    const textWidth = Math.min(measuredWidth, maxTextWidth);
    const halfWidth = textWidth / 2 + labelPadding;
    const box = { left: x - halfWidth, top: y - labelHalfHeight, right: x + halfWidth, bottom: y + labelHalfHeight };
    if (box.left < edgeMargin || box.right > width - edgeMargin || visitCells(box, false)) continue;
    visitCells(box, true);
    drawn.add(id);
    context.fillStyle = selected ? ink : background;
    context.beginPath();
    context.roundRect(box.left, box.top, halfWidth * 2, labelHalfHeight * 2, 3);
    context.fill();
    context.fillStyle = selected ? background : ink;
    context.fillText(number, x, y, textWidth);
    if (drawn.size >= maxLabels) break;
  }
  context.restore();
}
