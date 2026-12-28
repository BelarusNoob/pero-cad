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

it('отклоняет профиль без отдельного ключа, точного владельца или безопасного предела', () => {
  for (const change of [
    { PERO_APPROVAL3D_PROFILES: 'openai:unknown' },
    { PERO_APPROVAL3D_PROFILES: 'go:glm-5.3-flash', OPENCODE_GO_API_KEY: 'mock-go' },
    { PERO_APPROVAL3D_PROFILES: 'go:glm-5.3-flash', PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY: '1' },
    { PERO_APPROVAL3D_PROFILES: 'openai:gpt-6.3-astra, openai:gpt-6.3-astra' },
    { PERO_APPROVAL3D_OPENAI_API_KEY: '', OPENAI_API_KEY: 'mock' },
    { PERO_APPROVAL3D_OPENAI_API_KEY: 'mock\nmock' },
    ...['', '*', 'qa,qa', 'qa,', 'employee:qa', 'qa2'].map(PERO_APPROVAL3D_PROFILE_OWNERS => ({ PERO_APPROVAL3D_PROFILE_OWNERS })),
    ...['', '0', '-1', '1.1', '1e2', '1001'].map(PERO_APPROVAL3D_OPENAI_MAX_CALLS => ({ PERO_APPROVAL3D_OPENAI_MAX_CALLS })),
  ]) {
    assert.throws(() => site({ ...settings, ...change }), error =>
      error instanceof Error && !/mock|unknown/.test(error.message));
  }
});
