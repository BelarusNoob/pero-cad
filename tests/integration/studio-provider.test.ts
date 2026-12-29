import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Context } from '@earendil-works/pi-ai';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@bazis/storage';
import { createProvider } from '../../studio/provider/agent.js';
import type { Profile, SecretResolver } from '../../studio/provider/types.js';
import { UsageLedger } from '../../studio/usage/ledger.js';
import type { Attempt } from '../../studio/usage/types.js';

const db = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const profiles: Record<Profile['protocol'], Profile> = {
  responses: {
    protocol: 'responses', provider: 'alpha', version: 'v1', model: 'alpha-model',
    baseUrl: 'https://alpha.example.test/v1', secretRef: 'stand/alpha', headers: { 'X-Project': 'alpha' },
    maxOutput: 4096, contextWindow: 16384, images: false, reasoning: 'low',
    tariff: { version: 'spring', currency: 'USD', rates: { input: '5', cached: '1', output: '20' } },
  },
  chat: {
    protocol: 'chat', provider: 'beta', version: 'v2', model: 'beta-model',
    baseUrl: 'https://beta.example.test/v1', secretRef: 'stand/beta', headers: { 'X-Client': 'beta' },
    maxOutput: 8192, contextWindow: 32768, images: false, reasoning: 'high',
    tariff: { version: 'summer', currency: 'USD', rates: { input: '2', cached: '1', output: '6' } },
  },
};
const resolver: SecretResolver = async ref => {
  const profile = Object.values(profiles).find(p => p.secretRef === ref);
  if (!profile) throw new Error('В тесте нет такого подключения.');
  return { provider: profile.provider, baseUrl: profile.baseUrl, apiKey: 'fixture-' + profile.provider };
};
const question = 'Уточни ширину стола.';
const beforeTool = 'Проверю размеры.';
const hidden = 'private-reasoning-fixture';
const answer = 'Ширина стола 720 мм.';
const args = { item: 'desk' };
const result = '{"width":720}';

function events(data: (object | '[DONE]')[]) {
  const stream = data.map(event => 'data: ' + (event === '[DONE]' ? event : JSON.stringify(event)) + '\n\n');
  return new Response(stream.join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

function responses(withTool: boolean) {
  const message = {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: withTool ? beforeTool : answer, annotations: [] }],
  };
  const output = withTool ? [
    { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: hidden }] },
    message,
    { type: 'function_call', id: 'fc_1', call_id: 'call_measure', name: 'measure',
      arguments: JSON.stringify(args), status: 'completed' },
  ] : [message];
  const response = { id: 'resp_1', model: profiles.responses.model, object: 'response' };
  const usage = { input_tokens: 100, output_tokens: 10, total_tokens: 110,
    input_tokens_details: { cached_tokens: 20 }, output_tokens_details: { reasoning_tokens: 4 } };
  return events([
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: 'response.completed', response: { ...response, status: 'completed', output, usage } },
  ]);
}

function chat(withTool: boolean) {
  const chunk = { id: 'chatcmpl_1', model: profiles.chat.model, object: 'chat.completion.chunk' };
  const delta = (value: object, finish_reason: string | null = null) =>
    ({ ...chunk, choices: [{ index: 0, delta: value, finish_reason }] });
  const usage = { prompt_tokens: 250, completion_tokens: 30, total_tokens: 280,
    prompt_cache_hit_tokens: 50, prompt_cache_miss_tokens: 200 };
  return events([
    delta({ role: 'assistant' }),
    ...(withTool ? [
      delta({ reasoning_content: hidden }), delta({ content: beforeTool }),
      delta({ tool_calls: [{ index: 0, id: 'call_measure', type: 'function',
        function: { name: 'measure', arguments: JSON.stringify(args) } }] }),
    ] : [delta({ content: answer })]),
    delta({}, withTool ? 'tool_calls' : 'stop'), { ...chunk, usage, choices: [] }, '[DONE]',
  ]);
}

describe.skipIf(!db)('Смена поставщика во время работы над изделием', () => {
  const schema = 'studio_provider_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let created = false;
  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: db });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    created = true;
    pool = new pg.Pool({ connectionString: db, options: '-c search_path=' + schema + ',pg_catalog' });
    expect((await pool.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema);
    await migrate(pool, migrations);
  });
  afterAll(async () => {
    await pool?.end();
    if (created) await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin?.end();
  });

  it.each(['responses', 'chat'] as const)('продолжает после вызова инструмента через %s', async protocol => {
    const task: Omit<Attempt, 'id' | 'provider' | 'profileVersion' | 'tariff' | 'model'> = {
      workspaceId: 'team', userId: 'engineer', jobId: randomUUID(), itemId: randomUUID(),
      revisionId: null, operation: 'create', role: 'designer',
    };
    const ledger = new UsageLedger(pool);
    const first = profiles[protocol];
    const second = profiles[protocol === 'responses' ? 'chat' : 'responses'];
    const requests: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (requests.length > 2) throw new Error('Лишняя отправка.');
      return request.url.endsWith('/responses') ? responses(requests.length === 1) : chat(requests.length === 1);
    };
    const context: Context = {
      messages: [{ role: 'user', content: question, timestamp: Date.now() }],
      tools: [{ name: 'measure', description: 'Измерить изделие', parameters: {
        type: 'object', properties: { item: { type: 'string' } }, required: ['item'], additionalProperties: false,
      } }],
    };
    const start = createProvider({ profile: first, ledger, task, resolver, fetchImpl });
    const assistant = await start.streamFn(start.model, context).result();
    expect(assistant).toMatchObject({ model: first.model, stopReason: 'toolUse' });
    const call = assistant.content.find(block => block.type === 'toolCall');
    if (!call) throw new Error('Модель не вызвала инструмент.');
    expect(call).toMatchObject({ name: 'measure', arguments: args });
    context.messages.push(assistant, {
      role: 'toolResult', toolCallId: call.id, toolName: call.name, isError: false,
      content: [{ type: 'text', text: result }], timestamp: Date.now(),
    });
    const next = createProvider({ profile: second, ledger, task, resolver, fetchImpl });
    const reply = await next.streamFn(next.model, context).result();
    expect(reply).toMatchObject({ model: second.model, stopReason: 'stop', content: [{ type: 'text', text: answer }] });
    expect(requests).toHaveLength(2);
    const bodies = await Promise.all(requests.map(async (request, index) => {
      const profile = index === 0 ? first : second;
      const path = profile.protocol === 'responses' ? '/responses' : '/chat/completions';
      expect(request.url).toBe(profile.baseUrl + path);
      expect(request.headers.get('authorization')).toBe('Bearer fixture-' + profile.provider);
      expect(request.headers.get('x-project')).toBe(profile === profiles.responses ? 'alpha' : null);
      expect(request.headers.get('x-client')).toBe(profile === profiles.chat ? 'beta' : null);
      const body = await request.json() as { messages?: { role: string; tool_calls?: { id: string }[] }[]; input?: object[] };
      expect(body).toMatchObject({ model: profile.model, stream: true });
      expect(JSON.stringify(body)).toContain(question);
      return body;
    }));
    const continued = bodies[1];
    expect(JSON.stringify(continued)).toContain(beforeTool);
    expect(JSON.stringify(continued)).not.toContain(hidden);
    if (second.protocol === 'chat') {
      const message = continued.messages?.find(m => m.role === 'assistant');
      const id = message?.tool_calls?.[0]?.id;
      // Pi может объединять call_id и идентификатор элемента Responses при переходе в Chat.
      expect(id).toMatch(/^call_measure/);
      expect(message).toMatchObject({ tool_calls: [{ function: { name: call.name, arguments: JSON.stringify(args) } }] });
      expect(continued.messages?.find(m => m.role === 'tool')).toMatchObject({ tool_call_id: id, content: result });
    } else {
      expect(continued.input).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(args) }),
        expect.objectContaining({ type: 'function_call_output', call_id: call.id, output: result }),
      ]));
    }

    const rows = await new UsageLedger(pool).list(task.workspaceId, { itemId: task.itemId! });
    expect(rows).toHaveLength(2);
    for (const profile of [first, second]) {
      const isResponses = profile.protocol === 'responses';
      expect(rows.find(row => row.provider === profile.provider)).toMatchObject({
        ...task, profileVersion: profile.version, model: profile.model, actualModel: profile.model,
        status: 'answered', tariff: profile.tariff, amount: isResponses ? '0.00062' : '0.00063',
        usage: isResponses
          ? { input: 100, output: 10, cached: 20, cacheWrite: null, reasoning: 4 }
          : { input: 250, output: 30, cached: 50, cacheWrite: null, reasoning: null },
      });
    }
    expect(JSON.stringify(rows)).not.toContain(hidden);
  });
});
