import type { ApprovalSpec } from '../../../../scripts/approval3d/geometry-schema.mjs';
import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { WebError } from './types.js';

export class RevisionMismatch extends WebError {
  constructor(message = 'Не удалось сохранить детали, материалы и открывание исходной модели. Уточните, какие узлы можно изменить.') {
    super(422, message);
  }
}

type Handle = 'bar' | 'knob' | 'none';
type Change = { kind: 'shelf'; delta: number; above: boolean } | { kind: 'drawers'; delta: number; noHandles: boolean }
  | { kind: 'handles'; handle: Handle; drawersOnly: boolean } | { kind: 'pair' } | { kind: 'pedestal' } | { kind: 'unknown' };

const numbers = ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять'];
function count(word?: string) {
  if (!word || word === 'одну') return 1;
  if (word === 'две') return 2;
  return /^\d+$/u.test(word) ? Number(word) : numbers.indexOf(word);
}

// Разрешение относится к конкретной операции. Запреты и описание существующей
// разбивки никогда не служат разрешением заменить всю конструкцию.
export function structuralEdit(instruction: string, previous: ApprovalScene, entireCommand = false): Change | undefined {
  const phrases = instruction.toLowerCase().replace(/ё/gu, 'е').split(/[,;.!?\n]|\s+и\s+(?=не\s+|сохрани|добавь|убери)/u)
    .map(value => value.trim().replace(/\s+/gu, ' '));
  if (entireCommand && phrases.filter(Boolean).length !== 1) return;
  const result: Change[] = [];
  for (const phrase of phrases) {
    if (/(?:^|\s)не\s|сохран|оставь как|как было|без (?:измен|замен|перестро|передел|добав|удален)/u.test(phrase)) continue;
    if (/(?:^| )тумбу (?:налево|направо|слева|справа)/u.test(phrase)) {
      result.push({ kind: 'pedestal' });
      continue;
    }
    if (/цвет|оттен|крас[ьи]|отделк|материал|фактур|#/u.test(phrase)) continue;
    const shelf = phrase.match(/(?:^| )(добавь|добавить|убери|убрать|удали|удалить) (?:еще )?(?:(\p{L}+|\d+) )?пол(?:к[уаи]|ок)( над ящиками)?$/u);
    const drawers = phrase.match(/(?:^| )(добавь|добавить|убери|убрать|удали|удалить) (?:еще |верхний )?(?:(\p{L}+|\d+) )?(?:выдвижн\p{L}* )?ящик(?:а|ов)?$/u);
    const total = phrase.match(/^(?:число )?ящиков (\d+|\p{L}+)$/u)
      ?? phrase.match(/^(?:сделай|оставь) (\d+|\p{L}+) (?:выдвижн\p{L}* )?ящик(?:а|ов)?(?: без ручек)?$/u);
    if (shelf || drawers) {
      const match = (shelf ?? drawers)!;
      if (entireCommand && match[0] !== phrase) return;
      const n = count(match[2]);
      const delta = match[1].startsWith('добав') ? n : -n;
      result.push(n < 1 ? { kind: 'unknown' } : shelf ? { kind: 'shelf', delta, above: !!shelf[3] }
        : { kind: 'drawers', delta, noHandles: false });
    } else if (total && count(total[1]) >= 0) {
      const delta = count(total[1]) - previous.motions.filter(m => m.kind === 'slide').length;
      const noHandles = phrase.endsWith('без ручек');
      if (delta || noHandles) result.push({ kind: 'drawers', delta, noHandles });
    } else if (/^вместо ящиков сделай (?:две|2) двер(?:и|цы)$/u.test(phrase)) {
      result.push({ kind: 'pair' });
    } else if (/^(?:добавь|убери|удали) (?:все )?ручки(?: (?:на|у|с) (?:всех? )?ящик(?:и|ов))?$/u.test(phrase)) {
      result.push({ kind: 'handles', handle: phrase.startsWith('добавь') ? 'bar' : 'none', drawersOnly: phrase.includes('ящик') });
    } else if (/^замени скобы на (?:ручки-)?кнопки$/u.test(phrase)) {
      result.push({ kind: 'handles', handle: 'knob', drawersOnly: false });
    } else if (/(?:^| )(?:добавь|убери|удали|замени|раздели|перестрой|переделай|перенеси|перемести|поверни|разверни|выдвижение ящиков) /u.test(phrase)) {
      result.push({ kind: 'unknown' });
    }
  }
  return result.length > 1 ? { kind: 'unknown' } : result[0];
}

function clarify(): never {
  throw new RevisionMismatch('Уточните, в какой секции и какой узел изменить. Остальные части изделия должны сохраниться.');
}
function unique<T>(items: T[]) {
  if (items.length !== 1) return clarify();
  return items[0];
}

// Здесь только поля, которые меняем в уже проверенном spec. Остальные параметры
// корпуса, заливки, крепления и движение остаются из предыдущей редакции.
type Row = { kind: string; count?: number; shelves?: number; handle?: unknown; hinge?: string };
type Cabinet = { sections: { rows: Row[] }[]; handle?: unknown };
export function changeCabinet(spec: ApprovalSpec, edit: Change) {
  const cabinets = structuredClone(spec.cabinets ?? []) as Cabinet[];
  const sections = cabinets.flatMap(c => c.sections);
  const rows = sections.flatMap(s => s.rows);
  if (edit.kind === 'shelf' && edit.above && edit.delta > 0) {
    const section = unique(sections.filter(s => s.rows.at(-1)?.kind === 'drawer'));
    section.rows.push({ kind: 'open', shelves: edit.delta });
  } else if (edit.kind === 'shelf' && !edit.above) {
    const row = unique(rows.filter(r => r.kind === 'door' || r.kind === 'open'));
    if ((row.count ?? 1) !== 1) return clarify();
    row.shelves = (row.shelves ?? 0) + edit.delta;
  } else if (edit.kind === 'drawers') {
    const row = unique(rows.filter(r => r.kind === 'drawer'));
    row.count = (row.count ?? 1) + edit.delta;
    if (edit.noHandles) row.handle = 'none';
  } else if (edit.kind === 'pair') {
    const row = unique(rows.filter(r => r.kind === 'drawer'));
    if (Object.keys(row).some(key => !['kind', 'count'].includes(key))) return clarify();
    delete row.count;
    row.kind = 'door';
    row.hinge = 'pair';
  } else if (edit.kind === 'handles') {
    for (const cabinet of cabinets) for (const { rows } of cabinet.sections) for (const row of rows) {
      if (row.kind !== 'drawer' && (edit.drawersOnly || row.kind !== 'door')) continue;
      const before = row.handle ?? cabinet.handle ?? 'none';
      if (edit.handle === 'knob' && before !== 'bar') continue;
      if (edit.handle === 'bar' && before !== 'none') continue;
      row.handle = edit.handle;
    }
  } else return clarify();
  return { ...spec, cabinets };
}

type Column = { type: string; count?: number; across?: number; handle?: Handle };
export function changeRecipe(input: unknown, edit: Change) {
  const recipe = structuredClone(input) as { bands?: { columns: Column[] }[]; desk?: { pedestal?: string } };
  if (recipe.desk?.pedestal === 'both') return clarify();
  const columns = recipe.bands?.flatMap(band => band.columns) ?? [];
  if (edit.kind === 'shelf' && !edit.above) {
    const column = unique(columns.filter(c => ['open', 'pair', 'left', 'right'].includes(c.type)));
    if ((column.across ?? 1) !== 1) return clarify();
    column.count = (column.count ?? (column.type === 'open' ? 1 : 0)) + edit.delta;
  } else if (edit.kind === 'drawers') {
    const column = unique(columns.filter(c => c.type === 'drawers'));
    if ((column.across ?? 1) !== 1) return clarify();
    column.count = (column.count ?? 1) + edit.delta;
    if (edit.noHandles) column.handle = 'none';
  } else return clarify();
  return recipe;
}
