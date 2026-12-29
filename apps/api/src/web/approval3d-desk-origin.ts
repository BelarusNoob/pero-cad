import { isDeepStrictEqual as same } from 'node:util';
import { userEnvelope } from '../../../../packages/web-model/src/product-parameters.js';
import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { checkedApprovalInference } from '../../../../scripts/approval3d/model-profiles.js';
import { automaticPedestal, checkApproval, resizeApprovalRecipe } from './approval3d-ai.js';
import { measurementText } from './approval3d-ai-depth.js';
import { singleTint } from './approval3d-ai-edit.js';
import type { Recipe } from './approval3d-ai-recipe.js';
import { changeDrawerBoxes, checkDrawerBoxes, drawerBoxNote, parseDrawerBoxCommand } from './approval3d-drawer-box.js';
import { dimensionCommand, exactTopTint } from './approval3d-ai-revision.js';
import { assertRequirements, carcassInstruction, parseRequirements, type ApprovalRequirements } from './approval3d-requirements.js';
import { deskSupportInstruction, supportDescription, type DeskSupport } from './approval3d-support-input.js';

export type DeskRevision = {
  id: string; number: number; base_id: string | null; note: string; image_ids: string[];
  spec: unknown; scene: ApprovalScene; recipe: Recipe | null; requirements: unknown; hasRequirements: boolean;
  inference: unknown; request_key: string;
};

// Разрешаем только описание изделия и габариты. Неизвестный остаток может
// содержать замер отдельной детали или просьбу сохранить его без числа.
function overallOnly({ note, scene }: DeskRevision, form?: ApprovalRequirements) {
  if (scene.dimensionSources.height !== 'confirmed') return false;
  // При первой отправке формы без текста в истории остаётся описание опоры.
  if (form?.deskSupport && supportNote(note, form.deskSupport)) return form.height !== undefined;
  const text = note.toLowerCase().replace(/\s+/gu, ' ').trim()
    .replace(/^(?:создай |построй |сделай )?(?:черновик |модель )?(?:по фото )?(?:письменный |рабочий |компьютерный )?стол(?!\p{L})(?: с тумбой(?: слева| справа)?)?(?: по фото)?/u, '')
    .replace(/^создать черновик по фото$/u, '');
  const words = text.match(/\p{L}+/gu) ?? [];
  if (!words.every(word => /^(?:внешние|полные|общие|общая|габариты|размеры|ширина|высота|глубина|изделия|стола|с|ручками|мм|см|м|ш|г|в|x|х|и)$/u.test(word))) return false;
  const sizes = userEnvelope(measurementText(note));
  if ((text.match(/\d+(?:[.,]\d+)?/gu) ?? []).length !== Object.keys(sizes).length) return false;
  assertRequirements(scene, sizes);
  return (sizes.height ?? form?.height) !== undefined;
}

function mentionsPedestalSize(text: string) {
  if (/pedestalHeight/iu.test(text)) return true;
  if (!/тумб/iu.test(text)) return false;
  const withoutCounts = text.replace(/(?<!\d)\d{1,2}\s+(?:ящик|полк|двер|створк|ручк)\p{L}*/giu, '');
  return /высот|размер|замер|фиксир|не меня|сохран|\d/iu.test(withoutCounts);
}

function supportNote(note: string, choice: DeskSupport) {
  if (note === supportDescription(choice) || note === supportDescription({ kind: choice.kind })) return true;
  const command = deskSupportInstruction(note, choice);
  return !command.instruction && command.deskSupport?.kind === choice.kind;
}

function localEdit(previous: DeskRevision, row: DeskRevision, form?: ApprovalRequirements) {
  const { note, scene } = row;
  const command = parseDrawerBoxCommand(note);
  if (command || note === drawerBoxNote) {
    if (!form?.drawerBox || command && !same(form.drawerBox, command)) return false;
    const prior = parseRequirements(previous.hasRequirements ? previous.requirements : undefined);
    if (!same(form, { ...prior, drawerBox: form.drawerBox })) return false;
    const expected = changeDrawerBoxes(previous, form);
    return same(expected.recipe, row.recipe) && same(expected.scene, scene);
  }
  if (singleTint(note)?.color || exactTopTint(row.recipe, checkApproval(previous.spec), note))
    return same(row.recipe, previous.recipe) && same(scene.size, previous.scene.size);
  if (!form) return false;
  const edit = dimensionCommand(note, previous.scene, false, previous.recipe);
  if (edit) assertRequirements(scene, edit.sizes);
  else if (note !== 'Подтверждение параметров модели' && !(form.deskSupport && supportNote(note, form.deskSupport))) {
    const thickness = carcassInstruction(note);
    if (thickness.instruction || thickness.thicknessMm === undefined || thickness.thicknessMm !== form.carcassThicknessMm)
      return false;
  }
  // Две корректные сборки по отдельности ещё не доказывают переход.
  // Повторяем локальный расчёт от проверенного предка и сравниваем данные
  // в том же виде, в котором их сохраняет JSONB (без undefined).
  const expected = resizeApprovalRecipe(previous.spec, previous.recipe, form, undefined, true);
  const restored = JSON.parse(JSON.stringify({ recipe: expected.recipe, scene: expected.scene }));
  return same(restored, { recipe: row.recipe, scene });
}

export function photoDeskOrigin(rows: DeskRevision[], images: Array<{ id?: string }>) {
  const first = rows[0];
  const origin = checkedApprovalInference(first?.inference);
  if (!first || first.number !== 1 || first.base_id !== null || origin?.execution !== 'provider' || !images.length) return;
  const ids = images.map(image => image.id);
  try {
    for (const [i, row] of rows.entries()) {
      const { recipe, scene } = row;
      if (recipe?.kind !== 'desk' || !same(row.image_ids, ids)) return;
      if ([...scene.assumptions, ...scene.questions, ...recipe.assumptions ?? [], ...recipe.questions ?? []]
          .some(mentionsPedestalSize)) return;
      const form = parseRequirements(row.hasRequirements ? row.requirements : undefined);
      checkDrawerBoxes(row, form);
      assertRequirements(row.scene, form);
      if (!i) {
        if (form?.drawerBox || !overallOnly(row, form)) return;
      } else if (row.base_id !== rows[i - 1].id || checkedApprovalInference(row.inference)?.execution !== 'local'
          || !localEdit(rows[i - 1], row, form)) return;
      // Выбранную редакцию проверит сам пересчёт. У предков сверяем
      // сохранённую сцену с обеими сборками, включая вариант без замера.
      if (i < rows.length - 1) {
        const model = checkApproval(row.spec);
        if (!same(model.scene, row.scene) || !automaticPedestal(model, row.recipe)) return;
      }
    }
    return { key: first.request_key, profile: origin.actual };
  } catch {
    // Устаревшие или противоречивые данные не доказывают автоматическую привязку.
    return;
  }
}
