import type { KnowledgeItem, KnowledgeQuery, KnowledgeReport } from '../../../../scripts/approval3d/knowledge.js';
import { codes, type KnowledgeCard, type KnowledgeIndex } from './approval3d-knowledge-index.js';
import { foldHint, liftHint, matchMovements } from './approval3d-knowledge-rank.js';
import { dimensions, summarize } from './approval3d-knowledge-summary.js';

const families = {
  desk: 'Стол', dresser: 'Комод', wardrobe: 'Шкаф', pedestal: 'Тумба',
  drawer: 'Ящик', case: 'Корпус', shelf: 'Полка', bed: 'Кровать',
};

const measures = { width: 'ширине', height: 'высоте', depth: 'глубине', travel: 'ходу' };

// Пометки деталей влияют на порядок, но не подтверждают состав корпуса.
function casePriority(card: KnowledgeCard) {
  const roles = card.p?.slice(0, card.n?.[1] ?? 0).map(p => codes.role[p[0]]) ?? [];
  if (roles.filter(role => role === 'side').length < 2 || !roles.includes('bottom')) return 2;
  return roles.includes('top') || roles.includes('shelf') ? 0 : 1;
}

function candidate(card: KnowledgeCard, query: KnowledgeQuery) {
  const scope = codes.scope[card.s[2]];
  if (scope === 'template') return;
  const { family, wall, bottom, gap } = query;
  const { d } = card;
  if (family && (d ? family !== 'drawer' : codes.family[card.s[4]] !== families[family])) return;
  if (wall !== undefined && wall !== d?.[6]) return;
  if (bottom !== undefined && bottom !== d?.[9]) return;
  if (gap !== undefined && (gap !== d?.[15] || gap !== d?.[16])) return;

  const movements = matchMovements(card, query);
  if (!movements) return;
  const { estimated, motion, mechanism } = movements;
  const size = dimensions(card, movements.extensionAxes);
  const differences: string[] = [];
  let distance = 0;
  for (const key of ['width', 'height', 'depth', 'travel'] as const) {
    const target = query[key];
    if (target === undefined) continue;
    const value = key === 'travel' ? motion?.travel : size?.[key];
    if (value === undefined) return;
    // Порог для поиска аналога по каждой величине, не производственный допуск.
    const delta = Math.abs(value - target) / target;
    if (delta > 0.25) return;
    if (delta) differences.push(measures[key]);
    distance += delta;
  }
  const item: KnowledgeItem = {
    id: card.id, scope, reasons: [], warnings: [],
    ...(size && { dimensions: size }), ...(estimated && { estimated }),
    ...(motion && { motion }), ...(mechanism && { mechanism }),
  };
  return { card, item, differences, distance, structure: family === 'case' ? casePriority(card) : 0 };
}

type Candidate = NonNullable<ReturnType<typeof candidate>>;

function priority({ item, card, structure }: Candidate) {
  const basis = item.mechanism?.basis;
  const hint = basis === 'subgroupHint' ? 3 : basis === 'rootHint' || basis === 'fitHint' ? 2 : basis === 'motion' ? 1 : 0;
  const geometry = card.d ? 0 : item.dimensions ? card.b![0] : 4;
  return hint * 1000 + geometry * 100 + structure * 10 + card.s[3];
}

function group({ card, item }: Candidate) {
  // Одинаковая конструкция с разными источниками или разбивкой по группам даётся один раз.
  return JSON.stringify([item.motion ? undefined : card.s[4], item.dimensions, card.d, item.motion, item.estimated]);
}

// При равном расстоянии до запроса сначала показываем разные схемы дна,
// сочетания толщин и интервалов, углы или ходы. Затем варианты размеров.
function diversify(matches: Candidate[]) {
  const seen = new Set<string>();
  const designs = new Set<string>();
  const first: Candidate[] = [];
  const variants: Candidate[] = [];
  for (const match of matches) {
    const key = group(match);
    if (seen.has(key)) continue;
    seen.add(key);
    const { card: { d }, item: { motion }, distance } = match;
    const design = d ? [d[0], d[6], d[9], d[15], d[16]] : motion ?? key;
    const signature = JSON.stringify([distance, design]);
    (designs.has(signature) ? variants : first).push(match);
    designs.add(signature);
  }
  return first.concat(variants).sort((a, b) => a.distance - b.distance);
}

function noMatch(query: KnowledgeQuery) {
  switch (query.mechanism) {
    case 'concealed': return 'Скрытый монтаж не подтверждён. По боковому интервалу его определить нельзя.';
    case 'lift': return 'Нет подходящего фасада с осью у верхней кромки. Название подъёмника не задаёт направление.';
    case 'drop': return 'Нет подходящего фасада с осью у нижней кромки.';
    case 'hinge': return 'Нет подходящего фасада с вертикальной осью у боковой кромки.';
    case 'slide': return 'Не найден подходящий сдвиг вдоль плоскости фасада.';
    case 'fold': return 'Не найдено сложное движение фасада с пометкой о складывании.';
  }
  if (query.gap !== undefined) return 'Нет подходящего короба с заданным интервалом с обеих сторон.';
  if (query.travel !== undefined) return 'Нет подходящего образца с измеримым ходом.';
  if (query.doors !== undefined || query.drawers !== undefined) return 'Не удалось установить заданное количество по движениям и геометрии.';
  return 'Подходящих образцов с достаточными данными нет.';
}

function suggestMechanisms(cards: readonly KnowledgeCard[], kind: 'lift' | 'fold', limit: number) {
  const hints = new Map<string, KnowledgeCard>();
  for (const card of cards) {
    const hint = kind === 'lift' ? liftHint(card) : foldHint(card);
    if (!hint) continue;
    const previous = hints.get(hint);
    if (!previous || card.s[3] < previous.s[3] || (card.s[3] === previous.s[3] && card.id < previous.id)) {
      hints.set(hint, card);
    }
  }
  return [...hints.entries()].sort(([a], [b]) => a < b ? -1 : 1).slice(0, limit).map(([hint, card]) =>
    summarize(card, {
      id: card.id, scope: 'mechanism', mechanism: { kind, basis: 'rootHint' },
      reasons: [hint], warnings: [kind === 'lift' ? 'Направление и траектория не установлены.' :
        'Движение фурнитуры не связано с панелями. Складывание фасада не подтверждено.'],
    }, []));
}

export function searchKnowledge({ cards }: KnowledgeIndex, query: KnowledgeQuery): KnowledgeReport {
  const report: KnowledgeReport = { version: 1, releaseAllowed: false, total: cards.length, matched: 0, items: [] };
  if (Object.keys(query).length === 1) {
    report.overview = {
      panelBounds: cards.filter(c => c.b?.[0] === 1).length,
      partialBounds: cards.filter(c => c.b?.[0] === 2).length,
      drawerCandidates: cards.filter(c => c.d).length,
      withMotions: cards.filter(c => c.m?.length).length,
    };
    return report;
  }
  const matches: Candidate[] = [];
  for (const card of cards) {
    const result = candidate(card, query);
    if (result) matches.push(result);
  }
  report.matched = matches.length;
  if (!matches.length) {
    report.message = noMatch(query);
    if ((query.mechanism === 'lift' || query.mechanism === 'fold') &&
        Object.keys(query).every(key => ['version', 'mechanism', 'limit'].includes(key))) {
      const suggestions = suggestMechanisms(cards, query.mechanism, query.limit ?? 4);
      if (suggestions.length) report.suggestions = suggestions;
    }
    return report;
  }
  matches.sort((a, b) => a.distance - b.distance || priority(a) - priority(b) ||
    (a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0));
  for (const match of diversify(matches).slice(0, query.limit ?? 4)) {
    report.items.push(summarize(match.card, match.item, match.differences));
  }
  report.message = 'Образцы приведены для сравнения. Размеры в мм, углы в градусах. Монтаж и совместимость не подтверждены.';
  return report;
}
