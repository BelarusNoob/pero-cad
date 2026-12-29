import { eventData } from '../../../../packages/web-model/src/provider-stream.js';
import { tokenCount } from '../../../../packages/web-model/src/model-limit.js';

export class TransportError extends Error {
  constructor(readonly code = 'PROVIDER_ERROR') {
    super('Не удалось подтвердить ответ выбранной модели.');
  }
}
export function check(value: unknown, code?: string): asserts value {
  if (!value) throw new TransportError(code);
}
export function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

// JSON.parse сворачивает эквивалентные ключи внутри каждого объекта. Как в parseAxesJson,
// сверяем число оставшихся полей с числом двоеточий вне строк, без повторной сериализации.
export function parseReplyObject(text: string) {
  let fields = 0, quoted = false;
  const parsed = JSON.parse(text, (_key, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) fields += Object.keys(value).length;
    return value;
  });
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') fields--;
  }
  check(fields === 0);
  return record(parsed);
}
export const maxReceiptTokens = 2_147_483_647;
export function tokens(input: unknown, output: unknown, total: unknown, maxOutput: number) {
  const inputTokens = tokenCount(input), outputTokens = tokenCount(output);
  check(inputTokens && outputTokens && outputTokens <= maxOutput && inputTokens + outputTokens <= maxReceiptTokens);
  check(total === inputTokens + outputTokens);
  return { inputTokens, outputTokens };
}

const errors = new Map([
  [401, 'PROVIDER_AUTH'], [403, 'PROVIDER_AUTH'], [408, 'PROVIDER_TIMEOUT'], [504, 'PROVIDER_TIMEOUT'],
  [413, 'PROVIDER_CONTEXT_LIMIT'], [429, 'PROVIDER_RATE_LIMIT'], [502, 'PROVIDER_UNAVAILABLE'], [503, 'PROVIDER_UNAVAILABLE'],
]);

// JSON и отдельное событие ограничены независимо от общего объёма служебных записей SSE.
const messageLimit = 16 * 1024 * 1024;
const streamLimit = 512 * 1024 * 1024;
export async function readReply(response: Response, signal: AbortSignal, streamOutputTokens?: number) {
  const type = response.headers.get('content-type')?.trim() ?? '';
  const format = /^(application\/json|text\/event-stream)(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.exec(type)?.[1]?.toLowerCase();
  const stream = format === 'text/event-stream';
  // До 1 КиБ на токен для повторяющихся полей события, включая идентификаторы и usage.
  const limit = stream && streamOutputTokens
    ? Math.min(streamLimit, Math.max(messageLimit, streamOutputTokens * 1024)) : messageLimit;
  if (!response.body || response.status !== 200 || response.redirected || !format || (stream && !streamOutputTokens)
      || Number(response.headers.get('content-length')) > limit) {
    void response.body?.cancel().catch(() => {});
    throw new TransportError(errors.get(response.status));
  }
  let bytes = 0;
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      check(bytes <= limit);
      utf8.decode(chunk, { stream: true });
      controller.enqueue(chunk);
    },
    flush() { utf8.decode(); },
  }), { signal });
  if (stream) return { stream: true as const, events: eventData(body, messageLimit, undefined, true) };
  return { stream: false as const, data: parseReplyObject(await new Response(body).text()) };
}

export type ApprovalRequest = {
  body: string;
  streamOutputTokens?: number;
  send: (key: string, signal: AbortSignal) => Promise<Response>;
  checkQuota?: () => void;
  parse: (reply: Awaited<ReturnType<typeof readReply>>) => Promise<{ text: string; inputTokens: number; outputTokens: number }>;
};
