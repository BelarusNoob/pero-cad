import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@bazis/storage';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { buildApp } from '../../apps/api/src/app.js';
import { digest } from '../../apps/api/src/web/storage.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
type Request = { cookie?: string; token?: string; body?: object; key?: string; method?: string; headers?: Record<string, string> };

describe.skipIf(!database)('Клиентская ссылка на редакцию 3D-модели через HTTP и PostgreSQL', () => {
  const schema = 'approval3d_share_' + randomUUID().replaceAll('-', '');
  const invites = new Map<string, string>();
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let origin: string;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url)));
    app = await buildApp({
      pool,
      cfg: {
        postgres: { host: '', port: 0, database: '', user: '', password: '' },
        apiHost: '127.0.0.1', apiPort: 0, masterKey: 'integration', opencodeUrl: '', publicApiUrl: 'https://cad.example.test',
      },
      web: {
        invites, demoEnabled: true, demoRecipeVersion: 1, staticRoot: 'apps/web/dist', secureCookies: true,
        publicOrigin: 'https://cad.example.test',
        callPlannerModel: async () => { throw new Error('Публикация не обращается к ИИ.'); },
        runtime: {
          demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
          listModels: async () => ({ defaultId: '', models: [] }),
          applyPartDecor: () => { throw new Error('Публикация не меняет декоры.'); },
          plan: async () => { throw new Error('Публикация не требует планировщика.'); },
          exportB3d: async () => { throw new Error('Публикация не требует экспорта B3D.'); },
        },
      },
    });
    origin = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  function request(path: string, { cookie, token, body, key, method, headers }: Request = {}) {
    return fetch(origin + '/api/web/' + path, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: {
        ...(cookie && { cookie }), ...(body && { 'Content-Type': 'application/json' }),
        ...(token && { 'X-Pero-Approval-Token': token }), ...(key && { 'Idempotency-Key': key }), ...headers,
      },
      body: body && JSON.stringify(body),
    });
  }

  async function login() {
    const token = randomUUID();
    invites.set('employee:' + token, digest(token));
    const response = await request('session', { body: { token } });
    expect(response.status).toBe(200);
    return response.headers.getSetCookie()[0]!.split(';')[0]!;
  }

  async function model(cookie: string, base?: { id: string; currentId: string }) {
    const importSpec = {
      name: base ? 'Новая тумба' : 'Тумба', size: [base ? 800 : 600, 750, 450],
      cabinets: [{ id: 'unit', sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }],
      questions: ['Вопрос сотруднику'], assumptions: ['Внутреннее допущение'],
    };
    const response = await request('approval3d/turn', {
      cookie, key: randomUUID(),
      body: { importSpec, instruction: 'Закрытое задание', projectId: base?.id, baseRevisionId: base?.currentId },
    });
    expect(response.status).toBe(200);
    return (await response.json()).project;
  }

  const share = (id: string) => 'approval3d/projects/' + id + '/share';
  const state = (id: string, revision: string) => share(id) + '?revisionId=' + revision;
  const discussion = 'approval3d/guest/comments';
  const comment = { author: 'Алексей', text: 'Можно сделать ручки светлее?' };

  async function publish(cookie: string, project: { id: string; currentId: string }) {
    const response = await request(share(project.id), { cookie, body: { revisionId: project.currentId } });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const reply = await response.json();
    expect(reply).toEqual({ revisionId: project.currentId, shareId: expect.any(String), token: expect.stringMatching(/^[\w-]{43}$/u) });
    return reply.token as string;
  }

  it('публикует только выбранную раннюю редакцию без задания, вопросов и внутренней истории', async () => {
    const cookie = await login();
    const first = await model(cookie);
    const latest = await model(cookie, first);
    const path = state(first.id, first.currentId);
    const initial = await request(path, { cookie });
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ active: false, shareId: null, revisionId: first.currentId, comments: [] });
    const token = await publish(cookie, first);
    expect(await (await request(path, { cookie })).json()).toEqual({ active: true, shareId: expect.any(String), revisionId: first.currentId, comments: [] });
    const secondState = await request(state(first.id, latest.currentId), { cookie });
    expect(await secondState.json()).toEqual({ active: false, shareId: null, revisionId: latest.currentId, comments: [] });
    const guest = await request('approval3d/guest', { token });
    expect(guest.status).toBe(200);
    expect(guest.headers.get('cache-control')).toContain('no-store');
    expect(guest.headers.get('referrer-policy')).toBe('no-referrer');
    expect(guest.headers.getSetCookie()).toEqual([]);
    const view = await guest.json();
    expect(view).toEqual({
      name: 'Тумба', number: 1, comments: [],
      scene: { ...first.revision.scene, assumptions: [], questions: [] },
    });
    expect(view.scene.dimensionSources.width).toBe('assumed');
    expect(JSON.stringify(view)).not.toContain(token);
  });

  it('заменяет и отзывает ссылку одной редакции, защищая новую выдачу от устаревшей вкладки', async () => {
    const cookie = await login();
    const first = await model(cookie);
    const second = await model(cookie, first);
    const otherToken = await publish(cookie, second);
    const revisionId = first.currentId;
    const path = state(first.id, revisionId);
    const issue = (shareId: string | null) => request(share(first.id), { cookie, body: { revisionId, shareId } });
    const results = await Promise.all([issue(null), issue(null)]);
    expect(results.map(response => response.status).sort()).toEqual([200, 409]);
    const old = await results.find(response => response.ok)!.json();
    const current = await (await issue(old.shareId)).json();
    expect(current.token).not.toBe(old.token);
    expect(current.shareId).not.toBe(old.shareId);
    expect((await issue(old.shareId)).status).toBe(409);
    const revoke = (id: string) => request(path + '&shareId=' + id, { cookie, method: 'DELETE' });
    expect((await revoke(old.shareId)).status).toBe(409);
    expect((await request('approval3d/guest', { token: old.token })).status).toBe(404);
    expect((await request('approval3d/guest', { token: current.token })).status).toBe(200);
    expect(await (await revoke(current.shareId)).json()).toEqual({ active: false, shareId: null, revisionId, comments: [] });
    expect((await request('approval3d/guest', { token: current.token })).status).toBe(404);
    expect((await request('approval3d/guest', { token: otherToken })).status).toBe(200);
  });

  it('показывает гостю обсуждение его ссылки, а владельцу сохраняет историю редакции после отзыва', async () => {
    const cookie = await login();
    const first = await model(cookie);
    const token = await publish(cookie, first);
    const key = randomUUID();
    const send = () => request(discussion, { token, body: comment, key });
    const responses = await Promise.all([send(), send()]);
    expect(responses.map(result => result.status)).toEqual([200, 200]);
    const result = await responses[0].json();
    expect(result).toEqual({ comments: [{ id: expect.any(String), createdAt: expect.any(String), ...comment }] });
    expect(await responses[1].json()).toEqual(result);
    expect(await (await send()).json()).toEqual(result);
    expect((await request(discussion, { token, key, body: { ...comment, text: 'Другое сообщение' } })).status).toBe(409);
    expect(await (await request(discussion, { token })).json()).toEqual(result);
    expect((await (await request('approval3d/guest', { token })).json()).comments).toEqual(result.comments);
    const second = await model(cookie, first);
    const path = state(first.id, first.currentId);
    const owner = () => request(path, { cookie }).then(response => response.json());
    expect((await owner()).comments).toEqual(result.comments);
    expect((await (await request(state(first.id, second.currentId), { cookie })).json()).comments).toEqual([]);
    expect((await request(path, { cookie, method: 'DELETE' })).status).toBe(200);
    expect(await owner()).toEqual({ active: false, shareId: null, revisionId: first.currentId, ...result });
    expect((await request(discussion, { token })).status).toBe(404);
    expect((await send()).status).toBe(404);
    expect((await request(discussion, { token, key: randomUUID(), body: comment })).status).toBe(404);
    const replacement = await publish(cookie, first);
    expect(await (await request(discussion, { token: replacement })).json()).toEqual({ comments: [] });
    expect((await owner()).comments).toEqual(result.comments);
  });

  it('ограничивает частоту новых комментариев и допускает безопасный повтор после потери ответа', async () => {
    const cookie = await login();
    const token = await publish(cookie, await model(cookie));
    const first = randomUUID();
    const write = (key = randomUUID()) => request(discussion, { token, key, body: comment });
    expect((await write(first)).status).toBe(200);
    for (let i = 1; i < 12; i++) expect((await write()).status).toBe(200);
    expect((await write()).status).toBe(429);
    const replay = await write(first);
    expect(replay.status).toBe(200);
    expect((await replay.json()).comments).toHaveLength(12);
  });

  it('требует права владельца и явное указание редакции из выбранного проекта', async () => {
    const cookie = await login();
    const owner = await model(cookie);
    const sibling = await model(cookie);
    const other = await login();
    const token = await publish(cookie, owner);
    const path = state(owner.id, owner.currentId);
    const body = { revisionId: owner.currentId };
    for (const [session, status] of [[undefined, 401], ['pero_web_demo=1', 403], [other, 404]] as const) {
      expect((await request(path, { cookie: session, token })).status).toBe(status);
      expect((await request(share(owner.id), { cookie: session, token, body })).status).toBe(status);
      expect((await request(path, { cookie: session, token, method: 'DELETE' })).status).toBe(status);
    }
    expect((await request(share(owner.id), { cookie })).status).toBe(400);
    expect((await request(share(owner.id), { cookie, body: {} })).status).toBe(400);
    expect((await request(share(owner.id), { cookie, method: 'DELETE' })).status).toBe(400);
    expect((await request(share(sibling.id), { cookie, body })).status).toBe(404);
    expect((await request(state(sibling.id, owner.currentId), { cookie })).status).toBe(404);
    expect((await request(state(sibling.id, owner.currentId), { cookie, method: 'DELETE' })).status).toBe(404);
    expect((await request('approval3d/guest', { token })).status).toBe(200);
  });

  it('принимает только гостевой заголовок и не разрешает запись с постороннего сайта', async () => {
    const cookie = await login();
    const project = await model(cookie);
    const token = await publish(cookie, project);
    expect((await request('approval3d/guest', { cookie })).status).toBe(404);
    expect((await request('approval3d/guest', { headers: { authorization: 'Bearer ' + token } })).status).toBe(404);
    expect((await request(discussion, { token: 'Z'.repeat(43) })).status).toBe(404);
    const origin = 'https://other.example.test';
    const preflight = await request(discussion, {
      method: 'OPTIONS', headers: { origin, 'access-control-request-headers': 'x-pero-approval-token' },
    });
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
    const headers = { origin, 'sec-fetch-site': 'cross-site' };
    const write = await request(discussion, { headers, token, key: randomUUID(), body: comment });
    expect(write.status).toBe(403);
    expect(write.headers.get('access-control-allow-origin')).toBeNull();
    const path = state(project.id, project.currentId);
    expect((await request(path, { headers, cookie, method: 'DELETE' })).status).toBe(403);
    const response = await request(discussion, { token });
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(await response.json()).toEqual({ comments: [] });
  });

  it('отклоняет пустые и длинные сообщения, записывает только имя и текст с ключом UUID', async () => {
    const cookie = await login();
    const token = await publish(cookie, await model(cookie));
    const submit = (body: object, key: string = randomUUID()) => request(discussion, { token, key, body });
    for (const input of [{ author: ' ' }, { text: '\n' }, { author: 'Я'.repeat(81) }, { text: 'Т'.repeat(2001) }]) {
      expect((await submit({ ...comment, ...input })).status).toBe(400);
    }
    expect((await submit({ ...comment, text: 'А'.repeat(16_384) })).status).toBe(413);
    expect((await request(discussion, { token, body: comment })).status).toBe(400);
    expect((await submit(comment, 'bad-key')).status).toBe(400);
    const valid = await submit({ author: ' Алексей ', text: ' ' + comment.text + '\n', revisionId: randomUUID(), isOwner: true });
    expect(valid.headers.get('content-type')).toContain('application/json');
    expect(await valid.json()).toEqual({ comments: [{ id: expect.any(String), createdAt: expect.any(String), ...comment }] });
  });
});
