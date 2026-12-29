import { isDeepStrictEqual as same } from 'node:util';
import { userEnvelope } from '../../../../packages/web-model/src/product-parameters.js';
import { compile, overallSize, type ApprovalScene, type CarcassMember } from '../../../../scripts/approval3d/geometry.mjs';
import { readRecipeSpec, type MeasuredSpec, type Recipe } from './approval3d-ai-recipe.js';
import { checkImportLimits } from './approval3d-ai-limits.js';
import { assertControlDimensionsPreserved } from '../../../../scripts/approval3d/geometry-controls.mjs';
import type { ApprovalSpec } from '../../../../scripts/approval3d/geometry-schema.mjs';
import { compactRecipe, compactSpec, isHandleBody } from './approval3d-ai-compact.js';
import { applyDeskMeasurements, frontPlane } from './approval3d-ai-depth.js';
import { exactDimensions, resizeCabinets, resizeInput, type ResizeFields } from './approval3d-ai-revision.js';
import { drawerScope, namedTint, protectedFinish, withFrame } from './approval3d-ai-tint.js';
import { finishGroup, finishTargets, recolorOnly, singleTint } from './approval3d-ai-edit.js';
import { changeCabinet, changeRecipe, structuralEdit, RevisionMismatch } from './approval3d-ai-preserve-structure.js';

type Current = { spec: ApprovalSpec & { confirmedOverallDepth?: number; confirmedFrontDepth?: number }; scene: ApprovalScene };
type Measures = { sizes: ReturnType<typeof userEnvelope>; overallDepth?: number; frontDepth?: number; hasMeasurement: boolean };

export function hasControlDimensions(value: unknown): value is { controlDimensions: unknown } {
  return !!value && typeof value === 'object' && Object.hasOwn(value, 'controlDimensions');
}

export function checkControlRevision(before: ApprovalScene, after: ApprovalScene) {
  try {
    assertControlDimensionsPreserved(before, after);
  } catch (error) {
    throw new RevisionMismatch(error instanceof Error ? error.message : 'Проверьте контрольные размеры.');
  }
}

// Даже тот же рецепт может добавить крышку и проставку, когда над тумбой
// появляется зазор. Ход ящика и ось петли зависят от размера, привязки остаются.
export function checkPreservedResize(before: ApprovalScene, after: ApprovalScene, sizes: Measures['sizes']) {
  checkControlRevision(before, after);
  const [width, height, depth] = overallSize(before);
  const expected = [sizes.width ?? width, sizes.height ?? height, sizes.depth ?? depth];
  if (overallSize(after).some((value, i) => Math.abs(value - expected[i]) > 0.001))
    throw new RevisionMismatch('Изменились незапрошенные габариты. Уточните итоговые размеры изделия.');
  const structure = (scene: ApprovalScene) => ({
    materials: scene.materials,
    parts: new Map(scene.parts.map(({ id, material, grain, role, motion }) => [id, { material, grain, role, motion }])),
    motions: new Map(scene.motions.map(m => [m.id, m.kind === 'slide' ? m.delta.map(Math.sign) : m.angle])),
  });
  if (!same(structure(before), structure(after)))
    throw new RevisionMismatch('При этих размерах нельзя сохранить состав деталей, отделку и открывание. Уточните конструкцию.');
}

export function checkTintPalette(before: ApprovalScene, after: ApprovalScene) {
  // Перекраска может назначить новый образец. Прежний образец сохраняет
  // свои свойства, даже если его больше не использует ни одна деталь.
  const used = new Set(after.parts.map(part => part.material));
  for (const [id, material] of Object.entries(after.materials)) {
    if (Object.hasOwn(before.materials, id) ? !same(before.materials[id], material) : !used.has(id))
      throw new RevisionMismatch('Сохраните прежние образцы. Новый материал назначьте только выбранному фасаду или его рамке.');
  }
}

export function checkMeasurementText(instruction: string, scene: ApprovalScene) {
  const values: ReturnType<typeof userEnvelope> = {};
  if (/\d[^.!?;\n]*\s(?:или|либо)\s+(?:\p{L}+\s+)*\d/iu.test(instruction))
    throw new RevisionMismatch('Уточните один итоговый размер для каждого габарита.');
  for (const phrase of instruction.split(/[;!?\n]|[.,](?!\d)|\s+и\s+/iu)) {
    const sizes = userEnvelope(phrase);
    // У глубины могут быть разные точки отсчёта, их отдельно проверяет compactDepths.
    for (const key of ['width', 'height'] as const) {
      if (sizes[key] === undefined) continue;
      const current = scene.size[key === 'width' ? 0 : 1];
      if ((/уменьши/iu.test(phrase) && sizes[key] > current) || (/увеличь/iu.test(phrase) && sizes[key] < current))
        throw new RevisionMismatch('Уточните новый габарит и направление изменения размера.');
      if (values[key] !== undefined && values[key] !== sizes[key])
        throw new RevisionMismatch('Замеры расходятся. Уточните ширину и высоту изделия.');
      values[key] = sizes[key];
    }
  }
  return values;
}

// Исключения могут стоять до или после команды. В «кроме ручки» сама
// ручка никогда не становится целью, а уточнение цвета справа остаётся.
function finishClauses(instruction: string) {
  const excluded: string[] = [], positive: string[] = [];
  const raw = instruction.toLowerCase().replace(/ё/gu, 'е');
  const clauses = raw.split(/[,.;!?\n]|\s+(?:и|а|но)\s+(?=не\s+|сохран|остав|перекра|покра|окра|измени|поменяй|смени|сделай)/u);
  let list = false;
  for (const clause of clauses) {
    const text = clause.replace(/(?:^|\s)(?:кроме|за исключением|без)\s+(?:(?:изменения|перекраски|покраски|цвета)\s+)*(?:руч(?:к|ек)|рамк|рамок|обрамлен|наклад|декор|орнамент|украшени|ромб)\p{L}*/gu,
      part => { excluded.push(part); return ' '; }).trim();
    if (!text) continue;
    const keep = /(?:^|\s)(?:не\s+(?:\p{L}*кра[сш]|меня|изменя|трог|затраг)|сохран|оставь|без\s+изменен)/u.test(text);
    list = keep || (list && /^(?:цвет|оттенок|материал|текстур|фактур|отделк|ручк|рамк|накладк|декор|украшени)\p{L}*(?:\s+и\s+все остальное.*)?$/u.test(text));
    (list ? excluded : positive).push(text);
  }
  return { text: positive.join(' '), excluded };
}

export function drawerTint(instruction: string) {
  const text = instruction.toLowerCase().replace(/ё/gu, 'е');
  return !!drawerScope(text) && (namedTint(text) || /#|цвет|оттен|кра[сш]/u.test(text));
}

export function finishScope(scene: ApprovalScene, instruction: string, fast: boolean, hasMeasurement: boolean) {
  const strict = fast && scene.parts.some(p => p.id.endsWith('.face') && !p.role);
  const scoped = drawerTint(instruction);
  // Замер проверяется отдельно. Отделяем лишь законченное указание размера,
  // чтобы при нём оставались в силе все ограничения области перекраски.
  if (hasMeasurement && /фасад|ящик|двер|створк/iu.test(instruction) && /#|цвет|кра[сш]|оттен/iu.test(instruction))
    instruction = instruction.split(/[;!\n]|[.,](?!\d)/u).filter(part => !exactDimensions(part, scene)).join('. ');
  const framed = withFrame(instruction);
  const phrase = singleTint(instruction);
  const { text, excluded } = finishClauses(phrase && (phrase.framed || scoped) ? phrase.selection : instruction);
  const preserved = (part: RegExp) => excluded.some(phrase => part.test(phrase));
  let fronts = finishTargets(scene, text, true, !!phrase);
  // При явном выборе группы нельзя подставить столешницу или единственный фасад
  // по названию, даже если в команде упомянута только одна такая деталь.
  if (scoped && (hasMeasurement || !phrase || fronts?.length !== 1))
    throw new RevisionMismatch('Уточните один фасад ящика и один оттенок. Остальные изменения укажите отдельно.');
  const hex = text.match(/#[a-f0-9]{6}(?![\p{L}\d])/gu) ?? [];
  const paint = !!fronts || /цвет|оттен|отделк|материал|(?:пере|по|о)крас|#/u.test(text);
  if (framed && !phrase && (paint || /сделай|перекра|покрас|цвет|оттен|#/iu.test(instruction)))
    throw new RevisionMismatch('Уточните один фасад, его рамку и один оттенок. Остальные изменения укажите отдельно.');
  if (!paint) {
    if (!hasMeasurement && preserved(/цвет|оттен|кра[сш]/u))
      throw new RevisionMismatch('Уточните, какую деталь нужно перекрасить. Указан только запрет на перекраску.');
    return;
  }
  if (framed && (fronts?.length !== 1
    || preserved(/рамк|рамок|обрамлен/u) || !fronts[0].motion || finishGroup(scene, fronts[0], false).size === 1))
    throw new RevisionMismatch('Уточните один фасад и его рамку. Рамку нужно однозначно определить в выбранной редакции.');
  let targets = fronts;
  if (/(?:^|\s)(?:ручк|скоб|кнопк)/u.test(text)) {
    if (fronts && (/фасад/u.test(text) || /(?:^|\s)и\s/u.test(text)))
      throw new RevisionMismatch('Уточните, нужно ли перекрасить ручку или сам фасад.');
    const motion = fronts?.length === 1 && fronts[0].motion;
    targets = scene.parts.filter(p => motion && p.motion === motion && isHandleBody(p));
    fronts = undefined;
  } else if (/(?:^|\s)(?:дно|дна|стенк|боковин|короб|петл|полк|рамк|обрамлен|накладк|ромб)/u.test(text)
    && !framed && !/(?:вместе\s+)?с\s+(?:ромб|рамк|обрамлен|накладк)/u.test(text)) {
    throw new RevisionMismatch('Уточните, какую деталь перекрасить. Отделка фасада останется без изменений.');
  }
  if (!targets && /столешниц/u.test(text)) targets = scene.parts.filter(p => p.id === 'top' || /^столешница$/iu.test(p.name));
  if (!targets && /первой детали/u.test(text)) targets = scene.parts.slice(0, 1);
  if (!targets && /фасад/u.test(text))
    targets = scene.parts.filter(p => !p.role && /^фасад(?!\p{L})/iu.test(p.name));
  if (targets?.length !== 1 || hex.length > 1 || (text.includes('#') && !hex.length)
    || (targets[0].role === 'handle' && preserved(/ручк|ручек|скоб|кнопк/u)))
    throw new RevisionMismatch('Уточните, какую одну деталь перекрасить и в какой оттенок.');
  if (fronts && (hex.length || namedTint(text)) && !phrase) {
    // Старые команды с отдельным условием по декору или исключением из перекраски
    // проверяются по ответу модели. Второе изменение применять частично нельзя.
    const positive = text.replace(/(?:вместе )?с ромбом/u, '').replace(/(?:^|\s)пожалуйста(?!\p{L})/u, '').replace(/^а /u, '');
    if (!singleTint(positive) || !excluded.every(protectedFinish))
      throw new RevisionMismatch('Уточните один фасад и один оттенок. Остальные изменения укажите отдельно.');
  }
  const preserveDecor = preserved(/декор|орнамент|украшени|ромб|наклад/u);
  const includeFrame = scoped ? framed : !preserved(/рамк|рамок|обрамлен|наклад/u);
  const includeDecor = strict && includeFrame && !framed && !preserveDecor;
  const recolor = scoped || recolorOnly(text, true);
  return { targets, fronts, strict, includeDecor, includeFrame, recolor, hex: hex[0] };
}

type Finish = ReturnType<typeof finishScope>;

// Сравниваем с результатом компиляции исходной конструкции. Проверяем каждую координату,
// контур, ось, привязку и параметр движения, в том числе не описанные в сокращённом .d.mts.
function checkScene(expected: ApprovalScene, next: ApprovalScene, finish?: Finish) {
  const parts = new Map(next.parts.map(p => [p.id, p]));
  const motions = new Map(next.motions.map(m => [m.id, m]));
  if (!same(expected.size, next.size) || expected.parts.length !== parts.size || expected.motions.length !== motions.size
      || expected.motions.some(m => !same(m, motions.get(m.id)))) throw new RevisionMismatch();
  const target = finish?.targets[0];
  const allowed = target && finishGroup(expected, target, finish.includeDecor, finish.includeFrame);
  const changed = target && parts.get(target.id);
  const paint = changed && next.materials[changed.material];
  if (finish?.strict && finish.fronts && finish.hex && paint && finish.hex !== paint.color.toLowerCase())
    throw new Error('Цвет фасада не соответствует заданному оттенку.');
  if (target && (!paint || same(paint, expected.materials[target.material])
    || (finish.recolor && paint.color.toLowerCase() === expected.materials[target.material].color.toLowerCase())
    || (finish.hex && paint.color.toLowerCase() !== finish.hex)))
    throw new RevisionMismatch('Уточните новый цвет или материал выбранной детали. Отделка не соответствует заданию.');
  for (const part of expected.parts) {
    const after = parts.get(part.id);
    if (!after || !same(part, { ...after, material: part.material })) throw new RevisionMismatch();
    const before = expected.materials[part.material], material = next.materials[after.material];
    if (!finish || !paint || !allowed?.has(part.id)) {
      if (part.material !== after.material || !same(before, material)) throw new RevisionMismatch();
    } else if (finish.recolor ? !same({ ...before, color: paint.color }, material) : !same(material, paint)) {
      throw new RevisionMismatch('Уточните отделку фасада и обрамления. При перекраске нужно сохранить фактуру.');
    }
  }
}

// Старый рецепт мог не соответствовать открытой редакции. Проверяем обратную сборку
// с её замерами, уже выбранными материалами и индивидуальными правками деталей.
export function checkRecipe(current: Current, recipe: unknown, measurements?: Measures, members?: CarcassMember[]) {
  try {
    checkImportLimits(recipe);
    const rebuilt: MeasuredSpec = measurements
      ? compactSpec(recipe, '', measurements.sizes, measurements.overallDepth, measurements.frontDepth)
      : readRecipeSpec(recipe, members);
    const restored = compile({ ...rebuilt, materials: current.spec.materials, overrides: current.spec.overrides });
    assertControlDimensionsPreserved(current.scene, restored);
    assertControlDimensionsPreserved(restored, current.scene);
    checkScene(current.scene, restored);
    // Указанные в файле замеры проверяем по исходной сцене до замены габаритов.
    const { confirmedBodyDepth: body, confirmedFrontDepth: front, confirmedOverallDepth: full } = rebuilt;
    const { scene } = current;
    if ((body !== undefined && Math.abs(body - overallSize({ ...scene, parts: scene.parts.filter(p => p.role !== 'handle') })[2]) > 0.01)
        || (front !== undefined && Math.abs(front - frontPlane(scene)) > 0.01)
        || (full !== undefined && Math.abs(full - overallSize(scene)[2]) > 0.01)) throw new RevisionMismatch();
  } catch {
    throw new RevisionMismatch('Не удалось восстановить исходную конструкцию для пересчёта. Уточните состав и размеры изделия.');
  }
}

// Если команда сложнее локального шаблона, всё равно сверяем ответ с пересчётом рецепта.
export function resizeReference(current: Current, recipe: unknown, instruction: string, measurements: Measures) {
  try {
    const edit = structuralEdit(instruction, current.scene);
    const updated = edit ? changeRecipe(recipe, edit) : applyDeskMeasurements(recipe, instruction);
    const { sizes, overallDepth, frontDepth } = measurements;
    const spec = compactSpec(updated, '', sizes, overallDepth, frontDepth);
    spec.materials = current.spec.materials;
    spec.overrides = current.spec.overrides;
    return { spec, recipe: compactRecipe(updated, sizes, overallDepth, frontDepth) };
  } catch {
    throw new RevisionMismatch('Нельзя однозначно пересчитать исходные детали. Уточните размеры секций и опор.');
  }
}

export function checkRevision(current: Current, next: ApprovalScene, instruction: string, measurements: Measures,
  finish?: Finish, recalculated?: ApprovalSpec,
  rebuild?: { fields: ResizeFields; recipe: Recipe }
    | { fields: Measures['sizes'] & { carcassThicknessMm: number }; recipe?: undefined }) {
  const edit = !finish && structuralEdit(instruction, current.scene);
  const { sizes, overallDepth, frontDepth, hasMeasurement } = measurements;
  const { spec, scene } = current;
  const depthChanged = overallDepth !== spec.confirmedOverallDepth || frontDepth !== spec.confirmedFrontDepth;
  if (next.size[0] !== (sizes.width ?? scene.size[0]) || next.size[1] !== (sizes.height ?? scene.size[1])
    || (!depthChanged && next.size[2] !== (sizes.depth ?? scene.size[2])))
    throw new RevisionMismatch('Изменились незапрошенные габариты. Уточните итоговые размеры изделия.');
  const resize = !same(scene.size, next.size);
  if (!resize && !edit && !rebuild) return checkScene(scene, next, finish);
  if (resize && !hasMeasurement) throw new RevisionMismatch();
  let expected: ApprovalScene;
  try {
    // Только для локального пересчёта по проверенной базе. Кандидат и его
    // рецепт не участвуют в получении эталона даже при прежних габаритах.
    if (rebuild) {
      checkControlRevision(scene, next);
      const { fields, recipe } = rebuild;
      const reference = recipe
        ? readRecipeSpec(resizeInput(recipe, current, fields, measurements))
        : resizeCabinets(spec, fields.carcassThicknessMm, scene, fields);
      if (recipe && (recipe.sectionAxes || fields.sectionAxes)) {
        const sources = {
          width: sizes.width !== undefined ? 'confirmed' : scene.dimensionSources.width,
          height: sizes.height !== undefined ? 'confirmed' : scene.dimensionSources.height,
          depth: sizes.depth !== undefined ? 'confirmed'
            : overallDepth !== undefined || frontDepth !== undefined ? 'calculated' : scene.dimensionSources.depth,
        };
        if (!same(scene.view, next.view) || !same(scene.materials, next.materials) || !same(next.dimensionSources, sources))
          throw new RevisionMismatch('При изменении секций сохраните ракурс, отделку и источники замеров.');
        for (const before of scene.motions) {
          const after = next.motions.find(m => m.id === before.id);
          if (before.kind === 'hinge' && (after?.kind !== 'hinge' || Math.abs(before.angle - after.angle) > 1e-12))
            throw new RevisionMismatch('Изменится угол открывания створки. Уточните оси швов и размеры секций.');
        }
      }
      const materials = { ...reference.materials, ...spec.materials };
      return checkScene(compile({ ...reference, materials, overrides: spec.overrides }), next);
    }
    // Только полноразмерный корпус имеет однозначную зависимость от габаритов изделия.
    // Отдельные детали и движения произвольной старой сборки не растягиваем по догадке.
    if (resize && !recalculated && (spec.cabinets?.length !== 1 || spec.parts?.length)) throw new RevisionMismatch();
    const cabinets = spec.cabinets?.map(c => c && typeof c === 'object' && 'size' in c && same(c.size, spec.size)
      ? { ...c, size: next.size } : c);
    const resized = { ...spec, cabinets, size: next.size };
    expected = compile(recalculated ?? (edit ? changeCabinet(resized, edit) : resized));
  } catch (error) {
    if (error instanceof RevisionMismatch) throw error;
    throw new RevisionMismatch('Нельзя однозначно пересчитать исходные детали. Уточните размеры секций и опор.');
  }
  checkScene(expected, next, finish);
}
