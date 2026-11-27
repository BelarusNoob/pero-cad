import { afterEach, describe, expect, it, vi } from 'vitest';
import { callModel, type ModelCall } from '../src/go.js';
import { fastPerceptionCall } from '../src/fast-perception.js';
import { isProviderOutputLimit } from '../src/model-limit.js';
import { photoDimensionRequest } from '../src/photo-dimension-perception.js';
import { readGoStream } from '../src/provider-stream.js';
import { PublicModelProgress } from '../src/public-progress.js';

const chosenTool = 'furniture_edit_objects';
const otherTool = 'furniture_clarify';
const secret = 'private-reasoning-must-not-survive';
const goOutputLimit = 131_072;
const tool = (name: string) => ({
  type: 'function', function: { name, description: 'Операция CAD', parameters: { type: 'object' } },
});
const tools = [tool(chosenTool), tool(otherTool)];
const request = (overrides: Partial<ModelCall> = {}): ModelCall => ({
  messages: [{ role: 'user', content: 'Переставьте ручку.' }],
  tools, session: 'test', deadline: Date.now() + 2_000,
  ...overrides,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Лимит вывода провайдера', () => {
  it('обновляет временный индикатор только на новых фрагментах длинного потока',async()=>{
    let now=0;
    const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
    try {
      const report=vi.fn();
      const progress=new PublicModelProgress({stage:'detail',key:'call-1',report},new Set());
      const elapsed=[0,8000,16000,18000,33000];
      const packets=elapsed.map((_,i)=>({choices:[i===elapsed.length-1?
        {delta:{content:'готово'},finish_reason:'stop'}:{delta:{reasoning_content:secret}}]}));
      const body=new Response(packets.map(chunk=>'data: '+JSON.stringify(chunk)+'\n\n').join('')+'data: [DONE]\n\n').body!;
      const result=await readGoStream(body,progress,{},()=>{now=elapsed.shift()!;});
      const activity=report.mock.calls.map(([item])=>item);
      expect(activity.filter(item=>item.updateKey==='call-1-stream').map(item=>item.detail)).toEqual([
        'Поток активен, прошло 16 с.','Поток активен, прошло 33 с.']);
      expect(result.content).toBe('готово');
      expect(JSON.stringify([activity,result])).not.toContain(secret);
    } finally { clock.mockRestore(); }
  });
  it('возвращает безопасные счётчики для JSON-ответа с length', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    const fetcher = vi.fn(async () => Response.json({
      choices: [{ finish_reason: 'length', message: {
        role: 'assistant', content: 'Коротко', reasoning_content: secret,
        tool_calls: [
          { function: { name: chosenTool, arguments: '{"operations": []}' } },
          { function: { name: otherTool, arguments: '{"text":' } },
          { function: { name: secret, arguments: '{}' } },
        ],
      } }],
      usage: { completion_tokens: 4_000, completion_tokens_details: { reasoning_tokens: 3_998 } },
    }));
    vi.stubGlobal('fetch', fetcher);
    const error = await callModel(request({ stage: 'planning' })).catch((failure: unknown) => failure);
    expect(isProviderOutputLimit(error)).toBe(true);
    expect(error).toMatchObject({
      code: 'PROVIDER_OUTPUT_LIMIT',
      limit: {
        finishReason: 'length', stage: 'planning', requestedOutputTokens: goOutputLimit, reportedOutputTokens: 4_000,
        visibleTextChars: 7, toolCalls: 3, completeJsonToolCalls: 1, toolNames: [chosenTool, otherTool],
      },
    });
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(JSON.stringify(error)).not.toContain('operations');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('учитывает последнюю дельту SSE и сохраняет тот же код length', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    const events = [
      { choices: [{ delta: { reasoning_content: secret, content: 'Рис', tool_calls: [
        { index: 0, id: 'call', function: { name: chosenTool, arguments: '{"operations":' } },
      ] } }] },
      { choices: [{ finish_reason: 'length', delta: { content: 'ую', tool_calls: [
        { index: 0, function: { arguments: '[]}' } },
      ] } }], usage: { completion_tokens: 4_001 } },
    ];
    vi.stubGlobal('fetch', async () => new Response(
      events.map((event) => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    ));
    const error = await callModel(request({ stage: 'detail' })).catch((failure: unknown) => failure);
    expect(error).toMatchObject({
      code: 'PROVIDER_OUTPUT_LIMIT',
      limit: {
        stage: 'detail', visibleTextChars: 5, requestedOutputTokens: goOutputLimit, reportedOutputTokens: 4_001, toolCalls: 1,
        completeJsonToolCalls: 1, toolNames: [chosenTool],
      },
    });
    expect(JSON.stringify(error)).not.toContain(secret);
  });

  it('различает действительное ограничение квоты и таймаут чтения', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Quota', { status: 429 })));
    await expect(callModel(request())).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMIT' });
    vi.stubGlobal('fetch', async () => new Response('data: {"error":{"code":"insufficient_quota"}}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    }));
    await expect(callModel(request())).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMIT' });
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    ));
    await expect(callModel(request({ deadline: Date.now() + 30 }))).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
  });

  it('восстанавливает длинные параметры операции из дельт SSE и дроблёных HTTP-фрагментов', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    vi.stubEnv('OPENCODE_GO_REASONING_EFFORT', undefined);
    const name = 'fixture_long_contour';
    const expected = {
      label: 'Точки контура',
      points: Array.from({ length: 28_000 }, (_, i) => 100_000 + (i * 31337) % 900_000),
    };
    const argumentsJson = JSON.stringify(expected);
    const events = [];
    for (let offset = 0; offset < argumentsJson.length; offset += 997) {
      const part = {
        index: 0,
        ...(offset === 0 ? { id: 'long-call' } : {}),
        function: { ...(offset === 0 ? { name } : {}), arguments: argumentsJson.slice(offset, offset + 997) },
      };
      events.push({ choices: [{ delta: { tool_calls: [part] } }] });
    }
    events.push({ choices: [{ finish_reason: 'tool_calls' }], usage: { completion_tokens: 84_020 } });
    const bytes = new TextEncoder().encode(events.map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join('') + 'data: [DONE]\r\n\r\n');
    const mock = vi.fn(async (_url: string, _init: RequestInit) =>
      new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < bytes.length; offset += 283) controller.enqueue(bytes.subarray(offset, offset + 283));
          controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    );
    vi.stubGlobal('fetch', mock);

    const result = await callModel(request({
      tools: [{ type: 'function', function: { name, description: 'Координаты контура', parameters: {
        type: 'object', properties: { label: { type: 'string' }, points: { type: 'array', items: { type: 'integer' } } },
        required: ['label', 'points'],
      } } }],
      forceTool: name,
      live: { stage: 'planning', key: 'long', report: () => {} },
    }));
    expect(mock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(mock.mock.calls[0][1].body))).toMatchObject({
      max_tokens: goOutputLimit, reasoning_effort: 'max', stream: true,
    });
    expect(result.tool_calls).toHaveLength(1);
    expect(result.tool_calls?.[0].id).toBe('long-call');
    expect(result.tool_calls?.[0].function.name).toBe(name);
    expect(JSON.parse(result.tool_calls![0].function.arguments)).toEqual(expected);
  });
});

it('сохраняет max при обычном и принудительном вызове инструмента после ограничения', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  vi.stubEnv('OPENCODE_GO_REASONING_EFFORT', undefined);
  const bodies: {
    model: string; reasoning_effort: string;
    max_tokens: number;
    tool_choice: unknown;
    tools: { function: { name: string } }[];
  }[] = [];
  const mock = vi.fn(async (_url: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body));
    bodies.push(payload);
    return Response.json({
      choices: [{ message: { role: 'assistant', tool_calls: [
        { id: 'call', type: 'function', function: { name: chosenTool, arguments: '{ "operations": [] }' } },
      ] } }],
    });
  });
  vi.stubGlobal('fetch', mock);

  await callModel(request());
  await callModel(request({ forceTool: chosenTool, recovery: { reasoningEffort: 'low' } }));
  expect(bodies.map(({ model, reasoning_effort }) => [model, reasoning_effort])).toEqual([
    ['glm-5.3-flash', 'max'], ['glm-5.3-flash', 'max'],
  ]);
  expect(bodies.map(({ max_tokens }) => max_tokens)).toEqual([goOutputLimit, goOutputLimit]);
  expect(bodies[0].tools.map((entry) => entry.function.name)).toEqual([chosenTool, otherTool]);
  expect(bodies[0].tool_choice).toBe('auto');
  expect(bodies[1].tools.map((entry) => entry.function.name)).toEqual([chosenTool]);
  expect(bodies[1].tool_choice).toEqual({ type: 'function', function: { name: chosenTool } });
  await expect(callModel(request({ forceTool: 'external_tool' }))).rejects.toMatchObject({ code: 'MODEL_INVALID' });
  expect(mock).toHaveBeenCalledTimes(2);
});

it.each([undefined, 'high', 'low', 'obsolete'])(
  'первичное распознавание отправляет max с прежним параметром Go %s', async configured => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    vi.stubEnv('OPENCODE_GO_REASONING_EFFORT', configured);
    const fetcher = vi.fn(async (_url: string, _options: RequestInit) => new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetcher);
    const turn = { text: 'Сделай шкаф по фото.', history: [], current: null,
      images: [{ name: 'Вид', mimeType: 'image/jpeg' as const, data: 'dGVzdA==' }] };
    const context = { session: 'primary-vision', deadline: Date.now() + 2000 };
    const camera = { imageSizes: [{ width: 600, height: 800 }] };
    const recognition = fastPerceptionCall(turn, context, { ...camera, responseFormat: 'json' });
    const scale = photoDimensionRequest(turn, context, camera);
    for (const step of [recognition, scale]) await expect(callModel(step)).rejects.toMatchObject({ code: 'PROVIDER_AUTH' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [, options] of fetcher.mock.calls) expect(JSON.parse(String(options.body))).toMatchObject({
      model: 'glm-5.3-flash', reasoning_effort: 'max', response_format: { type: 'json_object' }, tools: [],
    });
  },
);

it('просит у Go нативный JSON-объект только для объявленного объектного ответа', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY','test');
  const captured:Record<string,unknown>[]=[];
  vi.stubGlobal('fetch',vi.fn(async (_url:string,init:RequestInit)=>{
    captured.push(JSON.parse(String(init.body)));
    return Response.json({choices:[{message:{role:'assistant',content:'{"visible":true}'}}]});
  }));
  const plain={tools:[],stage:'reference' as const};
  await callModel(request({...plain,jsonObject:true,outputValidator:{operation:'furniture_perceive_photo_dimensions',
    validate:message=>JSON.parse(message.content??'null')?.visible===true}}));
  await callModel(request(plain));
  expect(captured[0].response_format).toEqual({type:'json_object'});
  expect(captured[1].response_format).toBeUndefined();
});

it('отправляет max на этапах измерений, уточнения и повторного чтения со старой политикой', async()=>{
  vi.stubEnv('OPENCODE_GO_API_KEY','test');
  vi.stubEnv('OPENCODE_GO_REASONING_EFFORT','low');
  vi.stubEnv('PERO_CAD_VISION_POLICY','adaptive');
  const bodies:Record<string,unknown>[]=[];
  vi.stubGlobal('fetch',async(_url:string,init:RequestInit)=>{
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({choices:[{message:{role:'assistant',content:'{"visible":true}'},finish_reason:'stop'}]});
  });
  const json=(operation:string,overrides:Partial<ModelCall>={})=>callModel(request({tools:[],stage:'reference',jsonObject:true,
    outputValidator:{operation,validate:message=>JSON.parse(message.content??'null')?.visible===true},...overrides}));
  await json('furniture_confirm_measured_facades');
  await json('furniture_confirm_measured_facades',{stage:'review'});
  await json('furniture_locate_shelving',{visualRead:'review'});
  await json('furniture_perceive_photo_dimensions',{visualRead:'measured'});
  await json('furniture_repair_measured_facade_fact',{visualRead:'measured',recovery:{reasoningEffort:'high'}});
  await json('furniture_perceive_photo_dimensions');
  await json('furniture_transcribe_card');
  await json('furniture_confirm_measured_facades',{stage:'planning'});
  vi.stubEnv('PERO_CAD_VISION_POLICY','fixed');
  await json('furniture_confirm_measured_facades');
  vi.stubEnv('PERO_CAD_VISION_POLICY','obsolete');
  await json('furniture_confirm_measured_facades');
  expect(bodies).toHaveLength(10);
  expect(bodies.map(b=>b.reasoning_effort)).toEqual(Array(10).fill('max'));
  expect(bodies.every(b=>b.max_tokens===goOutputLimit && b.model==='glm-5.3-flash')).toBe(true);
});

it.each(['supported','unsupported','unrelated','quota','bad-observation'] as const)(
  'проверяет структурированный ответ и переключает формат лишь при явном отказе провайдера от схемы (%s)', async mode => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    vi.stubEnv('OPENCODE_GO_REASONING_EFFORT', 'high');
    const formats: unknown[] = [];
    const schema: NonNullable<ModelCall['responseFormat']> = { type: 'json_schema', json_schema: { name: 'observed_count', strict: true,
      schema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false } } };
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const packet = JSON.parse(String(init.body));
      formats.push(packet.response_format);
      expect(packet).toMatchObject({ max_tokens: goOutputLimit, reasoning_effort: 'max' });
      if (mode === 'unsupported' && formats.length === 1) return Response.json({ error: {
        param: 'response_format', code: 'unsupported_parameter', message: 'json_schema not supported' } }, { status: 400 });
      if (mode === 'quota') return Response.json({ error: { code: 'insufficient_quota' } }, {status: 400});
      if (mode === 'unrelated') return Response.json({ error: { message: 'Unsupported image format' } }, {status: 422});
      return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: mode === 'bad-observation' ? '{"count":3}' : '{"count":2}' } }] });
    });
    const invocation = callModel(request({ tools: [], stage: 'reference', jsonObject: true, responseFormat: schema,
      outputValidator: { operation: 'furniture_observe_count', validate: message => JSON.parse(message.content!)?.count === 2 } }));
    if (mode === 'supported' || mode === 'unsupported') expect((await invocation).content).toBe('{"count":2}');
    else await expect(invocation).rejects.toMatchObject({ code: mode === 'quota' ? 'PROVIDER_RATE_LIMIT' :
      mode === 'bad-observation' ? 'MODEL_INVALID' : 'PROVIDER_ERROR' });
    expect(formats).toEqual(mode === 'unsupported' ? [schema, { type: 'json_object' }] : [schema]);
  });

it('различает native MessageOutputLengthError и 429, даёт явный вариант low той же модели', async () => {
  const origin = 'http://127.0.0.1:35163';
  const native = 'limit-fixture-free';
  const modelId = 'opencode/' + native;
  vi.stubEnv('PERO_OPENCODE_URL', origin);
  vi.stubEnv('PERO_OPENCODE_PROTOCOL', '1');
  vi.stubEnv('PERO_OPENCODE_PASSWORD', undefined);
  const bodies: { model: { providerID: string; modelID: string }; variant?: string; format: { schema: object } }[] = [];
  const mock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === 'https://opencode.ai/inference/v1/models') return Response.json({ data: [] });
    if (url === 'https://opencode.ai/inference/go/v1/models') return Response.json({ data: [] });
    if (url === origin + '/config/providers') {
      return Response.json({ providers: [{ id: 'opencode', models: {
        [native]: { id: native, name: 'Test', cost: { input: 0, output: 0 }, variants: { max: {}, low: {} } },
      } }] });
    }
    if (url === origin + '/session' && init?.method === 'POST') return Response.json({ id: 'ses_limit_check' });
    if (url === origin + '/session/ses_limit_check' && init?.method === 'DELETE') return Response.json({});
    if (url !== origin + '/session/ses_limit_check/message') throw new Error('Unexpected mocked request');
    bodies.push(JSON.parse(String(init?.body)));
    const info = { modelID: native, providerID: 'opencode' };
    if (bodies.length === 1) return Response.json({
      info: { ...info, error: { name: 'MessageOutputLengthError', data: {} }, tokens: { output: 6_144, reasoning: 6_141 } },
      parts: [
        { type: 'reasoning', text: secret }, { type: 'text', text: 'Синтетика', synthetic: true },
        { type: 'text', text: 'Часть' },
        { type: 'tool', tool: 'StructuredOutput', state: { status: 'running', input: { name: chosenTool } } },
      ],
    });
    if (bodies.length === 2) return Response.json({ info: { ...info, structured: { operations: [] } } });
    return Response.json({ info: { ...info, error: { name: 'APIError', data: { statusCode: 429 } } } });
  });
  vi.stubGlobal('fetch', mock);
  const first = await callModel(request({ modelId, stage: 'review' })).catch((error: unknown) => error);
  expect(first).toMatchObject({
    code: 'PROVIDER_OUTPUT_LIMIT',
    limit: {
      stage: 'review', reportedOutputTokens: 6_144, visibleTextChars: 5,
      toolCalls: 1, completeJsonToolCalls: 0, toolNames: [chosenTool],
    },
  });
  expect(JSON.stringify(first)).not.toContain(secret);
  expect((first as { limit: object }).limit).not.toHaveProperty('requestedOutputTokens');
  const second = await callModel(request({ modelId, forceTool: chosenTool, recovery: { reasoningEffort: 'low' } }));
  expect(second.tool_calls?.[0].function.name).toBe(chosenTool);
  await expect(callModel(request({ modelId, recovery: { reasoningEffort: 'high' } }))).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  await expect(callModel(request({ modelId }))).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMIT' });
  expect(bodies.map((body) => body.variant)).toEqual(['max', 'low', 'max']);
  expect(bodies.every((body) => body.model.providerID === 'opencode' && body.model.modelID === native)).toBe(true);
  expect(bodies[1].format.schema).toEqual({ type: 'object' });
});
