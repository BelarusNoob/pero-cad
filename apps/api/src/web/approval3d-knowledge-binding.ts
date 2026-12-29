import { isKnowledgeBrief, type KnowledgeBrief } from '../../../../scripts/approval3d/knowledge-brief.js';
import { knowledgeAdvice } from './approval3d-knowledge-advice.js';
import type { KnowledgeProvider } from './approval3d-knowledge-config.js';
import { WebError } from './types.js';

export type KnowledgeSelection = { brief: KnowledgeBrief; mode: KnowledgeProvider['mode'] };
type Input = Omit<Parameters<typeof knowledgeAdvice>[0], 'provider' | 'owner'> & {
  frontDepth?: number;
  overallDepth?: number;
};

const guidance = [
  'Образцы PERO для сравнения. Соблюдай замеры, обязательные параметры и указания сотрудника. Они важнее фото и примеров.',
  'Размеры и ход в мм, углы в градусах. Не копируй значения. У каждого образца свои ограничения (limits).',
  'Примеры не связаны между собой. Сходство не доказывает устройство изделия. Пометки hint и примеры overview — только гипотезы.',
  'Для unmatched нет подтверждённого аналога. Не додумывай марку, сверление, монтаж и работоспособность. Выпуск не разрешён.',
  'Не включай сводку в ответ.',
].join(' ');

// Одна подборка на конкретное задание. Повторная попытка модели получает те же данные.
export function bindKnowledge(owner: string, provider: KnowledgeProvider) {
  let selected: KnowledgeSelection | undefined;
  return {
    async prepare({ sizes, frontDepth, overallDepth, ...input }: Input) {
      if (!provider.allowed(owner)) return;
      const { mode } = provider;
      // Индекс измеряет панели. Остальные замеры уточняют поиск, не меняя размеры модели.
      const depth = sizes.depth ?? frontDepth ?? overallDepth;
      const brief = await knowledgeAdvice({ ...input, owner, provider, sizes: { ...sizes, depth } });
      if (!isKnowledgeBrief(brief) || !provider.allowed(owner) || provider.mode !== mode) return;
      selected = { brief, mode };
      if (brief.status !== 'supplied') return;
      let note = ' Глубина образца по панелям указана без фурнитуры.';
      if (sizes.depth === undefined && depth !== undefined) {
        const datum = frontDepth !== undefined ? 'до фасадов' : 'с ручками';
        note += ' Замер ' + datum + ' использован только как ориентир для поиска. Учитывай свесы и вылет ручек отдельно.';
      }
      if (brief.fittings) {
        note += ' Отдельно в fittings даны сведения изготовителей. requested указывает, что задал сотрудник для каждой позиции.' +
          ' Остальные марки и коды только для сравнения. nominal — длина системы, travel — ход блока образца, angle — угол чашки.' +
          ' Не переноси эти числа на проект. При unresolved или отсутствии совпадения уточни требования. Не назначай замену.';
      }
      return { type: 'text', text: guidance + note + '\n' + JSON.stringify(brief) };
    },
    beforeCall() {
      if (selected?.brief.status === 'supplied' && (!provider.allowed(owner) || provider.mode !== selected.mode ||
          (selected.brief.fittings && (provider.mode !== 'library' || !provider.maker?.allowed(owner)))))
        throw new WebError(403, 'Доступ к образцам изменился. Повторите задание.');
    },
    selection: () => selected,
  };
}

export type KnowledgeBinding = ReturnType<typeof bindKnowledge>;
