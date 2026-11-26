import type { Vec2 } from './spec.js';

type Raster = { data: Uint8Array; width: number; height: number };
export type DrawingStroke = { id: string; minPx: number; maxPx: number; yPx: number; outward: 'left' | 'right' };

/** A long vertical ink band at a change of height, measured exclusively on the original drawing. */
export function readVerticalStroke(raster: Raster, approximateX: number, fromY: number, toY: number, radius: number) {
  const { data, width, height } = raster;
  const first = Math.max(0, Math.ceil(fromY + (toY - fromY) * .17));
  const last = Math.min(height, Math.floor(toY - (toY - fromY) * .17));
  if (last - first < 12) return;
  const left = Math.max(0, Math.floor(approximateX - radius)), right = Math.min(width, Math.ceil(approximateX + radius));
  const ink: Vec2[] = [];
  for (let x = left; x < right; x++) {
    let dark = 0;
    for (let y = first; y < last; y++) if (data[y * width + x] < 224) dark++;
    if (dark < (last - first) * .84) continue;
    const band = ink.at(-1);
    if (band?.[1] === x) band[1]++;
    else ink.push([x, x + 1]);
  }
  const choices = ink.filter(([min, max]) => min > left && max < right && max - min <= radius / 2 + 1)
    .map(([minPx, maxPx]) => ({ minPx, maxPx, distance: Math.abs((minPx + maxPx) / 2 - approximateX) }))
    .sort((a, b) => a.distance - b.distance);
  const [best, other] = choices;
  if (!best || other && other.distance - best.distance < 1.5) return;
  return { minPx: best.minPx, maxPx: best.maxPx, yPx: (first + last) / 2 };
}

export function strokeSlice(points: Vec2[], y: number): Vec2 | undefined {
  const crossings = points.flatMap(([x, a], i) => {
    const [otherX, b] = points[(i + 1) % points.length];
    return (a > y) === (b > y) ? [] : [x + (otherX - x) * (y - a) / (b - a)];
  });
  if (crossings.length === 2 && crossings[0] !== crossings[1]) return [Math.min(...crossings), Math.max(...crossings)];
}

export function measureDrawingStroke(stroke: DrawingStroke, spans: Vec2[], extentPx: number) {
  const continuous: Vec2[] = [];
  for (const span of spans.sort((a, b) => a[0] - b[0])) {
    const prior = continuous.at(-1);
    if (prior && span[0] <= prior[1] + .0001) prior[1] = Math.max(prior[1], span[1]);
    else continuous.push(span);
  }
  const center = (stroke.minPx + stroke.maxPx) / 2;
  const edge = stroke.outward === 'right' ? 1 : 0;
  const xPx = continuous.map(span => span[edge]).sort((a, b) => Math.abs(a - center) - Math.abs(b - center))[0];
  const outsidePx = xPx === undefined ? Infinity : Math.max(stroke.minPx - xPx, xPx - stroke.maxPx, 0);
  return { ...stroke, xPx, insideInk: outsidePx === 0, boundaryFraction: outsidePx / extentPx };
}
