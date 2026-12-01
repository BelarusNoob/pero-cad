import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callFreeModel } from '../src/free-agent.js';
import type { ModelCall } from '../src/go.js';
import { noteFreeLimit } from '../src/model-catalog.js';
import { withProviderReceipts, type ProviderCallReceipt } from '../src/provider-receipt.js';

const base = 'http://native-standin';
const model = 'local-vision';
const id = 'ses_watchdog';
const session = `/session/${id}`;

vi.mock('../src/model-catalog.js', () => ({
  runtimeUrl: () => 'http://native-standin',
  runtimeProtocol: () => 1,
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

type Status = {
  type: string; attempt?: number; message?: string; next?: number;
  statusCode?: string | number; action?: { reason?: string; statusCode?: string | number };
};

function standin() {
  const routes: string[] = [];
  const fixture = {
    status: { type: 'busy' } as Status | undefined,
    otherStatus: undefined as Status | undefined,
    statusHttp: 200,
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
    if (route === '/session/status') {
      if (fixture.statusHttp !== 200) return new Response(null, { status: fixture.statusHttp });
      return Response.json({ [id]: fixture.status, ses_other: fixture.otherStatus });
    }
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

  it('прерывает активный запрос бесплатной модели по сигналу клиента до конечного срока', async () => {
    const { fixture } = standin();
    const client = new AbortController();
    const result = callFreeModel({ ...request(Date.now() + 1_000), signal: client.signal }, 'opencode/' + model)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.routes).toContain('POST ' + session + '/message');
    client.abort();
    const immediate = fixture.submitSignal?.aborted;
    await vi.advanceTimersByTimeAsync(immediate ? 0 : 1_001);
    const outcome = await result;
    expect(immediate).toBe(true);
    expect(outcome).toMatchObject({ code: 'PROVIDER_CANCELLED' });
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

  it.each([{ message: 'Free usage exceeded' }, { statusCode: 429 }, { message: 'Upstream HTTP status 429' }])
  ('распознаёт квоту в первом native retry и завершает только эту сессию (%j)', async (reason) => {
    const { fixture } = standin();
    const next = Date.now() + 5000;
    fixture.status = { type: 'retry', attempt: 1, next, ...reason };
    const result = callFreeModel(request(), 'opencode/' + model).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2200);
    expect(await result).toMatchObject({ code: 'PROVIDER_RATE_LIMIT' });
    expect(noteFreeLimit).toHaveBeenCalledWith('opencode/' + model, next);
    expect(fixture.routes.slice(-2)).toEqual(['POST ' + session + '/abort', 'DELETE ' + session]);
  });

  it.each([
    { message: 'The upstream model is overloaded. Please retry later.' },
    { action: { statusCode: 503 } },
    { message: 'Upstream HTTP 503 Service Unavailable' },
  ])('после трёх попыток помечает явную перегрузку модели в receipt (%j)', async reason => {
    const { fixture } = standin();
    const receipts: ProviderCallReceipt[] = [];
    fixture.otherStatus = { type: 'retry', attempt: 10, ...reason };
    fixture.status = { type: 'retry', attempt: 1, ...reason };
    const result = withProviderReceipts(async row => { receipts.push(row); }, () =>
      callFreeModel(request(), 'opencode/' + model)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2200);
    fixture.status.attempt = 2;
    await vi.advanceTimersByTimeAsync(2200);
    expect(fixture.submitSignal?.aborted).toBe(false);
    fixture.status.attempt = 3;
    await vi.advanceTimersByTimeAsync(2200);
    expect(await result).toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    expect(noteFreeLimit).not.toHaveBeenCalled();
    expect(receipts.map(({ id, providerId, modelId, status, errorCode }) =>
      ({ id, providerId, modelId, status, errorCode }))).toEqual([
      { id: expect.any(String), providerId: 'opencode', modelId: model, status: 'running', errorCode: undefined },
      { id: receipts[0].id, providerId: 'opencode', modelId: model, status: 'failed', errorCode: 'MODEL_UNAVAILABLE' },
    ]);
    expect(fixture.routes.filter(route => route.endsWith('/abort'))).toEqual(['POST ' + session + '/abort']);
    expect(fixture.routes.at(-1)).toBe('DELETE ' + session);
  });

  it('не выдаёт HTTP 503 самого sidecar и неизвестный native retry за перегрузку или квоту модели', async () => {
    const { fixture } = standin();
    fixture.statusHttp = 503;
    const result = callFreeModel(request(), 'opencode/' + model);
    await vi.advanceTimersByTimeAsync(6600);
    fixture.statusHttp = 200;
    fixture.status = { type: 'retry', attempt: 8, statusCode: 400, message: 'Unexpected tool input shape' };
    await vi.advanceTimersByTimeAsync(4400);
    expect(fixture.submitSignal?.aborted).toBe(false);
    expect(noteFreeLimit).not.toHaveBeenCalled();
    fixture.status = undefined;
    fixture.messages = [finalReply()];
    await vi.advanceTimersByTimeAsync(2200);
    await expect(result).resolves.toMatchObject({ tool_calls: [{ function: { name: 'furniture_apply' } }] });
    expect(fixture.routes).not.toContain('POST ' + session + '/abort');
  });
});
