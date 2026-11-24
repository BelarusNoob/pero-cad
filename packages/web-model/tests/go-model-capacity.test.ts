import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const goUrl = 'https://opencode.ai/inference/go/v1/models';
const publicUrl = 'https://opencode.ai/inference/v1/models';
const nativeBase = 'http://opencode-runtime.invalid';
const nativeUrl = nativeBase + '/api/model?types=chat';
const id = 'glm-5.3-flash';
const fallback = { context: 1_000_000, output: 131_072 };
const row = (context: unknown, output: unknown, model = id) => ({ id: model, limit: { context, output } });

function endpoints(go: () => Response | Promise<Response>) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
    if (url === goUrl) return go();
    if (url === publicUrl) return Response.json({ data: [] });
    if (url === nativeUrl) return Response.json({ location: { directory: '/workspace' }, data: [] });
    throw new Error('Unexpected URL ' + url);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('Лимиты GLM 5.3 Flash из каталога Go', () => {
  let now: number;

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('PERO_OPENCODE_URL', nativeBase + '/');
    vi.stubEnv('PERO_OPENCODE_USERNAME', 'runtime-user');
    vi.stubEnv('PERO_OPENCODE_PASSWORD', 'runtime-only-test-secret');
    now = 9_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('обновляет рекламируемые лимиты вместе с общим снимком, синхронное чтение использует кэш', async () => {
    let release!: (response: Response) => void;
    let response: Response | Promise<Response> = new Promise(resolve => { release = resolve; });
    const fetch = endpoints(() => response);
    const { listWebModels, goModelLimits, DEFAULT_WEB_MODEL } = await import('../src/model-catalog.js');
    expect(goModelLimits()).toEqual(fallback);
    expect(fetch).not.toHaveBeenCalled();

    const first = listWebModels();
    const second = listWebModels();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([nativeUrl, publicUrl, goUrl]);
    const goRequest = fetch.mock.calls.find(([url]) => url === goUrl)?.[1];
    const nativeRequest = fetch.mock.calls.find(([url]) => url === nativeUrl)?.[1];
    expect(goRequest?.method ?? 'GET').toBe('GET');
    expect(new Headers(goRequest?.headers).has('authorization')).toBe(false);
    expect(new Headers(nativeRequest?.headers).has('authorization')).toBe(true);
    expect(goModelLimits()).toEqual(fallback);

    release(Response.json({ data: [row(2_000_000, 200_000, 'other-model'), row(900_000, 60_000)] }));
    const [catalog, concurrent] = await Promise.all([first, second]);
    expect(catalog.defaultId).toBe(DEFAULT_WEB_MODEL);
    expect(concurrent).toEqual(catalog);
    expect(goModelLimits()).toEqual({ context: 900_000, output: 60_000 });

    response = Response.json({ data: [row(1_100_000, 180_000)] });
    await listWebModels();
    expect(goModelLimits().output).toBe(60_000);
    expect(fetch).toHaveBeenCalledTimes(3);

    now += 300_001;
    await listWebModels();
    expect(goModelLimits()).toEqual({ context: 1_100_000, output: 180_000 });
    expect(Object.isFrozen(goModelLimits())).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it('сохраняет последнее принятое значение при неверном ID, схеме, типе, числе или ошибке HTTP', async () => {
    let response = Response.json({ data: [row(240_000, 80_000)] });
    endpoints(() => response);
    const { listWebModels, goModelLimits } = await import('../src/model-catalog.js');
    await listWebModels();
    const known = goModelLimits();
    expect(known).toEqual({ context: 240_000, output: 80_000 });

    const invalid = [
      Response.json({ data: [row(600_000, 150_000, 'opencode-go/' + id)] }),
      Response.json({ data: row(600_000, 150_000) }),
      Response.json({ data: [row(120_000, 80_000), row(600_000, 150_000)] }),
      Response.json({ data: [{ id }] }),
      Response.json({ data: [row('600000', 150_000)] }),
      Response.json({ data: [row(600_000, '150000')] }),
      Response.json({ data: [row(600_000.5, 150_000)] }),
      Response.json({ data: [row(600_000, 150_000.5)] }),
      Response.json({ data: [row(Number.MAX_SAFE_INTEGER + 1, 100)] }),
      Response.json({ data: [row(600_000, Number.MAX_SAFE_INTEGER + 1)] }),
      Response.json({ data: [row(600_000, 0)] }),
      Response.json({ data: [row(600_000, -20)] }),
      Response.json({ data: [row(0, 150_000)] }),
      Response.json({ data: [row(300, 500)] }),
      new Response('unavailable', { status: 503 }),
      new Response('{', { status: 200 }),
    ];
    for (const failed of invalid) {
      now += 300_001;
      response = failed;
      await listWebModels();
      expect(goModelLimits()).toBe(known);
    }
  });

  it('использует резерв при недоступном Go и без настроенного локального OpenCode', async () => {
    vi.stubEnv('PERO_OPENCODE_URL', '');
    const fetch = endpoints(() => Promise.reject(new Error('Go catalog offline')));
    const { listWebModels, goModelLimits, DEFAULT_WEB_MODEL } = await import('../src/model-catalog.js');
    expect(goModelLimits()).toEqual(fallback);
    const catalog = await listWebModels();
    expect(catalog.models.map(model => model.id)).toEqual([DEFAULT_WEB_MODEL]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([publicUrl, goUrl]);
    expect(goModelLimits()).toEqual(fallback);
  });
});
