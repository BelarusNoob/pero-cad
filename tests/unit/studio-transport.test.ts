import { describe, expect, it, vi } from 'vitest';
import type { Context } from '@earendil-works/pi-ai';
import { piModel, startTransport } from '../../studio/provider/transport.js';
import type { Profile } from '../../studio/provider/types.js';

const profile: Profile = {
  provider: 'fixture', version: 'v1', protocol: 'responses', baseUrl: 'https://provider.test/v1',
  secretRef: 'fixture', model: 'example-model', reasoning: 'high', maxOutput: 4096,
  contextWindow: 100_000, images: true, tariff: null,
};
const chat: Profile = { ...profile, protocol: 'chat', thinkingFormat: 'deepseek', reasoning: 'max' };
const connection = { apiKey: 'fixture', headers: { 'X-Example': 'test' } };
const context: Context = { messages: [{ role: 'user', timestamp: 1, content: [
  { type: 'text', text: 'Какая ширина?' }, { type: 'image', data: 'AQID', mimeType: 'image/png' },
] }] };
const usage = { input: 32, cached: 8, cacheWrite: null, output: 4, reasoning: 2 };
const responsesUsage = {
  input_tokens: 32, output_tokens: 4, input_tokens_details: { cached_tokens: 8 },
  output_tokens_details: { reasoning_tokens: 2 }, total_tokens: 36,
};
const chatUsage = {
  prompt_tokens: 32, completion_tokens: 4, prompt_cache_hit_tokens: 8, prompt_cache_miss_tokens: 24,
  completion_tokens_details: { reasoning_tokens: 2 }, total_tokens: 36,
};

function sse(events: unknown[]) {
  const frames = events.map(event => 'data: ' + JSON.stringify(event) + '\n\n');
  return new Response(frames.join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

function chunk(delta: object, finish_reason: string | null = null) {
  return { id: 'chat_1', model: profile.model, choices: [{ index: 0, delta, finish_reason }] };
}

function completed(patch: object = {}) {
  return { type: 'response.completed', response: {
    id: 'resp_1', status: 'completed', model: profile.model, output: [], usage: responsesUsage, ...patch,
  } };
}

function textEvents() {
  const message = { type: 'message', id: 'msg_1', role: 'assistant', content: [] };
  const part = { type: 'output_text', text: '', annotations: [] };
  return [
    { type: 'response.output_item.added', item: message },
    { type: 'response.content_part.added', part },
    { type: 'response.output_text.delta', delta: '600' },
    { type: 'response.output_item.done', item: { ...message, content: [{ ...part, text: '600' }] } },
  ].map(event => ({ ...event, output_index: 0 }));
}

describe('Серверный поток Pi', () => {
  it('сохраняет необязательные аргументы инструмента при нормализации Responses',async()=>{
    const mock=vi.fn<typeof fetch>(async()=>sse([...textEvents(),completed()]));
    const tools=[{name:'search_library',description:'Поиск',parameters:{
      type:'object',properties:{text:{type:'string'},imageIndex:{type:'integer'},size:{type:'object',properties:{width:{type:'number'}}}},
      required:[],additionalProperties:false,
    }}];
    const {outcome}=startTransport(profile,connection,{...context,tools},undefined,mock);
    expect((await outcome).status).toBe('answered');
    const data=JSON.parse(String(mock.mock.calls[0][1]?.body));
    expect(data.tools[0]).toMatchObject({name:'search_library',strict:false,parameters:{required:[]}});
  });
  it.each([profile, chat])('передаёт профиль и исходные счётчики $protocol', async current => {
    const responses = current.protocol === 'responses';
    const mock = vi.fn<typeof fetch>(async () => sse(responses ? [...textEvents(), completed()] : [
      chunk({ role: 'assistant', content: '600' }), chunk({}, 'stop'), { choices: [], usage: chatUsage },
    ]));
    const { stream, outcome } = startTransport(current, connection, context, undefined, mock);
    const parts: string[] = [];
    for await (const event of stream) if (event.type === 'text_delta') parts.push(event.delta);
    expect(parts).toEqual(['600']);
    expect(await outcome).toStrictEqual({ actualModel: profile.model, status: 'answered', usage });
    expect(mock).toHaveBeenCalledTimes(1);
    const [url, options] = mock.mock.calls[0];
    expect(String(url)).toBe(profile.baseUrl + (responses ? '/responses' : '/chat/completions'));
    expect(options?.redirect).toBe('error');
    const headers = new Headers(options?.headers);
    expect(headers.get('X-Example')).toBe('test');
    expect(headers.get('authorization')).toBe('Bearer fixture');
    const body = JSON.parse(String(options?.body));
    expect(body).toMatchObject({ model: profile.model, stream: true });
    expect(JSON.stringify(body)).toContain('data:image/png;base64,AQID');
    if (responses) expect(body).toMatchObject({
      store: false, service_tier: 'default', max_output_tokens: 4096, reasoning: { effort: 'high' },
    });
    else expect(body).toMatchObject({
      thinking: { type: 'enabled' }, reasoning_effort: 'max', stream_options: { include_usage: true },
    });
    expect(piModel(current).baseUrl).toBe(profile.baseUrl);
  });

  it.each([profile, chat])('изолирует заголовки $protocol от переменных окружения SDK', async current => {
    try {
      vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'X-Other-Client: foreign\nAuthorization: Bearer foreign');
      vi.stubEnv('OPENAI_ORG_ID', 'foreign-org');
      vi.stubEnv('OPENAI_PROJECT_ID', 'foreign-project');
      const mock = vi.fn<typeof fetch>(async () => sse(current.protocol === 'responses'
        ? [...textEvents(), completed()] : [chunk({ role: 'assistant', content: '600' }, 'stop')]));
      const scoped = { apiKey: 'fixture', headers: { 'X-Client': 'studio' } };
      const { outcome } = startTransport(current, scoped, context, undefined, mock);
      expect((await outcome).status).toBe('answered');
      const headers = new Headers(mock.mock.calls[0][1]?.headers);
      expect(headers.has('X-Other-Client')).toBe(false);
      expect(headers.has('OpenAI-Organization')).toBe(false);
      expect(headers.has('OpenAI-Project')).toBe(false);
      expect(headers.get('X-Client')).toBe('studio');
      expect(headers.get('authorization')).toBe('Bearer fixture');
      expect(headers.get('content-type')).toBe('application/json');
      expect(headers.get('accept')).toBe('text/event-stream');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('не включает длительное хранение кеша Responses из переменной окружения Pi', async () => {
    try {
      vi.stubEnv('PI_CACHE_RETENTION', 'long');
      const mock = vi.fn<typeof fetch>(async () => sse([...textEvents(), completed()]));
      const { outcome } = startTransport(profile, connection, context, undefined, mock);
      expect((await outcome).status).toBe('answered');
      const body = JSON.parse(String(mock.mock.calls[0][1]?.body));
      expect(body.prompt_cache_retention).toBeUndefined();
      expect(body.prompt_cache_options).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([profile, chat])('продолжает диалог после инструмента $protocol', async current => {
    const responses = current.protocol === 'responses';
    const item = { type: 'function_call', name: 'measure', call_id: 'call_1', id: 'fc_1', arguments: '{}' };
    const reasoning = { type: 'reasoning', id: 'rs_1', encrypted_content: 'sealed', summary: [] };
    const first = responses ? [
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
      { type: 'response.output_item.done', output_index: 1, item },
      completed({ output: [reasoning, item] }),
    ] : [
      chunk({ role: 'assistant', reasoning_content: 'check' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'measure', arguments: '{}' } }] }),
      chunk({}, 'tool_calls'), { usage: chatUsage, choices: [] },
    ];
    const withTool: Context = { ...context, tools: [{
      name: 'measure', description: 'Измерить', parameters: { type: 'object', properties: {} },
    }] };
    const one = startTransport(current, connection, withTool, undefined, async () => sse(first));
    const message = await one.stream.result();
    expect(message.stopReason).toBe('toolUse');
    expect((await one.outcome).usage).toEqual(usage);
    const call = message.content.find(block => block.type === 'toolCall');
    expect(call?.name).toBe('measure');
    const mock = vi.fn<typeof fetch>(async () => sse(responses ? [...textEvents(), completed()] : [
      chunk({ role: 'assistant', content: '600' }, 'stop'),
    ]));
    const next = startTransport(current, connection, { ...withTool, messages: [...context.messages, message, {
      role: 'toolResult', timestamp: 2, toolCallId: call!.id, toolName: 'measure',
      content: [{ type: 'text', text: '600' }], isError: false,
    }] }, undefined, mock);
    expect((await next.outcome).status).toBe('answered');
    const body = JSON.parse(String(mock.mock.calls[0][1]?.body));
    if (responses) expect(body.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'reasoning', encrypted_content: 'sealed' }),
      expect.objectContaining({ type: 'function_call', call_id: 'call_1' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_1', output: '600' }),
    ]));
    else expect(body.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'assistant', reasoning_content: 'check' }),
      expect.objectContaining({ role: 'tool', tool_call_id: 'call_1', content: '600' }),
    ]));
  });

  it('сохраняет неизвестность модели и счётчиков, не подставляет профиль или нули Pi', async () => {
    for (const [model, expected] of [[undefined, null], ['another-model', 'another-model']] as const) {
      const { outcome } = startTransport(profile, connection, context, undefined,
        async () => sse([...textEvents(), completed({ model, usage: undefined })]));
      expect(await outcome).toStrictEqual({ actualModel: expected, status: 'invalid', usage: null });
    }
    const { outcome } = startTransport(chat, connection, context, undefined,
      async () => sse([chunk({ role: 'assistant', content: '600' }, 'stop')]));
    expect(await outcome).toStrictEqual({ actualModel: chat.model, status: 'answered', usage: null });
  });

  it('отмечает обрезанный ответ и сохраняет фактический расход', async () => {
    const { outcome } = startTransport(chat, connection, context, undefined, async () => sse([
      chunk({ role: 'assistant', content: '600' }, 'length'), { choices: [], usage: chatUsage },
    ]));
    expect(await outcome).toStrictEqual({ actualModel: chat.model, status: 'invalid', usage });
  });

  it.each([profile, chat])('не повторяет запрос после ошибки HTTP $protocol', async current => {
    const mock = vi.fn<typeof fetch>(async () => new Response('Недоступно', { status: 503 }));
    const { outcome } = startTransport(current, connection, context, undefined, mock);
    expect(await outcome).toStrictEqual({ actualModel: null, status: 'failed', usage: null });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('отличает обрыв соединения от явного отказа и не повторяет запрос', async () => {
    const mock = vi.fn<typeof fetch>(async () => { throw new Error('Потеря соединения'); });
    const { outcome } = startTransport(profile, connection, context, undefined, mock);
    expect(await outcome).toStrictEqual({ actualModel: null, status: 'unknown', usage: null });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('передаёт сигнал отмены до HTTP-клиента', async () => {
    const controller = new AbortController();
    const mock = vi.fn<typeof fetch>(async (_url, init) => {
      controller.abort();
      init?.signal?.throwIfAborted();
      return sse([completed()]);
    });
    const { outcome } = startTransport(profile, connection, context, controller.signal, mock);
    expect(await outcome).toStrictEqual({ actualModel: null, status: 'cancelled', usage: null });
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});
