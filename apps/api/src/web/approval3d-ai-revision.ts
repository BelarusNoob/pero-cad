import { isDeepStrictEqual } from 'node:util';
import type { Envelope } from '../../../../packages/web-model/src/dimensions.js';
import { userEnvelope } from '../../../../packages/web-model/src/product-parameters.js';
import type { ApprovalSpec } from '../../../../scripts/approval3d/geometry-schema.mjs';
import { inspect, overallSize, type ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { mergeSectionAxes, type SectionAxis } from '../../../../scripts/approval3d/section-axes.mjs';
import { compactSpec } from './approval3d-ai-compact.js';
import { readRecipeSpec, type MeasuredSpec, type Recipe } from './approval3d-ai-recipe.js';
import { normalizeSectionWidth } from './approval3d-section.js';
import { WebError } from './types.js';

type Measurements = { sizes: Envelope; overallDepth?: number; frontDepth?: number; hasMeasurement: boolean };
type Current = { spec: MeasuredSpec; scene: ApprovalScene };

function resizeTop(recipe: Recipe, depth: number) {
  const desk = recipe.desk;
  if (desk?.topDepth !== undefined && !desk.perpendicular && (!desk.wing || desk.wing === 'none'))
    recipe.desk = { ...desk, topDepth: depth };
}

export type ResizeFields = Envelope & { carcassThicknessMm?: number; sectionAxes?: SectionAxis[] };

// Вопросы о неизвестных размерах и наполнении иногда добавляются уже после
// сборки рецепта. Берём текст из выбранной редакции и уточняем только габариты.
function resizedNotes(scene: ApprovalScene, fields: ResizeFields, measured: Measurements) {
  const width = fields.width ?? measured.sizes.width;
  const height = fields.height ?? measured.sizes.height;
  const depth = fields.depth ?? measured.overallDepth ?? measured.sizes.depth;
  const unknown = (label: string) => {
    if (label === 'ширина') return width === undefined;
    if (label === 'высота') return height === undefined;
    return depth === undefined;
  };
  const filter = (notes: string[]) => notes.flatMap(line => line.split(/(?<=[.!?])\s+/u)).flatMap(text => {
    const generated = /^(Верны ли (?:предложенные )?размеры|По внешнему виду оценены размеры) \(([^)]+)\)(.*)$/u.exec(text);
    if (generated) {
      const labels = generated[2].split(', ');
      if (labels.every(label => ['ширина', 'высота', 'глубина', 'полная глубина'].includes(label))) {
        const remaining = labels.filter(unknown);
        if (remaining.length) return [generated[1] + ' (' + remaining.join(', ') + ')' + generated[3]];
        if (!generated[3].includes('наполнение')) return [];
        return [text.endsWith('?') ? 'Подходит ли предложенное наполнение?' : 'Наполнение оценено по внешнему виду.'];
      }
    }
    if (text === 'Размеры со знаком ≈ оценены по фото.')
      return [width, height, depth].includes(undefined) ? [text] : [];
    if (/не применены отдельные замеры|тумб|опор|полк|полок|ящик|ручк[иа](?!\p{L})|ножк|стенк|зазор|крыл|царг|накладк|ниши|про[её]м|цокол|рамок|рамк|детал|перегород|секци|створк|внутренн/iu.test(text)) return [text];
    if (width !== undefined && /ширин/iu.test(text)) return [];
    if (height !== undefined && /высот/iu.test(text)) return [];
    if (depth !== undefined && /глубин|до (?:закрытых )?(?:фасад|ручек)|с ручками/iu.test(text)) return [];
    if (/\d\s*[xх×]\s*\d/iu.test(text)) return [];
    if (/размер|габарит/iu.test(text) && (/\d/iu.test(text) || ![width, height, depth].includes(undefined))) return [];
    return [text];
  });
  return { assumptions: filter(scene.assumptions), questions: filter(scene.questions) };
}

export function resizeInput(value: Recipe, current: Current, fields: ResizeFields, measured: Measurements) {
  const { spec, scene } = current;
  const recipe = structuredClone(value);
  if (fields.carcassThicknessMm !== undefined) recipe.carcassThicknessMm = fields.carcassThicknessMm;
  if (fields.sectionAxes) {
    try {
      recipe.sectionAxes = mergeSectionAxes(recipe.sectionAxes, fields.sectionAxes);
    } catch {
      throw new WebError(422, 'Проверьте число рядов и осей в новой разбивке секций.');
    }
  }
  const { width, height, depth } = fields;
  const sources = scene.dimensionSources;
  if (width === undefined && height === undefined && depth === undefined) {
    if (recipe.sectionAxes) Object.assign(recipe, resizedNotes(scene, fields, measured));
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
  Object.assign(recipe, resizedNotes(scene, fields, measured));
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
const measure = /^(?:(измени|сделай|задай|увеличь|уменьши) )?(?:только )?(ширин|высот|глубин)[ау](?: изделия| шкафа| с ручками)?(?: до|:| =)? \d+(?:[.,]\d+)? *(?:мм|см|м)$/u;
const move = /^(?:(?:перенеси|перемести|поставь) )?тумбу (налево|направо|слева|справа)$/u;
const paint = /^(?:(?:смени|измени|поменяй) цвет (?:только )?столешницы на|перекрась (?:только )?столешницу в) (#[\da-f]{6})$/u;

// Убираем лишь законченную оговорку. Вся оставшаяся часть должна состоять из замеров.
const preserve = new RegExp('(?: ?[,;.!—–-] ?| )(?:и )?(?:' + [
  'сохрани остальные размеры(?: и конструкцию)?',
  'остальные размеры(?: и конструкцию)? не меняй',
  'ничего больше не меняй',
  '(?:все )?остальное (?:без изменений|оставь как есть|не меняй)',
  'оставь (?:все )?остальное(?: как есть)?',
  '(?:не трогай|сохрани) (?:все )?остальное',
].join('|') + ')$', 'u');

export function dimensionCommand(instruction: string, scene: ApprovalScene, requirePreservation = false, recipe?: unknown) {
  const command = instruction.trim().replace(/\s+/gu, ' ').replace(/ ?[.!]$/u, '').toLowerCase().replaceAll('ё', 'е');
  const input = recipe as Recipe | undefined;
  let measurements = command.replace(preserve, '');
  let conflict = false;
  if (input?.kind === 'round') {
    measurements = measurements.replace(/(?:, | и | )сохрани (диаметр|ширину|высоту)(?: и (один|два|три|четыре|\d+) ящик[а]?)?$/u,
      (_, axis: string, word?: string) => {
        const count = word && (Number(word) || ['', 'один', 'два', 'три', 'четыре'].indexOf(word));
        if ((count && count !== input.drawerCount) || (axis === 'высоту' ? /высот/u : /ширин|диаметр/u).test(command.split('сохрани')[0]))
          conflict = true;
        return '';
      });
  }
  const keepRest = measurements !== command;
  if (requirePreservation && !keepRest) return;
  if (input?.kind === 'round') measurements = measurements
    .replace(/диаметр(?: тумбы| корпуса)?(?=(?: до|:| =)? \d)/gu, 'ширину')
    .replace(/(?:общая |общую )?((?:ширин|высот)[ау]) (?:тумбы|корпуса)(?=(?: до|:| =)? \d)/gu, '$1');
  const desk = input?.kind === 'desk' && input.desk;
  const normalized = desk && !desk.perpendicular && (!desk.wing || desk.wing === 'none')
    ? measurements.replace(/(?:общая |общую )?(высот[ау]) стола(?=(?: до|:| =)? \d)/gu, '$1') : measurements;
  const phrases = normalizeSectionWidth(normalized, scene).split(/ ?[,;](?!\d) ?| и /u);
  if (phrases.length > 3 || phrases.some(phrase => !measure.test(phrase))) return;
  // В свободной просьбе замер может относиться к узлу, а не ко всему изделию.
  if (conflict) throw new WebError(422, 'Уточните, какие размеры и число ящиков оставить без изменений.');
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
  return { sizes: result, keepRest };
}

export function exactDimensions(instruction: string, scene: ApprovalScene) {
  return dimensionCommand(instruction, scene)?.sizes;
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
