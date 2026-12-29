import { isDeepStrictEqual } from 'node:util';
import type { KnowledgeBrief, KnowledgeFittings } from '../../../../scripts/approval3d/knowledge-brief.js';
import { isMakerQuery, toMakerSummary, type MakerCard, type MakerSummary } from '../../../../scripts/approval3d/knowledge-maker.js';
import type { KnowledgeProvider } from './approval3d-knowledge-config.js';
import type { MakerRequest } from './approval3d-maker-intent.js';
import { searchMakers } from './approval3d-maker-search.js';

function permitted(owner: string, provider: KnowledgeProvider) {
  return provider.mode === 'library' && provider.allowed(owner) && provider.maker?.allowed(owner);
}

function choices(cards: readonly MakerCard[], request: MakerRequest) {
  const { query, invalid, angle, travel, groupOnly } = request;
  if (invalid || request.unverified || !isMakerQuery(query)) return [];
  const matches = cards.filter(card =>
    (!groupOnly || card.sourceClass === 'group') &&
    (!request.guide || card.kind === 'runner' || card.kind === 'concealed') &&
    (!request.excludeHandle || card.kind !== 'handle') &&
    (travel === undefined || (card.motion?.kind === 'extension' && card.motion.travel === travel)) &&
    (angle === undefined || (card.motion?.kind === 'rotation' && card.motion.angle === angle)));
  return searchMakers(matches, query).items;
}

export async function makerAdvice(owner: string, provider: KnowledgeProvider, requests: MakerRequest[]): Promise<KnowledgeFittings | undefined> {
  const maker = provider.maker;
  if (!requests.length || !maker || !permitted(owner, provider)) return;
  const items: MakerSummary[] = [];
  const requested: KnowledgeFittings['requested'] = [];
  let unresolved = false;
  try {
    const cards = await maker.read(owner);
    if (!permitted(owner, provider)) return;
    // Сначала точные артикулы, затем конкретные марки и номиналы.
    const rank = ({ query }: MakerRequest) => Number(!!query.code) * 4 + Number(!!query.brand) + Number(!!query.nominal);
    const ordered = [...requests].sort((a, b) => rank(b) - rank(a));
    for (const request of ordered) {
      if (items.length >= 2) {
        unresolved = true;
        break;
      }
      const { brand, code, nominal } = request.query;
      const options = choices(cards, request);
      if (!options.length || request.groupOnly) unresolved = true;
      for (const item of options) {
        if (items.some(other => isDeepStrictEqual(other, item))) continue;
        items.push(item);
        requested.push({ brand: !!request.explicitBrand, code: !!code, nominal: nominal !== undefined });
        if (ordered.length > 1 || brand || code || items.length === 2 || options[1]?.brand === item.brand) break;
      }
    }
    return {
      status: items.length ? 'supplied' : 'noMatch', items, requested,
      ...(items.length && unresolved ? { unresolved: true } : {}),
      ...(ordered.some(request => request.unverified || request.groupOnly) && { requirementsUnverified: true }),
    };
  } catch {
    if (permitted(owner, provider)) return { status: 'unavailable', items: [], requested: [] };
  }
}

// В сохранённой редакции одной проверки формата артикула недостаточно.
// Сверяем запись целиком с доступной сотруднику версией закрытого каталога.
export async function visibleBrief(brief: KnowledgeBrief, owner: string, provider: KnowledgeProvider): Promise<KnowledgeBrief | undefined> {
  if (!provider.allowed(owner)) return;
  const { fittings, ...base } = brief;
  if (!fittings) return brief;
  try {
    if (provider.maker && permitted(owner, provider)) {
      if (!fittings.items.length) return brief;
      const cards = await provider.maker.read(owner);
      if (permitted(owner, provider) && fittings.items.every(item => cards.some(card =>
        card.brand === item.brand && card.kind === item.kind && card.code === item.code &&
        isDeepStrictEqual(item, toMakerSummary(card))))) return brief;
    }
  } catch {
    // Недоступный каталог не блокирует чтение остальной части проекта.
  }
  if (provider.allowed(owner) && base.items.length) return base;
}
