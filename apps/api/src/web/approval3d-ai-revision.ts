import { isDeepStrictEqual } from 'node:util';
import type { Envelope } from '../../../../packages/web-model/src/dimensions.js';
import { userEnvelope } from '../../../../packages/web-model/src/product-parameters.js';
import type { ApprovalSpec } from '../../../../scripts/approval3d/geometry-schema.mjs';
import { inspect, overallSize, type ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { compactSpec } from './approval3d-ai-compact.js';
import { readRecipeSpec, type MeasuredSpec, type Recipe } from './approval3d-ai-recipe.js';
import { WebError } from './types.js';

type Measurements = { sizes: Envelope; overallDepth?: number; frontDepth?: number; hasMeasurement: boolean };
type Current = { spec: MeasuredSpec; scene: ApprovalScene };

function resizeTop(recipe: Recipe, depth: number) {
  const desk = recipe.desk;
  if (desk?.topDepth !== undefined && !desk.perpendicular && (!desk.wing || desk.wing === 'none'))
    recipe.desk = { ...desk, topDepth: depth };
}

export function resizeInput(value: Recipe, current: Current, fields: Envelope & { carcassThicknessMm?: number }, measured: Measurements) {
  const { spec, scene } = current;
  const recipe = structuredClone(value);
  if (fields.carcassThicknessMm !== undefined) recipe.carcassThicknessMm = fields.carcassThicknessMm;
  const { width, height, depth } = fields;
  const sources = scene.dimensionSources;
  if (width === undefined && height === undefined && depth === undefined) {
    recipe.dimensionSources = { ...sources };
    return recipe;
  }
  recipe.size = [width ?? spec.size[0], height ?? spec.size[1], value.size[2]];
  if (depth !== undefined) {
    const delta = depth - overallSize(scene)[2];
    const independentTop = recipe.kind === 'desk' && value.frontDepth !== undefined && spec.confirmedOverallDepth !== undefined;
    if (Math.abs(delta) > 0.001 && ((spec.confirmedFrontDepth !== undefined && !independentTop) || measured.sizes.depth !== undefined))
      throw new WebError(422, 'Полная глубина расходится с замером до фасадов или без ручек. Уточните оба замера.');
    // У прямого стола ручки могут выступать за край столешницы. Сохраняем исходную
    // точку отсчёта и меняем глубину крышки ровно на изменение полного габарита.
    if (value.depthToBody || (value.depthToFront && (recipe.kind === 'desk' || spec.confirmedFrontDepth !== undefined))) {
      recipe.size[2] += delta;
      if (value.frontDepth !== undefined) recipe.frontDepth = value.frontDepth + delta;
    } else {
      recipe.size[2] = depth;
      delete recipe.depthToFront;
      if (value.frontDepth !== undefined) recipe.frontDepth = spec.confirmedFrontDepth ?? value.frontDepth + delta;
    }
    resizeTop(recipe, spec.size[2] + delta);
  }
  delete recipe.confirmedBodyDepth;
  delete recipe.confirmedFrontDepth;
  delete recipe.confirmedOverallDepth;
  recipe.dimensionSources = {
    width: width !== undefined ? 'confirmed' : sources.width,
    height: height !== undefined ? 'confirmed' : sources.height,
    depth: sources.depth,
  };
  const relevant = (text: string) => {
    if (/не применены отдельные замеры|тумб|опор|полк|полок|ящик|ручк[иа](?!\p{L})|ножк|стенк|зазор|крыл|царг|накладк|ниши|про[её]м|цокол/iu.test(text)) return true;
    if (width !== undefined && /ширин/iu.test(text)) return false;
    if (height !== undefined && /высот/iu.test(text)) return false;
    if (depth !== undefined && /глубин|до (?:закрытых )?(?:фасад|ручек)|с ручками/iu.test(text)) return false;
    return !/размер|габарит|\d\s*[xх×]\s*\d/iu.test(text);
  };
  const filter = (notes: string[]) => notes.flatMap(line => line.split(/(?<=[.!?])\s+/u)).filter(relevant);
  recipe.assumptions = filter(scene.assumptions);
  recipe.questions = filter(scene.questions);
  return recipe;
}

// В полной схеме у дополнительных деталей нет привязки к проёму.
// Планки встроенного цоколя используют ту же толщину, что и корпус.
export function resizeCabinets(spec: MeasuredSpec, thickness: number, current?: ApprovalScene, fields: Envelope = {}) {
  const [width, height, depth] = spec.size;
  const delta = !current || fields.depth === undefined ? 0 : fields.depth - overallSize(current)[2];
  if (delta && (spec.confirmedFrontDepth !== undefined || spec.dimensionSources?.depth === 'confirmed'))
    throw new WebError(422, 'Полная глубина расходится с замером корпуса. Уточните оба замера.');
  const size: ApprovalScene['size'] = [fields.width ?? width, fields.height ?? height, depth + delta];
  const resize = !isDeepStrictEqual(size, spec.size);
  const source = spec.cabinets;
  if (!source?.length || spec.parts?.length || ('motions' in spec && Array.isArray(spec.motions) && spec.motions.length))
    throw new WebError(422, 'Для смены толщины корпуса нужна схема без отдельных деталей и движений. Уточните конструкцию или создайте быстрый черновик.');
  const cabinets = source.map(value => {
    const c = value as { size?: number[]; plinth?: number; thickness?: number };
    if (c.plinth && (c.thickness ?? 18) !== thickness)
      throw new WebError(422, 'Толщина планок цоколя связана с толщиной корпуса. Уточните конструкцию основания.');
    if (resize && (source.length !== 1 || (c.size && !isDeepStrictEqual(c.size, spec.size))))
      throw new WebError(422, 'Менять габариты вместе с толщиной можно у одного полноразмерного корпуса. Уточните размеры секций.');
    return { ...c, ...(c.size && resize && { size }), thickness };
  });
  return { ...spec, size, cabinets };
}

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

export function exactDimensions(instruction: string, scene: ApprovalScene) {
  const command = instruction.trim().replace(/\s+/gu, ' ').replace(/[.!]$/u, '').toLowerCase();
  const phrases = command.split(/[,;](?!\d)\s*| и /u);
  if (phrases.length > 3 || phrases.some(phrase => !measure.test(phrase))) return;
  const result: Envelope = {};
  const actual = overallSize(scene);
  for (const phrase of phrases) {
    const [, verb, label] = phrase.match(measure)!;
    const index = ['ширин', 'высот', 'глубин'].indexOf(label);
    const key = (['width', 'height', 'depth'] as const)[index];
    const goal = userEnvelope(phrase)[key];
    if (goal === undefined || result[key] !== undefined || (verb === 'увеличь' && goal < actual[index])
        || (verb === 'уменьши' && goal > actual[index]) || (phrases.length > 1 && phrase.includes('только')))
      throw new WebError(422, 'Уточните один итоговый размер и направление изменения каждого габарита.');
    result[key] = goal;
  }
  return result;
}

export function exactTopTint(value: unknown, current: Current, instruction: string) {
  const command = instruction.trim().replace(/\s+/gu, ' ').replace(/[.!]$/u, '').toLowerCase();
  const color = command.match(paint)?.[1];
  if (!color || (value as Recipe).kind !== 'desk') return;
  const spec = structuredClone(current.spec);
  tintTop(spec, current.scene, color);
  const relevant = (text: string) => !(/столешниц/iu.test(text) && /цвет|оттен|#/iu.test(text));
  spec.assumptions = spec.assumptions?.filter(relevant);
  spec.questions = spec.questions?.filter(relevant);
  return spec;
}

export function reviseRecipe(
  value: unknown, instruction: string,
  previous: Current,
  { sizes, overallDepth, frontDepth, hasMeasurement }: Measurements,
  mirror = false,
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
  if (mirror && !moved) return;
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
      resizeTop(recipe, goal);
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
    // У зеркальной перестановки не меняются исходные точки отсчёта глубины.
    spec = mirror ? readRecipeSpec(recipe) : compactSpec(recipe, '', sizes, overallDepth, frontDepth);
  } catch {
    throw new WebError(422, 'При заданных размерах не удалось сохранить конструкцию. Проверьте габариты изделия и опор.');
  }
  spec.materials = previous.spec.materials;
  if ((!moved || mirror) && 'view' in previous.spec) Object.assign(spec, { view: previous.spec.view });
  if (previous.spec.overrides) spec.overrides = Object.fromEntries(Object.entries(previous.spec.overrides)
    .map(([id, patch]) => [moved ? opposite(id) : id, patch]));
  if (color) tintTop(spec, previous.scene, color);
  return { spec, recipe, frontDepth };
}
