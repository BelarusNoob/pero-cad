import { isDeepStrictEqual } from 'node:util';
import { compile, inspect, type ApprovalScene, type CarcassMember } from '../../../../scripts/approval3d/geometry.mjs';
import { parseSpec } from '../../../../scripts/approval3d/geometry-schema.mjs';
import { checkedDepths, DepthMismatch } from './approval3d-ai-depth.js';
import { checkImportLimits, checkSceneLimits } from './approval3d-ai-limits.js';
import { checkRecipe } from './approval3d-ai-preserve.js';
import { WebError } from './types.js';

export type CarcassAssembly = { thicknessMm: number; panelCount: number; members: CarcassMember[] };
type ProvenCarcass = CarcassAssembly & { cabinetCount: number; freeMotionCount: number };
type Model = { spec: unknown; scene: ApprovalScene; recipe?: unknown };

export function recipeThickness(recipe: unknown) {
  if (!recipe || typeof recipe !== 'object' || !Object.hasOwn(recipe, 'carcassThicknessMm')) return;
  const value = (recipe as Record<string, unknown>).carcassThicknessMm;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1_000_000)
    throw new WebError(422, 'Уточните толщину плит корпуса в рецепте. Нужен положительный замер в миллиметрах.');
  return value;
}

// Единственный источник ролей — создание панелей в компиляторе. Внешний список,
// название, размер короткой стороны и текстура не определяют назначение детали.
function prove({ spec: input, scene, recipe }: Model): ProvenCarcass | undefined {
  checkImportLimits(input);
  checkSceneLimits(scene);
  const spec = parseSpec(input);
  if (recipe === undefined && !spec.cabinets?.length) return;
  const members: CarcassMember[] = [];
  const original = compile(spec, recipe === undefined ? members : undefined);
  if (!isDeepStrictEqual(original, scene)) return;
  if (recipe !== undefined) checkRecipe({ spec, scene }, recipe, undefined, members);
  if (!members.length) return;
  const report = inspect(scene);
  if (!report.ok) return;
  checkedDepths(input as Record<string, unknown>, scene, report.bodySize![2], report.overallSize![2]);
  const parts = new Map(scene.parts.map(part => [part.id, part]));
  const seen = new Set<string>();
  const roles = new Map<string, Set<string>>();
  let thicknessMm: number | undefined;
  for (const { cabinetId, partId, role, axis } of members) {
    const part = parts.get(partId);
    if (!part || seen.has(partId) || part.motion || part.role || (part.shape ?? 'box') !== 'box') return;
    seen.add(partId);
    const mm = part.size[axis];
    if (!Number.isFinite(mm) || mm <= 0 || mm > 1_000_000 || (thicknessMm !== undefined && thicknessMm !== mm)) return;
    thicknessMm = mm;
    const set = roles.get(cabinetId) ?? new Set<string>();
    set.add(role);
    roles.set(cabinetId, set);
  }
  for (const set of roles.values()) if (['left', 'right', 'top', 'base'].some(role => !set.has(role))) return;
  if (thicknessMm === undefined) return;
  // В импортированной спецификации свободные движения идут до движений
  // типовых фасадов. В рецепте весь состав восстановлен и сверен через checkRecipe.
  const freeMotionCount = recipe === undefined && 'motions' in spec && Array.isArray(spec.motions) ? spec.motions.length : 0;
  return { thicknessMm, panelCount: members.length, members, cabinetCount: roles.size, freeMotionCount };
}

export function assembleCarcass(model: Model, requested?: number): ProvenCarcass | undefined {
  const stated = recipeThickness(model.recipe);
  let result: ProvenCarcass | undefined;
  try {
    result = prove(model);
  } catch (error) {
    if (error instanceof DepthMismatch && (requested !== undefined || stated !== undefined))
      throw new WebError(422, error.message);
    // Старые редакции без замера можно просматривать даже с непроверяемым рецептом.
  }
  if (requested === undefined && stated === undefined) return result;
  if (!result)
    throw new WebError(422, 'Не удалось проверить толщину всех плит корпуса. Сверьте исходную модель и рецепт или создайте быстрый черновик с тумбой.');
  if ((requested !== undefined && requested !== result.thicknessMm) || (stated !== undefined && stated !== result.thicknessMm))
    throw new WebError(422, 'Толщина корпуса по модели ' + result.thicknessMm + ' мм. Уточните замер в форме и в файле изделия.');
  return result;
}
