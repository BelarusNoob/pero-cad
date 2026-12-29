import type { KnowledgeBrief, KnowledgeExample, Mechanism } from '../../../../scripts/approval3d/knowledge-brief.js';
import type { KnowledgeItem, KnowledgeQuery } from '../../../../scripts/approval3d/knowledge.js';
import type { KnowledgeProvider } from './approval3d-knowledge-config.js';
import { findKnowledge } from './approval3d-knowledge-routes.js';
import { makerAdvice } from './approval3d-maker-advice.js';
import { makerRequests } from './approval3d-maker-intent.js';
import { buildBrief, example } from './approval3d-knowledge-brief.js';
import { knowledgeIntent, type DesignInput } from './approval3d-knowledge-intent.js';

type AdviceInput = DesignInput & { owner: string; provider: KnowledgeProvider };

// Все примеры одного сообщения должны происходить из одной проверенной версии.
// Права повторно проверяются для каждого запроса и перед возвратом результата.
function selection(owner: string, provider: KnowledgeProvider) {
  let snapshot: ReturnType<KnowledgeProvider['read']> | undefined;
  const source: KnowledgeProvider = {
    mode: provider.mode, allowed: key => key === owner && provider.allowed(key),
    async read(key) {
      const index = await (snapshot ??= provider.read(key));
      if (index.mode !== provider.mode) throw new Error('Неверный режим справочника.');
      return index;
    },
  };
  return {
    find: (fields: Omit<KnowledgeQuery, 'version'>) => findKnowledge(owner, { version: 1, limit: 4, ...fields }, source),
    ensureIndex: () => source.read(owner),
  };
}

export async function knowledgeAdvice(input: AdviceInput): Promise<KnowledgeBrief | undefined> {
  const { owner, provider } = input;
  if (!provider.allowed(owner)) return;
  const intent = knowledgeIntent(input);
  if (!intent) return;
  const { family, envelope, drawer, wanted, overview, drawers, doors } = intent;
  const { find, ensureIndex } = selection(owner, provider);
  const requests = makerRequests(input, intent);
  const fittingRequests = provider.mode === 'library' && provider.maker?.allowed(owner) ? requests : [];
  // У самостоятельных коробов и движений PERO нет проверенной связи
  // с конкретной направляющей. Не смешиваем их размеры с её характеристиками.
  const fixedGuide = requests.some(({ query, guide }) => query.nominal !== undefined ||
    (query.code && (guide || query.kind === 'concealed' || query.role === 'pair' || query.role === 'drawer')));
  const items: KnowledgeExample[] = [];
  const unmatched: Mechanism[] = [];
  const selected = new Map<string, KnowledgeExample>();
  const add = (item: KnowledgeItem, result: KnowledgeExample) => {
    selected.set(item.id, result);
    items.push(result);
  };

  try {
    // Максимум три попытки для изделия. При снятии фильтра размер и состав
    // не становятся подтверждёнными, даже если нашлась нужная категория.
    if (family) {
      const counts = { ...(drawers && { drawers }), ...(doors && { doors }) };
      const measured = Object.keys(envelope).length > 0;
      let report = await find({ family, ...envelope, ...counts });
      if (!report.items.length && (drawers || doors)) report = await find({ family, ...envelope });
      const familyOnly = measured && !report.items.length;
      if (familyOnly) report = await find({ family });
      const product = report.items.find(item => item.dimensions && item.scope !== 'component') ?? report.items[0];
      if (product) add(product, example(product, 'product', intent, familyOnly));
    } else if (overview && !fittingRequests.length) {
      for (const hypothesis of ['desk', 'dresser', 'wardrobe'] as const) {
        let report = await find({ family: hypothesis, ...envelope });
        if (!report.items.length && Object.keys(envelope).length) report = await find({ family: hypothesis });
        const item = report.items.find(row => row.dimensions && row.scope !== 'component');
        if (item) add(item, example(item, 'example', intent));
      }
    }
    if (drawer && !fixedGuide) {
      const report = await find({ family: 'drawer', ...(family ? {} : envelope), ...intent.box });
      const construction = report.items.find(item => item.drawer);
      if (construction) add(construction, example(construction, 'drawer', intent));
    }
    // Ход не переносится из одного образца в другой. При наличии только
    // подсказки сотрудник видит механизм также среди требующих уточнения.
    const hints: [KnowledgeItem, KnowledgeExample][] = [];
    // Сначала проверяем движения, чтобы пометка без привязки не вытеснила
    // измеренный пример. Не более пяти запросов по механизмам за одно сообщение.
    const priority = (kind: Mechanism) => ['hinge', 'slide', 'drop', 'lift', 'runner'].includes(kind) ? 0 : 1;
    const queue = wanted.filter(kind => kind !== 'concealed' && !(fixedGuide && kind === 'runner'))
      .sort((a, b) => priority(a) - priority(b));
    for (const mechanism of queue.slice(0, 5)) {
      if (items.length >= 4) break;
      const travel = mechanism === 'runner' || mechanism === 'slide' ? intent.travel : undefined;
      const report = await find({ mechanism, ...(travel && { travel }) });
      for (const item of report.items.length ? report.items : report.suggestions ?? []) {
        const existing = selected.get(item.id);
        // Если образец уже показывает другое движение, проверяем следующий по порядку.
        if (existing?.mechanism) continue;
        const result = example(item, 'mechanism', intent);
        if (existing) {
          if (!result.motion) continue;
          // Это движение самого изделия. Сохраняем обе причины подбора в одной записи.
          existing.motion = result.motion;
          existing.mechanism = result.mechanism;
          if (existing.confidence === 'hint') {
            existing.basis = 'motion';
            existing.confidence = 'candidate';
          }
          if (result.differences?.includes('travel')) {
            (existing.differences ??= []).push('travel');
            if (!existing.limits.includes('sizeDiffers')) existing.limits.push('sizeDiffers');
          }
        } else if (result.confidence === 'hint') hints.push([item, result]);
        else add(item, result);
        break;
      }
    }
    for (const [item, result] of hints) {
      if (items.length >= 4) break;
      if (!selected.has(item.id)) add(item, result);
    }
    for (const kind of wanted) {
      const confirmed = items.some(item => item.mechanism?.kind === kind && item.confidence === 'candidate' &&
        (item.mechanism.basis === 'motion' || item.mechanism.basis === 'motionFitHint'));
      if (!confirmed) unmatched.push(kind);
    }
    if (!provider.allowed(owner)) return;
    if (fittingRequests.length) await ensureIndex();
    const fittings = await makerAdvice(owner, provider, fittingRequests);
    if (!provider.allowed(owner)) return;
    return buildBrief(items, unmatched, fittings);
  } catch {
    if (!provider.allowed(owner)) return;
    return { version: 1, releaseAllowed: false, status: 'unavailable', items: [] };
  }
}
