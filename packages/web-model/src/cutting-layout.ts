import type {
  CuttingPlacement, CuttingPlan, CuttingPlanSheet, CuttingRectangle, CuttingSettings, CuttingSource, CuttingStock,
} from './cutting-types.js';

type Rectangle = { x: number; y: number; w: number; h: number };
type Rotation = CuttingPlacement['rotation'];
type Grain = CuttingSettings['grainByPart'][string];
type Axis = 'x' | 'y';
type PreparedPart = {
  id: string;
  materialId: string;
  order: number;
  w: number;
  h: number;
  thickness: number;
  grain: Grain;
};
type PreparedStock = { stock: CuttingStock; order: number; usable: Rectangle; thickness: number };
type Placed = Rectangle & { part: PreparedPart; rotation: Rotation };
type UsedSheet = { stock: PreparedStock; copy: number; placements: Placed[] };
type AutoSheet = UsedSheet & { free: Rectangle[] };
type StockCopies = { stock: PreparedStock; used: AutoSheet[] };
type Prepared = {
  parts: PreparedPart[];
  stocks: PreparedStock[];
  kerf: number;
  minOffcut: number;
};

const unitsPerMm = 1_000_000;
const maxMm = 1_000_000;
const maxParts = 3000;
const maxStockRows = 128;
const maxCopies = 3000;
const maxSearchProbes = 1_500_000;
const maxGuillotineWork = 500_000;
const rotations = [0, 90] as const;

export class CuttingPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CuttingPlanError';
  }
}

function invalid(message: string): never {
  throw new CuttingPlanError(message);
}

function measured(value: number, label: string, positive = false): number {
  if (!Number.isFinite(value) || value < 0 || value > maxMm || positive && value === 0)
    invalid(`Проверьте размер «${label}». Допустимый предел составляет 1 000 000 мм.`);
  return value * unitsPerMm;
}

function agreesWithGrid(scaled: number, rounded: number): boolean {
  return Math.abs(scaled - rounded) <= Math.abs(scaled) * Number.EPSILON * 4;
}

function settingLength(value: number, label: string, positive = false): number {
  const scaled = measured(value, label, positive), rounded = Math.round(scaled);
  if (!agreesWithGrid(scaled, rounded) || positive && rounded === 0)
    invalid(`Для «${label}» укажите допустимый размер с точностью до 0,000001 мм.`);
  return rounded;
}

function sourceLength(value: number): number {
  const scaled = measured(value, 'размер детали', true), rounded = Math.round(scaled);
  // Исключаем только погрешность преобразования числа и не уменьшаем заготовку при округлении.
  return Math.max(1, agreesWithGrid(scaled, rounded) ? rounded : Math.ceil(scaled));
}

function sourceThickness(value: number): number {
  const scaled = measured(value, 'толщина детали', true), rounded = Math.round(scaled);
  return agreesWithGrid(scaled, rounded) ? rounded : scaled;
}

function checkId(id: string, label: string): void {
  if (typeof id !== 'string' || !id.trim() || id.length > 200) invalid(`Проверьте идентификатор ${label}.`);
}

function prepare(source: CuttingSource, settings: CuttingSettings): Prepared {
  if (!Array.isArray(source.parts) || source.parts.length > maxParts) invalid('Карта рассчитана на 3 000 деталей.');
  if (!Array.isArray(settings.stock) || settings.stock.length > maxStockRows) invalid('Добавьте до 128 строк листов и остатков.');
  const kerf = settingLength(settings.kerfMm, 'пропил');
  const allowance = settingLength(settings.allowanceMm, 'припуск на сторону');
  const globalTrim = settingLength(settings.trimMm, 'обрезка края');
  const minOffcut = settingLength(settings.minOffcutMm, 'минимальная сторона остатка');
  const partIds = new Set(source.parts.map(part => part.partId));
  if (partIds.size !== source.parts.length) invalid('Деталь повторяется в исходном составе.');
  if (!settings.grainByPart || typeof settings.grainByPart !== 'object' || Array.isArray(settings.grainByPart))
    invalid('Проверьте направления волокон деталей.');
  const entries = Object.entries(settings.grainByPart);
  if (entries.length > maxParts) invalid('Указано слишком много направлений волокон.');
  const grainByPart = new Map(entries);
  for (const [id, grain] of grainByPart) {
    if (!partIds.has(id)) invalid('Направление волокон указано для неизвестной детали.');
    if (grain !== 'u' && grain !== 'v' && grain !== 'free') invalid('Проверьте направление волокон детали.');
  }
  const parts = source.parts.map((part, order): PreparedPart => {
    checkId(part.partId, 'детали');
    checkId(part.materialId, 'материала детали');
    return { id: part.partId, materialId: part.materialId, order,
      w: sourceLength(part.widthMm) + 2 * allowance, h: sourceLength(part.heightMm) + 2 * allowance,
      thickness: sourceThickness(part.thicknessMm), grain: grainByPart.get(part.partId) ?? part.grain ?? 'free' };
  });
  const stockIds = new Set<string>();
  let copies = 0;
  const stocks = settings.stock.map((stock, order): PreparedStock => {
    checkId(stock.id, 'листа или остатка');
    checkId(stock.materialId, 'материала листа или остатка');
    if (stockIds.has(stock.id)) invalid('Идентификатор листа или остатка повторяется.');
    stockIds.add(stock.id);
    if (stock.kind !== 'sheet' && stock.kind !== 'offcut') invalid('Укажите тип заготовки — лист или остаток.');
    if (stock.grain !== 'x' && stock.grain !== 'y' && stock.grain !== 'none') invalid('Проверьте направление волокон листа или остатка.');
    if (!Number.isSafeInteger(stock.quantity) || stock.quantity < 1 || stock.quantity > maxCopies)
      invalid('Укажите тираж листа или остатка от 1 до 3 000 экземпляров.');
    copies += stock.quantity;
    if (copies > maxCopies)
      invalid('Укажите общий тираж до 3 000 экземпляров листов и остатков.');
    const width = settingLength(stock.widthMm, 'ширина листа или остатка', true);
    const height = settingLength(stock.heightMm, 'высота листа или остатка', true);
    const thickness = settingLength(stock.thicknessMm, 'толщина листа или остатка', true);
    const trim = stock.trimMm === undefined ? globalTrim : settingLength(stock.trimMm, 'обрезка края');
    const w = width - 2 * trim, h = height - 2 * trim;
    if (w <= 0 || h <= 0) invalid('После обрезки края у листа или остатка должна остаться положительная ширина и высота.');
    return { stock, order, usable: { x: trim, y: trim, w, h }, thickness };
  });
  return { parts, stocks, kerf, minOffcut };
}

const right = (r: Rectangle) => r.x + r.w;
const bottom = (r: Rectangle) => r.y + r.h;
const fits = (piece: Rectangle, stock: Rectangle) =>
  piece.x >= stock.x && piece.y >= stock.y && right(piece) <= right(stock) && bottom(piece) <= bottom(stock);

function grainAllows(part: PreparedPart, stock: PreparedStock, rotation: Rotation): boolean {
  if (part.grain === 'free') return true;
  const alongX = (part.grain === 'u') === (rotation === 0);
  return stock.stock.grain === (alongX ? 'x' : 'y');
}

function dimensionsOf(part: PreparedPart, rotation: Rotation) {
  return rotation === 0 ? { w: part.w, h: part.h } : { w: part.h, h: part.w };
}

function matchStock(part: PreparedPart, stock: PreparedStock): boolean {
  return part.materialId === stock.stock.materialId && part.thickness === stock.thickness;
}

function clearKerf(a: Rectangle, b: Rectangle, kerf: number): boolean {
  return right(a) + kerf <= b.x || right(b) + kerf <= a.x ||
    bottom(a) + kerf <= b.y || bottom(b) + kerf <= a.y;
}

function decimalRectangle(rectangle: Rectangle): CuttingRectangle {
  return { xMm: rectangle.x / unitsPerMm, yMm: rectangle.y / unitsPerMm,
    widthMm: rectangle.w / unitsPerMm, heightMm: rectangle.h / unitsPerMm };
}

function sheetOrder(a: PreparedStock, b: PreparedStock) {
  return Number(a.stock.kind !== 'offcut') - Number(b.stock.kind !== 'offcut') || a.order - b.order;
}

function leafOffcuts(region: Rectangle, part: Rectangle, kerf: number): Rectangle[] {
  return [
    { x: region.x, y: region.y, w: part.x - region.x - kerf, h: region.h },
    { x: right(part) + kerf, y: region.y, w: right(region) - right(part) - kerf, h: region.h },
    { x: part.x, y: region.y, w: part.w, h: part.y - region.y - kerf },
    { x: part.x, y: bottom(part) + kerf, w: part.w, h: bottom(region) - bottom(part) - kerf },
  ];
}

function separatingCut(parts: Placed[], axis: Axis, kerf: number) {
  const end = axis === 'x' ? right : bottom;
  const sorted = [...parts].sort((a, b) => a[axis] - b[axis] || a.part.order - b.part.order);
  let extent = end(sorted[0]), balance = 0, split = 0, at = 0;
  for (let i = 1; i < sorted.length; i++) {
    const score = Math.min(i, sorted.length - i);
    if (score > balance && extent + kerf <= sorted[i][axis]) {
      balance = score;
      split = i;
      at = extent;
    }
    extent = Math.max(extent, end(sorted[i]));
  }
  return { axis, sorted, balance, split, at };
}

function guillotineOffcuts(sheet: UsedSheet, kerf: number, minimum: number, work: { remaining: number }): Rectangle[] | undefined {
  const stack = [{ region: sheet.stock.usable, parts: sheet.placements }];
  const free: Rectangle[] = [];
  while (stack.length) {
    const { region, parts } = stack.pop()!;
    if (parts.length === 1) {
      for (const rectangle of leafOffcuts(region, parts[0], kerf)) {
        if (rectangle.w > 0 && rectangle.h > 0 && rectangle.w >= minimum && rectangle.h >= minimum)
          free.push(rectangle);
      }
      continue;
    }
    work.remaining -= 2 * parts.length * Math.ceil(Math.log2(parts.length));
    if (work.remaining < 0) return undefined;
    const nextX = separatingCut(parts, 'x', kerf), nextY = separatingCut(parts, 'y', kerf);
    const cut = nextX.balance >= nextY.balance ? nextX : nextY;
    if (!cut.balance) return undefined;
    // Полоса пропила проходит через всю выделенную область и не касается заготовок.
    const first = cut.axis === 'x' ? { ...region, w: cut.at - region.x } : { ...region, h: cut.at - region.y };
    const after = cut.at + kerf;
    const second = cut.axis === 'x'
      ? { ...region, x: after, w: right(region) - after }
      : { ...region, y: after, h: bottom(region) - after };
    stack.push({ region: second, parts: cut.sorted.slice(cut.split) }, { region: first, parts: cut.sorted.slice(0, cut.split) });
  }
  return free.sort((a, b) => a.y - b.y || a.x - b.x || a.w - b.w || a.h - b.h);
}

function finish(prepared: Prepared, used: UsedSheet[]): CuttingPlan {
  const placedIds = new Set(used.flatMap(sheet => sheet.placements.map(at => at.part.id)));
  const work = { remaining: maxGuillotineWork };
  const sheets = used.sort((a, b) => sheetOrder(a.stock, b.stock) || a.copy - b.copy).map((sheet): CuttingPlanSheet => {
    const offcuts = guillotineOffcuts(sheet, prepared.kerf, prepared.minOffcut, work);
    return {
      stockId: sheet.stock.stock.id, copy: sheet.copy, usable: decimalRectangle(sheet.stock.usable),
      placements: [...sheet.placements].sort((a, b) => a.part.order - b.part.order).map(at => ({
        partId: at.part.id, stockId: sheet.stock.stock.id, copy: sheet.copy,
        rotation: at.rotation, ...decimalRectangle(at),
      })),
      offcuts: (offcuts ?? []).map(decimalRectangle), offcutsConfirmed: offcuts !== undefined,
    };
  });
  return { sheets, unplacedPartIds: prepared.parts.map(part => part.id).filter(id => !placedIds.has(id)) };
}

export function validateCuttingPlan(source: CuttingSource, settings: CuttingSettings, placements: CuttingPlacement[]): CuttingPlan {
  const prepared = prepare(source, settings);
  if (!Array.isArray(placements) || placements.length > maxParts) invalid('В карте допускается до 3 000 размещений.');
  const partById = new Map(prepared.parts.map(part => [part.id, part]));
  const stockById = new Map(prepared.stocks.map(stock => [stock.stock.id, stock]));
  const used = new Map<PreparedStock, Map<number, UsedSheet>>();
  const placed = new Set<PreparedPart>();
  for (const at of placements) {
    const part = partById.get(at.partId), stock = stockById.get(at.stockId);
    if (!part) return invalid('Размещение относится к неизвестной детали.');
    if (!stock) return invalid('Размещение относится к неизвестному листу или остатку.');
    if (placed.has(part)) return invalid('Деталь повторяется в размещениях.');
    if (!Number.isSafeInteger(at.copy) || at.copy < 1 || at.copy > stock.stock.quantity)
      return invalid('Номер экземпляра выходит за заданный тираж листа или остатка.');
    if (at.rotation !== 0 && at.rotation !== 90) return invalid('Заготовку можно повернуть на 0° или 90°.');
    if (!matchStock(part, stock)) return invalid('Материал или толщина детали не совпадают с листом или остатком.');
    if (!grainAllows(part, stock, at.rotation)) return invalid('Поворот не соответствует направлению волокон материала.');
    const piece: Placed = { x: settingLength(at.xMm, 'координата X'), y: settingLength(at.yMm, 'координата Y'),
      ...dimensionsOf(part, at.rotation), part, rotation: at.rotation };
    if (!fits(piece, stock.usable)) return invalid('Заготовка выходит за границы листа или остатка после обрезки.');
    let copies = used.get(stock);
    if (!copies) { copies = new Map(); used.set(stock, copies); }
    let sheet = copies.get(at.copy);
    if (!sheet) { sheet = { stock, copy: at.copy, placements: [] }; copies.set(at.copy, sheet); }
    if (sheet.placements.some(other => !clearKerf(piece, other, prepared.kerf)))
      return invalid('Заготовки пересекаются или между ними не хватает места для пропила.');
    sheet.placements.push(piece);
    placed.add(part);
  }
  return finish(prepared, [...used.values()].flatMap(copies => [...copies.values()]));
}

function guillotineRemainders(region: Rectangle, part: Rectangle, kerf: number): Rectangle[] {
  const w = region.w - part.w - kerf, h = region.h - part.h - kerf;
  // Во внешней полосе оставляем более крупный из двух возможных прямоугольников.
  const firstVertical = w * region.h >= h * region.w;
  return [
    { x: right(part) + kerf, y: region.y, w, h: firstVertical ? region.h : part.h },
    { x: region.x, y: bottom(part) + kerf, w: firstVertical ? part.w : region.w, h },
  ].filter(rectangle => rectangle.w > 0 && rectangle.h > 0);
}

function tryPosition(part: PreparedPart, stock: PreparedStock, region: Rectangle): Placed | undefined {
  for (const rotation of rotations) {
    if (!grainAllows(part, stock, rotation)) continue;
    const { w, h } = dimensionsOf(part, rotation);
    if (w <= region.w && h <= region.h) return { part, rotation, x: region.x, y: region.y, w, h };
  }
}

function autoPlace(part: PreparedPart, copies: StockCopies, kerf: number, search: { remaining: number }): boolean {
  const { stock, used } = copies;
  for (const sheet of used) for (const [index, region] of sheet.free.entries()) {
    if (--search.remaining < 0) return false;
    const at = tryPosition(part, stock, region);
    if (!at) continue;
    sheet.free.splice(index, 1, ...guillotineRemainders(region, at, kerf));
    sheet.placements.push(at);
    return true;
  }
  if (used.length >= stock.stock.quantity || --search.remaining < 0) return false;
  const at = tryPosition(part, stock, stock.usable);
  if (!at) return false;
  used.push({ stock, copy: used.length + 1, placements: [at], free: guillotineRemainders(stock.usable, at, kerf) });
  return true;
}

function materialKey(id: string, thickness: number): string {
  return JSON.stringify([id, thickness]);
}

export function planCutting(source: CuttingSource, settings: CuttingSettings): CuttingPlan {
  const prepared = prepare(source, settings);
  const stocks = [...prepared.stocks].sort(sheetOrder).map((stock): StockCopies => ({ stock, used: [] }));
  const byMaterial = new Map<string, StockCopies[]>();
  for (const entry of stocks) {
    const key = materialKey(entry.stock.stock.materialId, entry.stock.thickness);
    const compatible = byMaterial.get(key);
    if (compatible) compatible.push(entry);
    else byMaterial.set(key, [entry]);
  }
  const order = [...prepared.parts].sort((a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h) ||
    b.w * b.h - a.w * a.h || a.order - b.order);
  const search = { remaining: maxSearchProbes };
  for (const part of order) {
    const compatible = byMaterial.get(materialKey(part.materialId, part.thickness)) ?? [];
    for (const entry of compatible) {
      if (--search.remaining < 0 || autoPlace(part, entry, prepared.kerf, search)) break;
    }
    if (search.remaining < 0) break;
  }
  return finish(prepared, stocks.flatMap(entry => entry.used));
}
