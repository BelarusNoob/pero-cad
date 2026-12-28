import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { statedCaseworkDepthDatum } from '../../../../packages/web-model/src/dimensions.js';
import { userEnvelope } from '../../../../packages/web-model/src/product-parameters.js';
import { WebError } from './types.js';

type Depths = { frontDepth?: number; overallDepth?: number; bodyDepth?: number };
export const formatMm = (value: number) => String(Math.round(value * 100) / 100).replace('.', ',') + ' мм';

export class DepthMismatch extends Error {}

// Данные служебных замеров не входят в parseSpec. Сверяем каждую точку
// с геометрией до переноса отметок в модель или подтверждения её корпуса.
export function checkedDepths(input: Record<string, unknown>, scene: ApprovalScene, body: number, overall: number) {
  const { confirmedBodyDepth, confirmedFrontDepth, confirmedOverallDepth } = input;
  const result: { confirmedBodyDepth?: number; confirmedFrontDepth?: number; confirmedOverallDepth?: number } = {};
  if (confirmedBodyDepth !== undefined) {
    if (typeof confirmedBodyDepth !== 'number' || Math.abs(confirmedBodyDepth - body) > 0.01
        || scene.dimensionSources.depth !== 'confirmed' || Math.abs(scene.size[2] - body) > 0.01)
      throw new DepthMismatch('Глубина без ручек расходится с замером. Уточните размер с учётом свеса.');
    result.confirmedBodyDepth = confirmedBodyDepth;
  }
  if (confirmedFrontDepth !== undefined) {
    if (typeof confirmedFrontDepth !== 'number' || Math.abs(confirmedFrontDepth - frontPlane(scene)) > 0.01)
      throw new DepthMismatch('Глубина до фасада расходится с замером. Уточните плоскость измерения.');
    result.confirmedFrontDepth = confirmedFrontDepth;
  }
  if (confirmedOverallDepth !== undefined) {
    if (typeof confirmedOverallDepth !== 'number' || Math.abs(confirmedOverallDepth - overall) > 0.01
        || Math.abs(scene.size[2] - body) > 0.01)
      throw new DepthMismatch('Габарит по ручкам расходится с замером. По модели до фасадов ' + formatMm(body) + ', с ручками ' + formatMm(overall) + '.');
    result.confirmedOverallDepth = confirmedOverallDepth;
  }
  return result;
}

const front = /до\s+(?:(?:(?:наружн\p{L}*|лицев\p{L}*)\s+)?плоскости\s+)?(?:закрыт\p{L}*\s+)?фасад(?:ов|а)(?!\p{L})/iu;
const protrusions = /(?:по\s+(?:выступающим\s+)?ручкам|со?\s+(?:всеми\s+)?выступами|с\s+уч[её]том\s+(?:всех\s+)?выступов)(?!\p{L})/iu;

export function explicitOverallDepth(text: string) {
  return /(?:полн|общ|габаритн)(?:ая|ую|ой)\s+глубин[ауыойе]*/iu.test(text)
    || (/глубин/iu.test(text) && protrusions.test(text));
}
const conflict = () => new WebError(422, 'Уточните глубину до фасадов, без ручек и по крайним точкам с ручками. Замеры расходятся.');

const axis = String.raw`(?:ширин|высот|глубин|размер|габарит)\p{L}*`;
const parts: Record<string, string> = {
  столешниц: 'столешницы', царг: 'царги', тумб: 'тумбы', опор: 'опоры', полк: 'полки', ножк: 'ножки',
};
const part = String.raw`(${Object.keys(parts).join('|')})\p{L}*`;
const number = String.raw`(?:[швгwhd]\s*)?\d+(?:[.,]\d+)?`;
const order = String.raw`(?:\s*\(\s*[швгwhd](?:\s*[xх×]\s*[швгwhd]){2}\s*\))?`;
const datum = String.raw`(?:\s+(?:${front.source}|с ручками|без ручек))?`;
const measure = String.raw`${datum}(?:\s*[:=—-]|\s+до)?\s*${number}(?:\s*[xх×]\s*${number}){0,2}`
  + String.raw`(?:\s*(?:мм|см|м)(?!\p{L}))?${order}(?:\s+(?:в|по)\s+${axis})?`;
// В «тумба шириной 380 мм, глубиной 530 мм и высотой 600 мм» все три оси принадлежат тумбе.
// Явное указание владельца следующего замера или слова «общая», «полная» завершают список.
const partDimensions = new RegExp(
  String.raw`(?<!\p{L})(?:(${axis})\s+(?:(?:левой|правой|прямой|поперечной|перпендикулярной)\s+)?)?${part}(?:\s+(?:слева|справа))?`
  + String.raw`((?:(?:\s*[:,—-])?\s*${axis})?${measure}(?:\s*(?:,|и)\s*${axis}${measure})*)`, 'giu');

// В «ширина стола вместе с тумбой» число относится ко всему изделию.
// Уточняем владельца замера до поиска размеров деталей в обоих проходах.
function withOverallDimensions(text: string) {
  return text.replace(/(?<!\p{L})((?:ширин|высот|глубин|размер|габарит)\p{L}*)(?:\s+(?:всего\s+)?(?:стола|изделия))?(?:\s*,\s*|\s+)(?:(?:вместе\s+)?с\s+тумбой|включая\s+тумбу)(?:\s*,)?(?=\s*(?:[:=—-]\s*)?\d)/giu,
    '$1 изделия ');
}

// Высота тумбы задаётся отдельно под прямой столешницей. Её глубина независима только у поперечной конструкции.
export function applyDeskMeasurements(value: unknown, instruction: string) {
  if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'desk'
      || !('desk' in value) || !value.desk || typeof value.desk !== 'object') return value;
  const desk = value.desk;
  const warnings: string[] = [];
  const perpendicular = 'perpendicular' in desk && desk.perpendicular === true;
  const straight = !('wing' in desk) || desk.wing === 'none';
  const measured: Partial<Record<'pedestalWidth' | 'pedestalHeight' | 'topDepth', number>> = {};
  for (const [, prefix, owner, measurements] of withOverallDimensions(instruction).matchAll(partDimensions)) {
    const name = parts[owner.toLowerCase()];
    const text = (prefix ?? '') + ' ' + measurements.replace(front, '').replace(/без ручек/giu, '');
    const missing = [];
    if (perpendicular && front.test(measurements)) throw new Error('desk_measurement_conflict');
    for (const item of text.split(/(?:,|и)\s*(?=ширин|глубин|высот)/iu)) {
      const sizes = userEnvelope('Габарит изделия ' + item);
      if (name === 'тумбы' && Object.keys(sizes).length && (!('pedestal' in desk) || desk.pedestal === 'none'))
        throw new Error('product_mismatch');
      function apply(axis: 'width' | 'height' | 'depth', key: keyof typeof measured) {
        const mm = sizes[axis];
        if (mm === undefined) return;
        if (measured[key] !== undefined && measured[key] !== mm) throw new Error('desk_measurement_conflict');
        measured[key] = mm;
        delete sizes[axis];
      }
      if (name === 'тумбы') {
        apply('width', 'pedestalWidth');
        if (straight) apply('height', 'pedestalHeight');
      }
      if (perpendicular && name === 'столешницы') apply('depth', 'topDepth');
      if (sizes.width) missing.push('ширина ' + sizes.width + ' мм');
      if (sizes.depth) missing.push('глубина ' + sizes.depth + ' мм');
      if (sizes.height) missing.push('высота ' + sizes.height + ' мм');
    }
    if (missing.length) warnings.push('Для ' + name + ' не применены отдельные замеры (' + missing.join(', ') + ').');
  }
  const result = Object.keys(measured).length ? { ...value, desk: { ...desk, ...measured } } : value;
  const assumptions = 'assumptions' in value ? value.assumptions : [];
  if (!warnings.length || !Array.isArray(assumptions)) return result;
  return { ...result, assumptions: [...warnings, ...assumptions] };
}

export function measurementText(text: string, previousName = '') {
  text = withOverallDimensions(text);
  if (!/(?<!\p{L})стол(?:а|у|ом|е|ы)?(?!\p{L})/iu.test(text + ' ' + previousName)) return text;
  // userEnvelope распознаёт одну тройку на строку. Числа, единицы и порядок осей оставляем общему парсеру.
  return text.replace(partDimensions, '\n')
    .replace(/(?<!\p{L})стол(?=\s*[:—-]?\s*[швгwhd]?\s*\d+(?:[.,]\d+)?\s*[xх×])/giu, 'Габарит стола')
    .replace(/(?<!\p{L})(?:столешниц|царг|тумб|опор|полк|ножк)\p{L}*(?=\s*[:—-]?\s*[швгwhd]?\s*\d+(?:[.,]\d+)?\s*[xх×])/giu, 'деталь')
    .replace(/[.;,](?!\d)\s*(?=[^.;,\n]*\d\s*[xх×]\s*[швгwhd]?\s*\d)/giu, '\n')
    .replace(/((?:ширин|высот|глубин|размер|габарит)\p{L}*\s+)(?:левой\s+|правой\s+)?тумбы(?!\p{L})/giu, '$1детали')
    .replace(/((?:ширин|высот|глубин|размер|габарит)\p{L}*\s+)(?:письменного\s+|рабочего\s+|обеденного\s+)?стола(?!\p{L})/giu, '$1изделия');
}

// В перечислении замеров слово «глубина» часто указано лишь перед первым числом.
export function compactDepths(text: string, fallback?: number) {
  const values: Depths = {};
  const phrases = text.split(/[;!?\n]|[.,](?!\d)|\s+(?:и|а)\s+(?=(?:до|с|без|глубин|полн|общ|\d))/iu);
  for (const phrase of phrases) {
    const toFront = front.test(phrase);
    let normalized = phrase.trim().replace(front, 'без учёта ручек').replace(protrusions, 'с ручками')
      .replace(/без\s+(?:выступающ\p{L}*\s+)?ручек/giu, 'без учёта ручек');
    if (toFront || /глубин/iu.test(text)) {
      normalized = normalized.replace(/^(?:полная|общая)\s*(?=[:=—-]?\s*\d)/iu, 'Глубина ');
      if (/^(?:с|без|включая)\s+|^\d+(?:[.,]\d+)?\s*(?:мм|см|м)?\s+(?:с|без|включая)\s+/iu.test(normalized))
        normalized = 'Глубина ' + normalized;
    }
    const depth = userEnvelope(normalized).depth;
    if (depth === undefined) continue;
    const key = toFront ? 'frontDepth' : statedCaseworkDepthDatum(normalized) === 'closed-panels' ? 'bodyDepth' : 'overallDepth';
    if (values[key] !== undefined && values[key] !== depth) throw conflict();
    values[key] = depth;
  }
  if (!Object.keys(values).length && fallback !== undefined) values.overallDepth = fallback;
  const { frontDepth, bodyDepth, overallDepth } = values;
  if ((frontDepth ?? 0) > (bodyDepth ?? overallDepth ?? Infinity) || (bodyDepth ?? 0) > (overallDepth ?? Infinity))
    throw conflict();
  return values;
}

// Считаем наружную плоскость по закрытым фасадам и их рельефу. Крышка и боковые рамки сюда не входят.
export function frontPlane(scene: ApprovalScene) {
  const fronts = new Set(scene.parts.filter(p => p.id.endsWith('.face') && !p.role)
    .map(p => p.id.slice(0, -'.face'.length)));
  let plane = -Infinity;
  for (const part of scene.parts) {
    const owner = part.id.match(/^(.+)\.(?:face|diamond|frame\..+)$/u)?.[1];
    if (!owner || !fronts.has(owner) || part.role) continue;
    const { rotation } = part as typeof part & { rotation?: number[] };
    if (rotation?.[0] || rotation?.[1]) throw new Error('Уточните глубину до наклонного фасада.');
    plane = Math.max(plane, part.center[2] + part.size[2] / 2);
  }
  return plane;
}
