import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callFreeModel } from '../src/free-agent.js';
import type { ModelCall } from '../src/go.js';
import { noteFreeLimit } from '../src/model-catalog.js';

const base = 'http://native-standin';
const model = 'local-vision';
const id = 'ses_watchdog';
const session = `/session/${id}`;

vi.mock('../src/model-catalog.js', () => ({
  runtimeUrl: () => 'http://native-standin',
  runtimeHeaders: () => ({}),
  freeRuntimeModel: async () => ({ variants: [], model: { vision: true } }),
  noteFreeLimit: vi.fn(),
}));

function request(deadline = Infinity): ModelCall {
  return { session: 'project', deadline, stage: 'planning',
    tools: [{ type: 'function', function: { name: 'furniture_apply', description: 'Operation', parameters: { type: 'object' } } }],
    messages: [{ role: 'user', content: 'Synthetic test input' }] };
}

function finalReply(fields: Record<string, unknown> = {}) {
  return { info: { role: 'assistant', sessionID: id, modelID: model, providerID: 'opencode', time: { completed: 1 }, finish: 'stop',
    structured: { width: 600 }, ...fields } };
}

function standin() {
  const routes: string[] = [];
  const fixture = {
    status: { type: 'busy' } as { type: string; message?: string; next?: number } | undefined,
    messages: [] as unknown[],
    submitted: undefined as Record<string, unknown> | undefined,
    stream: undefined as ReadableStreamDefaultController<Uint8Array> | undefined,
    routes,
    submitSignal: undefined as AbortSignal | null | undefined,
  };
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    const route = url.slice(base.length);
    const method = options?.method ?? 'GET';
    routes.push(method + ' ' + route);
    if (route === '/session' && method === 'POST') return Response.json({ id });
    if (route === '/event') {
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        fixture.stream = controller;
        options?.signal?.addEventListener('abort', () => controller.error(options.signal?.reason), { once: true });
      } });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (route === '/session/status') return Response.json(fixture.status ? { [id]: fixture.status } : {});
    if (route === session + '/message?limit=1' && method === 'GET') return Response.json(fixture.messages);
    if (method === 'POST' && (route === session + '/prompt_async' || route === session + '/message')) {
      fixture.submitted = JSON.parse(String(options?.body));
      fixture.submitSignal = options?.signal;
      if (route.endsWith('/prompt_async')) return new Response(null, { status: 204 });
      return new Promise<Response>((_, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
      });
    }
    if ((route === session && method === 'DELETE') || route === session + '/abort') return Response.json({});
    throw new Error(`Unexpected mocked request ${method} ${route}`);
  });
  return {
    fixture,
    event(type: string, properties: object) {
      fixture.stream!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type, properties })}\n\n`));
    },
  };
}

describe('Сессия модели OpenCode с таймером простоя', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('ждёт дольше пяти минут при дельтах своей сессии и берёт структурированный итог после завершения', async () => {
    const { fixture, event } = standin();
    const result = callFreeModel(request(), 'opencode/' + model);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.routes).toContain('POST ' + session + '/prompt_async');
    expect(fixture.submitted).toMatchObject({ model: { providerID: 'opencode', modelID: model }, format: { type: 'json_schema' } });
    expect(fixture.submitted).not.toHaveProperty('maxTokens');
    expect(fixture.submitted).not.toHaveProperty('maxOutputTokens');
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(95_000);
      event('message.part.delta', { sessionID: id, field: 'text', delta: 'fixture activity' });
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.submitSignal?.aborted).toBe(false);
    }
    expect(fixture.routes).not.toContain('GET ' + session + '/message?limit=1');
    fixture.status = undefined;
    fixture.messages = [finalReply()];
    await vi.advanceTimersByTimeAsync(2200);
    expect(await result).toMatchObject({ tool_calls: [{ function: { name: 'furniture_apply', arguments: '{"width":600}' } }] });
    expect(fixture.routes).toContain('DELETE ' + session);
    expect(fixture.routes).not.toContain('POST ' + session + '/abort');
  });

  it('отсекает простой даже при статусе busy, чужих дельтах и глобальном heartbeat', async () => {
    const { fixture, event } = standin();
    const result = callFreeModel(request(), 'opencode/' + model).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(140_000);
    event('server.heartbeat', {});
    event('message.part.delta', { sessionID: 'ses_other', field: 'text', delta: 'unrelated' });
    event('message.part.delta', { sessionID: id, field: 'text', delta: '' });
    event('session.status', { sessionID: id, status: { type: 'busy' } });
    event('message.part.updated', { part: { sessionID: 'ses_other', type: 'reasoning', text: 'unrelated' } });
    await vi.advanceTimersByTimeAsync(160_100);
    expect(await result).toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    expect(fixture.routes.slice(-2)).toEqual(['POST ' + session + '/abort', 'DELETE ' + session]);
  });

  it('соблюдает переданный конечный срок при активной короткой сессии', async () => {
    const { fixture, event } = standin();
    const result = callFreeModel(request(Date.now() + 1_000), 'opencode/' + model).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(980);
    event('message.part.delta', { sessionID: id, field: 'text', delta: 'fixture activity' });
    await vi.advanceTimersByTimeAsync(21);
    expect(await result).toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    expect(fixture.routes).toContain('POST ' + session + '/message');
    expect(fixture.routes.slice(-2)).toEqual(['POST ' + session + '/abort', 'DELETE ' + session]);
  });

  it('ждёт настоящую последнюю редакцию после краткого отсутствия статуса и сохраняет причину length', async () => {
    const { fixture } = standin();
    fixture.status = undefined;
    fixture.messages = [{ info: { role: 'user', sessionID: id } }];
    const result = callFreeModel(request(), 'opencode/' + model).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.routes.filter(route => route.endsWith('message?limit=1'))).toHaveLength(1);
    expect(fixture.routes).not.toContain('DELETE ' + session);
    fixture.messages = [finalReply({ sessionID: 'ses_other' })];
    await vi.waitFor(() => expect(fixture.routes.filter(route => route.endsWith('message?limit=1'))).toHaveLength(2), { timeout: 3200 });
    expect(fixture.routes).not.toContain('DELETE ' + session);
    fixture.messages = [finalReply({ finish: 'length', tokens: { output: 65_536 } })];
    await vi.advanceTimersByTimeAsync(2200);
    expect(await result).toMatchObject({ code: 'PROVIDER_OUTPUT_LIMIT', limit: { stage: 'planning', reportedOutputTokens: 65_536 } });
    expect(fixture.routes.at(-1)).toBe('DELETE ' + session);
  }, 7000);

  it('распознаёт квоту в статусе native retry и завершает только эту сессию', async () => {
    const { fixture } = standin();
    const next = Date.now() + 5000;
    fixture.status = { type: 'retry', message: 'Free usage exceeded', next };
    const result = callFreeModel(request(), 'opencode/' + model).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2200);
    expect(await result).toMatchObject({ code: 'PROVIDER_RATE_LIMIT' });
    expect(noteFreeLimit).toHaveBeenCalledWith('opencode/' + model, next);
    expect(fixture.routes.slice(-2)).toEqual(['POST ' + session + '/abort', 'DELETE ' + session]);
  });
});
