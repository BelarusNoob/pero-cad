import type { Envelope } from '../../../../packages/web-model/src/dimensions.js';
import type { ApprovalSpec } from '../../../../scripts/approval3d/geometry-schema.mjs';
import { inspect, type ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { compactSpec } from './approval3d-ai-compact.js';
import { WebError } from './types.js';

// Изменяем только эти поля уже проверенного рецепта. Полную схему снова проверит compactSpec.
type Recipe = {
  kind: 'desk' | 'case'; name: string; size: number[];
  desk?: { pedestal?: string; perpendicular?: boolean; wing?: string; topDepth?: number };
  assumptions?: string[]; questions?: string[];
};
type Measurements = { sizes: Envelope; overallDepth?: number; frontDepth?: number; hasMeasurement: boolean };

function opposite(id: string) {
  // Сторона задаёт первый сегмент id тумбы и опоры с противоположной стороны.
  return id.replace(/^(left|right)(?=\.|$)/u, side => side === 'left' ? 'right' : 'left');
}

function movePedestal(recipe: Recipe, direction: string) {
  if (recipe.desk?.pedestal !== 'left' && recipe.desk?.pedestal !== 'right')
    throw new WebError(422, 'Перенести тумбу можно у стола с одной тумбой. Уточните конструкцию.');
  const left = direction === 'налево' || direction === 'слева';
  const pedestal = left ? 'left' : 'right';
  if (recipe.desk.pedestal === pedestal) return false;
  recipe.desk = { ...recipe.desk, pedestal };
  recipe.name = recipe.name
    .replace(/(?<!\p{L})(?:лев|прав)(ой|ая|ую)(?=\s+(?:поперечн\p{L}*\s+)?тумб)/giu, (left ? 'лев' : 'прав') + '$1')
    .replace(/(тумб\p{L}*\s+)(?:слева|справа)/giu, '$1' + (left ? 'слева' : 'справа'));
  return true;
}

function tintTop(spec: ApprovalSpec, scene: ApprovalScene, color: string) {
  const top = scene.parts.find(p => p.id === 'top');
  if (!top) throw new WebError(422, 'Уточните, какую столешницу перекрасить.');
  const name = 'tint_' + color.slice(1);
  let material = name;
  for (let i = 1; Object.hasOwn(scene.materials, material); i++) material = name + '_' + i;
  spec.materials = { ...spec.materials, [material]: { ...scene.materials[top.material], color } };
  spec.overrides = { ...spec.overrides, top: { ...spec.overrides?.top, material } };
}

// Только полное совпадение. Не допускаем частичного применения команды с дополнительными условиями.
const measure = /^(?:(измени|сделай|задай|увеличь|уменьши) )?(?:только )?(ширин|высот|глубин)[ау](?: с ручками)?(?: до|:| =)? \d+(?:[.,]\d+)? *(?:мм|см|м)$/u;
const move = /^(?:(?:перенеси|перемести|поставь) )?тумбу (налево|направо|слева|справа)$/u;
const paint = /^(?:(?:смени|измени|поменяй) цвет (?:только )?столешницы на|перекрась (?:только )?столешницу в) (#[\da-f]{6})$/u;

export function reviseRecipe(
  value: unknown, instruction: string,
  previous: { spec: ApprovalSpec & { confirmedFrontDepth?: number; confirmedOverallDepth?: number }; scene: ApprovalScene },
  { sizes, overallDepth, frontDepth, hasMeasurement }: Measurements,
) {
  const command = instruction.trim().replace(/\s+/gu, ' ').replace(/[.!]$/u, '').toLowerCase();
  const dimension = command.match(measure);
  const clauses = command.split(' и ');
  const direction = clauses[0].match(move)?.[1];
  const color = clauses.at(-1)!.match(paint)?.[1];
  if (!dimension && !direction && !color) return;
  if (clauses.length > 1 && (clauses.length !== 2 || !direction || !color)) return;
  const recipe = { ...value as Recipe };
  if (color && recipe.kind !== 'desk') return;
  const moved = direction && movePedestal(recipe, direction);
  if (dimension) {
    const index = ['ширин', 'высот', 'глубин'].indexOf(dimension[2]);
    const goal = [sizes.width, sizes.height, overallDepth][index];
    const current = index === 2 ? previous.spec.confirmedOverallDepth ?? inspect(previous.scene).overallSize![2]
      : previous.spec.size[index];
    if (!hasMeasurement || goal === undefined || (dimension[1] === 'увеличь' && goal < current)
        || (dimension[1] === 'уменьши' && goal > current))
      throw new WebError(422, 'Уточните новый габарит и направление изменения размера.');
    recipe.size = [...recipe.size];
    recipe.size[index] = goal;
    if (index === 2) {
      frontDepth ??= previous.spec.confirmedFrontDepth;
      const desk = recipe.desk;
      // У прямого стола без поперечной тумбы глубина столешницы равна габариту.
      if (desk?.topDepth !== undefined && !desk.perpendicular && (!desk.wing || desk.wing === 'none'))
        recipe.desk = { ...desk, topDepth: goal };
    }
  }
  // Оценки из исходного ответа могли содержать прежние размеры и сторону тумбы.
  const relevant = (text: string) =>
    !(moved && /тумб|опор/iu.test(text) && /лев|прав/iu.test(text))
    && !(dimension && !text.includes('не применены отдельные замеры')
      && (text.toLowerCase().includes(dimension[2]) || /(?:размер|габарит).*\d|\d\s*[xх×]\s*\d/iu.test(text)))
    && !(color && /столешниц/iu.test(text) && /цвет|оттен|#/iu.test(text));
  recipe.assumptions = recipe.assumptions?.filter(relevant);
  recipe.questions = recipe.questions?.filter(relevant);
  let spec: ApprovalSpec;
  try {
    spec = compactSpec(recipe, '', sizes, overallDepth, frontDepth);
  } catch {
    throw new WebError(422, 'При заданных размерах не удалось сохранить конструкцию. Проверьте габариты изделия и опор.');
  }
  spec.materials = previous.spec.materials;
  if (!moved && 'view' in previous.spec) Object.assign(spec, { view: previous.spec.view });
  if (previous.spec.overrides) spec.overrides = Object.fromEntries(Object.entries(previous.spec.overrides)
    .map(([id, patch]) => [moved ? opposite(id) : id, patch]));
  if (color) tintTop(spec, previous.scene, color);
  return { spec, recipe, frontDepth };
}
