import { writeCsv, type CsvCell } from './csv.js';
import type { CuttingDraft, CuttingPart, CuttingRectangle, CuttingSource } from './cutting-types.js';

const headers = ['Тип', 'Версия карты', 'Лист / остаток', 'Копия', 'Номер', 'Деталь', 'Материал', 'Толщина (мм)',
  'X (мм)', 'Y (мм)', 'Ширина (мм)', 'Высота (мм)', 'Поворот (°)', 'Пропил (мм)', 'Припуск на сторону (мм)',
  'Обрезка (мм)', 'Примечание'];

const excludedNotes = { 'bent-panel': 'Гнутая панель', 'unconfirmed-board': 'Параметры листовой заготовки не подтверждены' };
const sheetGrain = { none: 'У листа нет заданного направления', x: 'Текстура листа по X', y: 'Текстура листа по Y' };
const partGrain = { free: 'Свободный поворот', u: 'Текстура детали по ширине', v: 'Текстура детали по высоте' };
const partGrainLabel = { free: 'свободно', u: 'U', v: 'V' };

type CsvRow = {
  kind: string; stock?: string; copy?: number; detail?: Pick<CuttingPart, 'number' | 'name'>;
  material?: string; thickness?: number; rect?: Partial<CuttingRectangle>; rotation?: number; trim?: number; note?: string;
};

export function renderCuttingCsv(source: CuttingSource, draft: CuttingDraft): Buffer {
  const { settings, plan, version } = draft;
  const parts = new Map(source.parts.map(part => [part.partId, part]));
  const stockById = new Map(settings.stock.map(stock => [stock.id, stock]));
  const materials = new Map(source.parts.map(part => [part.materialId, part.materialName]));
  const rows: CsvCell[][] = [headers];
  function append(item: CsvRow) {
    rows.push([item.kind, version, item.stock, item.copy, item.detail?.number, item.detail?.name,
      item.material, item.thickness, item.rect?.xMm, item.rect?.yMm, item.rect?.widthMm, item.rect?.heightMm,
      item.rotation, settings.kerfMm, settings.allowanceMm, item.trim ?? settings.trimMm, item.note]);
  }

  append({ kind: 'Настройки', note: `Минимальная сторона остатка ${settings.minOffcutMm} мм.` });
  for (const note of source.notes) append({ kind: 'Примечание', note });
  for (const sheet of plan.sheets) {
    const stock = stockById.get(sheet.stockId)!;
    const common = { stock: stock.label, copy: sheet.copy, material: materials.get(stock.materialId),
      thickness: stock.thicknessMm, trim: stock.trimMm };
    const coverage = sheet.offcutsConfirmed ? '' : '. Подтверждённых остатков для этой раскладки нет';
    append({ ...common, kind: stock.kind === 'sheet' ? 'Лист' : 'Исходный остаток',
      rect: { xMm: 0, yMm: 0, widthMm: stock.widthMm, heightMm: stock.heightMm }, note: sheetGrain[stock.grain] + coverage + '.' });
    for (const placement of sheet.placements) {
      const part = parts.get(placement.partId)!;
      const grain = partGrain[settings.grainByPart[part.partId] ?? part.grain ?? 'free'];
      const note = part.blankOnly ? `Прямоугольная заготовка для фигурной детали. ${grain}.` : `${grain}.`;
      append({ ...common, kind: 'Заготовка', detail: part, rect: placement, rotation: placement.rotation, note });
    }
    if (sheet.offcutsConfirmed) for (const rect of sheet.offcuts) append({ ...common, kind: 'Подтверждённый остаток', rect });
  }
  for (const id of plan.unplacedPartIds) {
    const part = parts.get(id)!;
    append({ kind: 'Неразмещённая деталь', detail: part, material: part.materialName, thickness: part.thicknessMm,
      rect: part, note: 'Размеры заготовки до ручного припуска.' });
  }
  for (const detail of source.excluded) append({ kind: 'Вне раскроя', detail, note: excludedNotes[detail.reason] });
  return Buffer.from(writeCsv(rows), 'utf8');
}

const layers = { '0': 7, LIST: 7, RABOCHAYA_ZONA: 8, ZAGOTOVKI: 5, OSTATKI: 3, PODPISI: 7 } as const;
type DrawingLayer = keyof typeof layers;

function dxfLabel(value: string) {
  return value.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/gu, ' ')
    .replaceAll('\\', '\\U+005C').replaceAll('%', '\\U+0025');
}

function dxfLabelLines(value: string): string[] {
  const lines: string[] = [];
  let line = '';
  let bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(dxfLabel(character), 'utf8');
    if (bytes + size > 200) {
      lines.push(line);
      line = '';
      bytes = 0;
    }
    line += character;
    bytes += size;
  }
  if (line) lines.push(line);
  return lines;
}

export function renderCuttingDxf(source: CuttingSource, draft: CuttingDraft): Buffer {
  const parts = new Map(source.parts.map(part => [part.partId, part]));
  const materials = new Map(source.parts.map(part => [part.materialId, part.materialName]));
  const stockById = new Map(draft.settings.stock.map(stock => [stock.id, stock]));
  const lines: (string | number)[] = [];
  const pair = (code: number, value: string | number) => lines.push(code, value);
  let nextHandle = 0x100;
  const handle = () => (nextHandle++).toString(16).toUpperCase();
  const coordinate = (value: number) => Number(value.toFixed(6));
  function section(name: string) { pair(0, 'SECTION'); pair(2, name); }
  function symbolTable(name: string, count: number) {
    const key = handle();
    pair(0, 'TABLE'); pair(2, name); pair(5, key); pair(100, 'AcDbSymbolTable'); pair(70, count);
    return key;
  }
  function entity(type: string, layer: DrawingLayer, subClass: string) {
    pair(0, type); pair(5, handle()); pair(100, 'AcDbEntity'); pair(8, layer); pair(100, subClass);
  }
  function rectangle(layer: DrawingLayer, { xMm, yMm, widthMm, heightMm }: CuttingRectangle, offset: number) {
    entity('LWPOLYLINE', layer, 'AcDbPolyline'); pair(90, 4); pair(70, 1);
    const points = [[xMm, yMm], [xMm + widthMm, yMm], [xMm + widthMm, yMm + heightMm], [xMm, yMm + heightMm]];
    for (const [x, y] of points) { pair(10, coordinate(x + offset)); pair(20, coordinate(-y)); }
  }
  function label(value: string, x: number, y: number, size: number) {
    entity('TEXT', 'PODPISI', 'AcDbText');
    pair(10, coordinate(x)); pair(20, coordinate(y)); pair(30, 0);
    pair(40, Math.max(.000001, coordinate(size))); pair(1, dxfLabel(value));
    pair(100, 'AcDbText');
  }

  section('HEADER');
  pair(9, '$ACADVER'); pair(1, 'AC1021');
  pair(9, '$INSUNITS'); pair(70, 4);
  pair(9, '$MEASUREMENT'); pair(70, 1);
  pair(0, 'ENDSEC');
  section('TABLES');
  const linetypes = symbolTable('LTYPE', 1);
  pair(0, 'LTYPE'); pair(5, handle()); pair(330, linetypes);
  pair(100, 'AcDbSymbolTableRecord'); pair(100, 'AcDbLinetypeTableRecord');
  pair(2, 'CONTINUOUS'); pair(70, 0); pair(3, ''); pair(72, 65); pair(73, 0); pair(40, 0); pair(0, 'ENDTAB');
  const layerTable = symbolTable('LAYER', Object.keys(layers).length);
  for (const [layer, color] of Object.entries(layers)) {
    pair(0, 'LAYER'); pair(5, handle()); pair(330, layerTable);
    pair(100, 'AcDbSymbolTableRecord'); pair(100, 'AcDbLayerTableRecord');
    pair(2, layer); pair(70, 0); pair(62, color); pair(6, 'CONTINUOUS');
  }
  pair(0, 'ENDTAB'); pair(0, 'ENDSEC');

  section('ENTITIES');
  let offset = 0;
  let sheetDepth = 0;
  for (const sheet of draft.plan.sheets) {
    const stock = stockById.get(sheet.stockId)!;
    rectangle('LIST', { xMm: 0, yMm: 0, widthMm: stock.widthMm, heightMm: stock.heightMm }, offset);
    rectangle('RABOCHAYA_ZONA', sheet.usable, offset);
    const stockLabels = [`${stock.label} · ${sheet.copy} · ${stock.thicknessMm} мм`,
      `Материал — ${materials.get(stock.materialId) ?? stock.materialId}`, `Код материала — ${stock.materialId}`,
      sheetGrain[stock.grain]].flatMap(dxfLabelLines);
    stockLabels.forEach((value, row) => label(value, offset, 12 + (stockLabels.length - 1 - row) * 14, 10));
    for (const placement of sheet.placements) {
      rectangle('ZAGOTOVKI', placement, offset);
      const part = parts.get(placement.partId)!;
      const grain = partGrainLabel[draft.settings.grainByPart[part.partId] ?? part.grain ?? 'free'];
      const title = `№ ${part.number} · ${grain} · ${placement.rotation}°${part.blankOnly ? ' · фигурная деталь' : ''}`;
      const partLabels = dxfLabelLines(title);
      const columns = Math.max(...partLabels.map(value => value.length)) + 2;
      const fontSize = Math.min(12, placement.widthMm / columns, placement.heightMm / (2 + 1.4 * partLabels.length));
      partLabels.forEach((value, row) => label(value,
        offset + placement.xMm + fontSize, -placement.yMm - (1.6 + 1.4 * row) * fontSize, fontSize));
    }
    if (sheet.offcutsConfirmed) for (const offcut of sheet.offcuts) rectangle('OSTATKI', offcut, offset);
    else label('Подтверждённых остатков нет', offset, -stock.heightMm - 16, 10);
    offset += Math.max(stock.widthMm, ...stockLabels.map(value => value.length * 10)) + 100;
    sheetDepth = Math.max(sheetDepth, stock.heightMm);
  }

  let captionY = -sheetDepth - 34;
  function caption(value: string) {
    for (const line of dxfLabelLines(value)) {
      label(line, 0, captionY, 10);
      captionY -= 16;
    }
  }
  const { kerfMm, allowanceMm, trimMm } = draft.settings;
  caption(`Карта ${draft.version} · Пропил ${kerfMm} мм · Припуск на сторону ${allowanceMm} мм · Обрезка по умолчанию ${trimMm} мм`);
  caption('U — текстура по ширине детали, V — по высоте. Угол относится к повороту заготовки на листе.');
  if (draft.plan.unplacedPartIds.length) caption(`Неразмещённые детали: ${draft.plan.unplacedPartIds.length}`);
  for (const id of draft.plan.unplacedPartIds) {
    const part = parts.get(id)!;
    caption(`№ ${part.number} · ${part.name}`);
  }
  for (const part of source.excluded) caption(`Вне раскроя · № ${part.number} · ${excludedNotes[part.reason]}`);
  for (const note of source.notes) caption(note);
  pair(0, 'ENDSEC'); pair(0, 'EOF');
  return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
}
