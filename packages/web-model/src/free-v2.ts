import { setTimeout as delay } from 'node:timers/promises';
import { type freeRuntimeModel, noteFreeLimit, runtimeHeaders, runtimeUrl } from './model-catalog.js';
import type { ModelCall, ProviderMessage } from './go.js';
import type { PublicModelProgress } from './public-progress.js';
import type { createInferenceWatchdog } from './inference-watchdog.js';
import { eventData } from './provider-stream.js';
import { isRateLimitStatus, modelOutputLimit, providerRequestTooLarge, readProviderRejection, tokenCount } from './model-limit.js';
import { modelError } from './spec.js';

type Selection = Awaited<ReturnType<typeof freeRuntimeModel>>;
type Watchdog = ReturnType<typeof createInferenceWatchdog>;
type Tool = { name: string; parameters: Record<string, unknown>; description: string };
type Content = { type: string; text?: string; image_url?: { url: string } };
type Turn = { role: string; content?: string | Content[]; tool_calls?: unknown };
type NativeError = { type?: string; status?: number; message?: string; retryAfterMs?: number };
type NativeReply = {
  type?: string;
  model?: { id?: string; providerID?: string };
  time?: { completed?: number };
  finish?: string;
  error?: NativeError;
  retry?: { attempt?: number };
  tokens?: { output?: number };
  content?: { type?: string; text?: string }[];
};
type NativeEvent = {
  type?: string;
  data?: { sessionID?: string; inboxID?: string; assistantMessageID?: string; delta?: string; attempt?: number; at?: number; error?: NativeError };
};

const MAX_OVERLOAD_RETRIES = 3;
const WAIT_SLICE_MS = 25_000;
const FIRST_MESSAGE_BACKOFF_MS = 80;
const MAX_MESSAGE_BACKOFF_MS = 1280;
const TERMINAL_RECORD_GRACE_MS = 5_000;
const REQUEST_MS = 10_000;
const NOTE_PREFIX = 4096;
const TOOL_CONTRACT = 'PEROCAD_TOOL_CONTRACT: ';

function makePrompt(call: ModelCall, tools: Tool[], vision: boolean) {
  const parts: string[] = [];
  const files: { uri: string; name: string; source: { type: 'inline' } }[] = [];
  for (const message of call.messages as Turn[]) {
    if (typeof message.content === 'string') parts.push(message.role + ': ' + message.content);
    for (const item of Array.isArray(message.content) ? message.content : []) {
      if (item.type === 'text' && item.text) parts.push(message.role + ': ' + item.text);
      if (item.type !== 'image_url' || !item.image_url) continue;
      if (!vision) throw modelError('MODEL_UNAVAILABLE', 'Для фотографии нужна модель со зрением.');
      const uri = item.image_url.url;
      const mime = /^data:image\/(png|jpeg);base64,/.exec(uri)?.[1];
      if (!mime) throw modelError('MODEL_INVALID', 'Неверный формат изображения.');
      const name = 'reference-' + (files.length + 1) + (mime === 'png' ? '.png' : '.jpg');
      files.push({ uri, name, source: { type: 'inline' } });
      parts.push('Приложенное изображение: ' + name);
    }
    if (message.tool_calls) parts.push('Предыдущий результат операции: ' + JSON.stringify(message.tool_calls));
  }
  parts.push('Верни ровно один объект JSON вида {"name":"имя операции","arguments":{}}. ' +
    'Выбери имя из контракта, заполни arguments по JSON Schema выбранной операции. ' +
    'Формат действует и при одной операции. Не запускай инструменты OpenCode и не добавляй текст вне JSON.');
  parts.push(TOOL_CONTRACT + JSON.stringify(tools));
  return { text: parts.join('\n\n'), files };
}

function evidenceOfQuota(error?: NativeError) {
  return error?.type === 'provider.free-limit' || isRateLimitStatus(error?.status);
}

function overload(error: NativeError) {
  return error.status === 503 || error.type === 'provider.overloaded' ||
    /\b(?:overloaded|upstream overload|provider overload)\b/i.test(error.message ?? '');
}

function rateLimit(modelId: string, next?: number) {
  noteFreeLimit(modelId, next);
  return modelError('PROVIDER_RATE_LIMIT', 'OpenCode сообщил о лимите бесплатного доступа.');
}

function retryAt(error?: NativeError) {
  const value = error?.retryAfterMs;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 &&
    value < 366 * 24 * 3600_000 ? Date.now() + value : undefined;
}

function providerFailure(modelId: string, status?: number, error?: NativeError) {
  if (isRateLimitStatus(status) || evidenceOfQuota(error)) return rateLimit(modelId, retryAt(error));
  const code = error?.status ?? status;
  if (code === 401 || code === 403 || error?.type === 'provider.auth')
    return modelError('PROVIDER_AUTH', 'OpenCode отклонил запрос к бесплатной модели.');
  if (code === 408 || code === 504 || error?.type === 'provider.timeout')
    return modelError('PROVIDER_TIMEOUT', 'Время ответа бесплатной модели истекло.');
  if (error?.type === 'provider.context-limit' || error?.type === 'provider.context-overflow' ||
      providerRequestTooLarge(code, error))
    return modelError('PROVIDER_CONTEXT_LIMIT', 'Запрос превышает предел контекста выбранной модели.');
  if (error && overload(error))
    return modelError('MODEL_UNAVAILABLE', 'Выбранная бесплатная модель OpenCode перегружена.');
  return modelError('PROVIDER_UNAVAILABLE', 'OpenCode не вернул результат выбранной бесплатной модели.');
}

function parseCommand(text: string, tools: Tool[]): ProviderMessage['tool_calls'] {
  try {
    const decoded = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as {
      name?: unknown; arguments?: unknown;
    };
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded) || Object.keys(decoded).length !== 2 ||
        typeof decoded.name !== 'string' || !tools.some(tool => tool.name === decoded.name) ||
        !decoded.arguments || typeof decoded.arguments !== 'object' || Array.isArray(decoded.arguments)) return;
    return [{ id: 'cad-v2-result', type: 'function', function: {
      name: decoded.name, arguments: JSON.stringify(decoded.arguments),
    } }];
  } catch { return; }
}

function finalCommand(reply: NativeReply, call: ModelCall, modelId: string, model: string, tools: Tool[]): ProviderMessage {
  if (reply.model?.providerID !== 'opencode' || reply.model.id !== model)
    throw modelError('PROVIDER_MODEL_MISMATCH', 'OpenCode указал другую модель в ответе.');
  if (reply.error) throw providerFailure(modelId, undefined, reply.error);
  const content = (reply.content ?? []).filter(item => item.type === 'text').map(item => item.text ?? '').join('');
  const tool_calls = parseCommand(content, tools);
  if (reply.finish === 'length')
    throw modelOutputLimit({ stage: call.stage ?? call.live?.stage, allowedTools: tools.map(tool => tool.name) },
      { content, tool_calls }, tokenCount(reply.tokens?.output));
  if (!reply.time?.completed || reply.finish !== 'stop' || (reply.content ?? []).some(item => item.type === 'tool'))
    throw modelError('PROVIDER_ERROR', 'OpenCode завершил ответ без подтверждённого результата.');
  if (!tool_calls) throw modelError('MODEL_INVALID', 'Модель не вернула одну корректную команду CAD в JSON.');
  return { role: 'assistant', content: null, tool_calls };
}

async function readAdmission(response: Response, sessionId: string) {
  const { data } = await response.json() as { data?: { id?: string; sessionID?: string } };
  if (data?.sessionID === sessionId && typeof data.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(data.id)) return data.id;
}

function observe(
  base: string, headers: Record<string, string>, id: string, signal: AbortSignal,
  connected: () => void, onEvent: (event: NativeEvent) => void,
) {
  return (async () => {
    while (!signal.aborted) {
      try {
        const response = await fetch(base + '/api/event', { headers: { ...headers, accept: 'text/event-stream' },
          redirect: 'error', signal });
        connected();
        if (response.ok && response.body && response.headers.get('content-type')?.includes('text/event-stream')) {
          for await (const data of eventData(response.body)) {
            if (signal.aborted) return;
            let event: NativeEvent;
            try { event = JSON.parse(data) as NativeEvent; } catch { continue; }
            if (event?.data?.sessionID === id) onEvent(event);
          }
        } else await response.body?.cancel();
      } catch { connected(); }
      await delay(750, undefined, { signal, ref: false }).catch(() => {});
    }
  })();
}

export async function runFreeV2Session(
  call: ModelCall, modelId: string, selected: Selection, progress: PublicModelProgress | undefined,
  watchdog: Watchdog, beforePrompt: (model: string) => Promise<void>,
): Promise<ProviderMessage> {
  const base = runtimeUrl(), signal = watchdog.signal;
  signal.throwIfAborted();
  if (!base || !selected) throw modelError('MODEL_UNAVAILABLE', 'Выбранная модель отсутствует в каталоге OpenCode.');
  const model = modelId.slice('opencode/'.length);
  const effort = call.recovery?.reasoningEffort;
  if (effort && !selected.variants.includes(effort))
    throw modelError('MODEL_UNAVAILABLE', 'Модель не поддерживает выбранную глубину повторного вызова.');
  const variant = effort ?? selected.variant;
  const tools = (call.tools as { function: Tool }[]).map(tool => tool.function)
    .filter(tool => !call.forceTool || tool.name === call.forceTool);
  if (!tools.length) throw modelError('MODEL_INVALID', 'Для запроса отсутствует операция CAD.');
  const prompt = makePrompt(call, tools, selected.model.vision);
  const headers = { 'content-type': 'application/json', ...runtimeHeaders() };
  const request = (path: string, options: RequestInit = {}) => fetch(base + path,
    { ...options, headers, redirect: 'error', signal: options.signal ?? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]) });
  const startup = new AbortController();
  const observerSignal = AbortSignal.any([startup.signal, signal]);
  const terminalFailure = new AbortController();
  const resultSignal = AbortSignal.any([signal, terminalFailure.signal]);
  let id: string | undefined, watching: Promise<void> | undefined;
  let interrupt = false, retryError: ReturnType<typeof modelError> | undefined;
  let inboxId: string | undefined, cancelledInbox: string | undefined, succeededAt: number | undefined;
  const failExecution = (error: ReturnType<typeof modelError>) => {
    interrupt = false;
    terminalFailure.abort(error);
  };
  const cancellationError = () => modelError('PROVIDER_ERROR', 'OpenCode прервал выполнение запроса.');
  let prefix = '', messageID = '';
  try {
    const created = await request('/api/session', { method: 'POST', body: JSON.stringify({
      title: 'PERO · ' + model, agent: 'pero-cad', model: { providerID: 'opencode', id: model, ...(variant ? { variant } : {}) },
      permissions: [{ action: '*', resource: '*', effect: 'deny' }, { action: 'tool.use', resource: '*', effect: 'deny' }],
    }) });
    if (!created.ok) { await created.body?.cancel(); throw providerFailure(modelId, created.status); }
    const { data } = await created.json() as { data?: { id?: string } };
    if (!data?.id || !/^ses[a-zA-Z0-9_-]+$/.test(data.id)) throw providerFailure(modelId);
    id = data.id;
    const path = '/api/session/' + id;
    let connected!: () => void;
    const ready = new Promise<void>(resolve => { connected = resolve; });
    watching = observe(base, headers, id, observerSignal, connected, event => {
      const data = event.data!;
      if (interrupt) {
        if (event.type === 'session.execution.failed' && data.error)
          failExecution(providerFailure(modelId, undefined, data.error));
        if (event.type === 'session.execution.interrupted') failExecution(cancellationError());
        if (event.type === 'session.execution.succeeded') succeededAt ??= Date.now();
        if (event.type === 'session.inbox.cancelled' && typeof data.inboxID === 'string') {
          cancelledInbox = data.inboxID;
          if (cancelledInbox === inboxId) failExecution(cancellationError());
        }
      }
      if (event.type === 'session.retry.scheduled' && data.error) {
        const error = data.error;
        if (evidenceOfQuota(error)) retryError = rateLimit(modelId, retryAt(error) ?? data.at);
        else if (Number.isSafeInteger(data.attempt) && data.attempt! >= MAX_OVERLOAD_RETRIES && overload(error))
          retryError = providerFailure(modelId, undefined, error);
        if (retryError) watchdog.abort();
        return;
      }
      if (event.type === 'session.execution.started' || event.type === 'session.step.first-token' ||
          event.type === 'session.reasoning.delta' && data.delta) {
        watchdog.touch();
        progress?.thinking();
      }
      if (event.type !== 'session.text.delta' || typeof data.delta !== 'string' || !data.delta) return;
      watchdog.touch();
      if (!progress) return;
      progress.thinking();
      const streamID = data.assistantMessageID ?? '';
      if (messageID !== streamID) { messageID = streamID; prefix = ''; }
      prefix += data.delta.slice(0, NOTE_PREFIX - prefix.length);
      const action = /^\s*(?:```(?:json)?\s*)?\{\s*"name"\s*:\s*"([a-z0-9_]+)"\s*,\s*"arguments"\s*:\s*(\{[\s\S]*)$/u.exec(prefix);
      if (action && tools.some(tool => tool.name === action[1])) {
        progress.tool(action[1]);
        progress.partialArguments(action[1], action[2]);
      }
    });
    await Promise.race([ready, delay(1500, undefined, { signal, ref: false })]);
    signal.throwIfAborted();
    await beforePrompt(model);
    interrupt = true;
    const sent = await request(path + '/prompt', { method: 'POST', body: JSON.stringify(prompt),
      signal: AbortSignal.any([resultSignal, AbortSignal.timeout(REQUEST_MS)]) });
    if (sent.status !== 200) {
      if ([400, 413, 422].includes(sent.status)) {
        const rejection = await readProviderRejection(sent);
        if (providerRequestTooLarge(sent.status, rejection))
          throw modelError('PROVIDER_CONTEXT_LIMIT', 'OpenCode отклонил размер запроса или число изображений.');
      } else await sent.body?.cancel();
      throw providerFailure(modelId, sent.status);
    }
    inboxId = await readAdmission(sent, id);
    if (!inboxId) throw providerFailure(modelId);
    if (inboxId === cancelledInbox) failExecution(cancellationError());
    let backoff = FIRST_MESSAGE_BACKOFF_MS;
    for (;;) {
      resultSignal.throwIfAborted();
      const resultGrace = succeededAt === undefined ? WAIT_SLICE_MS : succeededAt + TERMINAL_RECORD_GRACE_MS - Date.now();
      const slice = AbortSignal.timeout(Math.max(1, Math.min(WAIT_SLICE_MS, resultGrace)));
      const waited = await request('/api/experimental/session/' + id + '/wait',
        { method: 'POST', signal: AbortSignal.any([resultSignal, slice]) }).catch(error => {
        if (slice.aborted && !resultSignal.aborted) return undefined;
        throw error;
      });
      if (!waited && succeededAt === undefined) continue;
      if (waited && waited.status !== 204) { await waited.body?.cancel(); throw providerFailure(modelId, waited.status); }
      const response = await request(path + '/message?limit=1&order=desc&type=assistant',
        { signal: AbortSignal.any([resultSignal, AbortSignal.timeout(REQUEST_MS)]) });
      if (!response.ok) { await response.body?.cancel(); throw providerFailure(modelId, response.status); }
      const { data: messages } = await response.json() as { data?: NativeReply[] };
      resultSignal.throwIfAborted();
      if (!Array.isArray(messages)) throw providerFailure(modelId);
      const reply = messages[0];
      if (reply?.type === 'assistant' && (reply.time?.completed || reply.error && !reply.retry)) {
        interrupt = false;
        return finalCommand(reply, call, modelId, model, tools);
      }
      // Native wait can see idle before the admitted prompt starts or before its result is visible.
      // These reads are not activity and do not extend the inference watchdog.
      if (succeededAt !== undefined && Date.now() >= succeededAt + TERMINAL_RECORD_GRACE_MS) {
        interrupt = false;
        throw providerFailure(modelId);
      }
      await delay(backoff, undefined, { signal: resultSignal });
      backoff = Math.min(MAX_MESSAGE_BACKOFF_MS, backoff * 2);
    }
  } catch (error) {
    throw retryError ?? terminalFailure.signal.reason ?? error;
  } finally {
    startup.abort();
    await watching;
    if (id) {
      const path = '/api/session/' + id;
      if (interrupt) await request(path + '/interrupt',
        { method: 'POST', signal: AbortSignal.timeout(2500) }).then(response => response.body?.cancel()).catch(() => {});
      await request(path, { method: 'DELETE', signal: AbortSignal.timeout(3500) })
        .then(response => response.body?.cancel()).catch(() => {});
    }
  }
}
