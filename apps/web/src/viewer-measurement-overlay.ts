import { millimetres } from './format';
import type { AuthoredDimension, Vec3 } from './types';
import { measurementDistance } from './viewer-measurements';
import type { ViewerMeasurementPoint } from './viewer-measurements';

type ScreenPoint = readonly [number, number];
export type ScreenSegment = readonly [ScreenPoint, ScreenPoint];

export interface ScreenRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface OverlayOptions {
  authored: readonly AuthoredDimension[];
  points: readonly ViewerMeasurementPoint[];
  project: (point: Vec3) => ScreenPoint | undefined;
  width: number;
  height: number;
  dark: boolean;
  obstacles: readonly ScreenRect[];
  fixedStrokes?: readonly ScreenSegment[];
  labelObstacles?: ScreenRect[];
}

const labelHalfHeight = 9;
const obstacleGap = 3;
const maxLabelAttempts = 2_048;
const mixedStroke = -1;
const caption = -2;
const directions = [[0, -1], [0, 1], [-1, 0], [1, 0], [-.7, -.7], [.7, -.7], [-.7, .7], [.7, .7]];
const outerDirections = [...directions, [-.45, -.89], [.45, -.89], [-.45, .89], [.45, .89],
  [-.89, -.45], [.89, -.45], [-.89, .45], [.89, .45]];
const offsets = [[0, 0], ...[6, 12, 24, 36, 48, 60, 78, 96].flatMap(step =>
  (step < 78 ? directions : outerDirections).map(([x, y]) => [x * step, y * step]))];

function contains(rect: ScreenRect, [x, y]: ScreenPoint) {
  return x > rect.left && x < rect.right && y > rect.top && y < rect.bottom;
}

export function nearestLabelCenter(preferred: ScreenPoint, bounds: ScreenRect, obstacles: readonly ScreenRect[], halfWidth: number,
  halfHeight = labelHalfHeight) {
  const horizontal = halfWidth + obstacleGap, vertical = halfHeight + obstacleGap;
  const blocked = obstacles.map(rect => ({ left: rect.left - horizontal, right: rect.right + horizontal,
    top: rect.top - vertical, bottom: rect.bottom + vertical }));
  if (!blocked.some(rect => contains(rect, preferred))) return preferred;

  const xs = [preferred[0], bounds.left, bounds.right, ...blocked.flatMap(rect => [rect.left, rect.right])];
  const ys = [preferred[1], bounds.top, bounds.bottom, ...blocked.flatMap(rect => [rect.top, rect.bottom])];
  let best: ScreenPoint | undefined;
  let nearest = Infinity;
  for (const x of xs) for (const y of ys) {
    const point: ScreenPoint = [x, y];
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom ||
        blocked.some(rect => contains(rect, point))) continue;
    const distance = (x - preferred[0]) ** 2 + (y - preferred[1]) ** 2;
    if (distance < nearest) { best = point; nearest = distance; }
  }
  return best;
}

function closestInChain([x, y]: ScreenPoint, lines: readonly ScreenSegment[],
  reachable: (point: ScreenPoint) => boolean): ScreenPoint | undefined {
  let closest: ScreenPoint | undefined;
  let distance = Infinity;
  for (const [[ax, ay], [bx, by]] of lines) {
    const dx = bx - ax, dy = by - ay, length = dx * dx + dy * dy;
    const projection = length ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length)) : 0;
    for (const t of [projection, 0, 1]) {
      const px = ax + dx * t, py = ay + dy * t;
      const lengthToLabel = (x - px) ** 2 + (y - py) ** 2;
      if (lengthToLabel < distance && reachable([px, py])) { closest = [px, py]; distance = lengthToLabel; }
    }
  }
  return closest;
}

function clipSegment([a, b]: ScreenSegment, { left, top, right, bottom }: ScreenRect): ScreenSegment | undefined {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  let start = 0, end = 1;
  for (const [value, delta, min, max] of [[a[0], dx, left, right], [a[1], dy, top, bottom]]) {
    if (!delta) {
      if (value < min || value > max) return;
      continue;
    }
    const t0 = (min - value) / delta, t1 = (max - value) / delta;
    start = Math.max(start, Math.min(t0, t1));
    end = Math.min(end, Math.max(t0, t1));
    if (start > end) return;
  }
  return [[a[0] + start * dx, a[1] + start * dy], [a[0] + end * dx, a[1] + end * dy]];
}

class ScreenOccupancy {
  private readonly cellSize: number;
  private readonly columns: number;
  private readonly rows: number;
  // В ячейке хранится владелец линии, смешанные линии или подпись.
  private readonly cells: Int32Array;

  constructor(width: number, height: number) {
    this.cellSize = Math.max(3, Math.ceil(Math.max(width, height) / 256));
    this.columns = Math.ceil(width / this.cellSize);
    this.rows = Math.ceil(height / this.cellSize);
    this.cells = new Int32Array(this.columns * this.rows);
  }

  private visitSpan(row: number, left: number, right: number, test: (index: number) => boolean) {
    const first = Math.max(0, Math.floor(left / this.cellSize));
    const last = Math.min(this.columns - 1, Math.floor(right / this.cellSize));
    for (let column = first; column <= last; column++) if (test(row * this.columns + column)) return true;
    return false;
  }

  private visitRows(top: number, bottom: number, test: (row: number) => boolean) {
    const first = Math.max(0, Math.floor(top / this.cellSize));
    const last = Math.min(this.rows - 1, Math.floor(bottom / this.cellSize));
    for (let row = first; row <= last; row++) if (test(row)) return true;
    return false;
  }

  private visitRect(rect: ScreenRect, test: (index: number) => boolean) {
    return this.visitRows(rect.top, rect.bottom, row => this.visitSpan(row, rect.left, rect.right, test));
  }

  private visitStroke([a, b]: ScreenSegment, padding: number, test: (index: number) => boolean) {
    const [start, end] = a[1] <= b[1] ? [a, b] : [b, a];
    const dx = end[0] - start[0], dy = end[1] - start[1];
    return this.visitRows(start[1] - padding, end[1] + padding, row => {
      const t0 = dy ? Math.max(0, (row * this.cellSize - padding - start[1]) / dy) : 0;
      const t1 = dy ? Math.min(1, ((row + 1) * this.cellSize + padding - start[1]) / dy) : 1;
      if (t0 > t1) return false;
      const x0 = start[0] + dx * t0, x1 = start[0] + dx * t1;
      return this.visitSpan(row, Math.min(x0, x1) - padding, Math.max(x0, x1) + padding, test);
    });
  }

  reserveStroke(line: ScreenSegment, owner: number, padding = 1) {
    this.visitStroke(line, padding, index => {
      const occupied = this.cells[index];
      if (!occupied) this.cells[index] = owner;
      else if (occupied !== caption && occupied !== mixedStroke && occupied !== owner) this.cells[index] = mixedStroke;
      return false;
    });
  }

  reserveCaption(rect: ScreenRect) {
    this.visitRect(rect, index => { this.cells[index] = caption; return false; });
  }

  blocksCaption(rect: ScreenRect, owner: number) {
    return this.visitRect(rect, index => this.cells[index] !== 0 && this.cells[index] !== owner);
  }

  blocksLeader(line: ScreenSegment) {
    return this.visitStroke(line, 1, index => this.cells[index] === caption);
  }
}

interface LabelGuide {
  owner: number;
  text: string;
  lineStart: ScreenPoint;
  lineEnd: ScreenPoint;
  labelPosition?: Vec3;
  ink: string;
  chain: readonly ScreenSegment[];
}

interface PlacedCaption {
  position: ScreenPoint;
  textWidth: number;
  box: ScreenRect;
  text: string;
  ink: string;
}

export function drawViewerMeasurements(ctx: CanvasRenderingContext2D, options: OverlayOptions) {
  const { authored, points, project, width, height, dark, obstacles, fixedStrokes = [], labelObstacles } = options;
  if ((!authored.length && !points.length) || width < 24 || height < 24) return;
  const screen = { left: 0, top: 0, right: width, bottom: height };
  const grid = new ScreenOccupancy(width, height);
  let attemptsRemaining = maxLabelAttempts;
  for (const line of fixedStrokes) grid.reserveStroke(line, mixedStroke);
  ctx.save();
  ctx.font = '600 12px ui-monospace, Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1.5;
  function drawSegment([a, b]: ScreenSegment) {
    ctx.moveTo(...a);
    ctx.lineTo(...b);
  }
  function visible(lines: readonly ScreenSegment[]) {
    return lines.flatMap(line => {
      const clipped = clipSegment(line, screen);
      return clipped ? [clipped] : [];
    });
  }
  function drawLines(lines: readonly ScreenSegment[], owner: number) {
    for (const line of lines) {
      drawSegment(line);
      grid.reserveStroke(line, owner);
    }
  }
  function placeLabel({ owner, text, lineStart, lineEnd, labelPosition, ink, chain }: LabelGuide): PlacedCaption | undefined {
    if (attemptsRemaining === 0) return;
    const textWidth = Math.min(ctx.measureText(text).width, width - 18);
    const half = textWidth / 2 + 5;
    const bounds = { left: half + 2, right: width - half - 2, top: labelHalfHeight + 2, bottom: height - labelHalfHeight - 2 };
    const clamp = ([x, y]: ScreenPoint): ScreenPoint =>
      [Math.max(bounds.left, Math.min(x, bounds.right)), Math.max(bounds.top, Math.min(y, bounds.bottom))];
    const anchor = (labelPosition && project(labelPosition)) || middle(lineStart, lineEnd);
    const preferred = clamp(anchor);
    const base = nearestLabelCenter(preferred, bounds, obstacles, half);
    if (!base) {
      attemptsRemaining--;
      return;
    }
    for (const [dx, dy] of offsets) {
      if (attemptsRemaining === 0) return;
      attemptsRemaining--;
      const position = clamp([base[0] + dx, base[1] + dy]);
      const [x, y] = position;
      const box = { left: x - half, top: y - labelHalfHeight, right: x + half, bottom: y + labelHalfHeight };
      if (grid.blocksCaption(box, owner) || obstacles.some(rect =>
        box.left < rect.right + obstacleGap && box.right > rect.left - obstacleGap &&
        box.top < rect.bottom + obstacleGap && box.bottom > rect.top - obstacleGap)) continue;
      if (x !== preferred[0] || y !== preferred[1]) {
        const joint = closestInChain(position, chain, point => {
          const leader: ScreenSegment = [point, position];
          return !grid.blocksLeader(leader) && !obstacles.some(rect => clipSegment(leader, rect));
        });
        if (!joint) continue;
        const leader: ScreenSegment = [joint, position];
        ctx.strokeStyle = ink;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        drawSegment(leader);
        ctx.stroke();
        ctx.setLineDash([]);
        grid.reserveStroke(leader, owner);
      }
      grid.reserveCaption(box);
      return { position, textWidth, box, text, ink };
    }
  }
  function drawCaption({ position: [x, y], textWidth, box, text, ink }: PlacedCaption) {
    ctx.fillStyle = dark ? '#20303a' : '#faf8f4';
    ctx.beginPath();
    ctx.roundRect(box.left, box.top, box.right - box.left, labelHalfHeight * 2, 3);
    ctx.fill();
    ctx.fillStyle = ink;
    ctx.fillText(text, x, y, textWidth);
  }
  const middle = (a: ScreenPoint, b: ScreenPoint): ScreenPoint => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - 12];
  const blue = dark ? '#9edbff' : '#175b86';
  const priorities = Array.from({ length: 9 }, (): LabelGuide[] => []);
  ctx.strokeStyle = blue;
  ctx.beginPath();
  for (const [index, dimension] of authored.entries()) {
    const start = project(dimension.start), end = project(dimension.end);
    const lineStart = project(dimension.lineStart), lineEnd = project(dimension.lineEnd);
    if (!start || !end || !lineStart || !lineEnd) continue;
    const dimensionLine = clipSegment([lineStart, lineEnd], screen);
    const chain = visible([[start, lineStart], [end, lineEnd]]);
    if (dimensionLine) chain.push(dimensionLine);
    if (!chain.length) continue;
    const strokes = [...chain];
    const dx = lineEnd[0] - lineStart[0], dy = lineEnd[1] - lineStart[1], length = Math.hypot(dx, dy);
    if (length > 1) {
      for (const [x, y] of [lineStart, lineEnd]) {
        const tick = clipSegment([[x - dy * 4 / length, y + dx * 4 / length],
          [x + dy * 4 / length, y - dx * 4 / length]], screen);
        if (tick) strokes.push(tick);
      }
    }
    const owner = index + 1;
    drawLines(strokes, owner);
    const prefix = dimension.kind === 'radius' ? 'R ' : dimension.kind === 'diameter' ? 'Ø ' : '';
    const text = dimension.label?.trim() || `${prefix}${millimetres(dimension.valueMm)} мм`;
    const visibleLength = dimensionLine ? Math.hypot(dimensionLine[1][0] - dimensionLine[0][0],
      dimensionLine[1][1] - dimensionLine[0][1]) : 0;
    priorities[Math.min(priorities.length - 1, Math.floor(visibleLength / 12))]
      .push({ owner, text, lineStart, lineEnd, labelPosition: dimension.labelPosition, ink: blue, chain });
  }
  ctx.stroke();

  const amber = dark ? '#ffd184' : '#8a400a';
  const first = points[0] && project(points[0].point), last = points[1] && project(points[1].point);
  const rulerOwner = authored.length + 1;
  let ruler: LabelGuide | undefined;
  if (first && last) {
    const line = clipSegment([first, last], screen);
    if (line) {
      ctx.strokeStyle = amber;
      ctx.beginPath();
      drawLines([line], rulerOwner);
      ctx.stroke();
      ruler = { owner: rulerOwner, text: `${millimetres(measurementDistance(points[0], points[1]))} мм`,
        lineStart: first, lineEnd: last, ink: amber, chain: [line] };
    }
  }
  for (const point of [first, last]) {
    if (!point) continue;
    ctx.beginPath();
    ctx.arc(...point, 4, 0, Math.PI * 2);
    ctx.fillStyle = amber;
    ctx.fill();
    grid.reserveStroke([point, point], rulerOwner, 4);
  }
  const captions: PlacedCaption[] = [];
  function addCaption(guide: LabelGuide) {
    const placed = placeLabel(guide);
    if (placed) captions.push(placed);
    return placed;
  }
  if (ruler) addCaption(ruler);
  const repeated: LabelGuide[] = [];
  const seen = new Set<string>();
  for (const guides of priorities.reverse()) {
    if (attemptsRemaining === 0) break;
    for (const guide of guides) {
      if (attemptsRemaining === 0) break;
      if (seen.has(guide.text)) repeated.push(guide);
      else if (addCaption(guide)) seen.add(guide.text);
    }
  }
  for (const guide of repeated) {
    if (attemptsRemaining === 0) break;
    addCaption(guide);
  }
  for (const placed of captions) drawCaption(placed);
  if (labelObstacles) for (const { box } of captions) labelObstacles.push(box);
  ctx.restore();
}
