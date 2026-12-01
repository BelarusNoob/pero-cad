import { setTimeout as delay } from 'node:timers/promises';
import { freeRuntimeModel, runtimeUrl, runtimeHeaders, runtimeProtocol, noteFreeLimit } from './model-catalog.js';
import { modelError } from './spec.js';
import type { ModelCall, ProviderMessage, ReceiveProviderMessage } from './go.js';
import { beginProviderReceipt, type ProviderReceiptAttempt } from './provider-receipt.js';
import type { PublicModelProgress } from './public-progress.js';
import { eventData } from './provider-stream.js';
import { isProviderError, isRateLimitStatus, modelOutputLimit, tokenCount } from './model-limit.js';
import { createInferenceWatchdog, inferenceCancelled } from './inference-watchdog.js';
import { runFreeV2Session } from './free-v2.js';

const STATUS_POLL_MS = 2_200;
const SHORT_CALL_MS = 240_000;
const MAX_OVERLOAD_RETRIES = 3;
const ACTIVE_PARTS = new Set(['reasoning', 'text', 'tool', 'step-start', 'step-finish', 'compaction']);

type Fn = {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};
type Content = { type: string; text?: string; image_url?: { url: string } };
type Turn = {
  role: string;
  content?: string | Content[];
  tool_calls?: unknown;
};
type Reply = {
  info?: {
    role?: string;
    sessionID?: string;
    time?: { completed?: number };
    error?: { name?: string; data?: { message?: string; statusCode?: number } };
    structured?: unknown;
    modelID?: string;
    providerID?: string;
    finish?: string;
    tokens?: { output?: number };
  };
  parts?: {
    type: string;
    text?: string;
    synthetic?: boolean;
    ignored?: boolean;
    tool?: string;
    state?: { status?: string; input?: unknown };
  }[];
};
type SessionStatus = {
  type: string;
  attempt?: number;
  message?: string;
  next?: number;
  statusCode?: number | string;
  action?: { reason?: string; statusCode?: number | string };
};
type RequestOptions = { headers: Record<string, string>; redirect: 'error' };

async function watchSessionActivity(
  base: string,
  sessionId: string,
  common: RequestOptions,
  functions: Fn[],
  progress: PublicModelProgress | undefined,
  touch: () => void,
  signal: AbortSignal,
) {
  while (!signal.aborted) {
    try {
      const response = await fetch(base + '/event', {
        ...common,
        headers: { ...common.headers, accept: 'text/event-stream' },
        signal,
      });
      if (response.ok && response.body && response.headers.get('content-type')?.includes('text/event-stream')) {
        for await (const data of eventData(response.body)) {
          if (signal.aborted) return;
          let event;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }
          if (event?.type === 'message.part.delta') {
            const delta = event.properties;
            if (delta?.sessionID === sessionId && typeof delta.delta === 'string' && delta.delta.length) touch();
            continue;
          }
          if (event?.type !== 'message.part.updated') continue;
          const part = event.properties?.part;
          if (part?.sessionID !== sessionId || !ACTIVE_PARTS.has(part.type) || part.synthetic || part.ignored) continue;
          touch();
          if (part.type === 'reasoning') progress?.thinking();
          if (!progress || part.type !== 'tool' || part.tool !== 'StructuredOutput') continue;
          const payload = part.state?.input;
          if (!payload || typeof payload !== 'object') continue;
          const name = functions.length === 1 ? functions[0].function.name : payload.name;
          if (!functions.some((f) => f.function.name === name)) continue;
          progress.tool(name);
          progress.publicNote((functions.length === 1 ? payload : payload.arguments)?.public_note);
        }
      } else {
        await response.body?.cancel();
      }
    } catch {
      // An interrupted event stream can be reopened independently of the native session.
    }
    await delay(750, undefined, { signal, ref: false }).catch(() => {});
  }
}

async function pollSession(base: string, id: string, common: RequestOptions, signal: AbortSignal,
  observe: (status: SessionStatus | undefined) => void, collectReply: boolean): Promise<Reply> {
  for (let first = collectReply; ; first = false) {
    if (!first) await delay(STATUS_POLL_MS, undefined, { signal });
    let status: SessionStatus | undefined;
    try {
      const response = await fetch(base + '/session/status', {
        ...common, signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        continue;
      }
      status = ((await response.json()) as Record<string, SessionStatus>)[id];
    } catch {
      if (signal.aborted) signal.throwIfAborted();
      continue;
    }
    observe(status);
    signal.throwIfAborted();
    if (!collectReply || (status && status.type !== 'idle')) continue;

    // A newly enqueued session can briefly be absent from /session/status. An empty or user-only history is still pending.
    try {
      const response = await fetch(base + '/session/' + id + '/message?limit=1', { ...common, signal });
      if (!response.ok) {
        await response.body?.cancel();
        continue;
      }
      const messages = (await response.json()) as Reply[];
      const reply = Array.isArray(messages) ? messages.at(-1) : undefined;
      if (reply?.info?.sessionID === id && reply.info.role === 'assistant' &&
          (reply.info.time?.completed || reply.info.error)) return reply;
    } catch {
      if (signal.aborted) signal.throwIfAborted();
    }
  }
}
function textBody(m: string) {
  return { type: 'text', text: m };
}
function quotaMessage(detail: string) {
  return /free[_ -]?tier[_ -]?limit|free usage exceeded|rate[_ -]?limit|quota[_ -]?exceeded|insufficient[_ -]?quota|too many requests/i.test(detail);
}

function overloadMessage(detail: string) {
  return /\b(?:overload(?:ed)?|overloaded_error)\b|\b503\s+service unavailable\b/i.test(detail);
}

function failure(detail = '', status?: number) {
  if (isRateLimitStatus(status) || quotaMessage(detail))
    return modelError(
      'PROVIDER_RATE_LIMIT',
      'OpenCode сообщил о лимите бесплатного доступа. Редакция сохранена, платная модель не вызывалась.',
    );
  if (status === 401 || status === 403 || /ProviderAuthError|permission|forbidden|unauthoriz/i.test(detail))
    return modelError(
      'PROVIDER_AUTH',
      'OpenCode не разрешил запрос к выбранной бесплатной модели.',
    );
  if (status === 408 || status === 504)
    return modelError('PROVIDER_TIMEOUT', 'Время ответа бесплатной модели истекло.');
  return modelError(
    'PROVIDER_UNAVAILABLE',
    'Выбранная бесплатная модель сейчас не вернула результат через OpenCode.',
  );
}

function visibleText(msg: Reply) {
  return (msg.parts ?? []).filter((part) => part.type === 'text' && !part.synthetic && !part.ignored)
    .map((part) => part.text ?? '').join('');
}

type StructuredCall = { name: string; arguments: object };

function structuredAction(data: unknown, functions: Fn['function'][]): StructuredCall | undefined {
  const single = functions.length === 1;
  if (!single && (!data || typeof data !== 'object' || Array.isArray(data))) return undefined;
  const action = (single ? { name: functions[0].name, arguments: data } : data) as Partial<StructuredCall>;
  if (typeof action.name !== 'string' || !functions.some((item) => item.name === action.name) ||
      !action.arguments || typeof action.arguments !== 'object' || Array.isArray(action.arguments)) return undefined;
  return { name: action.name, arguments: action.arguments };
}

function toolCall(name: string, args: string) {
  return { id: 'cad-result', type: 'function', function: { name, arguments: args } };
}

function limitResponse(call: ModelCall, msg: Reply, functions: Fn['function'][]) {
  const tool = (msg.parts ?? []).find((part) => part.type === 'tool' && part.tool === 'StructuredOutput');
  const complete = structuredAction(msg.info?.structured, functions) ??
    (tool?.state?.status === 'completed' ? structuredAction(tool.state.input, functions) : undefined);
  const input = tool?.state?.input as { name?: unknown } | undefined;
  const observed = functions.length === 1 ? functions[0].name : typeof input?.name === 'string' ? input.name : '';
  return modelOutputLimit(
    { stage: call.stage ?? call.live?.stage, allowedTools: functions.map(({ name }) => name) },
    {
      content: visibleText(msg),
      tool_calls: complete ? [toolCall(complete.name, JSON.stringify(complete.arguments))] :
        tool ? [toolCall(observed, '')] : [],
    },
    tokenCount(msg.info?.tokens?.output),
  );
}
export async function callFreeModel(
  call: ModelCall,
  modelId: string,
  progress?: PublicModelProgress,
  receive?: ReceiveProviderMessage,
): Promise<ProviderMessage> {
  const watchdog = createInferenceWatchdog(call.deadline, call.signal);
  let attempt: ProviderReceiptAttempt | undefined;
  try {
    watchdog.throwIfCancelled();
    const beforePrompt = async (model: string) => {
      watchdog.throwIfCancelled();
      attempt = await beginProviderReceipt('opencode', model, call.stage ?? call.live?.stage);
      watchdog.throwIfCancelled();
    };
    const raw = runtimeProtocol() === 2
      ? await runFreeV2Session(call, modelId, await untilAbort(freeRuntimeModel(modelId), watchdog.signal), progress, watchdog, beforePrompt)
      : await runFreeSession(call, modelId, progress, watchdog, beforePrompt);
    watchdog.throwIfCancelled();
    const accepted = receive?.(raw, !!attempt);
    const receipt = attempt;
    attempt = undefined;
    await receipt?.complete(accepted?.validation ?? 'response-completed', { operation: accepted?.operation });
    watchdog.throwIfCancelled();
    return accepted?.message ?? raw;
  } catch (error) {
    const rejected = watchdog.abortedByCaller ? inferenceCancelled()
      : error instanceof Error && 'code' in error && error.code === 'RECEIPT_UNAVAILABLE' || isProviderError(error) ? error
      : watchdog.signal.aborted || Date.now() >= call.deadline
        ? modelError('PROVIDER_TIMEOUT', 'Время ответа бесплатной модели истекло.')
        : failure('');
    await attempt?.fail(rejected);
    throw rejected;
  } finally {
    watchdog.close();
  }
}

function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

async function runFreeSession(call: ModelCall, modelId: string, progress: PublicModelProgress | undefined,
  watchdog: ReturnType<typeof createInferenceWatchdog>, beforePrompt: (modelId: string) => Promise<void>): Promise<ProviderMessage> {
  const signal = watchdog.signal;
  signal.throwIfAborted();
  const selected = await untilAbort(freeRuntimeModel(modelId), signal),
    base = runtimeUrl();
  if (!selected || !base)
    throw modelError(
      'MODEL_UNAVAILABLE',
      'Выбранная бесплатная модель отсутствует в доступном каталоге OpenCode.',
    );
  const recoveryEffort = call.recovery?.reasoningEffort;
  if (recoveryEffort && !selected.variants.includes(recoveryEffort))
    throw modelError('MODEL_UNAVAILABLE', 'Бесплатная модель не поддерживает выбранную глубину повторного вызова.');
  const variant = recoveryEffort ?? selected.variant;
  const model = modelId.slice('opencode/'.length);
  const headers = { 'content-type': 'application/json', ...runtimeHeaders() };
  const fs = call.tools as Fn[],
    single = fs.length === 1;
  if (!fs.length) throw Error('CAD tool contract is empty.');
  const parts: object[] = [];
  const descriptions: string[] = [];
  for (const m of call.messages as Turn[]) {
    if (m.role === 'system' && typeof m.content === 'string') {
      descriptions.push(m.content);
      continue;
    }
    if (typeof m.content === 'string') parts.push(textBody(m.role + ': ' + m.content));
    if (Array.isArray(m.content))
      for (const item of m.content) {
        if (item.type === 'text' && item.text) parts.push(textBody(m.role + ': ' + item.text));
        else if (item.type === 'image_url' && item.image_url) {
          if (!selected.model.vision)
            throw modelError(
              'MODEL_UNAVAILABLE',
              'Для фотографии требуется модель со зрением или явно выбранный текстовый режим.',
            );
          const url = item.image_url.url,
            mime = url.match(/^data:(image\/(?:png|jpeg));base64,/)?.[1];
          if (!mime) throw modelError('MODEL_INVALID', 'Неверный формат изображения.');
          parts.push({
            type: 'file',
            mime,
            url,
            filename: mime === 'image/png' ? 'reference.png' : 'reference.jpg',
          });
        }
      }
    if (m.tool_calls) parts.push(textBody('Предыдущий результат: ' + JSON.stringify(m.tool_calls)));
  }
  const functions = fs.map((f) => f.function);
  const schema = single
    ? functions[0].parameters
    : {
        type: 'object',
        properties: {
          name: { type: 'string', enum: functions.map((f) => f.name) },
          arguments: { type: 'object', additionalProperties: true },
        },
        required: ['name', 'arguments'],
        additionalProperties: false,
      };
  const context =
    descriptions.join('\n') +
    '\nПользователь работает через официальный OpenCode. Сформируй один структурированный результат для CAD. ' +
    (single
      ? 'Верни аргументы ' + functions[0].name + ' по схеме.'
      : 'Верни объект {name,arguments}. Разрешённые сигнатуры: ' + JSON.stringify(functions));
  const common = { headers, redirect: 'error' as const };
  let id: string | undefined;
  let retryError: ReturnType<typeof modelError> | undefined;
  const observers = new AbortController();
  const observerSignal = AbortSignal.any([observers.signal, signal]);
  let watching: Promise<void> | undefined, polling: Promise<unknown> | undefined;
  const observe = (status: SessionStatus | undefined) => {
    if (status?.type === 'busy') progress?.thinking();
    if (status?.type !== 'retry') return;
    const detail = (status.action?.reason ?? '') + ' ' + (status.message ?? '');
    const code = status.action?.statusCode ?? status.statusCode ??
      /\bHTTP(?:\/\d(?:\.\d)?)?(?:\s+(?:status|error))?\s*[:=]?\s*(429|503)\b/i.exec(detail)?.[1];
    if (isRateLimitStatus(code) || quotaMessage(detail)) {
      noteFreeLimit(modelId, status.next);
      retryError = failure('', 429);
    } else if (typeof status.attempt === 'number' && Number.isSafeInteger(status.attempt) && status.attempt >= MAX_OVERLOAD_RETRIES &&
      (code === 503 || code === '503' || overloadMessage(detail))) {
      retryError = modelError('MODEL_UNAVAILABLE', 'Выбранная бесплатная модель OpenCode перегружена. Попробуйте другую модель или повторите запрос позже.');
    }
    if (retryError) watchdog.abort();
  };
  try {
    const created = await fetch(base + '/session', {
      ...common,
      method: 'POST',
      signal,
      body: JSON.stringify({
        title: 'PERO · ' + model,
        agent: 'pero-cad',
        permission: [{ permission: '*', pattern: '*', action: 'deny' }],
      }),
    });
    if (!created.ok) {
      if (isRateLimitStatus(created.status)) noteFreeLimit(modelId);
      throw failure('', created.status);
    }
    const session = (await created.json()) as { id?: string };
    if (!session.id || !/^ses[a-zA-Z0-9_-]+$/.test(session.id)) throw failure('');
    id = session.id;
    watchdog.touch();
    const path = base + '/session/' + id;
    watching = watchSessionActivity(base, id, common, fs, progress, () => watchdog.touch(), observerSignal);
    // POST /message can leave a connection idle until the full result. Short explicit deadlines fit inside fetch's own timeout.
    const synchronous = call.deadline - Date.now() <= SHORT_CALL_MS;
    if (synchronous) polling = pollSession(base, id, common, observerSignal, observe, false).catch(() => {});
    const body = JSON.stringify({
      model: { providerID: 'opencode', modelID: model },
      agent: 'pero-cad', ...(variant ? { variant } : {}), system: context,
      format: { type: 'json_schema', schema, retryCount: 1 }, parts,
    });
    signal.throwIfAborted();
    await beforePrompt(model);
    const result = await fetch(path + (synchronous ? '/message' : '/prompt_async'), {
      ...common,
      method: 'POST',
      signal,
      body,
    });
    if (!result.ok) {
      if (isRateLimitStatus(result.status)) {
        noteFreeLimit(modelId);
        throw failure('', result.status);
      }
      const detail = (await result.text()).slice(0, 500);
      if (quotaMessage(detail)) noteFreeLimit(modelId);
      throw failure(detail, result.status);
    }
    if (!synchronous && result.status !== 204) {
      await result.body?.cancel();
      throw failure('unexpected async response');
    }
    const msg = synchronous ? (await result.json()) as Reply : await pollSession(base, id, common, observerSignal, observe, true);
    signal.throwIfAborted();
    const error = msg.info?.error;
    const status = error?.data?.statusCode;
    const detail = (error?.name ?? '') + ' ' + (error?.data?.message ?? '');
    if (isRateLimitStatus(status)) {
      noteFreeLimit(modelId);
      throw failure(detail, status);
    }
    if (msg.info?.finish === 'length' || error?.name === 'MessageOutputLengthError')
      throw limitResponse(call, msg, functions);
    if (error) {
      if (quotaMessage(detail)) noteFreeLimit(modelId);
      throw failure(detail, status);
    }
    if (/^(?:error|content[-_]filter|cancelled|canceled|abort(?:ed)?)$/u.test(msg.info?.finish ?? ''))
      throw modelError('PROVIDER_ERROR', 'OpenCode завершил вывод без доступного результата.');
    if (msg.info?.modelID !== model || msg.info?.providerID !== 'opencode')
      throw modelError('PROVIDER_MODEL_MISMATCH', 'OpenCode указал другую модель в ответе.');
    let data: unknown = msg.info.structured;
    if (data === undefined || data === null) {
      try {
        data = JSON.parse(visibleText(msg).replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
      } catch {
        throw modelError('MODEL_INVALID', 'Модель не вернула корректные параметры операции CAD.');
      }
    }
    const action = structuredAction(data, functions);
    if (!action) throw modelError('MODEL_INVALID', 'Модель не заполнила параметры операции CAD.');
    return {
      role: 'assistant',
      content: null,
      tool_calls: [toolCall(action.name, JSON.stringify(action.arguments))],
    };
  } catch (error) {
    throw retryError ?? error;
  } finally {
    observers.abort();
    const aborted = signal.aborted;
    await Promise.all([watching, polling]);
    if (id) {
      const path = base + '/session/' + id;
      if (aborted)
        await fetch(path + '/abort', {
          ...common,
          method: 'POST',
          signal: AbortSignal.timeout(2500),
        }).catch(() => {});
      await fetch(path, {
        ...common,
        method: 'DELETE',
        signal: AbortSignal.timeout(3500),
      }).catch(() => {});
    }
  }
}
