import { responsesLimit } from './approval3d-model-capabilities.js';
import type { ApprovalProfileId, ReasoningEffort } from './approval3d-model-profiles.js';
import { check, record, tokens, type ApprovalRequest } from './approval3d-model-transport-http.js';

function convert(message: unknown) {
  const { role, content } = record(message);
  if (role === 'assistant') return { role, content };
  const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content }];
  return {
    role, content: blocks.map(part => part.type === 'text'
      ? { type: 'input_text', text: part.text }
      : { type: 'input_image', image_url: part.image_url.url }),
  };
}

export const directOpenAiUrl = 'https://api.openai.com/v1';

// Адрес ретранслятора заменяет прямой только целиком: с прямым адресом секрет не нужен, с другим — обязателен.
export type OpenAiEndpoint = { baseUrl: string; relayKey?: string };

// Только печатные ASCII без учётных данных, параметров и фрагмента. Заглавные буквы, порт по умолчанию,
// завершающие слэши и точка FQDN нормализуются, путь версии обязателен.
export function openAiAddress(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[\x21-\x7e]+$/.test(value) || /[@?#]/.test(value)) return;
  let url: URL;
  try { url = new URL(value); } catch { return; }
  if (url.protocol !== 'https:') return;
  url.hostname = url.hostname.replace(/\.+$/, '');
  const path = url.pathname.replace(/\/+$/, '');
  return path ? url.origin + path : undefined;
}

export function openAiEndpoint(baseUrl: unknown, relayKey?: unknown): OpenAiEndpoint | undefined {
  const base = openAiAddress(baseUrl);
  if (!base) return;
  const direct = new URL(base).hostname === 'api.openai.com';
  if (direct ? relayKey !== undefined : !relayKey || typeof relayKey !== 'string' || !/^[\x21-\x7e]+$/.test(relayKey)) return;
  return { baseUrl: base, ...(direct ? {} : { relayKey: relayKey as string }) };
}

export function responsesRequest(profileId: ApprovalProfileId, messages: unknown[], effort: ReasoningEffort, endpoint: OpenAiEndpoint): ApprovalRequest {
  const { maxOutputTokens, efforts } = responsesLimit(profileId);
  check(efforts.includes(effort), 'PROVIDER_UNAVAILABLE');
  const model = profileId.split(':')[1];
  const body = JSON.stringify({
    model, store: false, text: { format: { type: 'json_object' } }, reasoning: { effort },
    max_output_tokens: maxOutputTokens, service_tier: 'default', input: messages.map(convert),
  });
  const { baseUrl, relayKey } = endpoint;
  return {
    body,
    send: (key, signal) => fetch(baseUrl + '/responses', {
      method: 'POST', redirect: 'error', body, signal,
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', ...(relayKey ? { 'x-pero-relay-key': relayKey } : {}) },
    }),
    async parse(reply) {
      check(!reply.stream);
      const data = reply.data;
      check(data.model === model, 'PROVIDER_MODEL_MISMATCH');
      check(data.store === undefined || data.store === false);
      check(data.max_output_tokens === undefined || data.max_output_tokens === maxOutputTokens);
      check(data.reasoning_effort === undefined || data.reasoning_effort === effort);
      if (data.reasoning != null) check(record(data.reasoning).effort === effort);
      if (data.status === 'incomplete' && data.incomplete_details != null)
        check(record(data.incomplete_details).reason !== 'max_output_tokens', 'PROVIDER_OUTPUT_LIMIT');
      check(data.status === 'completed' && data.service_tier === 'default' && data.error == null && data.incomplete_details == null);
      const usage = record(data.usage);
      const counts = tokens(usage.input_tokens, usage.output_tokens, usage.total_tokens, maxOutputTokens);
      check(Array.isArray(data.output));
      const messages = data.output.map(record).filter(item => {
        if (item.type !== 'reasoning') return true;
        check(item.status === undefined || item.status === 'completed');
        return false;
      });
      check(messages.length === 1);
      const { type, status, role, content, phase } = messages[0];
      check(phase == null || phase === 'final_answer');
      check(type === 'message' && status === 'completed' && role === 'assistant' && Array.isArray(content) && content.length === 1);
      const part = record(content[0]);
      check(part.type === 'output_text' && typeof part.text === 'string' && part.text.trim());
      return { text: part.text, ...counts };
    },
  };
}
