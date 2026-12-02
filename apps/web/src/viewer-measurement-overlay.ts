import { millimetres } from './format';
import type { AuthoredDimension, Vec3 } from './types';
import { measurementDistance } from './viewer-measurements';
import type { ViewerMeasurementPoint } from './viewer-measurements';

type ScreenPoint = readonly [number, number];
type Segment = readonly [ScreenPoint, ScreenPoint];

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
}

function contains(rect: ScreenRect, [x, y]: ScreenPoint) {
  return x > rect.left && x < rect.right && y > rect.top && y < rect.bottom;
}

function nearestLabelCenter(preferred: ScreenPoint, bounds: ScreenRect, obstacles: readonly ScreenRect[], halfWidth: number) {
  const horizontal = halfWidth + 3, vertical = 9 + 3;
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

function closestInChain([x, y]: ScreenPoint, lines: readonly Segment[]): ScreenPoint | undefined {
  let closest: ScreenPoint | undefined;
  let distance = Infinity;
  for (const [[ax, ay], [bx, by]] of lines) {
    const dx = bx - ax, dy = by - ay, length = dx * dx + dy * dy;
    const t = length ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length)) : 0;
    const px = ax + dx * t, py = ay + dy * t;
    const lengthToLabel = (x - px) ** 2 + (y - py) ** 2;
    if (lengthToLabel < distance) { closest = [px, py]; distance = lengthToLabel; }
  }
  return closest;
}

export function drawViewerMeasurements(ctx: CanvasRenderingContext2D, options: OverlayOptions) {
  const { authored, points, project, width, height, dark, obstacles } = options;
  if ((!authored.length && !points.length) || width < 24 || height < 24) return;
  ctx.save();
  ctx.font = '600 12px ui-monospace, Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1.5;
  function drawSegment([a, b]: Segment) {
    ctx.moveTo(...a);
    ctx.lineTo(...b);
  }
  function onScreen([a, b]: Segment) {
    return Math.max(a[0], b[0]) >= 0 && Math.min(a[0], b[0]) <= width &&
      Math.max(a[1], b[1]) >= 0 && Math.min(a[1], b[1]) <= height;
  }
  function label(text: string, [x, y]: ScreenPoint, ink: string, lines: readonly Segment[]) {
    const textWidth = Math.min(ctx.measureText(text).width, width - 18);
    const half = textWidth / 2 + 5;
    const bounds = { left: half + 2, right: width - half - 2, top: 11, bottom: height - 11 };
    const preferred: ScreenPoint = [Math.max(bounds.left, Math.min(x, bounds.right)), Math.max(bounds.top, Math.min(y, bounds.bottom))];
    const position = nearestLabelCenter(preferred, bounds, obstacles, half);
    if (!position) return;
    if (position !== preferred) {
      const joint = closestInChain(position, lines);
      if (joint) {
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        drawSegment([joint, position]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    [x, y] = position;
    ctx.fillStyle = dark ? '#20303a' : '#faf8f4';
    ctx.beginPath();
    ctx.roundRect(x - half, y - 9, half * 2, 18, 3);
    ctx.fill();
    ctx.fillStyle = ink;
    ctx.fillText(text, x, y, textWidth);
  }
  const middle = (a: ScreenPoint, b: ScreenPoint): ScreenPoint => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - 12];
  const blue = dark ? '#9edbff' : '#175b86';
  ctx.strokeStyle = blue;
  for (const dimension of authored) {
    const start = project(dimension.start), end = project(dimension.end);
    const lineStart = project(dimension.lineStart), lineEnd = project(dimension.lineEnd);
    if (!start || !end || !lineStart || !lineEnd) continue;
    const lines: Segment[] = [[start, lineStart], [lineStart, lineEnd], [end, lineEnd]];
    if (!lines.some(onScreen)) continue;
    ctx.beginPath();
    for (const line of lines) drawSegment(line);
    const dx = lineEnd[0] - lineStart[0], dy = lineEnd[1] - lineStart[1], length = Math.hypot(dx, dy);
    if (length > 1) {
      for (const [x, y] of [lineStart, lineEnd]) drawSegment([[x - dy * 4 / length, y + dx * 4 / length],
        [x + dy * 4 / length, y - dx * 4 / length]]);
    }
    ctx.stroke();
    const prefix = dimension.kind === 'radius' ? 'R ' : dimension.kind === 'diameter' ? 'Ø ' : '';
    const text = dimension.label?.trim() || `${prefix}${millimetres(dimension.valueMm)} мм`;
    label(text, (dimension.labelPosition && project(dimension.labelPosition)) || middle(lineStart, lineEnd), blue, lines);
  }

  const amber = dark ? '#ffd184' : '#8a400a';
  const first = points[0] && project(points[0].point), last = points[1] && project(points[1].point);
  ctx.strokeStyle = amber;
  if (first && last && onScreen([first, last])) {
    ctx.beginPath();
    drawSegment([first, last]);
    ctx.stroke();
    label(`${millimetres(measurementDistance(points[0], points[1]))} мм`, middle(first, last), amber, [[first, last]]);
  }
  for (const point of [first, last]) {
    if (!point) continue;
    ctx.beginPath();
    ctx.arc(...point, 4, 0, Math.PI * 2);
    ctx.fillStyle = amber;
    ctx.fill();
  }
  ctx.restore();
}
