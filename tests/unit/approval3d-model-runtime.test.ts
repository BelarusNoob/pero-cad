import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { it } from 'vitest';
import {
  approvalProfileConfig, createApprovalModels, parseApprovalInference, parseApprovalProfileId,
} from '../../apps/api/src/web/approval3d-model-runtime.js';

const ai = 'openai:gpt-6.3-astra';
const go = 'go:glm-5.3-flash';
const deepSeek = 'go:deepseek-v4.1-flash';
const settings = {
  PERO_APPROVAL3D_PROFILE_OWNERS: 'qa, qa2', PERO_APPROVAL3D_PROFILES: [ai, go].join(','),
  PERO_APPROVAL3D_OPENAI_API_KEY: 'mock-ai', PERO_APPROVAL3D_OPENAI_MAX_CALLS: '1000',
  PERO_APPROVAL3D_OPENAI_BASE_URL: 'https://api.openai.com/v1',
  OPENCODE_GO_API_KEY: 'mock-go', PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY: '1',
};
const pool = {} as Pool;
const binding = {
  owner: 'employee:qa', key: 'test', revisionId: 'test', imported: false,
  fallback: async (): Promise<never> => assert.fail('Неожиданный вызов другой модели'),
  beforeCall: async () => assert.fail('Неожиданная отправка'),
};
const call = { messages: [], tools: [], session: 'test', deadline: Date.now() + 60000 };

it('закрепляет уровень за выбором DeepSeek, не меняя профиль, список или сведения об исполнителе', async () => {
  const config = approvalProfileConfig({ ...settings, PERO_APPROVAL3D_PROFILES: [deepSeek, ai, go].join(',') })!;
  const models = createApprovalModels(pool, config);
  const previous = { previous: deepSeek, previousReasoningEffort: 'max' } as const;
  const turns = (['low', 'high', 'max'] as const).map(reasoningEffort =>
    models.bind({ ...binding, ...previous, selected: deepSeek, reasoningEffort }));
  assert.deepEqual(turns.map(turn => turn.reasoningEffort()), ['low', 'high', 'max']);
  const inherited = models.bind({ ...binding, ...previous });
  assert.equal(inherited.reasoningEffort(), 'max');
  assert.deepEqual(inherited.inference(), { execution: 'local', profileId: deepSeek });
  await assert.rejects(inherited.invoke(call), { statusCode: 422 });
  for (const selected of [go, ai, deepSeek] as const) {
    assert.equal(models.bind({ ...binding, ...previous, selected }).reasoningEffort(), undefined);
  }
  assert.equal(models.list(binding.owner)[0].effort, 'low');
  assert.equal(config.connection(binding.owner, deepSeek)?.profile.effort, 'low');
});

it('проверяет уровень до допуска и требует явный выбор разрешённого профиля, даже если его выбрали ранее', () => {
  const models = createApprovalModels(pool, approvalProfileConfig(settings));
  for (const reasoningEffort of ['low', 'high', 'max'] as const) {
    assert.throws(() => models.bind({ ...binding, previous: deepSeek, reasoningEffort }), { statusCode: 400 });
    for (const selected of [go, ai] as const) {
      const current = models.bind({ ...binding, previous: deepSeek, selected, reasoningEffort });
      assert.equal(current.reasoningEffort(), reasoningEffort);
      const local = models.bind({ ...binding, previous: selected, previousReasoningEffort: reasoningEffort });
      assert.equal(local.reasoningEffort(), reasoningEffort);
    }
  }
  for (const value of ['medium', 'HIGH', 'max ', '', null, {}, ['high'], 1, true]) {
    assert.throws(() => models.bind({ ...binding, selected: deepSeek, reasoningEffort: value as 'high' }), { statusCode: 400 });
  }
  assert.throws(() => models.bind({ ...binding, selected: deepSeek, reasoningEffort: 'high' }), { statusCode: 403 });
  assert.throws(() => models.bind({ ...binding, previousReasoningEffort: 'high' }), { statusCode: 500 });
  assert.throws(() => models.bind({ ...binding, previous: go, previousReasoningEffort: 'medium' as 'high' }), { statusCode: 500 });
});

it('открывает список только указанным сотрудникам и возвращает только публичные свойства', () => {
  const config = approvalProfileConfig(settings);
  const registry = createApprovalModels(pool, config);
  assert.deepEqual(createApprovalModels(pool).list(binding.owner), []);
  for (const owner of ['qa', 'employee:QA', 'employee:qa3', 'account:qa', 'demo:qa']) {
    assert.deepEqual(registry.list(owner), []);
  }
  const visible = [
    { id: ai, provider: 'openai', label: 'GPT-6.3 Astra', effort: 'high' },
    { id: go, provider: 'go', label: 'GLM-5.3-Flash', effort: 'low' },
  ];
  const profiles = registry.list(binding.owner);
  assert.deepEqual(profiles, visible);
  profiles.pop();
  assert.deepEqual(registry.list('employee:qa2'), visible);
  assert.doesNotMatch(JSON.stringify({ config, registry }), /mock|qa/);
  assert.throws(() => registry.bind({ ...binding, owner: 'employee:qa3', selected: ai }), { statusCode: 403 });
  assert.throws(() => createApprovalModels(pool).bind({ ...binding, selected: go }), { statusCode: 403 });
});

it('разбирает только известные идентификаторы и достоверные данные редакции', () => {
  for (const id of [ai, go, 'go:deepseek-v4.1-flash', 'openai:gpt-6.2-sol', 'openai:gpt-6.1-terra', 'openai:gpt-6-luna', undefined]) {
    assert.equal(parseApprovalProfileId(id), id);
  }
  for (const id of ['', null, {}, [go], 'gpt-6.3-astra', 'openai:unknown', 'constructor', go + ' ']) {
    assert.throws(() => parseApprovalProfileId(id), { statusCode: 400 });
  }
  for (const data of [undefined, { execution: 'local' }, { execution: 'unknown' }, { execution: 'import', profileId: go },
    { execution: 'provider', actual: ai, profileId: ai }]) {
    assert.deepEqual(parseApprovalInference(data), data);
  }
  for (const data of [null, [], {}, { execution: 'provider' }, { execution: 'provider', actual: go, profileId: ai },
    { execution: 'local', actual: go }, { execution: 'import', profileId: null }, { execution: 'local', label: go },
    { execution: 'unknown', profileId: go }, { execution: 'local', profileId: 'other' }]) {
    assert.throws(() => parseApprovalInference(data), { statusCode: 500 });
  }
});

it('не отправляет запрос автоматически при отзыве доступа, импорте и отсутствии явного выбора', async () => {
  const registry = createApprovalModels(pool, approvalProfileConfig(settings));
  for (const turn of [
    registry.bind({ ...binding, previous: ai }),
    createApprovalModels(pool).bind({ ...binding, previous: ai, selected: ai }),
  ]) {
    assert.deepEqual(turn.inference(), { execution: 'local', profileId: ai });
    await assert.rejects(turn.invoke(call), { statusCode: 422 });
  }
  const imported = registry.bind({ ...binding, selected: go, imported: true });
  assert.deepEqual(imported.inference(), { execution: 'import', profileId: go });
  await assert.rejects(imported.invoke(call), { statusCode: 422 });
});

it('прежний вызов без выбора не приписывает ответ провайдеру', async () => {
  const unused = { query: async () => ({ rowCount: 0 }) } as unknown as Pool;
  for (const config of [undefined, approvalProfileConfig(settings)]) {
    let invocations = 0;
    const turn = createApprovalModels(unused, config).bind({
      ...binding, beforeCall: async () => {}, fallback: async input => {
        assert.equal(input, call);
        invocations++;
        return { role: 'assistant', content: '{}' };
      },
    });
    assert.deepEqual(turn.inference(), { execution: 'local' });
    await turn.invoke(call);
    assert.equal(invocations, 1);
    assert.deepEqual(turn.inference(), { execution: 'unknown' });
  }
});

it('при недоступном журнале не переходит к прежней модели или проверке подписки', async () => {
  const broken = { query: async () => { throw new Error('mock'); } } as unknown as Pool;
  const registry = createApprovalModels(broken, approvalProfileConfig(settings));
  for (const selected of [go, undefined] as const) {
    const turn = registry.bind({ ...binding, selected });
    await assert.rejects(turn.invoke(call), { statusCode: 503 });
  }
});
