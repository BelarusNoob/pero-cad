import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { statedCaseworkDepthDatum } from '../../../../packages/web-model/src/dimensions.js';
import { userEnvelope } from '../../../../packages/web-model/src/product-parameters.js';
import { WebError } from './types.js';

type Depths = { frontDepth?: number; overallDepth?: number; bodyDepth?: number };
const front = /до\s+(?:(?:(?:наружн\p{L}*|лицев\p{L}*)\s+)?плоскости\s+)?(?:закрыт\p{L}*\s+)?фасад(?:ов|а)(?!\p{L})/iu;
const conflict = () => new WebError(422, 'Уточните глубину до фасадов, без ручек и по крайним точкам с ручками. Замеры расходятся.');

// В перечислении замеров слово «глубина» часто указано лишь перед первым числом.
export function compactDepths(text: string, fallback?: number) {
  const values: Depths = {};
  const phrases = text.split(/[;!?\n]|[.,](?!\d)|\s+(?:и|а)\s+(?=(?:до|с|без|глубин|полн|общ))/iu);
  for (const phrase of phrases) {
    const toFront = front.test(phrase);
    let normalized = phrase.trim().replace(front, 'без учёта ручек')
      .replace(/без\s+(?:выступающ\p{L}*\s+)?ручек/giu, 'без учёта ручек');
    if ((toFront || /глубин/iu.test(text)) && /^(?:с|без|включая)\s+/iu.test(normalized))
      normalized = 'Глубина ' + normalized;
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
