import { normalizeContext, type AssistantMessageEventStream, type Context, type Model } from '@earendil-works/pi-ai';
import { stream as chatStream } from '@earendil-works/pi-ai/api/openai-completions';
import { stream as responsesStream } from '@earendil-works/pi-ai/api/openai-responses';
import { readUsage } from '../usage/pricing.js';
import { goStream } from './go-stream.js';
import type { Outcome } from '../usage/types.js';
import type { Connection, Profile } from './types.js';

type TransportModel = Model<'openai-responses'> | Model<'openai-completions'>;

export function piModel(profile: Profile): TransportModel {
  const input: TransportModel['input'] = profile.images ? ['text', 'image'] : ['text'];
  const model = {
    id: profile.model, name: profile.model, provider: profile.provider, baseUrl: profile.baseUrl, input,
    reasoning: profile.reasoning !== undefined, maxTokens: profile.maxOutput, contextWindow: profile.contextWindow,
    // Pi требует числовые ставки. Для отчёта применяется только тариф из журнала PERO.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  // В Responses пропущенное strict превращает необязательные аргументы в обязательные.
  // Pi с этой возможностью отправляет явное strict:false и исходную схему инструмента.
  if (profile.protocol === 'responses') return { ...model, api: 'openai-responses', compat:{supportsStrictMode:true} };
  return {
    ...model, api: 'openai-completions',
    compat: {
      thinkingFormat: profile.thinkingFormat ?? 'openai', supportsReasoningEffort: true,
      ...(profile.provider==='opencode-go'?{supportsStore:false,supportsDeveloperRole:false}:{}),
      supportsUsageInStreaming: true, supportsFinishReason: true,
      maxTokensField: profile.thinkingFormat === 'deepseek' ? 'max_tokens' : 'max_completion_tokens',
    },
  };
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function startTransport(
  profile: Profile, connection: Connection, context: Context, signal?: AbortSignal, fetchImpl: typeof fetch = fetch,
): { stream: AssistantMessageEventStream; outcome: Promise<Outcome> } {
  const model = piModel(profile);
  const transcript = normalizeContext(context);
  const { protocol } = profile;
  const go=profile.provider==='opencode-go' && protocol==='chat'?goStream(profile,connection):undefined;
  let actualModel: string | null = null;
  let usage: Outcome['usage'] = null;
  let conflictingModel = false;
  let failed = false;
  let incomplete = false;

  // Pi вычитает кеш из входа и подставляет нули. Берём только исходные поля до преобразования.
  function observe(event: unknown) {
    const raw = object(event);
    if (!raw) return;
    if (raw.type === 'response.failed' || raw.type === 'error' || raw.error) failed = true;
    if (raw.type === 'response.incomplete') incomplete = true;
    const data = protocol === 'responses' ? object(raw.response) : raw;
    if (!data) return;
    go?.observe(data);
    const id=go && data.model==='opencode-go/'+model.id ? model.id : data.model;
    if (typeof id === 'string' && id.trim()) {
      if (actualModel !== null && actualModel !== id) conflictingModel = true;
      actualModel = id;
    }
    const choice = protocol === 'chat' && Array.isArray(data.choices) ? object(data.choices[0]) : undefined;
    const counts = data.usage ?? choice?.usage;
    if (counts != null) usage = readUsage(protocol, counts);
  }

  // SDK может подмешать заголовки из окружения процесса. Отправляем только данные этого подключения.
  const headers = new Headers(connection.headers);
  headers.set('content-type', 'application/json');
  headers.set('accept', 'text/event-stream');
  headers.set('authorization', 'Bearer ' + connection.apiKey);
  const options = {
    apiKey: connection.apiKey, signal, maxRetries: 0, cacheRetention: 'short' as const,
    maxTokens: profile.maxOutput, reasoningEffort: profile.reasoning, onProviderStreamEvent: observe,
    identity: { attribution: null },
    fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetchImpl(url, { ...init, headers, redirect: 'error' });
      if (!response.ok) failed = true;
      return response;
    },
  };
  const stream = model.api === 'openai-responses'
    ? responsesStream(model, transcript, { ...options, serviceTier: 'default' })
    : chatStream(model, transcript, options);
  const outcome = stream.result().then<Outcome>(message => {
    const result = { actualModel: conflictingModel ? null : actualModel, usage };
    if (signal?.aborted || message.stopReason === 'aborted') return { ...result, status: 'cancelled' };
    if (failed) return { ...result, status: 'failed' };
    if (message.stopReason === 'error' && !incomplete) return { ...result, status: 'unknown' };
    const complete = message.stopReason === 'stop' || message.stopReason === 'toolUse';
    const valid = complete && !incomplete && result.actualModel === model.id && (!go || go.valid);
    return { ...result, status: valid ? 'answered' : 'invalid' };
  });
  return { stream, outcome };
}
