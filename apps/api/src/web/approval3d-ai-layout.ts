import { recipeSpec } from '../../../../scripts/approval3d/recipe.mjs';
import { parseRecipe } from '../../../../scripts/approval3d/recipe-schema.mjs';
import { checkImportLimits } from './approval3d-ai-limits.js';
import type { Recipe } from './approval3d-ai-recipe.js';
import type { ApprovalRequirements } from './approval3d-requirements.js';

type Handles = { handle?: string; handleCount?: number; handleAt?: string };
type Column = Handles & { type: string; count?: number; across?: number };
type Band = Handles & { columns: Column[] };
type Layout = Recipe & Handles & { bands?: Band[] };

// Сопоставляем все полосы до замены первой. Несколько секций разной ширины
// можно оставить в готовом ряду, но нельзя выбирать одну из них для повтора.
function drawerChanges(recipe: Layout, rows: number[], drawers?: number) {
  if (recipe.kind !== 'case' || !rows.length || rows.length > 32) return;
  const total = rows.reduce((sum, n) => sum + n, 0);
  if (total > 32 || (drawers !== undefined && drawers !== total)) return;
  const bands = recipe.bands?.filter(band => band.columns.some(c => c.type === 'drawers'));
  if (!bands || bands.length !== rows.length) return;
  const changes = new Map<Column, number>();
  for (const [i, { columns }] of bands.entries()) {
    const target = rows[i];
    if (!Number.isInteger(target) || target < 1) return;
    if (columns.some(c => c.type !== 'drawers' || (c.count ?? 1) !== 1)) return;
    if (columns.reduce((n, c) => n + (c.across ?? 1), 0) === target) continue;
    if (columns.length !== 1 || columns[0].across !== undefined) return;
    changes.set(columns[0], target);
  }
  return changes.size ? changes : undefined;
}

function clearHandles(style: Handles) {
  if (style.handle !== undefined) style.handle = 'none';
  delete style.handleCount;
  delete style.handleAt;
}

// В decorate центральная ручка сдвигает и уменьшает ромб. Без ручки
// прежнюю геометрию такого орнамента в кратком описании задать нельзя.
function shiftsOrnament(input: ReturnType<typeof parseRecipe>) {
  return input.bands.some(band => band.columns.some(c =>
    c.ornament === 'diamond' && (c.handleAt ?? 'center') === 'center'
    && (c.handle === 'inset' || (c.type === 'drawers' && (c.handle === 'bar' || c.handle === 'knob')))));
}

function removeHandles(recipe: Layout) {
  let changed = false;
  for (const band of recipe.bands ?? []) {
    let active = false;
    for (const column of band.columns) {
      if (column.type === 'open' || column.type === 'panel') continue;
      const handle = column.handle ?? band.handle ?? recipe.handle;
      if (!handle || handle === 'none') continue;
      clearHandles(column);
      active = true;
    }
    if (!active) continue;
    clearHandles(band);
    changed = true;
  }
  if (!changed) return;
  clearHandles(recipe);
  return 'Сотрудник указал 0 ручек. Ручки убраны.';
}

// Только самостоятельные вопросы, на которые форма уже дала полный ответ.
function resolved(question: string, { handles, drawerRows, drawers }: ApprovalRequirements) {
  const text = question.trim().replace(/\s+/gu, ' ').replace(/ *\?$/u, '').toLowerCase();
  const count = /^сколько (?:(?:нужно|требуется|всего|должно быть) )?(.+?)(?: (?:нужно|требуется|всего|должно быть))?$/u.exec(text)?.[1];
  if (handles !== undefined) {
    const needed = /^(?:нужн[аы] (?:ли )?(.+)|(.+) нужн[аы])$/u.exec(text);
    const noun = needed?.[1] ?? needed?.[2];
    if (count === 'ручек' || noun === 'ручка' || noun === 'ручки') return true;
    // Положительный итог сам по себе не определяет тип ручек.
    if (handles === 0 && (/^(?:ручек-)?(?:кнопок|скоб)$/u.test(count ?? '')
      || /^(?:ручк[аи]-)?(?:кнопк[аи]|скоб[аы])$/u.test(noun ?? ''))) return true;
  }
  const drawersAsked = /^(?:выдвижных )?ящиков( в (?:каждом )?ряду)?$/u.exec(count ?? '');
  return !!drawersAsked && (drawerRows !== undefined || (!drawersAsked[1] && drawers !== undefined));
}

function updateNotes(recipe: Layout, requirements: ApprovalRequirements) {
  if (recipe.questions) recipe.questions = recipe.questions.filter(q => !resolved(q, requirements));
  const rows = requirements.drawerRows !== undefined || requirements.drawers !== undefined;
  recipe.assumptions = (recipe.assumptions ?? []).map(text => {
    const related = (rows && /ящик|разбивк|(?<!\p{L})ряд(?!ом)/iu.test(text))
      || (requirements.handles !== undefined && /(?<!\p{L})(?:руч(?:к|ек)|кноп(?:к|ок)|скоб)/iu.test(text));
    return related ? 'Предварительное предположение по фото. ' + text + ' Приоритет имеют параметры формы.' : text;
  });
  return recipe.assumptions;
}

export function reconcileApprovalLayout(
  value: unknown, requirements: ApprovalRequirements | undefined,
  validate: (candidate: unknown) => unknown = recipeSpec,
): unknown {
  if (!requirements) return value;
  const { drawerRows, drawers, handles } = requirements;
  if (!drawerRows?.length && handles !== 0) return value;
  try {
    checkImportLimits(value);
    // Проверяем исходные поля до подстановки замеров. В сохранённый рецепт
    // не переносим значения по умолчанию и развёртку across.
    const parsed = parseRecipe(value);
    if (handles === 0 && shiftsOrnament(parsed)) return value;
    const original = value as Layout;
    if (!original.bands?.length) return value;
    const recipe = { ...original, bands: original.bands.map(band => ({
      ...band, columns: band.columns.map(column => ({ ...column })),
    })) };
    const handlesNote = handles === 0 && removeHandles(recipe);
    const changes = drawerRows && drawerChanges(recipe, drawerRows, drawers);
    if (!changes && !handlesNote) return value;
    // Выступ удаляемой ручки может быть несовместим с подтверждённой глубиной.
    // Проверяем исходную разбивку и новую на тех же замерах без этого выступа.
    if (changes) {
      validate(recipe);
      for (const [column, across] of changes) column.across = across;
    }
    const notes = updateNotes(recipe, requirements);
    if (changes && drawerRows) notes.push('По заданию сотрудника ящики распределены по рядам сверху вниз ' + drawerRows.join(', ') + '.');
    if (handlesNote) notes.push(handlesNote);
    checkImportLimits(recipe);
    validate(recipe);
    return recipe;
  } catch {
    // Обычная проверка исходного ответа покажет причину отказа.
    return value;
  }
}
