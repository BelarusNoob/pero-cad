import { namedReferenceDimensions } from './reference-measurements.js';

type Axis = 'width' | 'height' | 'depth';
export type Envelope = Partial<Record<Axis, number>>;
export type CaseworkDepthDatum = 'closed-panels' | 'including-hardware';
const keys: Record<string, Axis> = {
  ш: 'width',
  w: 'width',
  в: 'height',
  h: 'height',
  г: 'depth',
  d: 'depth',
};
const number = '(\\d+(?:[.,]\\d+)?)';
const closedFronts = String.raw`(?:вместе\s+)?с\s+(?:(?:закрыт|установлен|навешенн)\p{L}*\s+)?(?:фасадом|фасадами)(?!\p{L})|(?:включая|с\s+уч[её]том)\s+фасад\p{L}*`;
const fittings = String.raw`(?:(?:вылет|выступающ|наружн|накладн|крайн)\p{L}*\s+){0,2}(?:руч(?:ек|к\p{L}*)|фурнитур\p{L}*)(?!\p{L})`;
const includingFittings = String.raw`(?:включая|вместе\s+с|с\s+уч[её]том|по(?=\s+(?:крайн\p{L}*\s+)?выступающ))\s+${fittings}`;
const excludingFittings = String.raw`(?:без\s+уч[её]та|не\s+(?:считая|включая)|исключая)\s+${fittings}`;
const withFittings = String.raw`с\s+${fittings}`;
const depthQualifier = String.raw`(?:${excludingFittings}|${includingFittings}|${withFittings}|${closedFronts})`;
const cabinetDepth = /(?<!\p{L})(?:глубин|габарит|размер)\p{L}*\s+(?:(?:самого|закрытого)\s+)?(?:корпуса|каркаса)(?!\p{L})/iu;
// Сдвигаем запятую в десятичной записи до преобразования в число.
// Иначе 1,001 м при умножении на 1000 не совпадает с замером 1001 мм.
const mm = (raw: string, unit?: string) =>
  Number(raw.replace(',', '.') + (unit === 'см' ? 'e1' : unit === 'м' ? 'e3' : ''));
/** Read positively specified dimensions from the current request. Values on a photograph remain estimates. */
export function explicitEnvelope(text: string): Envelope {
  const source = text.toLowerCase(),
    result: Envelope = {};
  const triple = new RegExp(
    '(?<![\\p{L}\\d])([швгwhd]?)\\s*' +
      number +
      '\\s*[xх×]\\s*([швгwhd]?)\\s*' +
      number +
      '\\s*[xх×]\\s*([швгwhd]?)\\s*' +
      number +
      '(?:\\s*(мм|см|м)(?![\\p{L}]))?',
    'gu',
  );
  const triples = [...source.matchAll(triple)];
  if (triples.length === 1) {
    const m = triples[0];
    const suffix = source.slice(
      m.index! + m[0].length,
      m.index! + m[0].length + 40,
    );
    const declared = suffix.match(
      /^\s*\(\s*([швгwhd])\s*[xх×]\s*([швгwhd])\s*[xх×]\s*([швгwhd])\s*\)/,
    );
    const preceding = source.slice(Math.max(0, m.index! - 60), m.index);
    const labeled = Boolean(declared || m[1] || m[3] || m[5]);
    const envelope =
      labeled ||
      /габарит|корпус|размер|шкаф|консол|тумб|комод|стеллаж/u.test(preceding);
    // An assembly may explicitly include the fascia in its outside dimensions.
    const scope = (preceding.split(/[,.:;\n]/).at(-1) ?? '').replace(new RegExp(closedFronts,'gu'),' ');
    const detail = [...scope.matchAll(/фрез|ящик|фасад|про[её]м|ниша|плит[аы]|панел|детал/gu)].at(-1)?.index ?? -1;
    const whole = [...scope.matchAll(/габарит|корпус|размер|шкаф|консол|тумб|комод|стеллаж/gu)].at(-1)?.index ?? -1;
    const part = detail > whole;
    if (envelope && !part) {
      const order = [
        m[1] || declared?.[1] || 'ш',
        m[3] || declared?.[2] || 'в',
        m[5] || declared?.[3] || 'г',
      ];
      if (new Set(order.map((k) => keys[k])).size === 3)
        order.forEach((k, i) => {
          result[keys[k]] = mm(m[2 + i * 2], m[7]);
        });
    }
  }
  for (const [word, axis] of [
    ['ширин', 'width'],
    ['высот', 'height'],
    ['глубин', 'depth'],
  ] as const) {
    const owner = axis === 'depth' ? '(?:(?:самого|закрытого)\\s+)?(?:корпуса|каркаса|изделия|консоли|шкафа|тумбы|комода)' :
      '(?:корпуса|изделия|консоли|шкафа|тумбы)';
    const qualifier = axis === 'depth' ? String.raw`(?:(?:\s+|\s*,\s*)\(?\s*${depthQualifier}\s*\)?\s*,?)?` : `(?:\\s+(?:${closedFronts}))?`;
    const re = new RegExp(
      '(?<![\\p{L}])' +
        word +
        '[ауыеой]*(?:\\s+(?:(?:этого|того|данного|текущего|выбранного)(?:\\s+же)?\\s+)?'+owner+')?'+qualifier+'\\s*(?:=|:|—|до|равна|равной|в)?\\s*' +
        number +
        '(?:\\s*(мм|см|м)(?![\\p{L}]))?',
      'gu',
    );
    const found = [...source.matchAll(re)].filter(match=>axis!=='height'||
      !/(?<!\p{L})на\s*$/u.test(source.slice(Math.max(0,match.index!-12),match.index)));
    if (found.length !== 1) continue;
    const m = found[0],
      before =
        source
          .slice(Math.max(0, m.index! - 30), m.index)
          .split(/[,.;\n]/)
          .at(-1) ?? '';
    if (
      /фрез|фасад|ручк|паз|канав|про[её]м|полос|сечени|монтаж|подвес|отверст|ящик/u.test(
        before,
      )
    )
      continue;
    const named = /корпуса|изделия|консоли|шкафа|тумбы/u.test(m[0]);
    if (
      !named &&
      axis === 'depth' &&
      /пояс|фрез|паз|выборк|канав|отверст|проход/u.test(
        source.slice(Math.max(0, m.index! - 80), m.index),
      )
    )
      continue;
    if (named || result[axis] === undefined) result[axis] = mm(m[1], m[2]);
  }
  // A dimension often follows the object directly, e.g. «шкаф 2400 в высоту».
  // Keep «чайник на тумбе 30 см в высоту» attached to the explicitly named prop.
  const names = ['шкаф', 'тумба', 'корпус', 'стеллаж', 'пенал', 'консоль', 'перегородка', 'изделие', 'комод'];
  for (const clause of source.split(/[\n;!?]|\.(?!\d)|,(?!\d)/u)) {
    if (!/\d[\d\s.,]*(?:мм|см|м|mm|cm)?\s+(?:в|по)\s+(?:высот|ширин|глубин)/u.test(clause)) continue;
    for (const name of names) Object.assign(result, namedReferenceDimensions(clause, name));
  }
  return Object.fromEntries(
    Object.entries(result).filter(
      ([, v]) => Number.isFinite(v) && v > 0 && v <= 12000,
    ),
  );
}

/** A fitting datum must describe an authored product depth, not another axis or a detail. */
export function statedCaseworkDepthDatum(text: string): CaseworkDepthDatum | undefined {
  const clauses = text.normalize('NFKC').split(/[;!?\n]|\.(?!\d)|(?:,\s*|\s+(?:а|и|но)\s+)(?=(?:(?:полная|общая|наружная)\s+)?(?:ширин|высот|глубин|габарит|размер)\p{L}*)/iu);
  const exclusion = new RegExp(excludingFittings, 'giu'), inclusion = new RegExp(includingFittings, 'iu');
  const adjacent = new RegExp(String.raw`(?:глубин\p{L}*(?:\s+(?:корпуса|каркаса|шкафа|изделия))?\s+|\d\s*(?:мм|см|м)?\s*[,—:]?\s*)\(?${withFittings}`, 'iu');
  for (const clause of clauses.reverse()) {
    if (explicitEnvelope(clause).depth === undefined) continue;
    const withoutExclusion = clause.replace(exclusion, ' ');
    const excluded = withoutExclusion !== clause, included = inclusion.test(withoutExclusion) || adjacent.test(withoutExclusion);
    if (included && excluded) return;
    if (included) return 'including-hardware';
    if (excluded || cabinetDepth.test(clause) || new RegExp(closedFronts, 'iu').test(clause)) return 'closed-panels';
  }
}

/** Older review snapshots used closed-panels as a default for any explicit numeric depth. */
export function resolveCaseworkDepthDatum(brief: string, requestText?: string, stored?: CaseworkDepthDatum) {
  const requested = requestText ? statedCaseworkDepthDatum(requestText) : undefined;
  return requested ?? (stored === 'including-hardware' ? stored : statedCaseworkDepthDatum(brief) ?? stored);
}

export function withoutDepthFittingExclusions(text: string) {
  const exclusions = new RegExp(excludingFittings, 'giu');
  return text.split(/([;!?\n]|\.(?!\d))/u).map(clause => statedCaseworkDepthDatum(clause) === 'closed-panels'
    ? clause.replace(exclusions, ' ') : clause).join('');
}
