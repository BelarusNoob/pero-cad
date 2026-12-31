import {
  approvalProfiles as profiles, checkedApprovalInference, type ApprovalInference, type ApprovalProfile, type ApprovalProfileId,
  deepSeekId, isReasoningEffort, type ReasoningEffort,
} from '../../../../scripts/approval3d/model-profiles.js';
import { openAiAddress, openAiEndpoint, type OpenAiEndpoint } from './approval3d-model-openai.js';
import { WebError } from './types.js';

export { deepSeekId, isReasoningEffort };
export type { ApprovalInference, ApprovalProfile, ApprovalProfileId, ReasoningEffort };

function profile(value: unknown) {
  return profiles.find(item => item.id === value);
}

export function parseApprovalProfileId(value: unknown): ApprovalProfileId | undefined {
  if (value === undefined) return;
  const found = profile(value);
  if (!found) throw new WebError(400, 'Выберите модель ИИ из списка.');
  return found.id;
}

export function parseApprovalReasoningEffort(value: unknown, profileId?: ApprovalProfileId): ReasoningEffort | undefined {
  if (value === undefined) return;
  if (profile(profileId) && isReasoningEffort(value)) return value;
  throw new WebError(400, 'Выберите модель ИИ и допустимый уровень рассуждения.');
}

export function checkSavedReasoningEffort(value: unknown, profileId?: ApprovalProfileId): asserts value is ReasoningEffort | undefined {
  if (value !== undefined && (!profile(profileId) || !isReasoningEffort(value)))
    throw new WebError(500, 'Не удалось проверить сохранённый уровень рассуждения модели ИИ.');
}

export function parseApprovalInference(value: unknown): ApprovalInference | undefined {
  if (value === undefined) return;
  const inference = checkedApprovalInference(value);
  if (inference) return inference;
  throw new WebError(500, 'Не удалось проверить сохранённые данные о модели ИИ.');
}

export type OpenAiDailyLimit = number | 'unlimited';

export type ApprovalProfileConfig = {
  list(owner: string): ApprovalProfile[];
  connection(owner: string, id: ApprovalProfileId): {
    profile: ApprovalProfile; apiKey: string; dailyLimit?: OpenAiDailyLimit; endpoint?: OpenAiEndpoint;
  } | undefined;
};

function invalid(field: string, text = 'Проверьте настройку ' + field + ' для выбора модели ИИ.'): never {
  throw new Error(text);
}

function key(value: string | undefined, field: string) {
  if (!value || !/^[\x21-\x7e]+$/.test(value)) invalid(field);
  return value;
}

export function approvalProfileConfig(
  env: Record<string, string | undefined>, invites?: ReadonlyMap<string, string>,
): ApprovalProfileConfig | undefined {
  const values = env.PERO_APPROVAL3D_PROFILES?.trim();
  if (!values) return;
  const enabled = values.split(',').map(value => profile(value.trim()) ?? invalid('PERO_APPROVAL3D_PROFILES'));
  if (new Set(enabled).size !== enabled.length) invalid('PERO_APPROVAL3D_PROFILES');
  const owners = new Set<string>();
  for (const handle of (env.PERO_APPROVAL3D_PROFILE_OWNERS ?? '').split(',').map(value => value.trim())) {
    const owner = 'employee:' + handle;
    if (!/^[\p{L}\p{N}_.-]{1,80}$/u.test(handle) || owners.has(owner) || (invites && !invites.has(owner))) {
      invalid('PERO_APPROVAL3D_PROFILE_OWNERS');
    }
    owners.add(owner);
  }
  let openai: string | undefined;
  let go: string | undefined;
  let dailyLimit: OpenAiDailyLimit | undefined;
  let endpoint: OpenAiEndpoint | undefined;
  if (enabled.some(item => item.provider === 'openai')) {
    openai = key(env.PERO_APPROVAL3D_OPENAI_API_KEY, 'PERO_APPROVAL3D_OPENAI_API_KEY');
    const limit = env.PERO_APPROVAL3D_OPENAI_MAX_CALLS;
    if (limit === 'unlimited') dailyLimit = limit;
    else if (limit && /^(?:[1-9]\d{0,2}|1000)$/.test(limit)) dailyLimit = Number(limit);
    else invalid('PERO_APPROVAL3D_OPENAI_MAX_CALLS');
    // Адрес задаётся явно: без него включённый профиль OpenAI не запустится и прямого обращения не будет.
    const address = openAiAddress(env.PERO_APPROVAL3D_OPENAI_BASE_URL);
    if (!address) invalid('PERO_APPROVAL3D_OPENAI_BASE_URL');
    // С прямым адресом секрет не нужен, с другим адресом обязателен. Проверка общая с транспортом.
    const direct = new URL(address).hostname === 'api.openai.com';
    endpoint = openAiEndpoint(address, env.PERO_APPROVAL3D_OPENAI_RELAY_KEY);
    if (!endpoint) invalid('PERO_APPROVAL3D_OPENAI_RELAY_KEY', direct
      ? 'С адресом api.openai.com настройка PERO_APPROVAL3D_OPENAI_RELAY_KEY не используется.'
      : 'Для адреса ретранслятора нужна настройка PERO_APPROVAL3D_OPENAI_RELAY_KEY.');
  }
  if (enabled.some(item => item.provider === 'go')) {
    if (env.PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY !== '1') invalid('PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY');
    go = key(env.OPENCODE_GO_API_KEY, 'OPENCODE_GO_API_KEY');
  }
  // Значения ключей остаются в замыкании даже при сериализации всех настроек сайта.
  return {
    list: owner => owners.has(owner) ? enabled.map(item => ({ ...item })) : [],
    connection(owner, id) {
      const item = enabled.find(value => value.id === id);
      if (!item || !owners.has(owner)) return;
      const apiKey = item.provider === 'openai' ? openai : go;
      if (apiKey) return {
        profile: { ...item }, apiKey, dailyLimit: item.provider === 'openai' ? dailyLimit : undefined,
        ...(item.provider === 'openai' && endpoint ? { endpoint } : {}),
      };
    },
  };
}
