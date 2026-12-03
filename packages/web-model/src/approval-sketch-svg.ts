import type { SketchDimension, SketchMark, SketchPoint, SketchSheet, SketchView } from './approval-sketch-types.js';

const ink = '#232726';
const quantity = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const number = (value: number) => Number(value.toFixed(5));

export function escapeSketchText(value: string) {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu, '').replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

export function formatSketchDimension(mark: SketchDimension) {
  const axis = mark.axis === 'horizontal' ? 0 : 1;
  return `${quantity.format(Math.abs(mark.to[axis] - mark.from[axis]))} мм`;
}

function dimensionLine(mark: SketchDimension) {
  const [x1, y1] = mark.from;
  const [x2, y2] = mark.to;
  const side = mark.offsetMm >= 0 ? Math.max : Math.min;
  if (mark.axis === 'horizontal') {
    const y = side(y1, y2) + mark.offsetMm;
    return { start: [x1, y] as SketchPoint, end: [x2, y] as SketchPoint, text: [(x1 + x2) / 2, y] as SketchPoint };
  }
  const x = side(x1, x2) + mark.offsetMm;
  return { start: [x, y1] as SketchPoint, end: [x, y2] as SketchPoint, text: [x, (y1 + y2) / 2] as SketchPoint };
}

const pathPoint = ([x, y]: SketchPoint) => `${number(x)} ${number(y)}`;

function lines(text: string): string[] {
  const output: string[] = [];
  for (const paragraph of text.split(/\r?\n/u)) {
    const words = paragraph.trim().split(/\s+/u);
    let line = '';
    for (const word of words) {
      if (line && line.length + word.length + 1 > 32) { output.push(line); line = ''; }
      line += (line ? ' ' : '') + word;
    }
    if (line) output.push(line);
  }
  return output;
}

export function sketchViewDrawing(view: SketchView, sheet: SketchSheet) {
  const font = Math.max(3, Math.max(view.widthMm, view.heightMm) * .016);
  const fragment = view.paths.map(path => `<path d="${escapeSketchText(path.d)}" fill="${escapeSketchText(path.fill)}"/>`);
  const marks: SketchMark[] = sheet.showAuto ? [...view.autoDimensions, ...sheet.marks] : sheet.marks;
  const min: SketchPoint = [0, 0], max: SketchPoint = [view.widthMm, view.heightMm];
  function extend(point: SketchPoint) {
    min[0] = Math.min(min[0], point[0]);
    min[1] = Math.min(min[1], point[1]);
    max[0] = Math.max(max[0], point[0]);
    max[1] = Math.max(max[1], point[1]);
  }

  for (const mark of marks) {
    if (mark.kind === 'dimension') {
      const { start, end, text } = dimensionLine(mark);
      const half = formatSketchDimension(mark).length * font * .4;
      const vertical = mark.axis === 'vertical';
      const x = text[0] - (vertical ? font * .25 : 0), y = text[1] - (vertical ? 0 : font * .32);
      extend([Math.min(start[0], end[0], x - (vertical ? font : half)), Math.min(start[1], end[1], y - (vertical ? half : font))]);
      extend([Math.max(start[0], end[0], x + (vertical ? font : half)), Math.max(start[1], end[1], y + (vertical ? half : font))]);
      const tick = font * .23;
      const guide = `M${pathPoint(mark.from)}L${pathPoint(start)}M${pathPoint(mark.to)}L${pathPoint(end)}M${pathPoint(start)}L${pathPoint(end)}`;
      const ticks = [start, end].map(point => `M${number(point[0] - tick)} ${number(point[1] + tick)}l${number(2 * tick)} ${number(-2 * tick)}`).join('');
      const rotation = vertical ? ` transform="rotate(-90 ${number(x)} ${number(y)})"` : '';
      fragment.push(`<path d="${guide}${ticks}" fill="none" stroke="${ink}" stroke-width="${number(font / 18)}"/><text x="${number(x)}" y="${number(y)}" text-anchor="middle"${rotation}>${formatSketchDimension(mark)}</text>`);
    } else {
      const rows = lines(mark.text);
      const right = mark.to[0] >= mark.from[0];
      const start = number(mark.to[0] + (right ? font * .35 : -font * .35)), top = number(mark.to[1] - font * .32);
      const extent = Math.max(0, ...rows.map(row => row.length * font * .72));
      extend([Math.min(mark.from[0], start - (right ? 0 : extent)), Math.min(mark.from[1], top - font)]);
      extend([Math.max(mark.from[0], start + (right ? extent : 0)), Math.max(mark.from[1], top + rows.length * font * 1.25)]);
      const text = rows.map((row, index) => `<tspan x="${start}" y="${number(top + index * font * 1.25)}">${escapeSketchText(row)}</tspan>`).join('');
      fragment.push(`<path d="M${pathPoint(mark.from)}L${pathPoint(mark.to)}" fill="none" stroke="${ink}" stroke-width="${number(font / 18)}"/><circle cx="${number(mark.from[0])}" cy="${number(mark.from[1])}" r="${number(font / 8)}"/><text text-anchor="${right ? 'start' : 'end'}">${text}</text>`);
    }
  }
  const box = { x: number(min[0]), y: number(min[1]), width: number(max[0] - min[0]), height: number(max[1] - min[1]) };
  const markup = `<g fill="${ink}" font-family="sans-serif" font-size="${number(font)}">${fragment.join('')}</g>`;
  return { box, markup };
}

export function renderApprovalSketchSvg(view: SketchView, sheet: SketchSheet): string {
  const { box, markup } = sketchViewDrawing(view, sheet);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box.x} ${box.y} ${box.width} ${box.height}">${markup}</svg>`;
}
