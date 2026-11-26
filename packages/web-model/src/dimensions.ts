import { namedReferenceDimensions } from './reference-measurements.js';

type Axis = 'width' | 'height' | 'depth';
export type Envelope = Partial<Record<Axis, number>>;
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
const mm = (raw: string, unit?: string) =>
  Number(raw.replace(',', '.')) *
  (unit === 'см' ? 10 : unit === 'м' ? 1000 : 1);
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
    const re = new RegExp(
      '(?<![\\p{L}])' +
        word +
        '[ауыеой]*(?:\\s+(?:(?:этого|того|данного|текущего|выбранного)(?:\\s+же)?\\s+)?(?:корпуса|изделия|консоли|шкафа|тумбы))?(?:\\s+(?:'+closedFronts+'))?\\s*(?:=|:|—|до|равна|равной|в)?\\s*' +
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
