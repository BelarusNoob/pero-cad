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
