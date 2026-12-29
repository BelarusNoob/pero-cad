import type { Pool } from 'pg';
import { callModel } from '../../../../packages/web-model/src/go.js';
import { isProviderError, tokenCount } from '../../../../packages/web-model/src/model-limit.js';
import { approvalBudget, repeatedCall, type Receipt } from './approval3d-model-budget.js';
import {
  deepSeekId, isReasoningEffort, parseApprovalReasoningEffort,
  type ApprovalInference, type ApprovalProfileConfig, type ApprovalProfileId, type ReasoningEffort,
} from './approval3d-model-profiles.js';
import { callApprovalProfile, type ApprovalTransportResult } from './approval3d-model-transport.js';
import { WebError } from './types.js';

export * from './approval3d-model-profiles.js';

type Binding = {
  owner: string; key: string; revisionId: string; selected?: ApprovalProfileId; previous?: ApprovalProfileId;
  reasoningEffort?: ReasoningEffort; previousReasoningEffort?: ReasoningEffort;
  imported: boolean; fallback?: typeof callModel; beforeCall: () => Promise<void>;
};
export type ApprovalTurnModel = {
  invoke: typeof callModel;
  inference: () => ApprovalInference;
  reasoningEffort: () => ReasoningEffort | undefined;
};
export type ApprovalModels = ReturnType<typeof createApprovalModels>;

function verified(receipt: unknown, selected: ApprovalProfileId): receipt is Receipt {
  if (!receipt || typeof receipt !== 'object') return false;
  const { actual, inputTokens, outputTokens } = receipt as Partial<Receipt>;
  return actual === selected && !!tokenCount(inputTokens) && !!tokenCount(outputTokens);
}

export function createApprovalModels(pool: Pool, config?: ApprovalProfileConfig) {
  function bind({
    owner, key, revisionId, selected, previous, reasoningEffort, previousReasoningEffort, imported, fallback, beforeCall,
  }: Binding): ApprovalTurnModel {
    const profileId = selected ?? previous;
    parseApprovalReasoningEffort(reasoningEffort, selected);
    if (previousReasoningEffort !== undefined && (previous !== deepSeekId || !isReasoningEffort(previousReasoningEffort))) {
      throw new WebError(500, 'Не удалось проверить сохранённый уровень рассуждения.');
    }
    const effort = selected ? reasoningEffort : previousReasoningEffort;
    if (selected && selected !== previous && !config?.connection(owner, selected)) {
      throw new WebError(403, 'Эта модель ИИ недоступна. Выберите другую модель из списка.');
    }
    const budget = approvalBudget(pool, { owner, key, revisionId });
    let inference: ApprovalInference = { execution: imported ? 'import' : 'local', ...(profileId && { profileId }) };
    let attempt = 0;
    let closed = false;

    const invoke: typeof callModel = async input => {
      if (imported) throw new WebError(422, 'При импорте отправка модели недоступна.');
      if (!profileId) {
        await budget.checkUnused();
        await beforeCall();
        const reply = await (fallback ?? callModel)(input);
        inference = { execution: 'unknown' };
        return reply;
      }
      const connection = selected && config?.connection(owner, selected);
      if (!connection) throw new WebError(422, 'Выберите доступную модель ИИ для новой отправки.');
      if (closed) throw repeatedCall();
      if (attempt >= 4) throw new WebError(429, 'Исчерпан предел отправок для этого задания. Уточните задание и отправьте заново.');
      // Продолжение разрешается лишь после штатного ответа о семействе изделия
      // или подтверждённого отказа локального валидатора. Транспорт не повторяем.
      closed = true;
      const { profile, apiKey, dailyLimit } = connection;
      if (profile.provider === 'go') {
        if (!attempt) await budget.checkUnused();
        await beforeCall();
      }
      let started = false;
      let reserved = false;
      let result: ApprovalTransportResult;
      try {
        result = await callApprovalProfile(profile, apiKey, input, async () => {
          if (started) throw repeatedCall();
          started = true;
          await beforeCall();
          await budget.reserve(profile.id, ++attempt, dailyLimit);
          reserved = true;
          // После ожидания общего лимита проверяем права и срок резерва.
          await beforeCall();
          const confirm = await budget.confirmation(attempt);
          // Даже если чтение квитанции задержалось, учитываем выход сотрудника.
          await beforeCall();
          return confirm;
        }, effort);
      } catch (error) {
        if (reserved) {
          const details = isProviderError(error) && error.code === 'MODEL_INVALID' && 'details' in error && error.details;
          if (verified(details, profile.id)) {
            await budget.finish(attempt, 'invalid', details);
            closed = false;
          } else {
            await budget.finish(attempt, 'failed');
          }
        }
        throw error;
      }
      if (!reserved || !verified(result, profile.id)) {
        if (reserved) await budget.finish(attempt, 'failed');
        throw new WebError(502, 'Не удалось подтвердить ответ выбранной модели ИИ.');
      }
      await budget.finish(attempt, 'answered', result);
      inference = { execution: 'provider', profileId, actual: result.actual };
      closed = input.stage !== 'reference';
      return result.message;
    };
    return { invoke, inference: () => ({ ...inference }), reasoningEffort: () => effort };
  }

  return { list: (owner: string) => config?.list(owner) ?? [], bind };
}
