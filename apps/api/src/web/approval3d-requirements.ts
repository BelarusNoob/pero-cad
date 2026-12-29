import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Envelope } from '../../../../packages/web-model/src/dimensions.js';
import { userEnvelope } from '../../../../packages/web-model/src/product-parameters.js';
import { overallSize, type ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { drawerBoxSchema } from '../../../../scripts/approval3d/drawer-box.mjs';
import { measureLayout, type ApprovalLayout } from '../../../../scripts/approval3d/geometry-layout.mjs';
import { mergeSectionAxes, sectionAxesSchema } from '../../../../scripts/approval3d/section-axes.mjs';
import { checkStatedCounts } from './approval3d-ai-compact.js';
import { compactDepths, frontPlane, measurementText } from './approval3d-ai-depth.js';
import { checkSceneLimits } from './approval3d-ai-limits.js';
import { structuralEdit } from './approval3d-ai-preserve-structure.js';
import { deskSupportField, deskSupportInstruction, supportDescription } from './approval3d-support-input.js';
import { WebError } from './types.js';

const mm = z.number().finite().positive();
const count = z.number().int().min(0).max(32);
const sum = (rows: number[]) => rows.reduce((total, n) => total + n, 0);
const rows = z.array(count.min(1)).max(32).refine(values => sum(values) <= 32);
const quantity = z.number().int().min(0).max(1000);
const columns = z.array(quantity.min(1)).max(100).refine(values => sum(values) <= 1000);
const fields = z.object({
  width: mm, height: mm, depth: mm, drawers: count, doors: count,
  carcassThicknessMm: mm.max(1_000_000), deskSupport: deskSupportField, sectionAxes: sectionAxesSchema,
  drawerRows: rows, doorRows: rows, handles: quantity, openCells: quantity, openColumns: columns,
  drawerDirection: z.enum(['front', 'left', 'right']), drawerBox: drawerBoxSchema,
}).partial().strict();

export type ApprovalRequirements = z.infer<typeof fields>;
type Direction = NonNullable<ApprovalRequirements['drawerDirection']>;
const axes = ['width', 'height', 'depth'] as const;
const breakdowns = [['drawerRows', 'drawers'], ['doorRows', 'doors'], ['openColumns', 'openCells']] as const;
const layoutFields = ['drawerRows', 'doorRows', 'handles', 'openCells', 'openColumns'] as const;
const labels = {
  width: 'Ширина', height: 'Высота', depth: 'Полная глубина', drawers: 'Число ящиков',
  doors: 'Число створок', drawerDirection: 'Выдвижение ящиков',
  drawerRows: 'Число ящиков по рядам сверху вниз', doorRows: 'Число створок по рядам сверху вниз',
  handles: 'Число ручек', openCells: 'Число открытых ячеек',
  openColumns: 'Число открытых ячеек по столбцам слева направо',
};
const directions = { front: 'вперёд', left: 'влево', right: 'вправо', mixed: 'разные направления или наклонный ход' };

export function rejectDrawerGrooves(text: string) {
  const groove = /(?<!\p{L})паз(?:а|у|ом|е|ы|ов|ам|ами|ах)?(?!\p{L})/iu;
  const drawer = /(?<!\p{L})(?:ящик\p{L}*|короб(?:а|у|ом|е|ы|ов|ам|ами|ах)?|дн(?:о|а|у|ом|е)|днищ\p{L}*|доныш\p{L}*)(?!\p{L})/iu;
  // Отрицание относится только к своему упоминанию. В том же сообщении
  // может быть отдельное требование о пазах для другого ящика.
  const remaining = text.replace(/(?<!\p{L})без\s+пазов(?!\p{L})/giu, ' ');
  if (groove.test(remaining) && drawer.test(text))
    throw new WebError(422, 'Дно в пазах пока не проверено. Вкладное и накладное дно строятся без пазов.');
}

export function parseRequirements(input: unknown) {
  if (input === undefined) return;
  const parsed = fields.safeParse(input);
  if (!parsed.success) {
    const key = parsed.error.issues[0]?.path[0];
    if (key === 'drawerBox') {
      const issue = parsed.error.issues[0];
      throw new WebError(400, issue.code === 'custom' ? issue.message
        : 'Проверьте схему дна и замеры в разделе «Короба ящиков». Задайте размеры числами в миллиметрах.');
    }
    if (key === 'sectionAxes')
      throw new WebError(400, 'Проверьте вид и номер ряда. Задайте оси по возрастанию в миллиметрах слева, без повторов и служебных полей.');
    if (key === 'deskSupport')
      throw new WebError(400, 'Проверьте тип и сторону опоры столешницы. Не передавайте статус подтверждения.');
    if (key === 'carcassThicknessMm')
      throw new WebError(400, 'Укажите толщину корпуса положительным числом в миллиметрах до 1 000 000 включительно.');
    if (key === 'drawerRows' || key === 'doorRows')
      throw new WebError(400, labels[key] + ' задайте целыми числами от 1 до 32 с суммой до 32. Для отсутствующих фасадов передайте пустой список.');
    if (key === 'openColumns')
      throw new WebError(400, 'Укажите до 100 столбцов с целым числом открытых ячеек от 1 до 1000 в каждом и суммой до 1000. Если ячеек нет, передайте пустой список.');
    if (key === 'handles' || key === 'openCells')
      throw new WebError(400, labels[key] + ' задайте целым числом от 0 до 1000.');
    throw new WebError(400, 'Проверьте габариты, количество ящиков и створок и направление выдвижения.');
  }
  return parsed.data;
}

// Не добавляем вычисленное число в сохранённую форму. Отдельно заданный итог остаётся обязательным.
function withTotals(values: ApprovalRequirements) {
  const result = { ...values };
  for (const [key, total] of breakdowns) {
    const ordered = values[key];
    if (!ordered) continue;
    const n = sum(ordered);
    if (values[total] !== undefined && values[total] !== n) {
      const source = key === 'openColumns' ? 'столбцов' : 'рядов';
      throw new WebError(422, labels[total] + ' — задано ' + values[total] + ', по сумме ' + source + ' ' + n + '. Уточните разбивку или итог.');
    }
    result[total] = n;
  }
  return result;
}

export function hasLayout(values?: ApprovalLayout) {
  return layoutFields.some(key => values?.[key] !== undefined);
}

function display(value: number | number[]) {
  return Array.isArray(value) ? value.join(', ') || '0' : String(value);
}

export function mergeRequirements(previous?: ApprovalRequirements, patch?: ApprovalRequirements) {
  const values = { ...previous, ...patch };
  if (patch?.sectionAxes) {
    try {
      values.sectionAxes = mergeSectionAxes(previous?.sectionAxes, patch.sectionAxes);
    } catch {
      throw new WebError(422, 'Проверьте количество секций и список осей после объединения с сохранёнными рядами.');
    }
  }
  if (withTotals(values).drawers === 0) {
    if (patch?.drawerDirection) throw new WebError(422, 'Без ящиков нельзя задать направление выдвижения.');
    delete values.drawerDirection;
  }
  return Object.keys(values).length ? values : undefined;
}

function direction([x, y, z]: number[]): Direction | 'mixed' {
  if (y === 0 && x === 0 && z > 0) return 'front';
  if (y === 0 && z === 0 && x !== 0) return x < 0 ? 'left' : 'right';
  return 'mixed';
}

export function actualMeasurements(scene: ApprovalScene) {
  const [width, height, depth] = overallSize(scene);
  const slides = scene.motions.filter(m => m.kind === 'slide');
  const doors = scene.motions.filter(m => m.kind === 'hinge').length;
  const ways = new Set(slides.map(m => direction(m.delta ?? [])));
  const drawerDirection = ways.size === 1 ? [...ways][0] : 'mixed';
  return { width, height, depth, drawers: slides.length, doors, ...(slides.length > 0 && { drawerDirection }) };
}

export class RequirementMismatch extends WebError {}
export class LayoutMismatch extends RequirementMismatch {}

export function assertRequirements(scene: ApprovalScene, values?: ApprovalRequirements, measurements?: Measurements) {
  if (!values) return;
  checkSceneLimits(scene);
  const actual = actualMeasurements(scene);
  const errors: string[] = [];
  if (measurements?.frontDepth !== undefined) {
    const front = frontPlane(scene);
    if (Math.abs(front - measurements.frontDepth) > 0.01) {
      const observed = Number.isFinite(front) ? Number(front.toFixed(4)) + ' мм' : 'фасады не найдены';
      errors.push('Глубина до фасада — задано ' + measurements.frontDepth + ' мм, по модели ' + observed + '.');
    }
  }
  if (measurements?.sizes.depth !== undefined && Math.abs(measurements.sizes.depth - scene.size[2]) > 0.001)
    errors.push('Глубина без ручек — задано ' + measurements.sizes.depth + ' мм, по модели ' + scene.size[2] + ' мм.');
  for (const key of axes) {
    const target = values[key];
    if (target !== undefined && Math.abs(target - actual[key]) > 0.001)
      errors.push(labels[key] + ' — задано ' + target + ' мм, по модели ' + Number(actual[key].toFixed(4)) + ' мм.');
  }
  const totals = withTotals(values);
  for (const key of ['drawers', 'doors'] as const) {
    if (totals[key] !== undefined && totals[key] !== actual[key])
      errors.push(labels[key] + ' — задано ' + totals[key] + ', по модели ' + actual[key] + '.');
  }
  if (values.drawerDirection && values.drawerDirection !== actual.drawerDirection) {
    const measured = actual.drawerDirection ? directions[actual.drawerDirection] : 'нет ящиков';
    errors.push(labels.drawerDirection + ' — задано ' + directions[values.drawerDirection] + ', по модели ' + measured + '.');
  }
  if (hasLayout(values)) {
    const measured = measureLayout(scene);
    const before = errors.length;
    for (const key of layoutFields) {
      const target = totals[key], observed = measured[key];
      if (target === undefined || isDeepStrictEqual(target, observed)) continue;
      const fact = observed === undefined ? 'не удалось определить однозначно' : display(observed);
      errors.push(labels[key] + ' — задано ' + display(target) + ', по модели ' + fact + '.');
    }
    if (errors.length > before) throw new LayoutMismatch(422, errors.join('\n'));
  }
  if (errors.length) throw new RequirementMismatch(422, errors.join('\n'));
}

export function requirementPrompt(values: ApprovalRequirements) {
  const lines = ['Обязательные параметры сотрудника. Замеры по крайним точкам закрытого изделия со всеми выступами и ручками.'];
  if (values.deskSupport) lines.push(supportDescription(values.deskSupport) + '. Стороны указаны с места сидящего.');
  if (values.carcassThicknessMm !== undefined)
    lines.push('Толщина плит корпуса ' + values.carcassThicknessMm + ' мм. Сохрани отдельные толщины фасадов, задника, ящиков и столешницы.');
  for (const key of axes) if (values[key] !== undefined) lines.push(labels[key] + ' ' + values[key] + ' мм.');
  const totals = withTotals(values);
  for (const key of ['drawers', 'doors', ...layoutFields] as const) {
    const target = totals[key];
    if (target !== undefined) lines.push(labels[key] + ' ' + display(target) + '.');
  }
  const way = values.drawerDirection;
  if (way) lines.push('Все ящики выдвигаются ' + directions[way] + ' по оси ' + { front: '+Z', left: '-X', right: '+X' }[way] + '.');
  return lines.join('\n');
}

// Присланная форма может повторять прежние поля. Для локального пересчёта нужна только сама правка.
export function requirementNote(values: ApprovalRequirements, previous: ApprovalScene, note = '') {
  const actual = actualMeasurements(previous);
  if (note) {
    // Размеры идут через applyRequirements. Для изменения конструкции нужно также указать разрешённую операцию.
    if (values.drawers === undefined || values.drawers === actual.drawers) return note;
    if (/(?:не\s+(?:меняй|изменяй|трогай)|сохрани|оставь прежним)\s+(?:число|количество)\s+ящиков|(?:число|количество)\s+ящиков\s+(?:не\s+меняй|сохрани|без изменений)/iu.test(note))
      throw conflict();
    const edit = structuralEdit(note, previous);
    if (edit?.kind === 'drawers' || edit?.kind === 'pair') return note;
    return note + '\n' + labels.drawers + ' ' + values.drawers;
  }
  const lines: string[] = [];
  for (const key of axes) {
    if (values[key] === undefined || Math.abs(values[key] - actual[key]) <= 0.001) continue;
    lines.push((key === 'depth' ? 'Глубина с ручками' : labels[key]) + ' ' + values[key] + ' мм');
  }
  for (const key of ['drawers', 'doors'] as const) {
    if (values[key] !== undefined && values[key] !== actual[key]) lines.push(labels[key] + ' ' + values[key]);
  }
  if (values.drawerDirection && values.drawerDirection !== actual.drawerDirection)
    lines.push(labels.drawerDirection + ' ' + directions[values.drawerDirection]);
  return lines.join(', ');
}

function conflict() {
  return new WebError(422, 'Текст задания и заданные параметры расходятся. Уточните замеры, разбивку, количество и направление открывания.');
}

const decimal = new Intl.NumberFormat('en-US', { useGrouping: false, maximumSignificantDigits: 21 }).format;

// Извлекаем только явный замер плит. В частности, «ширина корпуса 600 мм»
// и «толщина столешницы 32 мм» не задают сечение боковины.
export function carcassInstruction(instruction: string, form?: number) {
  const ambiguous = () => new WebError(422, 'Какую единую толщину плит корпуса в миллиметрах нужно задать? Уточните замер в тексте и форме.');
  const subject = /(?:толщин[ауые]\s+(?:(?:плиты?|стен(?:ок|ки)|боковины?|лдсп|мдф|дсп)\s+)?корпуса|корпус(?:а)?\s+(?:толщин(?:ой|а|у)|из\s+(?:лдсп|дсп|мдф)|(?:лдсп|дсп|мдф))|(?:^|[,;.!?\n]\s*|\sи\s+)корпус(?=\s*[:=—-]?\s*\d))/giu;
  const dimensions = /^\s*[:=—-]?\s*\d+(?:[.,]\d+)?(?:\s*(?:мм?|см|mm?|cm))?\s*(?:[xх×*]|на)\s*\d/iu;
  const amount = /^\s*(?:,?\s*толщин(?:ой|а|у)\s*)?(?:(?:на|до|равна|сделай|[:=—])\s*)?(\d+(?:[.,]\d+)?)/iu;
  const alternative = /^\s*[,;]?\s*(?:или|либо)\s*(?:\p{L}+\s+){0,3}\d|^\s*[\/–—-]\s*\d/iu;
  let thicknessMm: number | undefined;
  let rest = '';
  let start = 0;
  for (const match of instruction.matchAll(subject)) {
    const tail = instruction.slice(match.index + match[0].length);
    const short = /корпус$/iu.test(match[0]);
    if (short && dimensions.test(tail)) continue;
    const measure = amount.exec(tail);
    if (!measure) {
      if (/\d/u.test(tail.split(/[,;.!?\n]/u)[0])) throw ambiguous();
      continue;
    }
    // Сначала берём всё число. Ошибка в обозначении единицы не должна
    // превращать дробную часть замера в отдельную команду.
    const suffix = tail.slice(measure[0].length);
    const unit = /^\s*(мм|см|mm|cm)(?![\p{L}\d])/iu.exec(suffix);
    if (!unit && /^(?:[\p{L}\d]|[.,]\d|\s+(?:мкм|м|m|дм|дюйм\p{L}*)(?!\p{L}))/iu.test(suffix)) throw ambiguous();
    const after = suffix.slice(unit?.[0].length ?? 0);
    const before = instruction.slice(start, match.index);
    if (short && /^\s*(?:(?:по|в)\s+)?(?:ширин|высот|глубин)/iu.test(after)) continue;
    const [whole, fraction = ''] = measure[1].split(/[.,]/u);
    const cm = unit && /^(?:см|cm)$/iu.test(unit[1]);
    const integer = (whole + (cm ? fraction[0] ?? '0' : '')).replace(/^0+/u, '') || '0';
    const tailDigits = fraction.slice(cm ? 1 : 0).replace(/0+$/u, '');
    const exact = tailDigits ? integer + '.' + tailDigits : integer;
    const mm = Number(exact);
    if (!Number.isFinite(mm) || mm <= 0 || mm > 1_000_000 || (form !== undefined && form !== mm)
        || decimal(mm) !== exact || (thicknessMm !== undefined && thicknessMm !== mm)
        || /(?:^|\s)не\s+(?:\p{L}+\s+)?$/iu.test(before)
        || alternative.test(after) || /^\s*(?:и|[,.])\s*\d+(?:[.,]\d+)?\s*(?:мм|см|mm|cm|$)/iu.test(after)) throw ambiguous();
    thicknessMm = mm;
    rest += before.replace(/(?:^|\s)(?:(?:измени|поменяй|сделай|задай|установи)\s+)?(?:только\s+)?$/iu, '');
    start = instruction.length - after.length;
  }
  if (thicknessMm === undefined) return { instruction };
  const remaining = (rest + instruction.slice(start)).trim().replace(/^(?:[,;.!]\s*|и\s+)+|(?:\s+и|[,;.!])+$/giu, '').trim();
  return { instruction: remaining, thicknessMm };
}

export function checkRequirementText(instruction: string, values?: ApprovalRequirements, previous?: ApprovalScene, compactDraft = false) {
  carcassInstruction(instruction, values?.carcassThicknessMm);
  deskSupportInstruction(instruction, values?.deskSupport);
  if (!values) return;
  const text = measurementText(instruction, previous?.name);
  if (axes.some(key => values[key] !== undefined) && /(?:ширин|высот|глубин|размер|габарит)[^.;!?\n]*\d\s*(?:мм|см|м)?\s+(?:или|либо)\s+\d/iu.test(text))
    throw conflict();
  for (const phrase of [text, ...text.split(/[;!?\n]|[.,](?!\d)|\s+(?:и|или|либо)\s+/iu)]) {
    const { width, height, depth } = userEnvelope(phrase);
    if ((width !== undefined && values.width !== undefined && values.width !== width)
      || (height !== undefined && values.height !== undefined && values.height !== height)) throw conflict();
    if (values.depth !== undefined) {
      const { overallDepth, bodyDepth, frontDepth } = compactDepths(phrase, depth);
      if ((overallDepth !== undefined && values.depth !== overallDepth)
        || (bodyDepth ?? 0) > values.depth || (frontDepth ?? 0) > values.depth) throw conflict();
    }
  }
  checkTextMotions(instruction, withTotals(values), previous, false, compactDraft);
}

export function checkModelMotions(instruction: string, scene: ApprovalScene, previous?: ApprovalScene) {
  const actual = actualMeasurements(scene);
  checkTextMotions(instruction, { ...actual, ...measureLayout(scene) }, previous, true);
}

function checkTextMotions(
  instruction: string, values: Pick<ReturnType<typeof actualMeasurements>, 'drawerDirection'> &
    Pick<ApprovalRequirements, 'doors' | 'drawers'> & ApprovalLayout,
  previous?: ApprovalScene, measured = false, compactDraft = false,
) {
  const mismatch = () => measured
    ? new RequirementMismatch(422, 'Проверьте число и открывание ящиков и створок. По модели ящиков ' + values.drawers
      + ', створок ' + values.doors + (values.drawerDirection ? ', выдвижение ' + directions[values.drawerDirection] : '') + '. '
      + layoutFields.flatMap(key => values[key] === undefined ? [] : [labels[key] + ' ' + display(values[key]) + '.']).join(' '))
    : conflict();
  try {
    checkStatedCounts(instruction, values, previous, measured, compactDraft);
  } catch (error) {
    if (error instanceof Error && error.message === 'features_mismatch') throw mismatch();
    throw error;
  }
  if (!measured && !values.drawerDirection) return;
  const openingText = instruction.toLowerCase().replaceAll('ё', 'е').replace(/по\s+рядам\s+сверху\s+вниз/gu, '');
  for (const phrase of openingText.split(/[;,.!\n]|\s+и\s+/u)) {
    // В «перенеси тумбу с ящиками налево» названо положение тумбы, а не вектор хода.
    const opening = /выдви(?:жени|г|н)|выезж|вые[дх]|ящи[кч]\p{L}*[^,]*откры|откры\p{L}*\s+ящи[кч]|^\s*ящики\s+/u;
    if (!opening.test(phrase) || phrase.includes('?')) continue;
    let start = 0;
    // «Вверху» и «внизу» обозначают положение ряда, а не направление выдвижения.
    for (const match of phrase.matchAll(/влево|налево|вправо|направо|вперед|на себя|к зрителю|назад|(?:вверх|вниз)(?!у)/gu)) {
      const stated = match[0];
      const negated = /(?:^|\s)не\s+(?!только\s)/u.test(phrase.slice(start, match.index));
      const desired = stated.includes('лево') ? 'left' : stated.includes('право') ? 'right'
        : ['назад', 'вверх', 'вниз'].includes(stated) ? undefined : 'front';
      if ((desired !== undefined && values.drawerDirection === desired) === negated) throw mismatch();
      start = match.index + stated.length;
    }
  }
}

type Measurements = { sizes: Envelope; overallDepth: number | undefined; frontDepth: number | undefined; hasMeasurement: boolean };

export function applyRequirements(
  measured: Measurements, values: ApprovalRequirements | undefined, patch: ApprovalRequirements | undefined,
  previous: ApprovalScene | undefined, fast: boolean, instruction: string,
): Measurements {
  const sizes = { ...measured.sizes };
  const actual = patch && previous && actualMeasurements(previous);
  const changed = axes.some(key => patch?.[key] !== undefined && (!actual || Math.abs(actual[key] - patch[key]) > 0.001));
  if (values?.width !== undefined) sizes.width = values.width;
  if (values?.height !== undefined) sizes.height = values.height;
  let { overallDepth, frontDepth } = measured;
  if (values?.depth !== undefined) {
    overallDepth = values.depth;
    const text = measurementText(instruction, previous?.name);
    const depth = compactDepths(text, userEnvelope(text).depth);
    if (depth.bodyDepth !== undefined) sizes.depth = depth.bodyDepth;
    else if (!fast && depth.overallDepth !== undefined && sizes.depth === depth.overallDepth) {
      if (previous?.dimensionSources.depth === 'confirmed' && frontDepth !== previous.size[2]) sizes.depth = previous.size[2];
      else delete sizes.depth;
    }
    if (!fast && depth.frontDepth !== undefined) frontDepth = depth.frontDepth;
  }
  // Сначала объединяем поля и текст. В одном запросе могут обновить полный габарит в форме и фасад в чате.
  if ((frontDepth ?? 0) > (sizes.depth ?? overallDepth ?? Infinity) || (sizes.depth ?? 0) > (overallDepth ?? Infinity))
    throw new WebError(422, 'Уточните глубину до фасадов, без ручек и с ручками. Полный габарит меньше подтверждённого замера.');
  return { sizes, overallDepth, frontDepth, hasMeasurement: measured.hasMeasurement || changed };
}

export function revisionChanges(base: ApprovalScene, next: ApprovalScene) {
  const parts = new Map(base.parts.map(p => [p.id, p]));
  const modified = new Set<string>();
  let added = 0, geometry = 0, finish = 0;
  function shape({ id, name, material, grain, motion, ...data }: ApprovalScene['parts'][number]) { return data; }
  for (const part of next.parts) {
    const before = parts.get(part.id);
    if (!before) { added++; continue; }
    parts.delete(part.id);
    if (!isDeepStrictEqual(shape(before), shape(part))) geometry++;
    if (before.material !== part.material || before.grain !== part.grain
      || !isDeepStrictEqual(base.materials[before.material], next.materials[part.material])) finish++;
    if (part.motion !== before.motion) {
      if (before.motion) modified.add(before.motion);
      if (part.motion) modified.add(part.motion);
    }
  }
  const motions = new Map(base.motions.map(m => [m.id, m]));
  for (const m of next.motions) {
    if (!isDeepStrictEqual(motions.get(m.id), m)) modified.add(m.id);
    motions.delete(m.id);
  }
  for (const id of motions.keys()) modified.add(id);
  return { added, removed: parts.size, geometry, finish, motions: modified.size };
}
