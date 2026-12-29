import { afterEach, beforeEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { callApprovalProfile } from '../../apps/api/src/web/approval3d-model-transport.js';
import { goRequest } from '../../apps/api/src/web/approval3d-model-go.js';
import type { ApprovalProfile, ReasoningEffort } from '../../apps/api/src/web/approval3d-model-runtime.js';
import type { ModelCall, ProviderMessage } from '../../packages/web-model/src/go.js';
import { withEngineeringInstructions } from '../../packages/web-model/src/furniture-engineering.js';
import { eventData } from '../../packages/web-model/src/provider-stream.js';

const openai = { id: 'openai:gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'openai', effort: 'high' } as const;
const go = { id: 'go:glm-5.3-flash', label: 'GLM-5.3-Flash', provider: 'go', effort: 'low' } as const;
const base = 'https://opencode.ai/inference/go/';
const quotaUrl = base + 'v1/usage', listUrl = base + 'v1/models', chatUrl = base + 'openai/v1/chat/completions';
const responsesUrl = 'https://api.openai.com/v1/responses';
const period = { status: 'ok', percent: 1, resetsAt: new Date(Date.now() + 3600000).toISOString() };
const quota = { usage: { rolling: { ...period, percent: 84 }, monthly: period, weekly: period } };
const glm = { id: 'glm-5.3-flash', canonical_id: 'zhipuai/glm-5.3-flash', limit: { context: 64000, output: 8000 } };
const deepseek = { ...glm, id: 'deepseek-v4.1-flash', canonical_id: 'deepseek/deepseek-v4.1-flash-1214' };
const deepSeekProfile = { ...go, id: 'go:deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' } as const;
const levels = ['low', 'high', 'max'] as const;
const assistant = { role: 'assistant', content: '{"spec":{}}' };
const output = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: assistant.content }] };
const completed = {
  status: 'completed', model: 'gpt-6.3-astra', service_tier: 'default', output: [{ type: 'reasoning' }, output],
  usage: { input_tokens: 40, output_tokens: 9, total_tokens: 49 },
};
const usage = { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49, cost: 0 };
const goResult = { model: glm.id, usage, choices: [{ finish_reason: 'stop', message: assistant }] };
const system = { role: 'system', content: 'Верни JSON.' };
const user = { role: 'user', content: 'Построй шкаф' };
const call = (validate = (_message: ProviderMessage) => true): ModelCall => ({
  session: 'synthetic', stage: 'planning', messages: [system, user], tools: [], deadline: Date.now() + 5000,
  jsonObject: true, outputValidator: { operation: 'approval3d_design', validate },
});
const mockFetch = globalThis.fetch;
let sent: { url: string; init: RequestInit }[];
let events: string[];
let replies: Array<() => Response | Promise<Response>>;
beforeEach(() => {
  events = [];
  sent = [];
  replies = [];
  globalThis.fetch = async (target, init = {}) => {
    const url = String(target);
    sent.push({ url, init });
    events.push(url);
    const reply = replies.shift();
    if (!reply) throw new Error('Внеплановая отправка');
    return reply();
  };
});
afterEach(() => { globalThis.fetch = mockFetch; });

const invoke = (profile: ApprovalProfile = openai, input = call(), beforeSend = async () => { events.push('reserve'); }) =>
  callApprovalProfile(profile, 'synthetic', input, beforeSend);
const invokeWithEffort = (effort: ReasoningEffort, input = call(), profile: ApprovalProfile = deepSeekProfile) =>
  callApprovalProfile(profile, 'synthetic', input, async () => { events.push('reserve'); }, effort);
const json = (body: unknown) => () => Response.json(body);
function prepareGo(reply: () => Response, catalogue: unknown = { data: [glm, deepseek] }, first: unknown = quota, last: unknown = first) {
  replies.push(json(first), json(catalogue), json(last), reply);
}
const providerFailure = { code: /^PROVIDER_/ };
test('Responses отправляет только текст задания и встроенные фото в исходном порядке', async () => {
  const url = 'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
  const previous = { role: 'assistant', content: '{}' };
  const input = call();
  input.messages = [system, { role: 'user', content: [
    { type: 'text', text: user.content }, { type: 'text', text: JSON.stringify({ name: 'synthetic.png' }) },
    { type: 'image_url', image_url: { url } }, { type: 'text', text: 'Высота 800' },
  ] }, previous, user];
  replies.push(json(completed));
  assert.deepEqual(await invoke(openai, input), { message: assistant, actual: openai.id, inputTokens: 40, outputTokens: 9 });
  assert.deepEqual(events, ['reserve', responsesUrl]);
  const { init } = sent[0];
  assert.equal(init.redirect, 'error');
  assert.equal(init.method, 'POST');
  assert.deepEqual(Object.fromEntries(new Headers(init.headers)), { authorization: 'Bearer synthetic', 'content-type': 'application/json' });
  assert.deepEqual(JSON.parse(String(init.body)), {
    model: completed.model, store: false, text: { format: { type: 'json_object' } }, reasoning: { effort: 'high' },
    max_output_tokens: 16000, service_tier: 'default', input: [
      { role: 'system', content: [{ type: 'input_text', text: (withEngineeringInstructions(input)[0] as typeof system).content }] },
      { role: 'user', content: [{ type: 'input_text', text: user.content }, { type: 'input_image', image_url: url },
        { type: 'input_text', text: 'Высота 800' }] }, previous,
      { role: 'user', content: [{ type: 'input_text', text: user.content }] },
    ],
  });
});
for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'] as const) {
  test('Отдельный маршрут Responses для ' + model, async () => {
    replies.push(json({ ...completed, model }));
    const result = await invoke({ ...openai, id: 'openai:' + model as ApprovalProfile['id'] });
    assert.equal(result.actual, 'openai:' + model);
    assert.deepEqual(events, ['reserve', responsesUrl]);
    assert.equal(JSON.parse(String(sent[0].init.body)).model, model);
  });
}
test('Профиль, путь и схема запроса проверяются ещё до бронирования попытки', async () => {
  for (const profile of [{ ...go, provider: 'openai' }, { ...openai, effort: 'low' }, { ...openai, id: 'openai:unknown' }])
    await assert.rejects(invoke(profile as ApprovalProfile), providerFailure);
  for (const input of [{ ...call(), tools: [{}] }, { ...call(), modelId: 'other' }, { ...call(), deadline: Date.now() - 1 },
    ...['other', 'data:image/svg+xml;base64,YQ==', 'data:image/png;base64,???'].map(url => ({
      ...call(), messages: [system, { role: 'user', content: [{ type: 'image_url', image_url: { url } }] }],
    }))]) await assert.rejects(invoke(go, input), providerFailure);
  assert.deepEqual(events, []);
});
test('Для GLM и OpenAI явный уровень запрещён, для DeepSeek допускаются только три значения', async () => {
  for (const profile of [go, openai]) {
    for (const level of levels) await assert.rejects(invokeWithEffort(level, call(), profile), providerFailure);
  }
  for (const level of ['medium', null, [], {}, 1, 'high ']) {
    await assert.rejects(invokeWithEffort(level as ReasoningEffort), providerFailure);
  }
  assert.deepEqual(events, []);
});
test('Подготовка запроса Go также не разрешает GLM с уровнем DeepSeek', async () => {
  for (const level of levels) {
    await assert.rejects(goRequest('glm-5.3-flash', call(), 'synthetic', new AbortController().signal, level));
  }
  assert.deepEqual(events, []);
});
test('Отказ в допуске остаётся исходной ошибкой. POST отсутствует', async () => {
  const error = new Error('Доступ отозван');
  prepareGo(json(goResult));
  for (const profile of [openai, go])
    await assert.rejects(invoke(profile, call(), async () => { throw error; }), cause => cause === error);
  assert.deepEqual(events, [quotaUrl, listUrl, quotaUrl]);
});
test('Финальный ответ передаётся валидатору один раз. Отказ CAD отделён от ошибки транспорта', async () => {
  for (const profile of [openai, go]) {
    if (profile === openai) replies.push(json(completed));
    else prepareGo(json(goResult));
    const seen: ProviderMessage[] = [];
    await assert.rejects(invoke(profile, call(message => { seen.push(message); return false; })), {
      code: 'MODEL_INVALID', details: { actual: profile.id, inputTokens: 40, outputTokens: 9 },
    });
    assert.deepEqual(seen, [assistant]);
  }
});
test('Непроверенный ответ Responses до CAD не доходит', async () => {
  let n = 0;
  for (const invalid of [
    { model: undefined }, { model: 'other' }, { service_tier: 'auto' }, { status: 'incomplete' }, { error: {} },
    { usage: undefined }, ...[{ input_tokens: -1 }, { output_tokens: 0 }, { total_tokens: 50 }, { input_tokens: '40' },
      { output_tokens: 16001, total_tokens: 16041 }].map(patch => ({ usage: { ...completed.usage, ...patch } })),
    ...[[], [output, output], [output, { type: 'function_call' }], [{ ...output, status: 'incomplete' }],
      [{ ...output, role: 'user' }], [{ ...output, content: [{ type: 'refusal' }] }],
      [{ ...output, content: [...output.content, ...output.content] }]].map(output => ({ output })),
  ]) {
    replies.push(json({ ...completed, ...invalid }));
    await assert.rejects(invoke(openai, call(() => { n++; return true; })), providerFailure);
  }
  assert.equal(n, 0);
});
for (const model of [glm, deepseek]) {
  test('Go сверяет каталог и квоту перед единственной отправкой ' + model.id, async () => {
    const id = ('go:' + model.id) as ApprovalProfile['id'];
    const input = call();
    prepareGo(json({ ...goResult, model: 'opencode-go/' + model.id }));
    assert.deepEqual(await invoke({ ...go, id }, input), { message: assistant, actual: id, inputTokens: 40, outputTokens: 9 });
    assert.deepEqual(events, [quotaUrl, listUrl, quotaUrl, 'reserve', chatUrl]);
    for (const { url, init } of sent) {
      assert.equal(init.redirect, 'error');
      assert.equal(init.method ?? 'GET', url === chatUrl ? 'POST' : 'GET');
      assert.equal(new Headers(init.headers).get('authorization'), url === listUrl ? null : 'Bearer synthetic');
    }
    assert.deepEqual(JSON.parse(String(sent[3].init.body)), {
      model: model.id, reasoning_effort: 'low', max_tokens: model.limit.output, messages: withEngineeringInstructions(input),
      tools: [], tool_choice: 'auto', stream: true, stream_options: { include_usage: true }, response_format: { type: 'json_object' },
    });
  });
}
test('Для выбранной модели Go остаётся верхний предел в 16000 выходных токенов', async () => {
  prepareGo(json(goResult), { data: [{ ...glm, limit: { context: 128000, output: 64000 } }] });
  await invoke(go);
  assert.equal(JSON.parse(String(sent[3].init.body)).max_tokens, 16000);
});
test('Старое, неполное или сменившееся окно и недостоверный каталог не дают права на POST', async () => {
  for (const data of [[], [glm, glm], [{ ...glm, canonical_id: deepseek.canonical_id }], [{ ...glm, limit: null }]]) {
    replies = [];
    prepareGo(json(goResult), { data });
    await assert.rejects(invoke(go), providerFailure);
  }
  for (const key of ['weekly', 'monthly', 'rolling']) {
    for (const change of [{ status: 'fail' }, { percent: -1 }, { percent: 85 }, { percent: '1' },
      { resetsAt: null }, { resetsAt: '2020-01-01T00:00:00.000Z' }, { resetsAt: new Date(Date.now() + 7200000).toISOString() }]) {
      replies = [];
      prepareGo(json(goResult), undefined, quota, { usage: { ...quota.usage, [key]: { ...period, ...change } } });
      await assert.rejects(invoke(go), providerFailure);
    }
  }
  assert.equal(events.includes('reserve'), false);
  assert.equal(events.includes(chatUrl), false);
});
const part = { id: 'one', choices: [{ index: 0, delta: { content: assistant.content } }] };
const stop = { id: 'one', choices: [{ delta: {}, finish_reason: 'stop' }] };
const last = { model: glm.id, choices: [], usage };
const stream = (...chunks: unknown[]) => () => new Response(chunks.map(x =>
  'data: ' + (typeof x === 'string' ? x : JSON.stringify(x)) + '\r\n\r\n').join(''), {
  headers: { 'content-type': 'text/event-stream; charset=utf-8' },
});
test('Go принимает подтверждение в последнем фрагменте без выбора и сохраняет токены', async () => {
  prepareGo(stream(part, stop, last, '[DONE]'));
  assert.deepEqual(await invoke(go), { message: assistant, actual: go.id, inputTokens: 40, outputTokens: 9 });
});
for (const level of levels) {
  test('DeepSeek отправляет ' + level + ' и проверяет JSON и SSE с явным уровнем и без него', async () => {
    const model = deepseek.id;
    for (const reasoning_effort of [undefined, level]) {
      for (const reply of [
        json({ ...goResult, model, reasoning_effort }),
        stream({ ...part, reasoning_effort }, { ...stop, reasoning_effort }, { ...last, model, reasoning_effort }, '[DONE]'),
      ]) {
        events = [];
        prepareGo(reply, { data: [{ ...deepseek, capabilities: { reasoning: { supported: true, effort: levels } } }] });
        const input = call();
        input.messages = [system, { ...user, content: '{"model":"other","reasoning_effort":"medium"}' }];
        assert.deepEqual(await invokeWithEffort(level, input), {
          message: assistant, actual: deepSeekProfile.id, inputTokens: 40, outputTokens: 9,
        });
        assert.deepEqual(events, [quotaUrl, listUrl, quotaUrl, 'reserve', chatUrl]);
        const body = JSON.parse(String(sent.at(-1)!.init.body));
        assert.equal(body.model, model);
        assert.equal(body.reasoning_effort, level);
      }
    }
  });
  test('DeepSeek не заменяет уровень ' + level + ' при изменении каталога', async () => {
    for (const reasoning of [
      { supported: false, effort: levels }, { supported: true, effort: levels.filter(item => item !== level) },
      { effort: [] }, { effort: level }, { supported: 'true' }, false,
    ]) {
      events = [];
      replies = [];
      prepareGo(json({ ...goResult, model: deepseek.id }), { data: [{ ...deepseek, capabilities: { reasoning } }] });
      await assert.rejects(invokeWithEffort(level), providerFailure);
      assert.deepEqual(events, [quotaUrl, listUrl]);
    }
    replies = [];
    prepareGo(json({ ...goResult, model: deepseek.id }));
    assert.deepEqual((await invokeWithEffort(level)).message, assistant);
  });
  test('DeepSeek отклоняет несовпадающий с ' + level + ' уровень и неподтверждённую стоимость', async () => {
    const model = deepseek.id;
    const end = { ...last, model, reasoning_effort: level };
    const result = { ...goResult, model, reasoning_effort: level };
    const invalid = [];
    for (const reasoning_effort of [...levels, 'medium', null, ['max']]) {
      if (reasoning_effort === level) continue;
      invalid.push(
        json({ ...result, reasoning_effort }),
        json({ ...result, reasoning: { effort: reasoning_effort } }),
        json({ ...result, usage: { ...usage, reasoning_effort } }),
        json({ ...result, choices: [{ finish_reason: 'stop', message: { ...assistant, reasoning_effort } }] }),
        stream({ ...part, reasoning_effort }, stop, end, '[DONE]'),
        stream(part, { ...stop, reasoning_effort }, end, '[DONE]'),
        stream(part, stop, { ...end, reasoning_effort }, '[DONE]'),
        stream(part, { choices: [{ ...stop.choices[0], reasoning_effort }] }, end, '[DONE]'),
        stream({ choices: [{ delta: { content: assistant.content, reasoning_effort } }] }, stop, end, '[DONE]'),
      );
    }
    for (const cost of [undefined, '0', 1]) {
      const costs = { ...usage, cost };
      invalid.push(json({ ...result, usage: costs }), stream(part, stop, { ...end, usage: costs }, '[DONE]'));
    }
    let validated = 0;
    for (const reply of invalid) {
      prepareGo(reply);
      await assert.rejects(invokeWithEffort(level, call(() => { validated++; return true; })), providerFailure);
    }
    assert.equal(validated, 0);
  });
}
for (const format of ['JSON', 'SSE']) {
  test('DeepSeek проверяет уровень и в message, и в delta для ' + format, async () => {
    const main = { ...assistant, reasoning_effort: 'max' };
    const response = (extra: object) => format === 'JSON'
      ? json({ ...goResult, model: deepseek.id, choices: [{ finish_reason: 'stop', message: main, delta: extra }] })
      : stream({ choices: [{ delta: main, message: extra }] }, stop, { ...last, model: deepseek.id }, '[DONE]');
    for (const conflict of [{ reasoning_effort: 'low' }, { reasoning: { effort: 'low' } }]) {
      prepareGo(response(conflict));
      await assert.rejects(invokeWithEffort('max'), providerFailure);
    }
    prepareGo(response({ reasoning_effort: 'max', content: 'Другое поле' }));
    assert.deepEqual((await invokeWithEffort('max')).message, assistant);
  });
}
test('Go не принимает противоречивый, неполный или платный ответ. Валидатор не вызывается', async () => {
  let n = 0;
  for (const response of [
    json({ ...goResult, model: undefined }), json({ ...goResult, model: 'another' }),
    json({ ...goResult, usage: { ...usage, cost: undefined } }), json({ ...goResult, usage: { ...usage, cost: '0' } }),
    json({ ...goResult, usage: { ...usage, total_tokens: 44 } }), json({ ...goResult, choices: [] }),
    stream(part, stop, { usage, choices: [] }, '[DONE]'), stream(part, stop, { ...last, model: '' }, '[DONE]'),
    stream({ ...part, model: 'another' }, stop, last, '[DONE]'), stream(part, { ...stop, id: 'two' }, last, '[DONE]'),
    stream(part, stop, last), stream(part, last, '[DONE]'), stream(part, stop, { ...last, usage: undefined }, '[DONE]'),
    stream({ ...part, usage: { ...usage, cost: 1 } }, stop, last, '[DONE]'),
    stream(part, stop, last, '[DONE]', { ...last, model: 'another' }),
  ]) {
    prepareGo(response);
    await assert.rejects(invoke(go, call(() => { n++; return true; })), providerFailure);
  }
  assert.equal(n, 0);
});
test('Ошибки сети, ключа и контекста не раскрывают ответ и не дают повторного вызова', async () => {
  for (const profile of [go, openai]) {
    const url = profile === go ? chatUrl : responsesUrl;
    for (const status of [0, 400, 401, 403, 429, 500, 503]) {
      events = [];
      const fail = () => {
        if (!status) throw new Error('synthetic');
        return Response.json({ error: { code: 'context_length_exceeded', message: 'synthetic' } }, { status });
      };
      if (profile === openai) replies.push(fail);
      else prepareGo(fail);
      await assert.rejects(invoke(profile), err => err instanceof Error && !err.message.includes('synthetic')
        && 'code' in err && /^PROVIDER_/.test(String(err.code)));
      assert.deepEqual(events, [...(profile === go ? [quotaUrl, listUrl, quotaUrl] : []), 'reserve', url]);
    }
  }
});
test('Ответ строго ограничен по формату, числу байтов и времени', async () => {
  const valid = JSON.stringify(completed);
  for (const type of ['application/json-other', 'text/json', 'text/event-stream', 'application/json; charset=utf-16']) {
    replies.push(() => new Response(valid, { headers: { 'content-type': type } }));
    await assert.rejects(invoke(), providerFailure);
  }
  const headers = { 'content-type': 'application/json' };
  const broken = Buffer.from(valid.replace('spec', 'BAD'));
  broken[broken.indexOf('BAD')] = 255;
  replies.push(() => new Response(broken, { headers }));
  await assert.rejects(invoke(), providerFailure);
  let cancelled = false;
  replies.push(() => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); }, cancel() { cancelled = true; },
  }), { headers }));
  await assert.rejects(invoke(), providerFailure);
  assert.equal(cancelled, true);
  const controller = new AbortController();
  replies.push(() => new Response(new ReadableStream({ start() { setTimeout(() => controller.abort(), 5); } }), { headers }));
  await assert.rejects(invoke(openai, { ...call(), signal: controller.signal }), { code: 'PROVIDER_CANCELLED' });
});

test('Отсутствующий или некорректный ключ исключает даже резервирование', async () => {
  for (const key of ['', ' ', undefined, 'mock\nmock']) {
    await assert.rejects(callApprovalProfile(openai, key as string, call(), async () => { events.push('reserve'); }), providerFailure);
  }
  assert.deepEqual(events, []);
});
test('Отмена и просроченная квота во время бронирования не приводят к отправке', async () => {
  const controller = new AbortController();
  await assert.rejects(invoke(openai, { ...call(), signal: controller.signal }, async () => controller.abort()),
    { code: 'PROVIDER_CANCELLED' });
  assert.deepEqual(events, []);
  const now = Date.now;
  try {
    prepareGo(json(goResult));
    await assert.rejects(invoke(go, { ...call(), deadline: now() + 60000 }, async () => {
      Date.now = () => now() + 16000;
    }), { code: 'PROVIDER_RATE_LIMIT' });
  } finally { Date.now = now; }
  assert.deepEqual(events, [quotaUrl, listUrl, quotaUrl]);
});
test('Пустое плавающее окно Go может сдвинуться между двумя проверками', async () => {
  const first = { ...period, percent: 0 };
  const last = { ...first, resetsAt: new Date(Date.parse(first.resetsAt) + 1000).toISOString() };
  prepareGo(json(goResult), undefined,
    { usage: { ...quota.usage, rolling: first } }, { usage: { ...quota.usage, rolling: last } });
  assert.equal((await invoke(go)).actual, go.id);
});
test('Фрагменты UTF-8 и границы SSE не зависят от границ пакетов', async () => {
  const value = '{"пример":"шкаф"}';
  const data = Buffer.from(await stream({ model: glm.id, choices: [{ delta: { content: value } }] },
    stop, { choices: [], usage: { ...usage, total_tokens: undefined } }, '[DONE]')().text());
  prepareGo(() => new Response(new ReadableStream({
    start(controller) {
      for (const byte of data) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  assert.equal((await invoke(go)).message.content, value);
});
test('Превышение лимита текста CAD и противоречивые подтверждённые параметры не разрешают коррекцию', async () => {
  let n = 0;
  for (const data of [
    { ...completed, output: [{ ...output, content: [{ type: 'output_text', text: 'я'.repeat(262145) }] }] },
    { ...completed, reasoning: { effort: 'low' } },
    { ...completed, store: true },
  ]) {
    replies.push(json(data));
    await assert.rejects(invoke(openai, call(() => { n++; return true; })), providerFailure);
  }
  assert.equal(n, 0);
});

test('Отзыв последнего допуска в момент отправки сохраняет исходную ошибку без POST', async () => {
  const error = new Error('Время разрешения истекло');
  replies.push(json(completed));
  await assert.rejects(callApprovalProfile(openai, 'synthetic', call(), async () => () => { throw error; }),
    reason => reason === error);
  assert.deepEqual(events, []);
});
test('Responses принимает только итоговое сообщение после завершённого рассуждения', async () => {
  let validated = 0;
  for (const items of [
    [{ ...output, phase: 'commentary' }], [{ ...output, phase: null, status: 'incomplete' }], [{ ...output, phase: 'other' }],
    [{ type: 'reasoning', status: 'incomplete' }, output],
    [{ ...output, phase: 'commentary', content: [{ type: 'output_text', text: 'Предварительное описание' }] }],
  ]) {
    replies.push(json({ ...completed, output: items }));
    await assert.rejects(invoke(openai, call(() => { validated++; return false; })), providerFailure);
  }
  assert.equal(validated, 0);
  for (const phase of [undefined, null, 'final_answer']) {
    replies.push(json({ ...completed, output: [{ type: 'reasoning', status: 'completed' }, { ...output, phase }] }));
    assert.deepEqual((await invoke()).message, assistant);
  }
});
const rawReply = (body: string, type = 'application/json') => () => new Response(body, { headers: { 'content-type': type } });
const event = (value: unknown) => 'data: ' + JSON.stringify(value) + '\n\n';
const validGoStream = event(part) + event(stop) + event(last);
const replaceCost = (body: string) => body.replace('"cost":0', '"cost":1,"co\\u0073t":0');
test('Повторяющиеся имена JSON в ответе и событиях SSE не затирают ошибку', async () => {
  let n = 0;
  for (const [profile, reply] of [
    [openai, rawReply(JSON.stringify(completed).replace('"model":', '"\\u006dodel":"other","model":'))],
    [go, rawReply(replaceCost(JSON.stringify(goResult)))],
    [go, rawReply(replaceCost(validGoStream) + 'data: [DONE]\n\n', 'text/event-stream')],
  ] as const) {
    if (profile === openai) replies.push(reply);
    else prepareGo(reply);
    await assert.rejects(invoke(profile, call(() => { n++; return true; })), providerFailure);
  }
  assert.equal(n, 0);
});
test('Одинаковые имена разных объектов, большие числа и двоеточия внутри текста допустимы', async () => {
  const body = JSON.stringify({ ...completed, detail: [{ model: 'a:"b\\c:d' }, { model: 'b' }] });
  replies.push(rawReply('{"number":123456789012345678901234567890,' + body.slice(1)));
  assert.deepEqual((await invoke()).message, assistant);
});
test('В явном режиме Go не принимает оборванное или ошибочное событие вместо завершения', async () => {
  for (const tail of ['data: [DONE]', 'data: [DONE]\n', 'data: [DONE]\r\n', 'event: error\ndata: [DONE]\n\n',
    'event: other\ndata: [DONE]\n\n', 'data: [DONE]\n\nevent: error\n\n']) {
    prepareGo(rawReply(validGoStream + tail, 'text/event-stream'));
    await assert.rejects(invoke(go), providerFailure);
  }
  prepareGo(rawReply(': комментарий\n\n' + validGoStream + 'event: message\ndata: [DONE]\n\n', 'text/event-stream'));
  assert.deepEqual((await invoke(go)).message, assistant);
});
test('Поля id и retry в SSE не подтверждают модель и не вызывают повторной отправки', async () => {
  const metadata = 'retry: 1\n\nid: ' + glm.id + '\n';
  const done = 'event: message\nid: two\nretry: 1\ndata: [DONE]\n\n';
  prepareGo(rawReply(metadata + validGoStream + done, 'text/event-stream'));
  assert.deepEqual((await invoke(go)).message, assistant);
  const oneCall = [quotaUrl, listUrl, quotaUrl, 'reserve', chatUrl];
  assert.deepEqual(events, oneCall);
  for (const body of [event(part) + event(stop) + event({ ...last, model: undefined }) + done,
    validGoStream + 'event: error\ndata: [DONE]\n\n', validGoStream + 'data: [DONE]\n']) {
    events = [];
    prepareGo(rawReply(metadata + body, 'text/event-stream'));
    await assert.rejects(invoke(go), providerFailure);
    assert.deepEqual(events, oneCall);
  }
});
test('У остальных клиентов SSE сохранён допуск конца файла и других типов событий', async () => {
  const body = new Response('event: other\ndata: one\ndata: two\n\ndata: [DONE]').body!;
  const items = [];
  for await (const value of eventData(body)) items.push(value);
  assert.deepEqual(items, ['one\ntwo', '[DONE]']);
});
test('Отличающийся уровень усилия Go отклоняется в JSON и в любом событии', async () => {
  for (const reply of [json({ ...goResult, reasoning_effort: 'high' }),
    stream({ ...part, reasoning_effort: 'high' }, stop, { ...last, reasoning_effort: 'low' }, '[DONE]')]) {
    prepareGo(reply);
    await assert.rejects(invoke(go), providerFailure);
  }
  prepareGo(json({ ...goResult, reasoning_effort: 'low' }));
  assert.deepEqual((await invoke(go)).message, assistant);
});
