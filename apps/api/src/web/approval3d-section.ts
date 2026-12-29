import { isDeepStrictEqual } from 'node:util';
import { userEnvelope } from '../../../../packages/web-model/src/product-parameters.js';
import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { checkSectionAxes, sectionAxesSchema, type SectionAxis } from '../../../../scripts/approval3d/section-axes.mjs';
import type { CarcassAssembly } from './approval3d-carcass.js';
import type { ApprovalRequirements } from './approval3d-requirements.js';
import { WebError } from './types.js';

const decimal = new Intl.NumberFormat('en-US', { useGrouping: false, maximumSignificantDigits: 21 }).format;
const clarify = () => new WebError(422, 'Введите оси в форме или одной командой «Оси ящиков ряда 1 слева в мм 420 815 1300». Между числами ставьте пробел.');
const kinds = { ящиков: 'drawers', створок: 'doors', дверей: 'doors', ниш: 'open', 'открытых секций': 'open' } as const;

export function sectionInstruction(note: string, form?: SectionAxis[]) {
  // Числа из обычной фразы о количестве или ширине фасадов не являются замером шва.
  const text = note.trim().toLowerCase();
  const match = /^оси (ящиков|створок|дверей|ниш|открытых секций) ряда ([1-9]\d?) слева в мм (.+)$/u.exec(text);
  if (!match) {
    const axis = /(?<!\p{L})(?:оси|ось|осям|осей)(?!\p{L})/u;
    const seam = /(?<!\p{L})(?:шов|шв[ауыое]\p{L}*|перегород\p{L}*)(?!\p{L})/u;
    const move = /(?<!\p{L})(?:сдвинь|смести|перенеси|перемести|поставь|установи|задай|расположи)(?!\p{L})/u;
    // Отделяем команду о положении шва от описания фото и размеров самой секции.
    for (const phrase of text.split(/[;!?\n]|[.,](?!\d)/u)) {
      if (axis.test(phrase) && /ящик|створ|двер|ниш|открыт|секци|шв|шов|перегород/u.test(phrase)) throw clarify();
      if (!/\d\s*(?:мм|см|mm|cm)(?!\p{L})/u.test(phrase)) continue;
      if (seam.test(phrase) && (move.test(phrase) || /от\s+(?:лев|прав)|(?:шов|шва|перегородк[аиу])\s*(?:на|=|—)?\s*\d/u.test(phrase)))
        throw clarify();
    }
    return { instruction: note, sectionAxes: form };
  }
  const xMm = match[3].split(/ +/u).map(token => {
    if (!/^\d+(?:[.,]\d+)?$/u.test(token)) throw clarify();
    const [whole, fraction = ''] = token.split(/[.,]/u);
    const tail = fraction.replace(/0+$/u, '');
    const exact = (whole.replace(/^0+/u, '') || '0') + (tail ? '.' + tail : '');
    const mm = Number(exact);
    if (!Number.isFinite(mm) || decimal(mm) !== exact) throw clarify();
    return mm;
  });
  const kind = kinds[match[1] as keyof typeof kinds];
  const row = Number(match[2]);
  const same = form?.find(entry => entry.kind === kind && entry.row === row);
  if (same && !isDeepStrictEqual(same.xMm, xMm))
    throw new WebError(422, 'Оси одного ряда в форме и в сообщении различаются. Сверьте расстояния от левого края.');
  const result = sectionAxesSchema.safeParse(same ? form : [...(form ?? []), { kind, row, xMm }]);
  if (!result.success) throw clarify();
  return { instruction: '', sectionAxes: result.data };
}

// Приводим только проверенную ширину всего изделия к общей записи замера.
// До удаления названия сверяем, что сотрудник выбрал именно комод.
export function normalizeSectionWidth(note: string, scene?: ApprovalScene) {
  const chest = /(ширин[ау])\s+комода/iu;
  if ((!chest.test(note) && !/подтверждаю\s+ширину/iu.test(note)) || sectionWidthFromText(note) === undefined) return note;
  if (scene && chest.test(note) && !/(?<!\p{L})комод(?!\p{L})/iu.test(scene.name))
    throw new WebError(422, 'В сообщении указана ширина комода. Уточните ширину выбранного изделия.');
  return note.replace(/подтверждаю\s+ширину/iu, 'ширина').replace(chest, '$1');
}

// Из реплики берём только явный габарит изделия. Ширина отдельного ящика,
// предположение по фото и пометка dimensionSources в файле замером не служат.
export function sectionWidthFromText(note: string) {
  const text = note.trim().toLowerCase().replace(/[^\S\n]+/gu, ' ');
  // Только непосредственная связь с изделием. В «комод с ящиками шириной»
  // размер относится к вложенной детали.
  const product = /^(?:(?:сделай|создай|построй) )?(?:комод|шкаф) шириной (?=\d)/u;
  const phrases = text.split(/[;!\n]|[.,](?!\d)| и /u)
    .map(part => part.trim().replace(product, 'ширина ')).filter(Boolean);
  const widths = phrases.filter(part => /ширин/u.test(part));
  const measure = /^(?:(?:измени|сделай|задай|увеличь|уменьши|подтверждаю) )?(?:только )?(?:ширин|высот|глубин)[ау](?: изделия| шкафа| комода| с ручками)?(?: до|:| =)? \d+(?:[.,]\d+)? *(?:мм|см|м)$/u;
  // Свободная фраза рядом с числом может отменять его или ссылаться на чужую оценку.
  // В таком случае обычный разбор текста остаётся доступен, но ширину для осей
  // сотрудник подтвердит отдельно.
  const context = /^(?:комод|шкаф|пожалуйста|(?:сделай|создай|построй)(?: комод| шкаф)?(?: по фото)?|(?:не меняй|сохрани) (?:ручки|фасады|отделку|цвет|фактуру))$/u;
  const count = /^(?:[1-9]|[12]\d|3[0-2]|один|одна|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять) (?:ящик(?:а|ов)?|створк[аи]|створок|фасад(?:а|ов)?|дверь|двери|дверей)$/u;
  if (widths.length !== 1) return;
  const widthAt = phrases.indexOf(widths[0]);
  if (!phrases.every((part, i) => measure.test(part) || context.test(part) || (i > widthAt && count.test(part)))) return;
  const width = userEnvelope(widths[0].replace('комода', 'изделия')).width;
  return width && Number.isFinite(width) && width > 0 ? width : undefined;
}

export function requireSectionWidth(values: ApprovalRequirements, previous?: ApprovalRequirements, note = '') {
  const width = values.width ?? sectionWidthFromText(note) ?? previous?.width;
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0)
    throw new WebError(422, 'Чтобы задать оси секций, подтвердите ширину всего изделия в форме.');
  values.width = width;
  if (values.sectionAxes?.some(entry => entry.xMm.some(x => x >= width)))
    throw new WebError(422, 'Оси секций должны находиться внутри ширины изделия. Уточните ширину или расстояния слева.');
}

export function hasSectionAxes(recipe: unknown, requirements?: ApprovalRequirements | null) {
  return !!(requirements && Object.hasOwn(requirements, 'sectionAxes') ||
    recipe && typeof recipe === 'object' && Object.hasOwn(recipe, 'sectionAxes'));
}

// Воспроизводимость рецепта и всех плит проверяет assembleCarcass, даже если
// толщина ещё не подтверждена. Старая редакция без осей остаётся доступной.
export function sectionReport(recipe: unknown, scene: ApprovalScene, requirements: ApprovalRequirements | null | undefined,
    carcass: CarcassAssembly | undefined) {
  const required = hasSectionAxes(recipe, requirements);
  if (!carcass || !recipe) {
    if (required) throw new WebError(422, 'Для проверки осей нужен сохранённый рецепт шкафа или комода, совпадающий с деталями модели.');
    return [];
  }
  if (requirements && Object.hasOwn(requirements, 'sectionAxes')) {
    if (!sectionAxesSchema.safeParse(requirements.sectionAxes).success ||
        typeof requirements.width !== 'number' || !Number.isFinite(requirements.width) ||
        Math.abs(scene.size[0] - requirements.width) > 0.001)
      throw new WebError(422, 'Сверьте сохранённые оси и подтверждённую ширину с выбранной редакцией.');
  }
  return measureSectionAxes(recipe, scene, requirements?.sectionAxes);
}

export function measureSectionAxes(recipe: unknown, scene: ApprovalScene, confirmed?: SectionAxis[],
    bounds?: Parameters<typeof checkSectionAxes>[3]) {
  try {
    return checkSectionAxes(recipe, scene, confirmed, bounds);
  } catch (error) {
    throw new WebError(422, 'Проверьте оси секций. ' + (error instanceof Error ? error.message : ''));
  }
}
