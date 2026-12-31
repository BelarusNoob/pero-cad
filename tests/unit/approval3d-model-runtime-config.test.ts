import assert from 'node:assert/strict';
import { it } from 'vitest';
import { webConfig } from '../../apps/api/src/web/config.js';

const site = (env: Record<string, string>) => webConfig(env, '.', 'http://127.0.0.1');
const settings = {
  BAZIS_WEB_INVITES: 'qa:mock',
  PERO_APPROVAL3D_PROFILE_OWNERS: 'qa',
  PERO_APPROVAL3D_PROFILES: 'openai:gpt-6.3-astra',
  PERO_APPROVAL3D_OPENAI_API_KEY: 'mock-ai',
  PERO_APPROVAL3D_OPENAI_MAX_CALLS: '2',
  PERO_APPROVAL3D_OPENAI_BASE_URL: 'https://api.openai.com/v1',
};

it('без списка профилей сохраняет прежнюю конфигурацию даже при наличии ключей', () => {
  assert.equal(site({ ...settings, PERO_APPROVAL3D_PROFILES: '', OPENAI_API_KEY: 'mock' }).approvalProfiles, undefined);
});

it('подключает разрешённый профиль к сайту без сериализации ключа', () => {
  const options = site(settings);
  assert.ok(options.approvalProfiles);
  assert.ok(!JSON.stringify(options).includes('mock-ai'));
});

it('принимает только явный unlimited или число от 1 до 1000 и не раскрывает настройку клиенту', () => {
  const owner = 'employee:qa';
  const ai = 'openai:gpt-6.3-astra';
  const go = 'go:glm-5.3-flash';
  for (const limit of [1, 25, 1000, 'unlimited'] as const) {
    const options = site({
      ...settings, PERO_APPROVAL3D_OPENAI_MAX_CALLS: String(limit),
      PERO_APPROVAL3D_PROFILES: [ai, go].join(','), OPENCODE_GO_API_KEY: 'mock-go', PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY: '1',
    });
    const config = options.approvalProfiles!;
    assert.equal(config.connection(owner, ai)?.dailyLimit, limit);
    assert.equal(config.connection(owner, go)?.dailyLimit, undefined);
    assert.equal(config.connection('employee:other', ai), undefined);
    assert.deepEqual(config.list('employee:other'), []);
    assert.equal(config.connection(owner, 'openai:gpt-6-luna'), undefined);
    assert.doesNotMatch(JSON.stringify([options, config.list(owner)]), /mock-ai|mock-go|dailyLimit|unlimited/);
  }
});

it('требует явный адрес OpenAI и передаёт секрет ретранслятора только профилям OpenAI', () => {
  const owner = 'employee:qa';
  const ai = 'openai:gpt-6.3-astra';
  const go = 'go:glm-5.3-flash';
  const { PERO_APPROVAL3D_OPENAI_BASE_URL: _url, ...missing } = settings;
  assert.throws(() => site(missing), /PERO_APPROVAL3D_OPENAI_BASE_URL/);
  assert.deepEqual(site(settings).approvalProfiles?.connection(owner, ai)?.endpoint, { baseUrl: 'https://api.openai.com/v1' });
  // Заглавные буквы, порт по умолчанию, завершающие слэши и точка FQDN не делают адрес другим.
  for (const [value, expected] of [
    ['HTTPS://API.OPENAI.COM/v1/', 'https://api.openai.com/v1'], ['https://api.openai.com:443/v1', 'https://api.openai.com/v1'],
    ['https://api.openai.com./v1', 'https://api.openai.com/v1'],
  ] as const) {
    assert.deepEqual(site({ ...settings, PERO_APPROVAL3D_OPENAI_BASE_URL: value }).approvalProfiles?.connection(owner, ai)?.endpoint,
      { baseUrl: expected }, value);
  }
  for (const [value, expected] of [
    ['HTTPS://RELAY.EXAMPLE.TEST:8443/v1//', 'https://relay.example.test:8443/v1'], ['https://relay.example.test./v1/', 'https://relay.example.test/v1'],
  ] as const) {
    assert.deepEqual(site({ ...settings, PERO_APPROVAL3D_OPENAI_BASE_URL: value, PERO_APPROVAL3D_OPENAI_RELAY_KEY: 'relay-secret' })
      .approvalProfiles?.connection(owner, ai)?.endpoint, { baseUrl: expected, relayKey: 'relay-secret' }, value);
  }
  const config = site({
    ...settings, PERO_APPROVAL3D_PROFILES: [ai, go].join(','), OPENCODE_GO_API_KEY: 'mock-go', PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY: '1',
    PERO_APPROVAL3D_OPENAI_BASE_URL: 'https://relay.example.test/v1/', PERO_APPROVAL3D_OPENAI_RELAY_KEY: 'relay-secret',
  }).approvalProfiles!;
  assert.deepEqual(config.connection(owner, ai)?.endpoint, { baseUrl: 'https://relay.example.test/v1', relayKey: 'relay-secret' });
  assert.equal(config.connection(owner, go)?.endpoint, undefined);
  assert.equal(config.connection('employee:other', ai), undefined);
  assert.doesNotMatch(JSON.stringify([config, config.list(owner)]), /mock-ai|mock-go|relay-secret|baseUrl|endpoint/);
});

it('отклоняет небезопасный адрес OpenAI и секрет, не соответствующий адресу', () => {
  for (const PERO_APPROVAL3D_OPENAI_BASE_URL of ['', ' ', 'http://api.openai.com/v1', 'https://api.openai.com',
    'https://api.openai.com/', 'https://api.openai.com//', 'https://user:pass@api.openai.com/v1', 'https://@api.openai.com/v1',
    'https://api.openai.com/v1?x=1', 'https://api.openai.com/v1?', 'https://api.openai.com/v1#x', 'https://релей.example.test/v1',
    'api.openai.com/v1', ' https://api.openai.com/v1', 'https://api.openai.com/v1 ']) {
    assert.throws(() => site({ ...settings, PERO_APPROVAL3D_OPENAI_BASE_URL }), /PERO_APPROVAL3D_OPENAI_BASE_URL/);
  }
  const relay = 'https://relay.example.test/v1';
  for (const [change, message] of [
    [{ PERO_APPROVAL3D_OPENAI_BASE_URL: relay }, /PERO_APPROVAL3D_OPENAI_RELAY_KEY/],
    [{ PERO_APPROVAL3D_OPENAI_BASE_URL: relay, PERO_APPROVAL3D_OPENAI_RELAY_KEY: '' }, /PERO_APPROVAL3D_OPENAI_RELAY_KEY/],
    [{ PERO_APPROVAL3D_OPENAI_BASE_URL: relay, PERO_APPROVAL3D_OPENAI_RELAY_KEY: 'secret\nsecret' }, /PERO_APPROVAL3D_OPENAI_RELAY_KEY/],
    [{ PERO_APPROVAL3D_OPENAI_RELAY_KEY: 'relay-secret' }, /PERO_APPROVAL3D_OPENAI_RELAY_KEY/],
    [{ PERO_APPROVAL3D_OPENAI_RELAY_KEY: '' }, /PERO_APPROVAL3D_OPENAI_RELAY_KEY/],
    [{ PERO_APPROVAL3D_OPENAI_BASE_URL: 'https://api.openai.com./v1', PERO_APPROVAL3D_OPENAI_RELAY_KEY: 'relay-secret' }, /PERO_APPROVAL3D_OPENAI_RELAY_KEY/],
  ] as const) {
    assert.throws(() => site({ ...settings, ...change }), error => error instanceof Error && message.test(error.message));
  }
});

it('отклоняет профиль без отдельного ключа, точного владельца или явной настройки числа отправок', () => {
  const { PERO_APPROVAL3D_OPENAI_MAX_CALLS: _limit, ...missing } = settings;
  assert.throws(() => site(missing), /PERO_APPROVAL3D_OPENAI_MAX_CALLS/);
  const invalidChanges: Record<string, string>[] = [
    { PERO_APPROVAL3D_PROFILES: 'openai:unknown' },
    { PERO_APPROVAL3D_PROFILES: 'go:glm-5.3-flash', OPENCODE_GO_API_KEY: 'mock-go' },
    { PERO_APPROVAL3D_PROFILES: 'go:glm-5.3-flash', PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY: '1' },
    { PERO_APPROVAL3D_PROFILES: 'openai:gpt-6.3-astra, openai:gpt-6.3-astra' },
    { PERO_APPROVAL3D_OPENAI_API_KEY: '', OPENAI_API_KEY: 'mock' },
    { PERO_APPROVAL3D_OPENAI_API_KEY: 'mock\nmock' },
    ...['', '*', 'qa,qa', 'qa,', 'employee:qa', 'qa2'].map(PERO_APPROVAL3D_PROFILE_OWNERS => ({ PERO_APPROVAL3D_PROFILE_OWNERS })),
    { PERO_APPROVAL3D_OPENAI_MAX_CALLS: 'unlimited', PERO_APPROVAL3D_OPENAI_API_KEY: '' },
    { PERO_APPROVAL3D_OPENAI_MAX_CALLS: 'unlimited', PERO_APPROVAL3D_PROFILE_OWNERS: 'qa2' },
    ...['', '0', '-1', '1.1', '1e2', '1001', '01', ' 1', '1 ', 'Unlimited', 'unlim', 'unlimited ', ' unlimited', 'unlimited\n']
      .map(PERO_APPROVAL3D_OPENAI_MAX_CALLS => ({ PERO_APPROVAL3D_OPENAI_MAX_CALLS })),
  ];
  for (const change of invalidChanges) {
    assert.throws(() => site({ ...settings, ...change }), error =>
      error instanceof Error && !/mock|unknown/.test(error.message));
  }
});
