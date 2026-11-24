import { afterEach, describe, expect, it, vi } from 'vitest';

const base = 'http://native.internal:4096';
const tier = { input: 0, output: 0, cache: { read: 0, write: 0 } };
const row = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  modelID: id,
  providerID: 'opencode',
  type: 'chat',
  name: id,
  enabled: true,
  status: 'active',
  cost: [tier],
  capabilities: { input: ['text', 'image'], output: ['text'], tools: true },
  variants: [{ id: 'high' }],
  ...overrides,
});
const publicModel = (id: string, price: number) => ({
  id,
  name: id,
  type: 'chat',
  modalities: { input: ['text', 'image/png'] },
  cost: { text: { input: { price }, output: { price } } },
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function wire(models: () => unknown[], publicRows: ReturnType<typeof publicModel>[] = []) {
  vi.stubEnv('PERO_OPENCODE_URL', base);
  vi.stubEnv('PERO_OPENCODE_PROTOCOL', '2');
  vi.stubEnv('PERO_OPENCODE_USERNAME', 'old-user');
  vi.stubEnv('PERO_OPENCODE_PASSWORD', 'native-test-password');
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input),
      auth = new Headers(init?.headers).get('authorization');
    if (url === base + '/api/model?types=chat') {
      expect(auth).toBe('Basic ' + Buffer.from('opencode:native-test-password').toString('base64'));
      return Response.json({ location: { directory: '/workspace' }, data: models() });
    }
    expect(auth).toBeNull();
    if (url === 'https://opencode.ai/inference/v1/models') return Response.json({ data: publicRows });
    if (url === 'https://opencode.ai/inference/go/v1/models') return Response.json({ data: [] });
    throw Error('Unexpected catalog route');
  });
  vi.stubGlobal('fetch', fetch);
}
describe('Опубликованный каталог OpenCode V2', () => {
  it('подтверждает vision/free по активной нативной модели и стоимости всех уровней', async () => {
    vi.resetModules();
    wire(
      () => [
        row('free'),
        row('settled-free', { cost: [] }),
        row('unknown', { cost: [] }),
        row('zero', { modelID: 'actually-paid' }),
        row('tiered', { cost: [tier, { ...tier, output: 2 }] }),
        row('cached-paid', { cost: [{ ...tier, cache: { read: 1, write: 0 } }] }),
        row('disabled', { enabled: false }),
        row('deprecated', { status: 'deprecated' }),
        row('other', { providerID: 'elsewhere' }),
        row('text', { capabilities: { input: ['text'], output: ['text'], tools: true } }),
        row('embedding', { type: 'embedding' }),
      ],
      [publicModel('settled-free', 0), publicModel('actually-paid', 1), publicModel('public-only', 0)],
    );
    const mod = await import('../src/model-catalog.js');
    const { models, defaultId } = await mod.listWebModels();
    expect(defaultId).toBe('opencode-go/glm-5.3-flash');
    expect(
      models
        .filter((m) => m.free && m.vision && m.chat && m.available)
        .map((m) => m.id)
        .sort(),
    ).toEqual(['opencode/free', 'opencode/settled-free']);
    expect(await mod.freeRuntimeModel('opencode/free')).toMatchObject({
      variant: 'high',
      variants: ['high'],
    });
    expect(await mod.freeRuntimeModel('opencode/disabled')).toBeUndefined();
  });
  it('обновляет пустой снимок, пока плагины V2 загружаются', async () => {
    vi.resetModules();
    let now = 0,
      settled = false;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    wire(() => (settled ? [row('new-free')] : []), [publicModel('new-free', 0)]);
    const mod = await import('../src/model-catalog.js');
    expect(await mod.freeRuntimeModel('opencode/new-free')).toBeUndefined();
    settled = true;
    now += 6000;
    expect(await mod.freeRuntimeModel('opencode/new-free')).toMatchObject({ model: { available: true } });
  });
});
