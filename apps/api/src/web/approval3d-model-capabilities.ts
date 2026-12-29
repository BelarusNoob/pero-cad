import { advertisedGoLimits } from '../../../../packages/web-model/src/model-catalog.js';
import type { ApprovalProfileId, ReasoningEffort } from './approval3d-model-profiles.js';
import { check, maxReceiptTokens, readReply, record } from './approval3d-model-transport-http.js';

const levels: ReasoningEffort[] = ['low', 'high', 'max'];
const canonical = {
  'glm-5.3-flash': 'zhipuai/glm-5.3-flash',
  'deepseek-v4.1-flash': 'deepseek/deepseek-v4.1-flash-1214',
};
export type GoModel = keyof typeof canonical;

// Подтверждено для Responses по страницам моделей developers.openai.com/api/docs/models.
// Новая модель требует собственной проверки предела.
const responsesLimits = {
  'openai:gpt-6.3-astra': 128000,
  'openai:gpt-6.2-sol': 128000,
  'openai:gpt-6.1-terra': 128000,
  'openai:gpt-6-luna': 128000,
} satisfies Record<Extract<ApprovalProfileId, `openai:${string}`>, number>;
type Limit = { id: ApprovalProfileId; maxOutputTokens: number; efforts: ReasoningEffort[] };

export function responsesLimit(id: ApprovalProfileId): Limit {
  check(Object.hasOwn(responsesLimits, id), 'PROVIDER_UNAVAILABLE');
  return { id, maxOutputTokens: responsesLimits[id as keyof typeof responsesLimits], efforts: [...levels] };
}

export async function goCatalogue(parent?: AbortSignal) {
  const timeout = AbortSignal.timeout(5000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  const response = await fetch('https://opencode.ai/inference/go/v1/models', {
    method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', signal, cache: 'no-store',
  });
  const reply = await readReply(response, signal);
  check(!reply.stream && reply.data.error == null, 'PROVIDER_UNAVAILABLE');
  return reply.data;
}

export function goCapabilities(catalogue: Record<string, unknown>, model: GoModel) {
  const limits = advertisedGoLimits(catalogue, model);
  // В квитанции кроме вывода должен помещаться как минимум один входной токен.
  check(limits && limits.output < maxReceiptTokens && Array.isArray(catalogue.data), 'PROVIDER_UNAVAILABLE');
  const entry = record(catalogue.data.find(item => item?.id === model));
  check(entry.canonical_id === canonical[model], 'PROVIDER_MODEL_MISMATCH');
  const { capabilities } = entry;
  check(capabilities && typeof capabilities === 'object' && 'reasoning' in capabilities, 'PROVIDER_UNAVAILABLE');
  const { reasoning } = capabilities;
  check(reasoning && typeof reasoning === 'object' && 'effort' in reasoning, 'PROVIDER_UNAVAILABLE');
  const { supported, effort } = record(reasoning);
  check((supported === undefined || supported === true) && Array.isArray(effort), 'PROVIDER_UNAVAILABLE');
  const efforts = levels.filter(level => effort.includes(level));
  check(efforts.length, 'PROVIDER_UNAVAILABLE');
  return { ...limits, efforts };
}

// Только для настроек. При отправке Go заново сверяет каталог между двумя проверками квоты.
let cached: { expires: number; items: Limit[] } | undefined;
let loading: Promise<Limit[]> | undefined;
async function displayLimits() {
  if (cached && cached.expires > Date.now()) return cached.items;
  loading ??= goCatalogue().then(catalogue => {
    const items: Limit[] = [];
    for (const model of Object.keys(canonical) as GoModel[]) {
      try {
        const { output, efforts } = goCapabilities(catalogue, model);
        items.push({ id: `go:${model}`, maxOutputTokens: output, efforts });
      } catch { /* Отсутствие одной модели не скрывает остальные. */ }
    }
    if (items.length) cached = { items, expires: Date.now() + 30_000 };
    return items;
  }).catch(() => []).finally(() => { loading = undefined; });
  return loading;
}

export async function approvalModelLimits(ids: readonly ApprovalProfileId[]): Promise<readonly Limit[]> {
  const go = ids.some(id => id.startsWith('go:')) ? await displayLimits() : [];
  return ids.flatMap(id => {
    if (Object.hasOwn(responsesLimits, id)) return [responsesLimit(id)];
    const limit = go.find(item => item.id === id);
    return limit ? [{ ...limit, efforts: [...limit.efforts] }] : [];
  });
}
