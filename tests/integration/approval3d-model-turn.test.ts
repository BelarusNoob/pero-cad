import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalHash } from '@bazis/contracts';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '@bazis/storage';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { buildApp } from '../../apps/api/src/app.js';
import { webConfig } from '../../apps/api/src/web/config.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import type { callModel } from '../../packages/web-model/src/go.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const openai = 'openai:gpt-6.3-astra';
const go = 'go:glm-5.3-flash';
const responses = 'https://api.openai.com/v1/responses';
const usage = 'https://opencode.ai/inference/go/v1/usage';
const models = 'https://opencode.ai/inference/go/v1/models';
const completions = 'https://opencode.ai/inference/go/openai/v1/chat/completions';
const chest = {
  kind: 'case', name: 'Комод', size: [1160, 820, 490], top: 'flush', handle: 'none',
  bands: [2, 3].map(across => ({ columns: [{ type: 'drawers', count: 1, across }] })),
};
const base = (project: { id: string; currentId: string }) => ({ projectId: project.id, baseRevisionId: project.currentId });
const localFetch = globalThis.fetch;

function openaiResponse(model = 'gpt-6.3-astra', text = JSON.stringify(chest)) {
  return Response.json({
    status: 'completed', model, service_tier: 'default',
    output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  });
}

describe.skipIf(!database)('Модель сотрудника в согласовании через HTTP и PostgreSQL', () => {
  const schema = 'approval_model_' + randomUUID().replaceAll('-', '');
  const servers: FastifyInstance[] = [];
  const legacy = vi.fn<typeof callModel>();
  const remote = vi.fn<typeof fetch>();
  const invite = randomUUID();
  const otherInvite = randomUUID();
  let admin: pg.Pool;
  let pool: pg.Pool;
  let origin: string;
  let disabled: string;
  let cookie: string;
  let other: string;
  let images: { name: string; mime: string; data: string }[];

  async function server(enabled: boolean) {
    const config = webConfig({
      BAZIS_WEB_INVITES: 'primary:' + invite + ',secondary:' + otherInvite,
      ...(enabled && {
        PERO_APPROVAL3D_PROFILES: openai + ',' + go, PERO_APPROVAL3D_PROFILE_OWNERS: 'primary',
        PERO_APPROVAL3D_OPENAI_API_KEY: 'mock-a', PERO_APPROVAL3D_OPENAI_MAX_CALLS: '80',
        OPENCODE_GO_API_KEY: 'mock-b', PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY: '1',
      }),
    }, '.', 'http://localhost');
    const app = await buildApp({
      pool, cfg: {
        postgres: { host: '', port: 0, database: '', user: '', password: '' },
        apiHost: '127.0.0.1', apiPort: 0, masterKey: 'integration', opencodeUrl: '', publicApiUrl: 'http://localhost',
      },
      web: {
        ...config, demoRecipeVersion: 1, callPlannerModel: legacy,
        runtime: {
          demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
          listModels: async () => ({ defaultId: '', models: [] }),
          applyPartDecor: () => { throw new Error('В этом разделе декоры архива недоступны.'); },
          plan: async () => { throw new Error('Режим планировщика недоступен.'); },
          exportB3d: async scene => exportB3dBytesForTest(scene),
        },
      },
    });
    servers.push(app);
    return app.listen({ host: '127.0.0.1', port: 0 });
  }

  async function login(token: string) {
    const response = await localFetch(origin + '/api/web/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
    });
    expect(response.status).toBe(200);
    return response.headers.getSetCookie()[0]!.split(';')[0]!;
  }

  beforeAll(async () => {
    vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
    vi.stubEnv('PERO_APPROVAL3D_COMPACT', '');
    vi.stubGlobal('fetch', remote);
    admin = new pg.Pool({ connectionString: database });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new pg.Pool({ connectionString: database, options: '-c search_path=' + schema + ',pg_catalog' });
    await migrate(pool, fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url)));
    const photo = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#c68833' } }).png().toBuffer();
    images = [{ name: 'synthetic.png', mime: 'image/png', data: photo.toString('base64') }];
    origin = await server(true);
    disabled = await server(false);
    cookie = await login(invite);
    other = await login(otherInvite);
    expect(remote).not.toHaveBeenCalled();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const app of servers) await app.close();
    await pool?.end();
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
      await admin.end();
    }
  });

  beforeEach(() => {
    legacy.mockReset().mockResolvedValue({ role: 'assistant', content: JSON.stringify(chest) });
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    remote.mockReset().mockImplementation(async (url, init) => {
      if (url === responses && init?.method === 'POST') return openaiResponse();
      if (url === usage && (init?.method ?? 'GET') === 'GET') {
        const window = { status: 'ok', percent: 1, resetsAt };
        return Response.json({ usage: { rolling: window, weekly: window, monthly: window } });
      }
      if (url === models && (init?.method ?? 'GET') === 'GET') return Response.json({
        data: [{ id: 'glm-5.3-flash', canonical_id: 'zhipuai/glm-5.3-flash', limit: { context: 64000, output: 8000 } }],
      });
      if (url === completions && init?.method === 'POST') return Response.json({
        model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(chest) } }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3, cost: 0 },
      });
      throw new Error('Неожиданный сетевой запрос.');
    });
  });

  type Options = { server?: string; cookie?: string; key?: string; token?: string };
  function request(path: string, body?: object, options: Options = {}) {
    return localFetch((options.server ?? origin) + '/api/web/approval3d/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        cookie: options.cookie ?? cookie,
        ...(options.token && { 'X-Pero-Approval-Token': options.token }),
        ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': options.key ?? randomUUID() }),
      },
      body: body && JSON.stringify(body),
    });
  }

  async function project(body: object | string, options?: Options) {
    const reply = typeof body === 'string' ? await request(body, undefined, options) : await request('turn', body, options);
    const data = await reply.json();
    expect(reply.status, data.error).toBe(200);
    expect(JSON.stringify(data)).not.toMatch(/mock-[ab]|_approval|api\.openai|opencode\.ai/u);
    return data.project;
  }

  it('показывает только разрешённые варианты без фоновых обращений и кэширования', async () => {
    const response = await request('models');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual({ profiles: [
      { id: openai, provider: 'openai', label: 'GPT-6.3 Astra', effort: 'high' },
      { id: go, provider: 'go', label: 'GLM-5.3-Flash', effort: 'low' },
    ] });
    for (const options of [{ cookie: other }, { server: disabled }]) {
      expect(await (await request('models', undefined, options)).json()).toEqual({ profiles: [] });
      expect((await request('turn', { images, profileId: openai }, options)).status).toBe(403);
    }
    expect((await request('models', undefined, { cookie: '' })).status).toBe(401);
    expect(remote).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it.each([true, false])('связывает подтверждённое имя с ответом и ключом повтора при quick=%s', async quick => {
    for (const profileId of [openai, go]) {
      const key = randomUUID();
      const body = { quick, images, profileId, instruction: 'Построй комод с ящиками' };
      const first = await project(body, { key });
      const inference = { execution: 'provider', profileId, actual: profileId };
      expect(first.revision.inference).toEqual(inference);
      expect(first.revisions).toMatchObject([{ inference }]);
      expect(Boolean(first.revision.quick)).toBe(quick);
      expect(first.revision.scene.motions).toHaveLength(5);
      expect((await project(body, { key, server: disabled })).revision).toEqual(first.revision);
      expect((await request('turn', { ...body, profileId: profileId === go ? openai : go }, { key })).status).toBe(409);
      expect((await request('projects/' + first.id, undefined, { cookie: other })).status).toBe(404);
      const urls = remote.mock.calls.map(([url]) => url);
      expect(urls).toEqual(profileId === openai ? [responses] : [usage, models, usage, completions]);
      const payload = JSON.parse(String(remote.mock.calls.at(-1)![1]!.body));
      expect(payload.model).toBe(profileId.split(':')[1]);
      expect(JSON.stringify(payload)).not.toContain('synthetic.png');
      remote.mockClear();
    }
    expect(legacy).not.toHaveBeenCalled();
  });

  it('хранит выбор при импорте и локальной правке без доступа к модели, скрывает его от гостя', async () => {
    const first = await project({ importRecipe: chest, profileId: openai, requirements: { width: 1160 } });
    expect(first.revision.inference).toEqual({ execution: 'import', profileId: openai });
    const row = { kind: 'drawers', row: 1, xMm: [440.125] };
    const next = await project({ ...base(first), requirements: { sectionAxes: [row] } }, { server: disabled });
    expect(next.revision.inference).toEqual({ execution: 'local', profileId: openai });
    expect(next.revision.sectionAxes[0]).toMatchObject({ ...row, status: 'confirmed' });
    const resized = await project({ ...base(next), profileId: openai, requirements: { width: 1220 } }, { server: disabled });
    expect(resized.revision.inference).toEqual({ execution: 'local', profileId: openai });
    expect(resized.revision.scene.size[0]).toBe(1220);
    const painted = await project({ ...base(resized), profileId: go, instruction: 'Перекрась правый верхний фасад в #446167' });
    expect(painted.revision.inference).toEqual({ execution: 'local', profileId: go });
    expect(painted.revision.changes).toMatchObject({ finish: 1, geometry: 0 });
    const path = 'projects/' + first.id;
    expect((await project(path + '?revisionId=' + first.currentId)).revision).toEqual(first.revision);
    const share = await request(path + '/share', { revisionId: painted.currentId });
    const token = (await share.json()).token;
    const guest = { token, cookie: '' };
    const view = await request('guest', undefined, guest);
    expect(view.status).toBe(200);
    expect(await view.text()).not.toMatch(/inference|profileId|glm-|openai|_approval/iu);
    expect((await request('models', undefined, guest)).status).toBe(401);
    if (hasB3dExporter) {
      const sketch = await request(path + '/revisions/' + painted.currentId + '/sketch.b3d');
      expect(sketch.status).toBe(200);
      expect(sketch.headers.get('x-pero-sketch-sections')).toBe('1');
      expect(Buffer.from(await sketch.arrayBuffer()).toString('latin1')).not.toMatch(/inference|profileId|glm-|openai|_approval/iu);
    }
    expect(remote).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it('отказывает без повторного явного выбора, не отправляет в прежнюю модель', async () => {
    const first = await project({ quick: true, images, profileId: openai });
    for (const options of [{}, { profileId: openai }]) {
      const reply = await request('turn', { ...base(first), instruction: 'Перекрась правый верхний фасад в зелёный', ...options },
        options.profileId ? { server: disabled } : undefined);
      expect(reply.status).toBe(422);
      expect((await reply.json()).error).toMatch(/модел/iu);
    }
    expect((await project('projects/' + first.id)).revisions).toHaveLength(1);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('отказывает до отправки по истёкшему ключу явно выбранной модели даже без квитанции', async () => {
    const key = randomUUID();
    const instruction = 'Построй комод с ящиками';
    const hash = canonicalHash({
      base: undefined, note: instruction, importSpec: undefined, quick: true, profileId: openai,
      images: images.map(({ name, mime, data }) => ({ name, mime, hash: digest(Buffer.from(data, 'base64')) })),
    });
    await pool.query(
      "INSERT INTO cad_approval3d_turns(owner_key, request_key, request_hash, started_at) VALUES ($1,$2,$3,now()-interval '7 minutes')",
      ['employee:primary', key, hash],
    );
    expect((await request('turn', { instruction, images, profileId: openai, quick: true }, { key })).status).toBe(409);
    expect(remote).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it.each([
    { model: 'deepseek-v4.1-flash', cost: 0 },
    { model: 'glm-5.3-flash', cost: 1 },
  ])('не принимает неподтверждённое исполнение Go при %j', async ({ model, cost }) => {
    const reply = remote.getMockImplementation()!;
    remote.mockImplementation(async (url, init) => {
      if (url !== completions) return reply(url, init);
      return Response.json({
        model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(chest) } }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3, cost },
      });
    });
    const body = { quick: true, images, profileId: go };
    const key = randomUUID();
    expect((await request('turn', body, { key })).status).toBe(503);
    expect((await request('turn', body, { key })).status).toBe(409);
    expect(remote.mock.calls.map(([url]) => url)).toEqual([usage, models, usage, completions]);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('не принимает подменённый ответ и не оплачивает повтор после ошибки', async () => {
    remote.mockResolvedValueOnce(openaiResponse('gpt-6.2-sol'));
    const key = randomUUID();
    const body = { quick: true, images, profileId: openai };
    const reply = await request('turn', body, { key });
    expect([502, 503]).toContain(reply.status);
    expect(await reply.text()).not.toMatch(/OpenCode|mock-a|gpt-6.2-sol|output_text/iu);
    expect((await request('turn', body, { key })).status).toBe(409);
    expect((await request('turn', { images, quick: true }, { key })).status).toBe(409);
    expect((await request('turn', { importRecipe: chest }, { key, server: disabled })).status).toBe(409);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('запрещает произвольные параметры, подмену профиля в форме и импорт служебных данных', async () => {
    for (const profileId of [null, [], 3, { id: go }, '', ' ' + go, go + ' ', 'go:test', 'gpt-6.3-astra']) {
      expect((await request('turn', { images, profileId })).status).toBe(400);
    }
    for (const key of ['effort', 'url', 'key', 'model', 'provider', 'inference', '_approvalInference']) {
      expect((await request('turn', { images, profileId: go, [key]: 'mock' })).status).toBe(400);
    }
    const forged = { _approvalInference: { profileId: go, execution: 'provider', actual: go } };
    const spec = { name: 'Тумба', size: [600, 750, 450], cabinets: [{ id: 'cab', sections: [{ rows: [{ kind: 'open' }] }] }] };
    for (const input of [{ importRecipe: { ...chest, ...forged } }, { importSpec: { ...spec, ...forged } }]) {
      expect((await request('turn', input)).status).toBe(422);
    }
    expect(remote).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it('распознаёт старую запись без имени и отказывает при противоречивой подписи', async () => {
    const first = await project({ importRecipe: chest });
    await pool.query("UPDATE cad_approval3d_revisions SET spec=spec-'_approvalInference' WHERE id=$1", [first.currentId]);
    const old = await project('projects/' + first.id);
    expect(old.revision).not.toHaveProperty('inference');
    expect(old.revisions[0]).not.toHaveProperty('inference');
    const invalid = { execution: 'provider', profileId: openai, actual: go };
    await pool.query("UPDATE cad_approval3d_revisions SET spec=jsonb_set(spec,'{_approvalInference}',$2) WHERE id=$1",
      [first.currentId, invalid]);
    expect((await request('projects/' + first.id)).status).toBe(500);
    expect((await request('turn', { ...base(first), images, profileId: go })).status).toBe(500);
    expect(remote).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it('блокирует одновременную отправку и не сохраняет результат после выхода сотрудника', async () => {
    const session = await login(invite);
    const key = randomUUID();
    const body = { quick: true, profileId: openai, images };
    let duplicate: Response | undefined;
    let logout: Response | undefined;
    remote.mockImplementationOnce(async () => {
      duplicate = await request('turn', body, { key, server: disabled });
      logout = await localFetch(origin + '/api/web/session', { method: 'DELETE', headers: { cookie: session } });
      return openaiResponse();
    });
    const before = await (await request('projects')).json();
    const reply = await request('turn', body, { key, cookie: session });
    expect(duplicate?.status).toBe(503);
    expect(logout?.status).toBe(200);
    expect(reply.status).toBe(401);
    expect(await (await request('projects')).json()).toEqual(before);
    expect((await request('turn', body, { key })).status).toBe(409);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('сохраняет прежний режим без подписи неподтверждённым именем', async () => {
    const first = await project({ quick: true, images }, { server: disabled });
    expect(first.revision.inference).toEqual({ execution: 'unknown' });
    expect(legacy).toHaveBeenCalledOnce();
    expect(remote).not.toHaveBeenCalled();
  });
});
