import { recipeSpec } from '../../../../scripts/approval3d/recipe.mjs';
import type { ApprovalSpec } from '../../../../scripts/approval3d/geometry-schema.mjs';
import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';

type Depths = { confirmedBodyDepth?: number; confirmedFrontDepth?: number; confirmedOverallDepth?: number };
export type MeasuredSpec = ApprovalSpec & Depths;
export type Recipe = Depths & {
  kind: 'desk' | 'case'; name: string; size: number[];
  depthToBody?: boolean; depthToFront?: boolean; frontDepth?: number;
  dimensionSources?: ApprovalSpec['dimensionSources'];
  desk?: { pedestal?: string; perpendicular?: boolean; wing?: string; topDepth?: number };
  assumptions?: string[]; questions?: string[];
};

// Привязка size описывает построение деталей. Замер из чата может относиться
// к другой точке изделия. Не меняем ради него свес или положение тумбы.
export function readRecipeSpec(value: unknown): MeasuredSpec {
  const spec: MeasuredSpec = recipeSpec(value);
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
