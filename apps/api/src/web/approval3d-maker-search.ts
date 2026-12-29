import {
  toMakerSummary, type MakerCard, type MakerQuery, type MakerReport, type MakerSummary,
} from '../../../../scripts/approval3d/knowledge-maker.js';

function quality(card: MakerCard) {
  const identity = card.sourceClass === 'table' ? 2 : card.sourceClass === 'marked' ? 1 : 0;
  return (card.motion ? 8 : 0) + identity * 2 + (card.limits.includes('partial') ? 0 : 1);
}

function key(item: MakerSummary) {
  return JSON.stringify(item, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)) : value);
}

// После точного отбора сначала показываем разные марки, затем артикулы и
// исполнения. Счётчики относятся ко всем карточкам до объединения повторов.
export function searchMakers(cards: readonly MakerCard[], query: MakerQuery): MakerReport {
  const result: MakerReport = { version: 1, releaseAllowed: false, total: cards.length, matched: 0, items: [] };
  const { brand, kind, role, nominal, code } = query;
  if (!brand && !kind && !role && !nominal && !code) return result;
  const exact = code?.toUpperCase();
  const found = cards.filter(c => (!brand || brand === c.brand) && (!kind || kind === c.kind) &&
    (!role || role === c.role) && (nominal === undefined || c.nominal === nominal) &&
    (exact === undefined || exact === c.code?.toUpperCase()));
  result.matched = found.length;
  found.sort((a, b) => quality(b) - quality(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const brands = new Set<string>();
  const products = new Set<string>();
  const seen = new Set<string>();
  const alternatives: MakerSummary[] = [];
  const variants: MakerSummary[] = [];
  const limit = query.limit ?? 6;
  for (const card of found) {
    const item = toMakerSummary(card);
    const signature = key(item);
    if (seen.has(signature)) continue;
    seen.add(signature);
    const product = JSON.stringify([card.brand, card.kind, card.code, code ? card.role : card.nominal]);
    if (!brands.has(card.brand)) result.items.push(item);
    else if (!products.has(product)) alternatives.push(item);
    else variants.push(item);
    brands.add(card.brand);
    products.add(product);
    if (result.items.length === limit) break;
  }
  result.items = result.items.concat(alternatives, variants).slice(0, limit);
  return result;
}
