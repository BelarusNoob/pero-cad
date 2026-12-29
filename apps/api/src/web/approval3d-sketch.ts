import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { attachApprovalMotions } from '../../../../packages/web-model/src/approval-b3d-motion.js';
import { frontPlane } from './approval3d-ai-depth.js';
import { sketchGeometry } from './approval3d-sketch-geometry.js';
import { verifyStaticSketch } from './approval3d-sketch-verify.js';
import { checkApproval } from './approval3d-ai.js';
import { checkDrawerBoxes } from './approval3d-drawer-box.js';
import { assembleCarcass, recipeThickness } from './approval3d-carcass.js';
import { maxSpecBytes } from './approval3d-ai-limits.js';
import { assertRequirements, parseRequirements } from './approval3d-requirements.js';
import { hasSectionAxes, sectionReport } from './approval3d-section.js';
import { checkDeskSupport, deskSupportReport } from './approval3d-support-model.js';
import { B3dOutputError } from './export.js';
import { WebError, type WebRuntime } from './types.js';

type SavedRevision = { spec: unknown; scene: unknown; requirements?: unknown; recipe?: unknown };

// Сравниваем JSON как в сохранённой редакции, независимо от порядка ключей и знака нуля.
function document(value: unknown, limit: number, title: string) {
  const invalid = () => new WebError(422, 'Проверьте структуру ' + title + '.');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  let budget = limit;
  function check(item: unknown, depth: number) {
    if (depth > 24 || --budget < 0) throw invalid();
    if (typeof item === 'number' && !Number.isFinite(item)) throw invalid();
    if (typeof item === 'string') budget -= item.length;
    if (item && typeof item === 'object') {
      if (Array.isArray(item)) {
        if (item.length > budget) throw invalid();
        for (const child of item) check(child, depth + 1);
      } else {
        const prototype = Object.getPrototypeOf(item);
        if (prototype !== Object.prototype && prototype !== null) throw invalid();
        for (const [key, child] of Object.entries(item)) {
          budget -= key.length;
          check(child, depth + 1);
        }
      }
    } else if (item !== null && !['number', 'string', 'boolean'].includes(typeof item)) throw invalid();
  }
  check(value, 0);
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > limit) throw new WebError(413, 'Превышен допустимый размер ' + title + '.');
  return JSON.parse(json) as Record<string, unknown>;
}

function checkedRevision(input: SavedRevision) {
  const spec = document(input.spec, maxSpecBytes, 'спецификации');
  const scene = document(input.scene, 1024 * 1024, 'сцены');
  const requirements = parseRequirements(input.requirements === undefined ? undefined :
    document(input.requirements, 16 * 1024, 'задания'));
  let model: ReturnType<typeof checkApproval>;
  let warnings: readonly string[] = [];
  try {
    // checkApproval заново компилирует модель и проверяет её, в том числе весь ход открывания.
    model = checkApproval(spec, found => { warnings = found; });
    if (Object.keys(spec).some(key => !Object.hasOwn(model.spec, key))) throw new Error();
  } catch {
    throw new WebError(422, 'Проверьте спецификацию, размеры, контуры и открывание деталей 3D-модели.');
  }
  if (!isDeepStrictEqual(scene, JSON.parse(JSON.stringify(model.scene))))
    throw new WebError(422, 'Сохранённая сцена расходится со спецификацией. Выберите файлы одной редакции.');
  // В inspect нет кодов предупреждений. Пропускаем только известное
  // предупреждение о неполном заполнении предположительного габарита.
  if (warnings.some(text => !/^Проверьте габарит по оси [XYZ] от 0 до /u.test(text)))
    throw new WebError(422, 'Возможно пересечение деталей в закрытом виде или при открывании. Проверьте и уточните геометрию модели.');
  if (model.spec.confirmedFrontDepth !== undefined && Math.abs(frontPlane(model.scene) - model.spec.confirmedFrontDepth) > .001)
    throw new WebError(422, 'Глубина до фасада расходится с подтверждённым замером.');
  assertRequirements(model.scene, requirements);
  // Без явного замера оставляем прежнее назначение плоскостей и порядок UID.
  const requested = requirements?.carcassThicknessMm ?? recipeThickness(input.recipe);
  const checkAxes = hasSectionAxes(input.recipe, requirements);
  const recipe = (requested !== undefined || checkAxes) && input.recipe !== undefined
    ? document(input.recipe, maxSpecBytes, 'рецепта') : undefined;
  const carcass = requested !== undefined || checkAxes ? assembleCarcass({ ...model, recipe }, requested) : undefined;
  if (checkAxes) sectionReport(recipe, model.scene, requirements, carcass);
  const sections = checkAxes ? { recipe, confirmed: requirements?.sectionAxes } : undefined;
  const saved = { ...model, recipe: input.recipe };
  checkDrawerBoxes(saved, requirements, true);
  const deskSupport = requirements?.deskSupport ? checkDeskSupport(saved, requirements.deskSupport) : deskSupportReport(saved);
  return { source: model.scene, requirements, spec: model.spec, incompleteSize: warnings.length > 0, carcass, deskSupport,
    sections, hasThickness: requested !== undefined };
}

function limitations(details: ReturnType<typeof sketchGeometry>['details'], incompleteSize: boolean, motions: number) {
  const warnings = [
    'Эскиз для согласования. Крепёж, соединения и присадку нужно спроектировать и проверить до изготовления.',
    ...(motions ? ['Движения групп сохранены в свойствах и в анимации БАЗИСа. Механизмы и их крепление требуют отдельной проверки.'] : []),
    'Отображение цвета и фактуры зависит от базы материалов БАЗИСа.',
    'Явные скругления заданы только в плоскости контура. По толщине детали углы прямые.',
  ];
  if (incompleteSize) warnings.push('Детали занимают часть заявленного габарита. Проверьте размеры и полноту модели.');
  if (details.visualOnlyRadii) warnings.push('Автоматическое сглаживание осталось в просмотрщике у ' +
    details.visualOnlyRadii + ' деталей.');
  if (details.extrudedBoxes) warnings.push('Детали с волокнами вдоль кратчайшей стороны сохранены как тела выдавливания. Количество — ' +
    details.extrudedBoxes + '.');
  if (details.turnedProfiles) warnings.push('Криволинейные профили тел вращения переданы хордами с отклонением до 0,001 мм.');
  return warnings;
}

const tooLarge = () => new WebError(413, 'Размер эскиза B3D превышает 32 МиБ.');
const invalidFile = () => new WebError(422, 'Эскиз B3D не прошёл обратную проверку состава, геометрии, материалов, групп открывания и ракурса.');

export async function exportApprovalSketch(input: SavedRevision, exportB3d: WebRuntime['exportB3d']) {
  return (await prepareApprovalSketch(input, exportB3d)).sketch;
}

// Исходные байты нужны только серверу для повторной проверки и установки крепежа.
export async function prepareApprovalSketch(input: SavedRevision, exportB3d: WebRuntime['exportB3d']) {
  const { source, requirements, spec, incompleteSize, carcass, deskSupport, sections, hasThickness } = checkedRevision(input);
  const { scene, details } = sketchGeometry(source, carcass?.members);
  let result: Buffer;
  try {
    // Переданная в runtime модель может измениться. Сверяем с её независимым оригиналом.
    result = await exportB3d(structuredClone(scene));
  } catch (error) {
    if (error instanceof B3dOutputError) throw error.tooLarge ? tooLarge() : invalidFile();
    throw new WebError(503, 'Экспортёр B3D временно недоступен. Повторите скачивание позже.');
  }
  if (!Buffer.isBuffer(result) || result.length < 5) throw invalidFile();
  if (result.length > 32 * 1024 * 1024) throw tooLarge();
  const staticBytes = Buffer.from(result);
  let measured;
  try {
    measured = verifyStaticSketch(staticBytes, scene, source, carcass, sections);
  } catch (error) {
    if (error instanceof WebError) throw error;
    throw invalidFile();
  }
  const { dimensions, bodyDepth, min, max } = measured;
  const matches = (i: number, target: number) => Math.abs(min[i]) <= .001 &&
    Math.abs(max[i] - target) <= .001 && Math.abs(max[i] - min[i] - target) <= .001;
  if (spec.confirmedBodyDepth !== undefined && Math.abs(spec.confirmedBodyDepth - bodyDepth) > 0.001 ||
      spec.confirmedOverallDepth !== undefined && !matches(2, spec.confirmedOverallDepth) ||
      spec.confirmedFrontDepth !== undefined && (Math.abs(min[2]) > .001 || spec.confirmedFrontDepth > dimensions.depth + .001))
    throw new WebError(422, 'Глубина эскиза B3D расходится с подтверждённым замером.');
  (['width', 'height', 'depth'] as const).forEach((key, i) => {
    const target = requirements?.[key];
    if (target !== undefined && !matches(i, target))
      throw new WebError(422, 'Габариты закрытого эскиза B3D с ручками расходятся с заданием.');
  });
  let bytes: Buffer = staticBytes;
  const motions = source.motions.length;
  if (motions) {
    try {
      // Кодек перечитывает все движения и сверяет восстановленное дерево с исходным.
      bytes = attachApprovalMotions(Buffer.from(staticBytes), source, 'sketch');
    } catch {
      throw new WebError(422, 'Не удалось подтвердить анимацию эскиза B3D. Проверьте подвижные группы и их ход.');
    }
    if (bytes.length > 32 * 1024 * 1024) throw tooLarge();
  }
  const warnings = limitations(details, incompleteSize, motions);
  if (deskSupport && deskSupport.status !== 'confirmed')
    warnings.push('Опирание столешницы не подтверждено. Уточните конструкцию до проверки крепежа.');
  if (deskSupport?.kind === 'wall')
    warnings.push('Крепление столешницы к стене требует отдельной проверки.');
  const report = {
    version: 1 as const, kind: 'approval-sketch' as const, releaseAllowed: false as const,
    physicalDrillingVerified: false as const, connectionsVerified: false as const,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    parts: source.parts.length, motions, dimensions, details, warnings,
    ...(deskSupport && { deskSupport }),
    ...(measured.controlDimensions && { controlDimensions: measured.controlDimensions }),
    ...(measured.sectionAxes && { sectionAxes: measured.sectionAxes }),
    ...(hasThickness && measured.carcass && { carcass: measured.carcass }),
  };
  return { sketch: { bytes, report, incompleteSize }, staticBytes, source };
}
