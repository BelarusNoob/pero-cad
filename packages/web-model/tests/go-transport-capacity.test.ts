import { afterEach, expect, it, vi } from 'vitest';
import { callModel } from '../src/go.js';
import { createInferenceWatchdog } from '../src/inference-watchdog.js';
import { goModelLimits } from '../src/model-catalog.js';

const name = 'furniture_dimensions';
const request = () => ({
  messages: [{ role: 'user', content: 'Размеры полки?' }],
  session: 'capacity-test',
  deadline: Infinity,
  tools: [{ type: 'function', function: { name, parameters: { type: 'object' } } }],
  forceTool: name,
});
const answer = () =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          tool_calls: [
            { id: 'call', type: 'function', function: { name, arguments: '{"width":600}' } },
          ],
        },
      },
    ],
  });
const fullContext = (input: number) =>
  Response.json(
    {
      error: {
        code: 'context_length_exceeded',
        input_tokens: input,
      },
    },
    { status: 400 },
  );

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it('requests the whole model allowance, then exactly the available context with the same input', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  vi.stubEnv('OPENCODE_GO_REASONING_EFFORT', 'low');
  const sent: Record<string, unknown>[] = [];
  const { context, output } = goModelLimits();
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return sent.length === 1 ? fullContext(context - 52_311) : answer();
  });
  await expect(callModel(request())).resolves.toMatchObject({
    tool_calls: [{ function: { name } }],
  });
  expect(sent.map((x) => x.max_tokens)).toEqual([output, 52_311]);
  expect(sent[0].reasoning_effort).toBe('max');
  expect(sent[1]).toEqual({ ...sent[0], max_tokens: 52_311 });
});

it('reports a full window without discarding input or guessing a small token limit', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  const fetch = vi.fn().mockResolvedValueOnce(fullContext(goModelLimits().context));
  vi.stubGlobal('fetch', fetch);
  await expect(callModel(request())).rejects.toMatchObject({ code: 'PROVIDER_CONTEXT_LIMIT' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('uses a newly advertised Go maximum on the inference request itself', async () => {
  vi.resetModules();
  vi.stubEnv('PERO_OPENCODE_URL', '');
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  const sent: number[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === 'https://opencode.ai/inference/go/v1/models')
      return Response.json({ data: [{ id: 'glm-5.3-flash', limit: { context: 1_000_000, output: 262_144 } }] });
    if (url === 'https://opencode.ai/inference/v1/models') return Response.json({ data: [] });
    expect(url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
    sent.push(JSON.parse(String(init?.body)).max_tokens);
    return answer();
  });
  const { listWebModels } = await import('../src/model-catalog.js');
  await listWebModels();
  const { callModel: refreshed } = await import('../src/go.js');
  await refreshed(request());
  expect(sent).toEqual([262_144]);
});

it('keeps reading an active reasoning stream past the old whole-project timer', async () => {
  vi.useFakeTimers();
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  vi.stubEnv('OPENCODE_GO_REASONING_EFFORT', 'low');
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  let signal!: AbortSignal;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    expect(JSON.parse(String(init.body)).reasoning_effort).toBe('max');
    signal = init.signal!;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          upstream = c;
          signal.addEventListener('abort', () => c.error(signal.reason), { once: true });
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  const encoder = new TextEncoder();
  const send = (choice: object) =>
    upstream.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n'));
  const result = callModel(request());
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 6; i++) {
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(signal.aborted).toBe(false);
    send({ delta: { reasoning_content: 'intermediate' } });
    await vi.advanceTimersByTimeAsync(0);
  }
  send({
    delta: { tool_calls: [{ id: 'call', function: { name, arguments: '{"width":600}' } }] },
    finish_reason: 'tool_calls',
  });
  upstream.close();
  const completed = await result;
  expect(completed.tool_calls?.[0].function.arguments).toBe('{"width":600}');
  expect(JSON.stringify(completed)).not.toContain('intermediate');
});

it('ignores keep-alive frames when deciding whether the upstream model is still working', async () => {
  vi.useFakeTimers();
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal(
    'fetch',
    async (_url: string, init: RequestInit) =>
      new Response(
        new ReadableStream({
          start(c) {
            upstream = c;
            init.signal!.addEventListener('abort', () => c.error(init.signal!.reason), {
              once: true,
            });
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  const rejected = expect(callModel(request())).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  upstream.enqueue(
    new TextEncoder().encode(': keep-alive\n\ndata: {"choices":[{"delta":{"content":""}}]}\n\n'),
  );
  await vi.advanceTimersByTimeAsync(60_001);
  await rejected;
});

it('honours an explicitly supplied deadline even while receiving progress and cleans up timers', () => {
  vi.useFakeTimers();
  const watch = createInferenceWatchdog(Date.now() + 1500);
  vi.advanceTimersByTime(1000);
  watch.touch();
  vi.advanceTimersByTime(500);
  expect(watch.signal.aborted).toBe(true);
  watch.close();
  expect(vi.getTimerCount()).toBe(0);
});
