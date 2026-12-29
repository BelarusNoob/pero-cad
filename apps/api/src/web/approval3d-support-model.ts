import { isDeepStrictEqual } from 'node:util';
import { compile, inspect, overallSize, type ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { parseSpec, type ApprovalSpec } from '../../../../scripts/approval3d/geometry-schema.mjs';
import { checkImportLimits, checkSceneLimits } from './approval3d-ai-limits.js';
import { checkRecipe } from './approval3d-ai-preserve.js';
import type { Recipe } from './approval3d-ai-recipe.js';
import type { DeskSupport, DeskSupportReport } from './approval3d-support-input.js';
import { WebError } from './types.js';

type Model = { spec: unknown; scene: ApprovalScene; recipe?: unknown };
type Desk = NonNullable<Recipe['desk']>;
const where = { left: 'слева', right: 'справа', both: 'с обеих сторон' };
const names = { panel: 'плита', legs: 'две ножки', metal: 'металлическая рама', splayed: 'наклонные стойки' };
const unknown = 'Для проверки опирания столешницы нужен рецепт стола. Уточните расположение тумб и опор.';

function placement(desk: Desk, choice?: DeskSupport) {
  const pedestal = desk.pedestal ?? 'none';
  const side = pedestal === 'left' ? 'right' : pedestal === 'right' ? 'left' : 'both';
  if (choice) {
    if ((pedestal === 'both') !== (choice.kind === 'pedestals'))
      throw new WebError(422, 'Уточните число тумб. Опирание на две тумбы возможно только при их наличии с обеих сторон без отдельной опоры.');
    if (choice.side && choice.side !== side)
      throw new WebError(422, 'Уточните расположение тумбы и опоры. По модели столешнице нужно опирание ' + where[side] + ' с места сидящего.');
    if (choice.kind === 'wall' && (desk.perpendicular || (desk.wing && desk.wing !== 'none')))
      throw new WebError(422, 'Для крепления к стене нужна прямая столешница без поперечной тумбы. Уточните конструкцию и опоры.');
  }
  return { pedestal, side } as const;
}

// Меняем только параметр конструктора. Не достраиваем вторую тумбу и не переносим первую.
export function applyDeskSupport(input: unknown, choice: DeskSupport): Recipe {
  const recipe = input as Recipe | undefined;
  if (recipe?.kind !== 'desk' || !recipe.desk) throw new WebError(422, unknown);
  placement(recipe.desk, choice);
  const support = choice.kind === 'wall' || choice.kind === 'pedestals' ? 'none' : choice.kind;
  return { ...recipe, desk: { ...recipe.desk, support } };
}

type Cabinet = { origin: number[]; size: number[] };
const epsilon = 1e-6;

// На каждой полосе между краями секций проверяем сплошное перекрытие по Z.
// Совпадения крайних точек двух тумб недостаточно, между ними может быть просвет.
function supported({ origin: [x, y, z], size: [width, , depth] }: Cabinet, cabinets: Cabinet[]) {
  if (Math.abs(y) < epsilon) return true;
  const lower = cabinets.filter(({ origin, size }) => Math.abs(origin[1] + size[1] - y) < epsilon && origin[1] < y
    && origin[0] < x + width && origin[0] + size[0] > x && origin[2] < z + depth && origin[2] + size[2] > z)
    .sort((a, b) => a.origin[2] - b.origin[2]);
  const cuts = lower.flatMap(({ origin, size }) => [origin[0], origin[0] + size[0]])
    .filter(edge => edge > x && edge < x + width).sort((a, b) => a - b);
  let start = x;
  for (const end of [...cuts, x + width]) {
    if (end === start) continue;
    let covered = z;
    for (const { origin, size } of lower) {
      if (origin[0] > start + epsilon || origin[0] + size[0] < end - epsilon) continue;
      if (origin[2] > covered + epsilon) return false;
      covered = Math.max(covered, origin[2] + size[2]);
    }
    if (covered < z + depth - epsilon) return false;
    start = end;
  }
  return true;
}

// Все корпуса должны доходить до пола или опираться на нижний ряд.
// Только для накладной крышки допускаем боковой свес в пределах её толщины.
function cabinetOnly(spec: ApprovalSpec, scene: ApprovalScene) {
  if (!spec.cabinets?.length) return false;
  const cabinets = spec.cabinets.map(value => {
    const { origin = [0, 0, 0], size = spec.size } = value as Partial<Cabinet>;
    return { origin, size };
  });
  if (!cabinets.every(block => supported(block, cabinets))) return false;
  if (!spec.parts?.length) return true;
  // compile сначала строит корпуса, затем добавляет самостоятельные детали.
  const body = scene.parts.slice(0, -spec.parts.length);
  return scene.parts.slice(-spec.parts.length).every(part => {
    // У повёрнутой призмы середина проекции контура может отличаться от
    // центра детали. Для вложения берём всю её охватывающую коробку.
    const extent = overallSize({ ...scene, parts: [{ ...part, shape: 'box' }] });
    const [width, height, depth] = extent;
    const [, y, z] = part.center;
    const touches = (axis: 1 | 2) => body.some(face =>
      face.motion === part.motion && (face.shape ?? 'box') === 'box'
      && Math.abs(face.center[axis] + face.size[axis] / 2 - (part.center[axis] - extent[axis] / 2)) < epsilon
      && face.center.every((mid, i) => i === axis || Math.abs(mid - part.center[i]) <= face.size[i] / 2 + epsilon));
    return cabinets.some(({ origin, size }) => {
      const inside = (i: number) => part.center[i] - extent[i] / 2 >= origin[i] - epsilon
        && part.center[i] + extent[i] / 2 <= origin[i] + size[i] + epsilon;
      if (inside(0) && inside(1) && inside(2)) return true;
      if (part.rotation || (part.shape ?? 'box') !== 'box') return false;
      // Тонкая накладка касается фасада и открывается вместе с ним.
      // Предел вылета взят по штатной ручке-скобе конструктора.
      if (inside(0) && inside(1) && depth <= Math.min(width, height, 30)
        && Math.abs(origin[2] + size[2] - (z - depth / 2)) < epsilon && touches(2)) return true;
      return !part.motion && height < width && height < depth
        && Math.abs(origin[1] + size[1] - (y - height / 2)) < epsilon && touches(1)
        && [0, 2].every(i => part.center[i] - part.size[i] / 2 >= origin[i] - height
          && part.center[i] + part.size[i] / 2 <= origin[i] + size[i] + height);
    });
  });
}

export function checkDeskSupport(model: Model, choice?: DeskSupport, engineering = false): DeskSupportReport | undefined {
  const { scene, recipe } = model;
  const input = recipe as Recipe | undefined;
  if (input?.kind !== 'desk' && !engineering && !choice) return;
  if (input?.kind !== 'desk' && choice) throw new WebError(422, unknown);
  try {
    checkImportLimits(model.spec);
    checkSceneLimits(scene);
    const spec = parseSpec(model.spec);
    if (!isDeepStrictEqual(compile(spec), scene)) throw new Error();
    if (recipe != null) checkRecipe({ spec, scene }, recipe);
    if (input?.kind !== 'desk') {
      if (input?.kind === 'case' || input?.kind === 'round' || cabinetOnly(spec, scene)) return;
      throw new WebError(422, unknown);
    }
    if (!input.desk || !inspect(scene).ok) throw new Error();
  } catch (error) {
    if (error instanceof WebError && error.message === unknown) throw error;
    throw new WebError(422, 'Опирание столешницы не удалось проверить. Сверьте детали, замеры и рецепт с исходной моделью.');
  }
  const { pedestal, side } = placement(input.desk, choice);
  const support = input.desk.support ?? 'none';
  const kind = pedestal === 'both' ? 'pedestals' : support !== 'none' ? support : undefined;
  if (choice && kind !== (choice.kind === 'wall' ? undefined : choice.kind))
    throw new WebError(422, 'Опора столешницы ' + where[side] + ' в модели не совпадает с заданием. Проверьте тип опоры.');
  if (choice) return { status: 'confirmed', kind: choice.kind, side, pedestal };
  if (!kind) return {
    status: 'unresolved', side, pedestal,
    question: 'На что опирается столешница ' + where[side] + ', если смотреть с места сидящего?',
  };
  const label = kind === 'pedestals' ? undefined : kind === 'legs' && side === 'both' ? 'по две ножки' : names[kind];
  return {
    status: 'proposed', side, pedestal, kind,
    question: kind === 'pedestals' ? 'Столешница опирается на обе тумбы?'
      : 'Подходит ли опора ' + where[side] + ' с места сидящего (' + label + ')?',
  };
}

export function deskSupportReport(model: Model, choice?: DeskSupport) {
  try {
    return checkDeskSupport(model, choice);
  } catch {
    // Старую редакцию можно открыть и при повреждённой привязке к рецепту.
    return undefined;
  }
}

const supportText = /(?<!\p{L})(?:опор|опира|ножк|ножек|стойк|стоек|подвес|консол|настенн|рам(?:[ауыое]|ой)(?!\p{L}))/iu;
const mounting = /креп|монтаж|монтир|анкер|кронштейн|фиксир|фиксаци|держит|удержива|прикруч|прикрут|привинч|подвеш/iu;
const claim = /(?<!\p{L})стен(?:[аеуы]|ой|ам|ах|ами)(?!\p{L})|столешниц|рабоч\p{L}*\s+поверхност|подтвер[дж]|утвер[дж]|согласова|одобр|выбра|сотрудник/iu;
const limitation = /(?:нагрузк|прочност).*(?:не рассчита|не провер|не оцени)|(?:не рассчита|не провер|не оцени).*(?:нагрузк|прочност)|требует(?:ся)? (?:отдельн\p{L}* )?проверк/iu;
function supportNote(text: string) {
  return supportText.test(text) || (mounting.test(text) && claim.test(text));
}
const unrelated = /ручк|ручек|ящик|фасад|полк|полок|наполнен|петл|направляющ|габарит|ширин|глубин|размер|высот/iu;

export function otherNotes(lines: string[]) {
  return lines.flatMap(line => line.split(/(?<=[.!?])\s+/u)).flatMap(text => {
    if (!supportNote(text) || /^Для \p{L}+ не применены отдельные замеры \(/iu.test(text)
      || (limitation.test(text) && !/подтвер[дж]|утвер[дж]|согласова|одобр/iu.test(text))) return [text];
    if (!unrelated.test(text)) return [];
    // Убираем только часть составного вопроса об опоре.
    const rest = text.split(/,\s+|\s+и\s+/iu).filter(clause => !supportNote(clause));
    if (!rest.length) return [];
    const kept = rest.join(' и ');
    return [kept + (text.endsWith('?') && !kept.endsWith('?') ? '?' : '')];
  });
}

export function supportAnswer(answer: string, report?: DeskSupportReport) {
  if (!report) return answer;
  const blocks = answer.split('\n\n').map(section => {
    const [header, ...lines] = section.split('\n');
    if (header !== 'Допущения' && header !== 'Что уточнить')
      return section.replace(/\n?Опирание (?:слева|справа|с обеих сторон) не подтверждено\./gu, '');
    const kept = otherNotes(lines);
    return kept.length ? [header, ...kept].join('\n') : '';
  }).filter(Boolean);
  if (report.status === 'unresolved') {
    const note = 'Опирание ' + where[report.side] + ' не подтверждено.';
    blocks[0] = blocks[0] ? blocks[0] + '\n' + note : note;
  }
  if (report.question) {
    if (blocks.at(-1)?.startsWith('Что уточнить\n')) blocks[blocks.length - 1] += '\n' + report.question;
    else blocks.push('Что уточнить\n' + report.question);
  }
  return blocks.join('\n\n');
}
