import { isDeepStrictEqual } from 'node:util';
import { explicitEnvelope, type Envelope } from './dimensions.js';
import { editExisting } from './edit-plan.js';
import { samePublishedShape } from './edit-scope.js';
import { compileScene } from './scene.js';
import { modelError, withoutUnconfirmedFittingFlags, type Module, type Scene, type WebSpec } from './spec.js';

type ShelfRule = { kind: 'delta' | 'count'; value: number } | { kind: 'preserve' };
type Contract = {
  moduleId?: string;
  dimensions: Envelope;
  shelves: ShelfRule[];
  conflict: boolean;
  changesShelves: boolean;
  onlyParameters: boolean;
  otherAction: boolean;
};

const counts: Record<string, number> = {
  ноль: 0, нуля: 0, одна: 1, одну: 1, одной: 1, один: 1, два: 2, две: 2, двух: 2,
  пару: 2, три: 3, трех: 3, четыре: 4, четырех: 4, пять: 5, пяти: 5, шесть: 6, шести: 6,
  семь: 7, семи: 7, восемь: 8, восьми: 8, девять: 9, девяти: 9, десять: 10, десяти: 10,
  одиннадцать: 11, одиннадцати: 11, двенадцать: 12, двенадцати: 12, тринадцать: 13, тринадцати: 13,
  четырнадцать: 14, четырнадцати: 14, пятнадцать: 15, пятнадцати: 15, шестнадцать: 16,
  шестнадцати: 16, семнадцать: 17, семнадцати: 17, восемнадцать: 18, восемнадцати: 18,
  девятнадцать: 19, девятнадцати: 19, двадцать: 20, двадцати: 20, тридцать: 30, тридцати: 30,
  сорок: 40, сорока: 40,
};
const ones = Object.keys(counts).filter(key => counts[key] > 0 && counts[key] < 10).join('|');
const ordinals: Record<string, number> = {
  первую: 1, вторую: 2, третью: 3, четвертую: 4, пятую: 5,
  шестую: 6, седьмую: 7, восьмую: 8, девятую: 9, десятую: 10,
};
const quantity = '(?:\\d{1,3}|(?:двадцать|двадцати|тридцать|тридцати)\\s+(?:' + ones + ')|' + Object.keys(counts).join('|') + ')';
const shelves = '(?:полк(?:а|у|и|ой|ами|ах|е)|полок)';
const qualifiers = '(?:(?:общ\\p{L}*|внутренн\\p{L}*|горизонтальн\\p{L}*|дополнительн\\p{L}*)\\s+)*';
const plus = 'добавь|добавьте|добавить|прибавь|прибавить';
const minus = 'убери|уберите|убрать|удали|удалите|удалить|сними|снимите|снять';
const set = 'доведи|доведите|довести|измени|измените|изменить|сократи|сократить|увеличь|увеличить|уменьши|уменьшить';
const actions = plus + '|' + minus + '|' + set + '|замени\\p{L}*|поменяй\\p{L}*|переделай\\p{L}*|покрась\\p{L}*|заменить|перенес\\p{L}*|перемест\\p{L}*|сделай\\p{L}*|установи\\p{L}*|нарежь|углуби|просверли\\p{L}*';
const separator = new RegExp('\\.(?!\\d)|[!?;\\n]|\\s+(?:и|затем|также|плюс)\\s+(?=(?:' + actions + ')(?!\\p{L}))', 'u');
const relative = new RegExp('^\\s*(?:пожалуйста[\\s,]+)?(' + plus + '|' + minus + ')(?!\\p{L})\\s+(?:(?:еще|дополнительно)\\s+)?(?:(' + quantity + ')\\s+)?' + qualifiers + '(' + shelves + ')(?!\\p{L})', 'u');
const ordinalAdd = new RegExp('^\\s*(?:' + plus + ')\\s+(?:еще\\s+)?(\\d{1,2}-ю|' + Object.keys(ordinals).join('|') + ')\\s+' + qualifiers + 'полку(?!\\p{L})', 'u');
const absolute = [
  new RegExp('^\\s*(?:' + set + ')\\s+(?:(?:число|количество)\\s+)?' + qualifiers + shelves + '\\s+до\\s+(' + quantity + ')(?![\\p{L}\\p{N}])', 'u'),
  new RegExp('^\\s*(?:сделай|сделайте|оставь|оставьте|установи|установите|доведи\\s+до)\\s+(?:(?:всего|ровно)\\s+)?(' + quantity + ')\\s+' + qualifiers + shelves + '(?!\\p{L})', 'u'),
  new RegExp('^\\s*(?:(?:число|количество)\\s+)?' + qualifiers + shelves + '\\s+(?:доведи\\s+до|должно\\s+(?:быть|стать))\\s+(' + quantity + ')(?![\\p{L}\\p{N}])', 'u'),
];
const shelfWord = new RegExp('(?<!\\p{L})' + shelves + '(?!\\p{L})', 'u');
const preserve = /(?<!\p{L})(?:сохрани(?:те|ть)?|оставь(?:те)?|оставить|не\s+(?:меняй(?:те)?|изменяй(?:те)?|трогай(?:те)?|изменять)|без\s+изменений)(?!\p{L})/u;
const otherAction = new RegExp('(?<!\\p{L})(?:' + actions + ')(?!\\p{L})', 'u');
const countVerb = new RegExp('(?<!\\p{L})(?:' + plus + '|' + minus + ')(?!\\p{L})', 'u');
const otherPart = /(?:фасад|ручк|кромк|цвет|материал|отделк|присадк|фрезер|отверсти|ящик|петл|крепеж|направляющ|перегородк)\p{L}*/u;

const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е');
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const token = (text: string) => new RegExp('(?<![\\p{L}\\p{N}_-])' + escape(text) + '(?![\\p{L}\\p{N}_-])', 'gu');
const valueOf = (text: string) => /^\d+$/u.test(text) ? Number(text) : text.split(/\s+/u).reduce((sum, word) => sum + counts[word], 0);

function addressing(text: string, spec: WebSpec) {
  const active = text.split(separator).filter(part => !(preserve.test(part) && !otherAction.test(part))).join(' ');
  const matches = spec.modules.filter(module => token(normalize(module.id)).test(active) || token(normalize(module.name)).test(active));
  if (matches.length === 1) return matches[0];
  if (!matches.length && spec.modules.length === 1 && !spec.assemblies?.length && !/[«"]/u.test(text)) return spec.modules[0];
  return undefined;
}

export function requestedCabinetEdit(text: string, current: WebSpec | null): Contract {
  const source = normalize(text);
  const module = current && addressing(source, current);
  const raw = module ? source.replace(token(normalize(module.name)), ' ').replace(token(normalize(module.id)), ' ') : source;
  const dimensions: Envelope = {};
  const rules: ShelfRule[] = [];
  let onlyParameters = true, changesShelves = false, additional = false, conflict = false;
  for (const segment of raw.split(separator)) {
    const part = segment.trim().replace(/^(?:в|у|для)\s+(?:модуле|модуля|шкафу|шкафа|корпуса|корпусе)\s+[«»"\s]*/u, '');
    if (!part.trim()) continue;
    const offset = relative.exec(part);
    const total = absolute.map(expression => expression.exec(part)).find(Boolean);
    const numbered = ordinalAdd.exec(part);
    if (offset || total || numbered) {
      changesShelves = true;
      const match = total ?? numbered ?? offset!;
      const count = total ? valueOf(total[1]) : numbered ? ordinals[numbered[1]] ?? Number.parseInt(numbered[1], 10) :
        offset?.[2] ? valueOf(offset[2]) : /полку$/u.test(offset?.[3] ?? '') ? 1 : undefined;
      if (count !== undefined) rules.push(total || numbered ? { kind: 'count', value: count } :
        { kind: 'delta', value: new RegExp('^(?:' + minus + ')$', 'u').test(offset![1]) ? -count : count });
      const residual = part.slice(match[0].length).replace(/^[«»",\s]+|[«»",\s]+$/gu, '');
      if (count === undefined || residual && !/^(?:в|у|для)\s+(?:(?:этом|этом же|этого|этого же|данном)\s+)?(?:модуле|модуля|шкаф|шкафу|шкафа|корпус|корпусе|корпуса)$/u.test(residual)) {
        onlyParameters = false;
        additional ||= otherPart.test(residual) || otherAction.test(residual);
      }
      continue;
    }
    if (preserve.test(part) && !otherAction.test(part)) {
      if (shelfWord.test(part) && /(?:полки|полок|количество|число)/u.test(part)) rules.push({ kind: 'preserve' });
      continue;
    }
    const sizes = explicitEnvelope(part);
    if (Object.keys(sizes).length && !shelfWord.test(part) && !otherPart.test(part)) {
      for (const field of ['width', 'height', 'depth'] as const) {
        if (sizes[field] === undefined) continue;
        if (dimensions[field] !== undefined && dimensions[field] !== sizes[field]) conflict = true;
        dimensions[field] = sizes[field];
      }
      continue;
    }
    onlyParameters = false;
    if (shelfWord.test(part) && (countVerb.test(part) || /(?:число|количество)/u.test(part) && otherAction.test(part))) changesShelves = true;
    additional ||= otherAction.test(part);
  }
  return { moduleId: module?.id, dimensions, shelves: rules, changesShelves, onlyParameters, otherAction: additional, conflict };
}

const geometryTolerance = .1;
const axes = (module: Module) => module.yaw === 0 || module.yaw === 180 ? [0, 1, 2] as const : [2, 1, 0] as const;

function observed(scene: Scene, module: Module) {
  const components = scene.panels.filter(panel => panel.moduleId === module.id);
  if (!components.length) throw modelError('MODEL_INVALID', 'У выбранного корпуса отсутствуют детали.');
  const size = axes(module).map(axis => Math.max(...components.map(part => part.max[axis])) -
    Math.min(...components.map(part => part.min[axis])));
  return { width: size[0], height: size[1], depth: size[2], shelves: components.filter(part => part.role === 'shelf').length };
}

function parameterRemainder(spec: WebSpec, moduleId: string, dimensions: Envelope) {
  const modules = withoutUnconfirmedFittingFlags(spec).modules.map(module => {
    if (module.id !== moduleId) return module;
    const { name, shelves, ...rest } = module;
    for (const field of ['width', 'height', 'depth'] as const)
      if (dimensions[field] !== undefined) delete (rest as Partial<Module>)[field];
    return rest;
  });
  return JSON.parse(JSON.stringify({ ...spec, modules, name: undefined, assumptions: undefined,
    assemblies: spec.assemblies ?? [], solids: spec.solids ?? [], groups: spec.groups ?? [], motions: spec.motions ?? [],
    objectEdits: spec.objectEdits ?? [], sharedRuns: spec.sharedRuns ?? [], fittings: spec.fittings ?? [] }));
}

function untouchedParts(scene: Scene, moduleId: string) {
  return [...scene.panels, ...(scene.solids ?? [])].filter(part => part.moduleId !== moduleId);
}

export function verifyCabinetEdit(before: WebSpec, beforeScene: Scene, proposal: WebSpec, contract: Contract): {
  spec: WebSpec; completedShelves?: number; completedDimensions?: Envelope;
} {
  const { moduleId, shelves, dimensions } = contract;
  if (!shelves.length) return { spec: proposal };
  const fail = (detail: string): never => {
    throw modelError('MODEL_INVALID', detail + ' Выполните все заказанные изменения одной операцией furniture_edit_objects для существующего корпуса.');
  };
  const original = before.modules.find(module => module.id === moduleId);
  const target = proposal.modules.find(module => module.id === moduleId);
  if (!original || !target) return fail('Укажите однозначный идентификатор корпуса для правки полок.');
  const first = observed(beforeScene, original);
  const requestedShelves = new Set(shelves.map(rule => rule.kind === 'preserve' ? first.shelves :
    rule.kind === 'count' ? rule.value : first.shelves + rule.value));
  const [expected] = requestedShelves;
  if (requestedShelves.size !== 1 || expected < 0) return fail('Число полок противоречиво или выходит за допустимые пределы.');
  const matches = (actual: ReturnType<typeof observed>) => Object.entries(dimensions)
    .every(([field, required]) => Math.abs(actual[field as keyof Envelope] - required) <= geometryTolerance) && actual.shelves === expected;
  const proposedScene = compileScene(proposal);
  const initialResult = observed(proposedScene, target);
  const unchangedOthers = isDeepStrictEqual(parameterRemainder(before, original.id, dimensions), parameterRemainder(proposal, target.id, dimensions));
  if (contract.onlyParameters && (!unchangedOthers ||
      !samePublishedShape(untouchedParts(beforeScene, original.id), untouchedParts(proposedScene, target.id))))
    return fail('В составной правке изменены посторонние параметры или объекты.');
  if (contract.otherAction && unchangedOthers) return fail('Помимо габаритов и полок заказана ещё операция, которой нет в результате.');
  if (matches(initialResult)) return { spec: proposal };

  const sizeFields = Object.entries(dimensions) as [keyof Envelope, number][];
  const shelfMissing = initialResult.shelves !== expected;
  const missing = sizeFields.filter(([field, required]) => Math.abs(initialResult[field] - required) > geometryTolerance);
  const actionable = (initialResult.shelves === expected && first.shelves !== expected) ||
    sizeFields.some(([field, required]) => Math.abs(initialResult[field] - required) <= geometryTolerance &&
      Math.abs(first[field] - required) > geometryTolerance);
  const safeShelf = !shelfMissing || (expected <= 40 && original.partitions === 0 && target.partitions === 0 &&
    target.shelves === original.shelves && first.shelves === original.shelves && initialResult.shelves === first.shelves);
  if (!contract.onlyParameters || !actionable || !safeShelf || missing.some(([field]) => target[field] !== original[field]))
    return fail('В проверенной сцене не совпадают габариты и полки: требуется ' + expected + ' полок, получено ' + initialResult.shelves + '.');

  const completedDimensions = Object.fromEntries(missing) as Envelope;
  const spec = editExisting(proposal, { operations: [{
    action: 'setParameters', target: { kind: 'module', id: target.id },
    params: { ...completedDimensions, ...(shelfMissing ? { shelves: expected } : {}) },
  }] });
  if (!matches(observed(spec.scene, spec.spec.modules.find(module => module.id === target.id)!)))
    return fail('После пересчёта фактические габариты или число полок не совпали с заданием.');
  if (!samePublishedShape(untouchedParts(beforeScene, original.id), untouchedParts(spec.scene, target.id)))
    return fail('Пересчёт затронул детали, принадлежащие другим объектам.');
  return { spec: spec.spec, ...(shelfMissing ? { completedShelves: expected } : {}),
    ...(missing.length ? { completedDimensions } : {}) };
}
