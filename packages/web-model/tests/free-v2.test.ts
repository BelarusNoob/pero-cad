import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callModel, type ModelCall } from '../src/go.js';
import { noteFreeLimit } from '../src/model-catalog.js';
import { furnitureTool } from '../src/model-steps.js';
import { withProviderReceipts, type ProviderCallReceipt } from '../src/provider-receipt.js';

const base = 'http://native-v2';
const model = 'qa-vision';
const id = 'ses_qav2';
const path = '/api/session/' + id;
const wait = '/api/experimental/session/' + id + '/wait';
const output = { name: 'furniture_apply', arguments: { width: 600 } };

vi.mock('../src/model-catalog.js', () => ({
  DEFAULT_WEB_MODEL: 'opencode-go/glm-5.3-flash',
  runtimeProtocol: () => 2,
  runtimeUrl: () => 'http://native-v2',
  runtimeHeaders: () => ({ authorization: 'Basic fixture-auth' }),
  freeRuntimeModel: async () => ({ model: { vision: true }, variants: ['high', 'low'], variant: 'high' }),
  noteFreeLimit: vi.fn(),
}));

function request(overrides: Partial<ModelCall> = {}): ModelCall {
  return {
    modelId: 'opencode/' + model, stage: 'planning', session: 'synthetic-only', deadline: Infinity,
    messages: [
      { role: 'system', content: 'Manufacturing fixture' },
      { role: 'user', content: [
        { type: 'text', text: '600 mm' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
      ] },
    ],
    tools: [furnitureTool('furniture_apply', 'Build', z.object({ width: z.number() }).strict())],
    ...overrides,
  };
}

function assistant(overrides: Record<string, unknown> = {}) {
  return { type: 'assistant', id: 'msg_qav2', model: { providerID: 'opencode', id: model }, time: { completed: 1 },
    finish: 'stop', content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: JSON.stringify(output) }],
    ...overrides };
}

function native(reply = assistant(), hold = false) {
  const routes: string[] = [];
  let subscriber: ReadableStreamDefaultController<Uint8Array> | undefined;
  let releaseWait: (() => void) | undefined;
  const fixture = { created: undefined as any, prompt: undefined as any, routes, promptHttp: 200, waitHttp: 204,
    admissionSessionId: id, results: [] as unknown[][] };
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    expect(url.startsWith(base)).toBe(true);
    const route = url.slice(base.length), method = options?.method ?? 'GET';
    routes.push(method + ' ' + route);
    expect(new Headers(options?.headers).get('authorization')).toBe('Basic fixture-auth');
    if (route === '/api/session') {
      fixture.created = JSON.parse(String(options?.body));
      return Response.json({ data: { id } });
    }
    if (route === '/api/event') {
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        subscriber = controller;
        options?.signal?.addEventListener('abort', () => controller.error(options?.signal?.reason), { once: true });
      } });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (route === path + '/prompt') {
      fixture.prompt = JSON.parse(String(options?.body));
      return Response.json({ data: { id: 'inbox_qav2', sessionID: fixture.admissionSessionId, type: 'user' } },
        { status: fixture.promptHttp });
    }
    if (route === wait) {
      if (hold) await new Promise<void>((resolve, reject) => {
        releaseWait = resolve;
        options?.signal?.addEventListener('abort', () => reject(options?.signal?.reason), { once: true });
      });
      return new Response(null, { status: fixture.waitHttp });
    }
    if (route === path + '/message?limit=1&order=desc&type=assistant')
      return Response.json({ data: fixture.results.shift() ?? [reply], cursor: {} });
    if (route === path + '/interrupt') return Response.json({ interrupted: true });
    if (route === path && method === 'DELETE') return new Response(null, { status: 204 });
    throw new Error('Unexpected V2 request');
  });
  return {
    fixture,
    finish: () => releaseWait?.(),
    event: (type: string, data: Record<string, unknown>) => subscriber!.enqueue(
      new TextEncoder().encode('data: ' + JSON.stringify({ type, data }) + '\n\n')),
  };
}

function captured(input = request()) {
  const calls: ProviderCallReceipt[] = [];
  return { calls, result: withProviderReceipts(async receipt => { calls.push(receipt); }, () => callModel(input)) };
}

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('OpenCode native 2.4.1 CAD transport', () => {
  it('sends the image and only the selected CAD schema, verifies actual model and closes a completed receipt', async () => {
    const { fixture, finish, event } = native(assistant(), true);
    const report = vi.fn();
    const second = furnitureTool('furniture_clarify', 'Clarify', z.object({ text: z.string() }));
    const input = request({ live: { stage: 'planning', key: 'planning', report }, forceTool: 'furniture_apply' });
    input.tools.push(second);
    const { result, calls } = captured(input);
    await vi.waitFor(() => expect(fixture.routes).toContain('POST ' + wait));
    expect(fixture.created).toMatchObject({ agent: 'pero-cad',
      model: { providerID: 'opencode', id: model, variant: 'high' },
      permissions: [{ action: '*', resource: '*', effect: 'deny' }, { action: 'tool.use', resource: '*', effect: 'deny' }],
    });
    expect(fixture.prompt.files).toEqual([{ name: 'reference-1.png', source: { type: 'inline' }, uri: 'data:image/png;base64,AA==' }]);
    const contract = JSON.parse(fixture.prompt.text.split('PEROCAD_TOOL_CONTRACT: ').at(-1));
    expect(contract.map((tool: { name: string }) => tool.name)).toEqual(['furniture_apply']);
    expect(fixture.prompt).not.toHaveProperty('format');
    expect(fixture.prompt).not.toHaveProperty('maxOutputTokens');
    event('session.reasoning.delta', { sessionID: id, assistantMessageID: 'msg_qav2', delta: 'private' });
    event('session.text.delta', { sessionID: id, assistantMessageID: 'msg_qav2',
      delta: '{"name":"furniture_apply","arguments":{"public_note":"Проверяю ширину шкафа 600 мм","width":600}}' });
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(expect.objectContaining({ updateKey: 'planning-note' })));
    expect(JSON.stringify(report.mock.calls)).not.toContain('private');
    finish();
    const response = await result;
    expect(response.tool_calls?.[0].function).toEqual({ name: 'furniture_apply', arguments: '{"width":600}' });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ id: calls[0].id, providerId: 'opencode', modelId: model,
      status: 'completed', validation: 'command-validated' });
    expect(fixture.routes).not.toContain('POST ' + path + '/interrupt');
    expect(fixture.routes.at(-1)).toBe('DELETE ' + path);
  });

  it.each([
    [assistant({ model: { providerID: 'opencode', id: 'other' } }), 'PROVIDER_MODEL_MISMATCH'],
    [assistant({ content: [{ type: 'text', text: 'ordinary prose' }] }), 'MODEL_INVALID'],
    [assistant({ error: { type: 'provider.free-limit', status: 429, retryAfterMs: 120_000, message: 'secret-like raw data' } }), 'PROVIDER_RATE_LIMIT'],
  ])('preserves a failed receipt instead of accepting a bad native result (%#)', async (reply, code) => {
    const { fixture } = native(reply);
    const { result, calls } = captured();
    const thrown = await result.catch(error => error);
    expect(thrown).toMatchObject({ code });
    expect(JSON.stringify(calls)).not.toContain('secret-like');
    expect(calls.at(-1)).toMatchObject({ status: 'failed', errorCode: code, providerId: 'opencode', modelId: model });
    expect(fixture.routes.at(-1)).toBe('DELETE ' + path);
    if (code === 'PROVIDER_RATE_LIMIT')
      expect(noteFreeLimit).toHaveBeenCalledWith('opencode/' + model, expect.any(Number));
    else expect(noteFreeLimit).not.toHaveBeenCalled();
  });

  it('прерывает ожидание ответа по сигналу клиента и фиксирует отмену в receipt', async () => {
    const { fixture, finish } = native(assistant(), true);
    const client = new AbortController();
    const { result, calls } = captured(request({ signal: client.signal }));
    const outcome = result.catch((error: unknown) => error);
    await vi.waitFor(() => expect(fixture.routes).toContain('POST ' + wait));
    client.abort();
    finish();
    expect(await outcome).toMatchObject({ code: 'PROVIDER_CANCELLED' });
    expect(calls.at(-1)).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_CANCELLED' });
    expect(fixture.routes).not.toContain('GET ' + path + '/message?limit=1&order=desc&type=assistant');
    expect(fixture.routes.slice(-2)).toEqual(['POST ' + path + '/interrupt', 'DELETE ' + path]);
  });

  it('records a response without command validation when arguments need repair by the planner', async () => {
    native(assistant({ content: [{ type: 'text', text: '{"name":"furniture_apply","arguments":{"width":"bad"}}' }] }));
    const { result, calls } = captured();
    await expect(result).resolves.toMatchObject({ tool_calls: [{ function: { name: 'furniture_apply' } }] });
    expect(calls.at(-1)).toMatchObject({ status: 'completed', validation: 'response-completed' });
  });

  it('ignores another session and interrupts exactly its own after the third native overload retry', async () => {
    const { fixture, event } = native(assistant(), true);
    const { result, calls } = captured();
    const failed = result.catch(error => error);
    await vi.waitFor(() => expect(fixture.routes).toContain('POST ' + wait));
    const retry = (sessionID: string, attempt: number) =>
      event('session.retry.scheduled', { sessionID, attempt, error: { type: 'provider.api', status: 503 } });
    retry('ses_foreign', 300);
    retry(id, 2);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(fixture.routes).not.toContain('POST ' + path + '/interrupt');
    retry(id, 3);
    expect(await failed).toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    expect(noteFreeLimit).not.toHaveBeenCalled();
    expect(calls.at(-1)).toMatchObject({ status: 'failed', errorCode: 'MODEL_UNAVAILABLE' });
    expect(fixture.routes.slice(-2)).toEqual(['POST ' + path + '/interrupt', 'DELETE ' + path]);
    expect(fixture.routes).not.toContain('POST /api/session/ses_foreign/interrupt');
  });

  it('classifies a 503 from the sidecar wait endpoint as transport failure', async () => {
    const { fixture } = native();
    fixture.waitHttp = 503;
    const { result, calls } = captured();
    await expect(result).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(noteFreeLimit).not.toHaveBeenCalled();
    expect(calls.at(-1)).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_UNAVAILABLE' });
  });

  it('uses a typed execution failure from the correct session when there is no assistant record', async () => {
    const { fixture, event } = native(assistant({ type: 'idle' }), true);
    const { result, calls } = captured();
    const failed = result.catch(error => error);
    await vi.waitFor(() => expect(fixture.routes).toContain('POST ' + wait));
    event('session.execution.failed', { sessionID: id, error: { type: 'provider.auth', status: 403 } });
    expect(await failed).toMatchObject({ code: 'PROVIDER_AUTH' });
    expect(calls.at(-1)).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_AUTH', modelId: model });
    expect(fixture.routes.filter(route => route.includes('/message?') || route.endsWith('/interrupt'))).toEqual([]);
    expect(fixture.routes.at(-1)).toBe('DELETE ' + path);
  });

  it.each([
    [],
    [assistant({ time: { created: 1 }, finish: undefined,
      content: [{ type: 'text', text: '{"name":"furniture_apply","arguments":{"width":422}}' }] })],
    [assistant({ time: { created: 1 }, finish: undefined,
      error: { status: 503 }, retry: { attempt: 1 } })],
  ])('rechecks idle after an admitted prompt when the first response is not terminal (%#)', async (...first) => {
    const { fixture } = native();
    fixture.results.push(first, [assistant()]);
    const { result, calls } = captured();
    await expect(result).resolves.toMatchObject({ tool_calls: [{ function: { arguments: '{"width":600}' } }] });
    expect(fixture.routes.filter(route => route === 'POST ' + path + '/prompt')).toHaveLength(1);
    expect(fixture.routes.filter(route => route === 'POST ' + wait)).toHaveLength(2);
    expect(fixture.routes.filter(route => route.includes('/message?'))).toHaveLength(2);
    expect(fixture.routes.filter(route => route.endsWith('/interrupt'))).toEqual([]);
    expect(fixture.routes.at(-1)).toBe('DELETE ' + path);
    expect(calls.at(-1)).toMatchObject({ status: 'completed', validation: 'command-validated' });
  });

  it('interrupts and deletes its own session when repeated idle never yields a result', async () => {
    const { fixture } = native(assistant({ type: 'idle' }));
    const { result, calls } = captured(request({ deadline: Date.now() + 250 }));
    await expect(result).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    expect(fixture.routes.filter(route => route === 'POST ' + wait).length).toBeGreaterThan(1);
    expect(fixture.routes.slice(-2)).toEqual(['POST ' + path + '/interrupt', 'DELETE ' + path]);
    expect(calls.at(-1)).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_TIMEOUT' });
  });

  it('matches a terminal inbox cancellation to the acknowledged prompt', async () => {
    const { fixture, event } = native(assistant(), true);
    const { result, calls } = captured();
    const failed = result.catch(error => error);
    await vi.waitFor(() => expect(fixture.routes).toContain('POST ' + wait));
    event('session.inbox.cancelled', { sessionID: id, inboxID: 'foreign-inbox' });
    event('session.inbox.cancelled', { sessionID: 'ses_foreign', inboxID: 'inbox_qav2' });
    event('session.inbox.cancelled', { sessionID: id, inboxID: 'inbox_qav2' });
    expect(await failed).toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(calls.at(-1)).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_ERROR' });
    expect(fixture.routes.at(-1)).toBe('DELETE ' + path);
    expect(fixture.routes.filter(route => route.endsWith('/interrupt'))).toEqual([]);
  });

  it.each([401, 403])('records a safe prompt HTTP %i error and removes the native session', async status => {
    const { fixture } = native();
    fixture.promptHttp = status;
    const { result, calls } = captured();
    await expect(result).rejects.toMatchObject({ code: 'PROVIDER_AUTH' });
    expect(calls.at(-1)).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_AUTH' });
    expect(fixture.routes.at(-1)).toBe('DELETE ' + path);
  });
});
