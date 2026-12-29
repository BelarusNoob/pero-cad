import { isMakerSummary, type MakerSummary } from './knowledge-maker.js';
import type { KnowledgeItem, KnowledgeQuery } from './knowledge.js';

export type Mechanism = NonNullable<KnowledgeQuery['mechanism']>;
export type KnowledgeLimit = 'sizeDiffers' | 'sizeUnknown' | 'orientationUnknown' | 'partial' |
  'countUnconfirmed' | 'gapsUncertain' | 'motionUnconfirmed' | 'mountingUnverified';

export type KnowledgeExample = Pick<KnowledgeItem, 'scope' | 'familyHint' | 'dimensions' | 'drawer' |
  'mechanism' | 'motion' | 'estimated' | 'panels' | 'placements' | 'axisDefinitions'> & {
  purpose: 'product' | 'drawer' | 'mechanism' | 'example';
  confidence: 'candidate' | 'hint';
  basis: 'dimensions' | 'family' | 'motion' | 'label' | 'construction' | 'overview';
  limits: KnowledgeLimit[];
  differences?: ('width' | 'height' | 'depth' | 'travel')[];
};

export type KnowledgeFittings = {
  status: 'supplied' | 'noMatch' | 'unavailable';
  items: MakerSummary[];
  requested: { brand: boolean; code: boolean; nominal: boolean }[];
  unresolved?: true;
  requirementsUnverified?: true;
};

export type KnowledgeBrief = {
  version: 1;
  releaseAllowed: false;
  status: 'supplied' | 'noMatch' | 'unavailable';
  items: KnowledgeExample[];
  unmatched?: Mechanism[];
  fittings?: KnowledgeFittings;
};

// Проверка одинакова для исходящего сообщения, истории и отображения.
// Разрешены только краткие данные отчёта, без произвольного текста и ссылок.
type Check = (v: unknown) => boolean;
const choice = (...values: readonly unknown[]): Check => v => values.includes(v);
const number = (min = 0, max = 1_000_000): Check =>
  v => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const count = (max: number, min = 0): Check => v => Number.isInteger(v) && number(min, max)(v);
const list = (check: Check, max: number, min = 1): Check => v =>
  Array.isArray(v) && v.length >= min && v.length <= max && Object.keys(v).length === v.length && v.every(check);
const unique = (check: Check, max: number): Check => v =>
  Array.isArray(v) && list(check, max)(v) && new Set(v).size === v.length;
const object = (required: Record<string, Check>, optional: Record<string, Check> = {}): Check => v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== null && proto !== Object.prototype) return false;
  const fields = { ...required, ...optional };
  return Object.keys(required).every(key => Object.hasOwn(v, key)) &&
    Reflect.ownKeys(v).every(key => typeof key === 'string' && Object.hasOwn(fields, key) && fields[key](Reflect.get(v, key)));
};

const mechanism = choice('runner', 'concealed', 'hinge', 'lift', 'drop', 'slide', 'fold', 'push', 'handle', 'gas', 'support', 'lock', 'hanger');
const mm = number();
const signed = number(-1_000_000);
const panelGroup = object({ count: count(512, 1), thickness: mm, machined: choice(true, false) }, {
  roleHint: choice('back', 'bottom', 'front', 'partition', 'plinth', 'rail', 'shelf', 'side', 'top', 'worktop'),
  stockHint: choice('ДСП', 'Зеркало', 'ЛДСП', 'МДФ', 'Массив', 'Стекло', 'Фанера', 'ХДФ', 'Шпон'),
});
const example = object({
  purpose: choice('product', 'drawer', 'mechanism', 'example'),
  confidence: choice('candidate', 'hint'),
  scope: choice('model', 'assembly', 'mechanism', 'component', 'fragment'),
  basis: choice('dimensions', 'family', 'motion', 'label', 'construction', 'overview'),
  limits: unique(choice('sizeDiffers', 'sizeUnknown', 'orientationUnknown', 'partial',
    'countUnconfirmed', 'gapsUncertain', 'motionUnconfirmed', 'mountingUnverified'), 8),
}, {
  differences: unique(choice('width', 'height', 'depth', 'travel'), 4),
  familyHint: choice('Комод', 'Компонент', 'Консоль', 'Корпус', 'Кровать', 'Пенал', 'Полка',
    'Стеллаж', 'Стол', 'Столешница', 'Тумба', 'Фасад', 'Шкаф', 'Ящик'),
  dimensions: object({
    basis: choice('drawer', 'panels', 'partial', 'component'), orientation: choice('drawer', 'front', 'extension', 'assumed'),
    widthAxis: choice('X', 'Z'), width: mm, height: mm, depth: mm,
  }),
  panels: object({ read: count(512, 1), groups: list(panelGroup, 5) }, { truncated: choice(true) }),
  drawer: object({
    scheme: count(4), wall: mm, bottom: mm, rise: signed, overlap: list(signed, 2, 2),
  }, { gaps: list(v => v === null || signed(v), 2, 2) }),
  mechanism: object({ kind: mechanism, basis: choice('motionFitHint', 'motion', 'fitHint', 'rootHint', 'subgroupHint') }),
  motion: v => object({ kind: choice('side', 'upper', 'lower'), angle: signed })(v) ||
    object({ kind: choice('extension', 'sliding'), travel: mm })(v) || object({ kind: choice('complex') })(v),
  estimated: object({}, { drawers: count(128, 1), doors: count(128, 1) }),
  placements: count(5000), axisDefinitions: count(10000),
});
const flag = choice(true, false);
const fittings = object({
  status: choice('supplied', 'noMatch', 'unavailable'),
  items: list(isMakerSummary, 2, 0),
  requested: list(object({ brand: flag, code: flag, nominal: flag }), 2, 0),
}, { unresolved: choice(true), requirementsUnverified: choice(true) });

const brief = object({
  version: choice(1), releaseAllowed: choice(false), status: choice('supplied', 'noMatch', 'unavailable'),
  items: list(example, 4, 0),
}, { unmatched: unique(mechanism, 13), fittings });

export function isKnowledgeBrief(value: unknown): value is KnowledgeBrief {
  if (!brief(value)) return false;
  const { status, items, fittings } = value as KnowledgeBrief;
  if (fittings) {
    if ((fittings.status === 'supplied') !== !!fittings.items.length ||
        fittings.items.length !== fittings.requested.length || (fittings.unresolved && !fittings.items.length)) return false;
    for (const [i, filter] of fittings.requested.entries()) {
      if ((filter.code && !fittings.items[i].code) || (filter.nominal && !fittings.items[i].nominal)) return false;
    }
  }
  if ((status === 'supplied') !== (items.length > 0 || fittings?.status === 'supplied')) return false;
  for (const item of items) {
    if (item.confidence === 'hint' && item.motion) return false;
    if (item.purpose === 'mechanism' && !item.mechanism) return false;
    if (item.basis === 'motion' && !item.motion) return false;
    if (item.basis === 'construction' && !item.drawer) return false;
    if (item.basis === 'dimensions' && !item.dimensions) return false;
    if (item.differences && !item.limits.includes('sizeDiffers')) return false;
  }
  return new TextEncoder().encode(JSON.stringify(value)).length <= 5000;
}
