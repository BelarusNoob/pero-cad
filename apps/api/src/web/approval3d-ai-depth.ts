import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { statedCaseworkDepthDatum } from '../../../../packages/web-model/src/dimensions.js';
import { userEnvelope } from '../../../../packages/web-model/src/product-parameters.js';
import { WebError } from './types.js';

type Depths = { frontDepth?: number; overallDepth?: number; bodyDepth?: number };
const front = /до\s+(?:(?:(?:наружн\p{L}*|лицев\p{L}*)\s+)?плоскости\s+)?(?:закрыт\p{L}*\s+)?фасад(?:ов|а)(?!\p{L})/iu;
const conflict = () => new WebError(422, 'Уточните глубину до фасадов, без ручек и по крайним точкам с ручками. Замеры расходятся.');

// В описании стола тумба является отдельным узлом. Её замеры не задают габарит стола.
export function measurementText(text: string, previousName = '') {
  if (!/(?<!\p{L})стол(?:а|у|ом|е|ы)?(?!\p{L})/iu.test(text + ' ' + previousName)) return text;
  // userEnvelope распознаёт одну тройку на строку. Числа, единицы и порядок осей оставляем общему парсеру.
  return text.replace(/(?<!\p{L})стол(?=\s*[:—-]?\s*[швгwhd]?\s*\d+(?:[.,]\d+)?\s*[xх×])/giu, 'Габарит стола')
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
    let normalized = phrase.trim().replace(front, 'без учёта ручек')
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
