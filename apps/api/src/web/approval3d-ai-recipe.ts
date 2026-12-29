import { recipeSpec } from '../../../../scripts/approval3d/recipe.mjs';
import type { RoundCaseOptions } from '../../../../scripts/approval3d/round-case.mjs';
import type { ApprovalSpec } from '../../../../scripts/approval3d/geometry-schema.mjs';
import type { ApprovalScene, CarcassMember } from '../../../../scripts/approval3d/geometry.mjs';
import type { SectionAxis } from '../../../../scripts/approval3d/section-axes.mjs';
import { assertDrawerBoxPanels, type DrawerBox } from '../../../../scripts/approval3d/drawer-box.mjs';
import { WebError } from './types.js';

type Depths = { confirmedBodyDepth?: number; confirmedFrontDepth?: number; confirmedOverallDepth?: number };
export type MeasuredSpec = ApprovalSpec & Depths;
export type Recipe = Depths & ({ kind: 'desk' | 'case' } | ({ kind: 'round' } & Partial<RoundCaseOptions>)) & {
  name: string; size: number[];
  carcassThicknessMm?: number;
  drawerBox?: DrawerBox;
  sectionAxes?: SectionAxis[];
  view?: ApprovalScene['view'];
  depthToBody?: boolean; depthToFront?: boolean; frontDepth?: number;
  dimensionSources?: ApprovalSpec['dimensionSources'];
  desk?: {
    pedestal?: 'left' | 'right' | 'both' | 'none'; perpendicular?: boolean; wing?: string; topDepth?: number;
    support?: 'none' | 'panel' | 'legs' | 'metal' | 'splayed';
  };
  assumptions?: string[]; questions?: string[];
};

// Сверяем и строки без параметров. Пропуск одного ряда не должен превращать
// общий замер в настройку только части ящиков.
export function drawerProfiles(spec: unknown): unknown[] {
  const children = (value: unknown) => Array.isArray(value) ? value as Record<string, unknown>[] : [];
  return children((spec as ApprovalSpec)?.cabinets).flatMap(cabinet => children(cabinet?.sections))
    .flatMap(section => children(section?.rows)).filter(row => row?.kind === 'drawer').map(row => row.drawerBox);
}

// В плоской спецификации индивидуальная отделка применяется уже после
// расчёта рецепта и может изменить ось толщины панели при выгрузке.
export function checkDrawerPanels(scene: ApprovalScene, box: DrawerBox) {
  try {
    assertDrawerBoxPanels(scene, box);
  } catch (error) {
    throw new WebError(422, error instanceof Error ? error.message : 'Проверьте толщины панелей ящиков.');
  }
}

// Привязка size описывает построение деталей. Замер из чата может относиться
// к другой точке изделия. Не меняем ради него свес или положение тумбы.
export function readRecipeSpec(value: unknown, members?: CarcassMember[]): MeasuredSpec {
  const spec: MeasuredSpec = recipeSpec(value, members);
  const input = value as Recipe;
  const { size, depthToBody, depthToFront, frontDepth } = input;
  const source = input.dimensionSources?.depth ?? 'assumed';
  const confirmed = source === 'confirmed';
  const body = input.confirmedBodyDepth ?? (confirmed && depthToBody ? size[2] : undefined);
  const front = input.confirmedFrontDepth ?? (confirmed ? (depthToFront ? size[2] : frontDepth) : undefined);
  const full = input.confirmedOverallDepth ?? (confirmed && !depthToBody && !depthToFront ? size[2] : undefined);
  if (body !== undefined) spec.confirmedBodyDepth = body;
  if (front !== undefined) spec.confirmedFrontDepth = front;
  if (full !== undefined) spec.confirmedOverallDepth = full;
  const depth = body !== undefined ? 'confirmed' : front !== undefined || full !== undefined ? 'calculated' : source;
  spec.dimensionSources = { ...spec.dimensionSources, depth };
  return spec;
}

// Источник подтверждений — только выбранная редакция с применёнными замерами.
// Прежний формат помечал общим признаком глубину в size и отдельный frontDepth.
// Если подтверждена лишь одна из них, записываем её явно.
export function recordRecipeMeasurements(value: unknown, spec: MeasuredSpec, scene: ApprovalScene) {
  const recipe = { ...value as Recipe };
  // Быстрый режим разворачивает камеру к фасадам поперечной тумбы.
  // При возврате рецепта с заданной толщиной сохраняем именно этот вид.
  if (recipe.kind === 'case' || (recipe.carcassThicknessMm !== undefined && Object.hasOwn(recipe, 'view'))) {
    if (scene.view) recipe.view = { ...scene.view };
    else delete recipe.view;
  }
  delete recipe.confirmedBodyDepth;
  delete recipe.confirmedFrontDepth;
  delete recipe.confirmedOverallDepth;
  const body = scene.dimensionSources.depth === 'confirmed' ? spec.size[2] : undefined;
  const front = spec.confirmedFrontDepth;
  const full = spec.confirmedOverallDepth;
  const primary = recipe.depthToBody ? body : recipe.depthToFront ? front : full;
  const confirmed = primary !== undefined && (recipe.frontDepth === undefined || front !== undefined);
  if (body !== undefined && !(confirmed && recipe.depthToBody)) recipe.confirmedBodyDepth = body;
  if (front !== undefined && !(confirmed && (recipe.depthToFront || recipe.frontDepth !== undefined)))
    recipe.confirmedFrontDepth = front;
  if (full !== undefined && (recipe.depthToBody || recipe.depthToFront || recipe.frontDepth !== undefined))
    recipe.confirmedOverallDepth = full;
  recipe.dimensionSources = {
    ...scene.dimensionSources,
    depth: confirmed ? 'confirmed' : scene.dimensionSources.depth === 'assumed' ? 'assumed' : 'calculated',
  };
  return recipe;
}
