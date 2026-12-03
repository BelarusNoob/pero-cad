import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { importB3d } from '../../packages/web-model/src/b3d-import.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { makeWorkshopB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const path = 'assembly/push';

type Member = { id: string; ownerKey: string; cookie: string; sessionHash: string };
type Model = { projectId: string; revisionId: string };
type ProviderReply = { status: number; retryAfterMs?: number };

function publicKey() {
  const pair = createECDH('prime256v1');
  pair.generateKeys();
  return pair.getPublicKey().toString('base64url');
}

function subscription(endpoint: string) {
  return { endpoint, expirationTime: null as number | null, keys: { p256dh: publicKey(), auth: randomBytes(16).toString('base64url') } };
}

describe.skipIf(!database)('уведомления о новых назначениях через HTTP и PostgreSQL', () => {
  const schema = 'cad_push_http_' + randomUUID().replaceAll('-', '');
  const applicationServerKey = publicKey();
  const calls: { endpoint: string; payload: string; ttlSeconds: number }[] = [];
  const responses = new Map<string, ProviderReply[]>();
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let base: string;
  let master: Member;
  let assembler: Member;
  let anotherDevice: Member;
  let outsider: Member;
  let pending: Member;
  let first: Model;
  let newest: Model;
  let followup: Model;
  let retryModel: Model;
  let revokeModel: Model;
  let expireModel: Model;

  async function organization(name: string) {
    const id = randomUUID();
    await pool.query('INSERT INTO web_organizations (id,name) VALUES ($1,$2)', [id, name]);
    return id;
  }

  async function session(account: Pick<Member, 'id' | 'ownerKey'>): Promise<Member> {
    const token = randomBytes(32).toString('base64url');
    const sessionHash = digest(token);
    await pool.query(`
      INSERT INTO web_sessions (token_hash,owner_key,account_id,expires_at)
      VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')
    `, [sessionHash, account.ownerKey, account.id]);
    return { ...account, sessionHash, cookie: `pero_web_session=${token}` };
  }

  async function member(label: string, organizationId: string, role: 'master' | 'assembler', mustChange = false) {
    const id = randomUUID();
    const ownerKey = role === 'master' ? `organization:${organizationId}` : `assembler:${id}`;
    await pool.query(`
      INSERT INTO web_accounts (id,organization_id,email,password_hash,email_confirmed_at,role,must_change_password)
      VALUES ($1,$2,$3,'unused-fixture-hash',clock_timestamp(),$4,$5)
    `, [id, organizationId, `${label}@example.test`, role, mustChange]);
    return session({ id, ownerKey });
  }

  async function seed(cad: CadStore, previous?: Model): Promise<Model> {
    const source = makeWorkshopB3dFixture({ panels: previous ? 2 : 1, references: 0, omittedCuts: 0 });
    const sourceName = 'Контрольные панели.b3d';
    const project = await cad.queueImport(master.ownerKey, { requestKey: randomUUID(), sourceName, sourceFormat: 'b3d', source,
      projectId: previous?.projectId, baseRevisionId: previous?.revisionId });
    const job = await cad.claimImport();
    if (!job) throw Error('Не создано задание на контрольный импорт.');
    const scene = importB3d(source, sourceName);
    expect(await cad.finishImport(job, { scene, glb: makeGlb(scene) })).toBe(true);
    return { projectId: project.id, revisionId: (await cad.project(master.ownerKey, project.id)).revisions[0]!.id };
  }

  function request(route: string, actor?: Member, options: { method?: string; body?: object } = {}) {
    return fetch(`${base}/api/web/${route}`, {
      method: options.method ?? (options.body ? 'POST' : 'GET'),
      headers: { ...(actor && { cookie: actor.cookie }), ...(options.body && { 'Content-Type': 'application/json' }) },
      body: options.body && JSON.stringify(options.body),
    });
  }

  async function subscribe(actor: Member, body: ReturnType<typeof subscription>) {
    const response = await request(path + '/subscriptions', actor, { body });
    expect(response.ok).toBe(true);
    const { id } = await response.json() as { id: string };
    expect(id).toMatch(/^[a-f0-9-]{36}$/u);
    return id;
  }

  async function disable(actor: Member, id: string) {
    expect((await request(path + '/subscriptions/' + id, actor, { method: 'DELETE' })).status).toBe(204);
  }

  async function assign(target: Model) {
    const response = await request(`cad/projects/${target.projectId}/assignments`, master, {
      body: { assemblerId: assembler.id, revisionId: target.revisionId },
    });
    expect(response.status).toBe(201);
    return (await response.json() as { assignment: { id: string } }).assignment;
  }

  function forEndpoint(endpoint: string) {
    return calls.filter(item => item.endpoint === endpoint);
  }

  async function waitCount(endpoint: string, count: number) {
    await vi.waitFor(() => expect(forEndpoint(endpoint)).toHaveLength(count), { timeout: 5000 });
  }

  async function pendingDelivery(id: string, attempts: number) {
    return vi.waitFor(async () => {
      const { rows } = await pool.query<{ attempts: number; available_at: Date; revision_id: string }>(
        'SELECT attempts, available_at, revision_id FROM cad_assembly_push_deliveries WHERE subscription_id=$1', [id],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].attempts).toBe(attempts);
      return rows[0];
    }, { timeout: 5000 });
  }

  async function due(id: string) {
    await pool.query('UPDATE cad_assembly_push_deliveries SET available_at=clock_timestamp() WHERE subscription_id=$1', [id]);
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    const alpha = await organization('Первая мастерская уведомлений');
    const beta = await organization('Вторая мастерская уведомлений');
    [master, assembler, outsider, pending] = await Promise.all([
      member('push-master', alpha, 'master'), member('push-assembler', alpha, 'assembler'),
      member('push-outsider', beta, 'assembler'), member('push-pending', alpha, 'assembler', true),
    ]);
    anotherDevice = await session(assembler);
    const cad = new CadStore(pool);
    first = await seed(cad);
    newest = await seed(cad, first);
    followup = await seed(cad, newest);
    retryModel = await seed(cad);
    revokeModel = await seed(cad);
    expireModel = await seed(cad);
    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', demoEnabled: false, demoRecipeVersion: 1, invites: new Map(), secureCookies: false,
      assemblyPush: { applicationServerKey, pollIntervalMs: 25, async send(sub, payload, ttlSeconds) {
        calls.push({ endpoint: sub.endpoint, payload, ttlSeconds });
        return responses.get(sub.endpoint)?.shift() ?? { status: 201 };
      } },
      runtime: {
        demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Проверка уведомлений не меняет декор.'); },
        plan: async () => { throw Error('Проверка уведомлений не вызывает ИИ.'); },
        exportB3d: async () => { throw Error('Проверка уведомлений не экспортирует B3D.'); },
      },
      convertCadImport: async () => { throw Error('Контрольный B3D уже подготовлен.'); },
    }), { prefix: '/api/web' });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it('проверяет роль, официальный адрес провайдера и ключи подписки, сохраняет её для одной сессии', async () => {
    const config = await request(path + '/config', assembler);
    expect(config.status).toBe(200);
    expect(await config.json()).toEqual({ enabled: true, applicationServerKey });
    expect((await request(path + '/config')).status).toBe(401);
    expect((await request(path + '/config', master)).status).toBe(403);
    expect((await request(path + '/config', pending)).status).toBe(403);
    const sub = subscription('https://fcm.googleapis.com/wp/enabled-device');
    const id = await subscribe(assembler, sub);
    const subscriptionPath = path + '/subscriptions/' + id;
    const device = await request(subscriptionPath, assembler);
    expect(device.status).toBe(200);
    expect(await device.json()).toEqual({ id });
    expect((await request(subscriptionPath, outsider)).status).toBe(404);
    expect((await request(subscriptionPath, anotherDevice)).status).toBe(404);
    expect(await subscribe(assembler, sub)).toBe(id);
    expect((await request(path + '/subscriptions', outsider, { body: sub })).status).toBe(409);
    await disable(outsider, id);
    expect(await subscribe(assembler, sub)).toBe(id);
    for (const body of [
      { ...sub, endpoint: 'https://fcm.googleapis.com.example.test/wp/host' },
      { ...sub, endpoint: 'https://192.0.2.1/wp/network' },
      { ...sub, endpoint: 'http://fcm.googleapis.com/wp/plain' },
      { ...sub, endpoint: 'https://fcm.googleapis.com:444/wp/port' },
      { ...sub, endpoint: 'https://name@fcm.googleapis.com/wp/user' },
      { ...sub, endpoint: 'https://@fcm.googleapis.com/wp/user' },
      { ...sub, endpoint: 'https://updates.push.services.mozilla.com/wrong/path' },
      { ...sub, expirationTime: Date.now() - 3000 },
      { ...sub, keys: { ...sub.keys, p256dh: Buffer.alloc(65, 4).toString('base64url') } },
      { ...sub, keys: { ...sub.keys, auth: 'AA' } },
    ]) expect((await request(path + '/subscriptions', assembler, { body })).status).toBe(400);
    const rotated = { ...sub, endpoint: 'https://fcm.googleapis.com/wp/rotated-device', expirationTime: Date.now() + 30_000.5 };
    expect(await subscribe(assembler, rotated)).toBe(id);
    await disable(assembler, id);
    expect((await request(subscriptionPath, assembler)).status).toBe(404);
    const enabledAgain = await subscribe(assembler, sub);
    expect(enabledAgain).not.toBe(id);
    await disable(assembler, enabledAgain);
  });

  it('посылает только обезличенное событие новым редакциям на активные устройства и закрывает удалённую подписку', async () => {
    const chrome = subscription('https://fcm.googleapis.com/wp/chrome-current');
    const mozilla = subscription('https://updates.push.services.mozilla.com/wpush/v2/firefox-current');
    const apple = subscription('https://web.push.apple.com/apple-other');
    const chromeId = await subscribe(assembler, chrome);
    const mozillaId = await subscribe(anotherDevice, mozilla);
    const appleId = await subscribe(outsider, apple);
    const initial = await assign(first);
    await waitCount(chrome.endpoint, 1);
    await waitCount(mozilla.endpoint, 1);
    expect(forEndpoint(apple.endpoint)).toHaveLength(0);
    expect((await assign(first)).id).toBe(initial.id);
    await delay(100);
    expect(forEndpoint(chrome.endpoint)).toHaveLength(1);
    expect(forEndpoint(mozilla.endpoint)).toHaveLength(1);
    expect((await assign(newest)).id).toBe(initial.id);
    await waitCount(chrome.endpoint, 2);
    await waitCount(mozilla.endpoint, 2);
    await disable(assembler, chromeId);
    await assign(followup);
    await waitCount(mozilla.endpoint, 3);
    expect(forEndpoint(chrome.endpoint)).toHaveLength(2);
    for (const { payload, ttlSeconds } of calls) {
      expect(JSON.parse(payload)).toEqual({ type: 'assembly-assignment' });
      expect(ttlSeconds).toBeGreaterThan(0);
    }
    await disable(anotherDevice, mozillaId);
    await disable(outsider, appleId);
  });

  it('назначает отсрочку для 429 и 503 и убирает подписку после 410', async () => {
    const sub = subscription('https://fcm.googleapis.com/fcm/send/retrying-device');
    const id = await subscribe(assembler, sub);
    responses.set(sub.endpoint, [{ status: 429, retryAfterMs: 90_000 }, { status: 503 }, { status: 410 }]);
    await assign(retryModel);
    await waitCount(sub.endpoint, 1);
    const firstDelay = await pendingDelivery(id, 1);
    expect(firstDelay.available_at.getTime() - Date.now()).toBeGreaterThan(80_000);
    expect(firstDelay.revision_id).toBe(retryModel.revisionId);
    await due(id);
    await waitCount(sub.endpoint, 2);
    const secondDelay = await pendingDelivery(id, 2);
    expect(secondDelay.available_at.getTime() - Date.now()).toBeGreaterThan(1000);
    await due(id);
    await waitCount(sub.endpoint, 3);
    await vi.waitFor(async () => {
      expect((await pool.query('SELECT id FROM cad_assembly_push_subscriptions WHERE id=$1', [id])).rowCount).toBe(0);
    }, { timeout: 5000 });
  });

  it('отбрасывает очередь при отзыве, просроченной сессии и выходе устройства', async () => {
    const revoke = subscription('https://web.push.apple.com/revoke-example');
    const logout = subscription('https://fcm.googleapis.com/wp/logout-example');
    const stale = subscription('https://updates.push.services.mozilla.com/wpush/v1/expired-example');
    const revokedId = await subscribe(assembler, revoke);
    responses.set(revoke.endpoint, [{ status: 429 }]);
    const assignment = await assign(revokeModel);
    await waitCount(revoke.endpoint, 1);
    await pendingDelivery(revokedId, 1);
    expect((await request(`cad/projects/${revokeModel.projectId}/assignments/${assignment.id}`, master, { method: 'DELETE' })).status).toBe(204);
    await due(revokedId);
    await delay(100);
    expect(forEndpoint(revoke.endpoint)).toHaveLength(1);
    await disable(assembler, revokedId);

    const logoutId = await subscribe(anotherDevice, logout);
    const expiredDevice = await session(assembler);
    const staleId = await subscribe(expiredDevice, stale);
    responses.set(logout.endpoint, [{ status: 503 }]);
    responses.set(stale.endpoint, [{ status: 503 }]);
    await assign(expireModel);
    await waitCount(logout.endpoint, 1);
    await waitCount(stale.endpoint, 1);
    await pendingDelivery(logoutId, 1);
    await pendingDelivery(staleId, 1);
    expect((await request('session', anotherDevice, { method: 'DELETE' })).status).toBe(200);
    expect((await pool.query('SELECT id FROM cad_assembly_push_subscriptions WHERE id=$1', [logoutId])).rowCount).toBe(0);
    await pool.query("UPDATE web_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash=$1", [expiredDevice.sessionHash]);
    await due(staleId);
    await vi.waitFor(async () => {
      expect((await pool.query('SELECT id FROM cad_assembly_push_deliveries WHERE subscription_id=$1', [staleId])).rowCount).toBe(0);
    }, { timeout: 5000 });
    expect(forEndpoint(logout.endpoint)).toHaveLength(1);
    expect(forEndpoint(stale.endpoint)).toHaveLength(1);
  });
});
