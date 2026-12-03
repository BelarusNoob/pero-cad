import { escapeSketchText, sketchViewDrawing } from './approval-sketch-svg.js';
import type { ApprovalSketch, SketchSheet, SketchView } from './approval-sketch-types.js';
import { DrawingFormatUnavailable, renderDrawingsPdf } from './drawing-formats.js';

export { renderApprovalSketchSvg } from './approval-sketch-svg.js';

const quantity = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const ink = '#252b29';
const paperWidth = 1400, paperHeight = 990;
const titleText = (value: string, limit: number) => escapeSketchText(value.length > limit ? value.slice(0, limit - 1) + '…' : value);

function limitedTitle(value: string, limit: number, preferredSize: number, width: number) {
  const size = Math.min(preferredSize, width / Math.max(1, Math.min(value.length, limit) * .9));
  return { size, text: titleText(value, limit) };
}

function printableSheet(sketch: ApprovalSketch, sheet: SketchSheet, view: SketchView, index: number, total: number) {
  const { markup, box } = sketchViewDrawing(view, sheet);
  const { x, y, width, height } = box;
  const materials = sketch.projection.materials;
  const drawingWidth = materials.length ? 992 : 1280;
  const drawingHeight = 710;
  const scale = Math.min(drawingWidth / width, drawingHeight / height);
  const translateX = 56 + (drawingWidth - width * scale) / 2 - x * scale;
  const translateY = 162 + (drawingHeight - height * scale) / 2 - y * scale;
  const reference = sketch.source.kind === 'model' ? `Редакция ${String(sketch.source.revisionNumber).padStart(2, '0')}` : 'Пустой лист';
  const order = sketch.draft.orderNumber ? `Заказ ${sketch.draft.orderNumber}` : '';
  const heading = limitedTitle(sketch.draft.title, 64, 32, 816);
  const sheetHeading = limitedTitle(sheet.title, 38, 21, 448);
  const visibleMaterials = materials.slice(0, 15);
  const materialRows = visibleMaterials.map((item, row) => `<text x="1090" y="${225 + row * 34}" font-size="15">${titleText(item.name, 24)}</text><text x="1338" y="${225 + row * 34}" text-anchor="end" font-size="15">${item.count}</text>`).join('');
  const remaining = materials.length - visibleMaterials.length;
  const list = materials.length ? `<path d="M1068 163V858" stroke="#d8d0c7"/><text x="1090" y="190" font-size="18" font-weight="bold">Материалы и фурнитура</text>${materialRows}${remaining > 0 ? `<text x="1090" y="${238 + visibleMaterials.length * 34}" font-size="15">Ещё ${remaining}</text>` : ''}` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${paperWidth}" height="${paperHeight}" viewBox="0 0 ${paperWidth} ${paperHeight}">
  <rect width="${paperWidth}" height="${paperHeight}" fill="#fff"/>
  <g fill="${ink}" font-family="sans-serif">
    <text x="56" y="66" font-size="20" font-weight="bold" letter-spacing="1">PERO CAD</text>
    <text x="56" y="111" font-size="${heading.size}" font-weight="bold">${heading.text}</text>
    ${order ? `<text x="1344" y="44" text-anchor="end" font-size="15">${titleText(order, 58)}</text>` : ''}
    <text x="1344" y="68" text-anchor="end" font-size="17">${reference}</text>
    <text x="1344" y="110" text-anchor="end" font-size="${sheetHeading.size}">${sheetHeading.text}</text>
    <path d="M56 140H1344M56 909H1344" stroke="#b8afa4"/>
    <g transform="translate(${translateX} ${translateY}) scale(${scale})">${markup}</g>
    ${list}
    <text x="56" y="940" font-size="14">${titleText(view.note ?? 'Размеры в миллиметрах', 120)}</text>
    <text x="1344" y="940" text-anchor="end" font-size="14">Лист ${quantity.format(index + 1)} из ${quantity.format(total)}</text>
  </g>
</svg>`;
}

export async function renderApprovalSketchPdf(sketch: ApprovalSketch, sheetIds?: readonly string[]): Promise<Buffer> {
  const selected = sheetIds ? new Set(sheetIds) : undefined;
  const sheets = sketch.draft.sheets.filter(sheet => !selected || selected.has(sheet.id));
  if (!sheets.length || (selected && selected.size !== sheets.length)) {
    throw new DrawingFormatUnavailable('Лист эскиза не найден.');
  }
  const byView = new Map(sketch.projection.views.map(view => [view.id, view]));
  const svgs = sheets.map((sheet, index) => {
    const view = byView.get(sheet.viewId);
    if (!view) throw new DrawingFormatUnavailable('Вид эскиза не найден.');
    return printableSheet(sketch, sheet, view, index, sheets.length);
  });
  return renderDrawingsPdf(svgs, sketch.draft.title, 'A3');
}
