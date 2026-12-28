import { modelError } from './spec.js';
import {
  hasRateLimitCode,
  MAX_GO_RESPONSE_CHARS,
  modelOutputLimit,
  type OutputLimitContext,
} from './model-limit.js';
import type { ProviderMessage } from './go.js';
import { readProviderUsage, type ProviderUsage } from './provider-receipt.js';
import { publicNotePrefixChars, type PublicModelProgress } from './public-progress.js';

/** Decode SSE framing independently of HTTP chunks, including CRLF and multiline data. */
export async function* eventData(
  body: ReadableStream<Uint8Array>,
  maxEventChars = 4_000_000,
  transportEnded?: () => void,
  strict = false,
): AsyncGenerator<string> {
  const reader = body.getReader(),
    decoder = new TextDecoder();
  let buffer = '',
    lines: string[] = [],
    size = 0,
    eof = false,
    scanned = 0;
  let named = false;
  const invalidEvent = () => modelError('PROVIDER_ERROR', 'Поток содержит неверное или незавершённое событие.');
  function line(s: string): string | undefined {
    if (!s) {
      if (named && !lines.length) throw invalidEvent();
      named = false;
      const data = lines.length ? lines.join('\n') : undefined;
      lines = [];
      size = 0;
      return data;
    }
    if (s.startsWith('data:') || s === 'data') {
      const data = s.slice(5).replace(/^ /, '');
      size += data.length + 1;
      if (size > maxEventChars)
        throw modelError('PROVIDER_ERROR', 'Событие провайдера слишком велико.');
      lines.push(data);
    } else if (strict && !s.startsWith(':')) {
      // Поток одноразовый. Параметры переподключения SSE не участвуют в проверке ответа.
      if (/^(?:id|retry)(?::|$)/.test(s)) return;
      if (named || !/^event: ?message$/.test(s)) throw invalidEvent();
      named = true;
    }
  }
  try {
    while (!eof) {
      const next = await reader.read();
      eof = !!next.done;
      if (eof) transportEnded?.();
      buffer += decoder.decode(next.value, { stream: !eof });
      let start = 0;
      for (let i = scanned; i < buffer.length; i++) {
        const c = buffer[i];
        if (c !== '\n' && c !== '\r') continue;
        if (c === '\r' && i === buffer.length - 1 && !eof) break;
        const data = line(buffer.slice(start, i));
        if (c === '\r' && buffer[i + 1] === '\n') i++;
        start = i + 1;
        if (data !== undefined) yield data;
      }
      buffer = buffer.slice(start);
      scanned = !eof && buffer.endsWith('\r') ? buffer.length - 1 : buffer.length;
      if (buffer.length > maxEventChars)
        throw modelError('PROVIDER_ERROR', 'Слишком длинное событие провайдера.');
    }
    // В строгом режиме завершает событие только пустая строка, даже для [DONE].
    if (strict && (buffer || lines.length || named)) throw invalidEvent();
    if (buffer) line(buffer);
    const last = line('');
    if (last !== undefined) yield last;
  } finally {
    transportEnded?.();
    if (!eof) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

type WireCall = { index?: number; id?: string; function?: { name?: string; arguments?: string } };
type WireChunk = {
  model?: unknown;
  error?: unknown;
  usage?: unknown;
  choices?: {
    index?: number;
    finish_reason?: string | null;
    delta?: {
      content?: string;
      reasoning_content?: unknown;
      reasoning?: unknown;
      tool_calls?: WireCall[];
    };
  }[];
};

export function checkGoFinish(reason: string | null | undefined) {
  if (reason && reason !== 'stop' && reason !== 'tool_calls' && reason !== 'function_call')
    throw modelError('PROVIDER_ERROR', 'OpenCode Go завершил вывод без доступного результата.');
}

export async function readGoStream(
  body: ReadableStream<Uint8Array>,
  progress?: PublicModelProgress,
  limit: OutputLimitContext = {},
  onProgress?: () => void,
  checkModel?: (model: unknown) => void,
  onUsage?: (usage: ProviderUsage) => void,
  transportEnded?: () => void,
): Promise<ProviderMessage> {
  const calls = new Map<number, { id: string; name: string; args: string[]; notePrefix: string }>();
  const content: string[] = [];
  let responseChars = 0;
  let done = false,
    finish: string | null = null;
  let reportedTokens: number | undefined;
  const output = (): ProviderMessage => ({
    role: 'assistant',
    content: content.join('') || null,
    tool_calls: [...calls]
      .sort(([a], [b]) => a - b)
      .map(([, c]) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.args.join('') },
      })),
  });
  function append(chunks: string[], value: string) {
    if (!value) return;
    responseChars += value.length;
    if (responseChars > MAX_GO_RESPONSE_CHARS)
      throw modelError('PROVIDER_ERROR', 'Ответ модели слишком велик для передачи.');
    chunks.push(value);
  }
  for await (const data of eventData(body, MAX_GO_RESPONSE_CHARS, transportEnded)) {
    if (data.trim() === '[DONE]') {
      done = true;
      break;
    }
    let chunk: WireChunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      throw modelError('PROVIDER_ERROR', 'Не удалось прочитать поток OpenCode Go.');
    }
    if (!chunk || typeof chunk !== 'object')
      throw modelError('PROVIDER_ERROR', 'Не удалось прочитать поток OpenCode Go.');
    if (chunk.error) {
      if (hasRateLimitCode(chunk.error))
        throw modelError(
          'PROVIDER_RATE_LIMIT',
          'Достигнут лимит OpenCode Go. Исходная редакция сохранена.',
        );
      throw modelError('PROVIDER_ERROR', 'OpenCode Go прервал передачу результата.');
    }
    checkModel?.(chunk.model);
    const usage = readProviderUsage(chunk.usage);
    if (usage) {
      reportedTokens = usage.completionTokens ?? reportedTokens;
      onUsage?.(usage);
    }
    const choice = chunk.choices?.find((c) => (c.index ?? 0) === 0);
    if (!choice) continue;
    const d = choice.delta;
    if (
      d?.content ||
      d?.reasoning_content ||
      d?.reasoning ||
      d?.tool_calls?.some((part) => part.id || part.function?.name || part.function?.arguments)
    ) {
      onProgress?.();
      progress?.received();
    }
    if (d?.reasoning_content || d?.reasoning) progress?.thinking();
    if (typeof d?.content === 'string') append(content, d.content);
    for (const part of d?.tool_calls ?? []) {
      const index = part.index ?? 0;
      if (!Number.isInteger(index) || index < 0 || index > 31)
        throw modelError('PROVIDER_ERROR', 'Некорректный индекс операции провайдера.');
      let call = calls.get(index);
      if (!call) {
        call = { id: '', name: '', args: [], notePrefix: '' };
        calls.set(index, call);
      }
      if (part.id && part.id !== call.id) call.id += part.id;
      if (part.function?.name && part.function.name !== call.name) call.name += part.function.name;
      if (call.id.length > 512 || call.name.length > 160)
        throw modelError('PROVIDER_ERROR', 'Некорректная операция провайдера.');
      progress?.tool(call.name);
      if (typeof part.function?.arguments === 'string') {
        const fragment = part.function.arguments;
        append(call.args, fragment);
        if (progress && call.notePrefix.length < publicNotePrefixChars) {
          call.notePrefix += fragment.slice(0, publicNotePrefixChars - call.notePrefix.length);
          progress.partialArguments(call.name, call.notePrefix);
        }
      }
    }
    if (choice.finish_reason !== 'length') checkGoFinish(choice.finish_reason);
    if (choice.finish_reason) finish = choice.finish_reason;
  }
  if (finish === 'length') throw modelOutputLimit(limit, output(), reportedTokens);
  if (!done && finish !== 'tool_calls' && finish !== 'stop')
    throw modelError(
      'PROVIDER_UNAVAILABLE',
      'Соединение с OpenCode Go оборвалось до получения результата.',
    );
  return output();
}
