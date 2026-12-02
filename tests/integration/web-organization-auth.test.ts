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
const password = 'Фасады и двери 2026';
const visibleOrigin = 'https://cad-organization.example.test';
const legacyInvite = 'organization-auth-invite-fixture';

describe.skipIf(!database)('регистрация мастера через HTTP и PostgreSQL', () => {
  const schema = 'organization_auth_' + randomUUID().replaceAll('-', '');
  const inbox = new Map<string, string[]>();
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let origin: string;
  let deliveryUnavailable = false;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url)));
    const mailFixture = {
      async sendConfirmation(email: string, address: string) {
        if (deliveryUnavailable) throw new Error('Временный отказ почтового стенда.');
        inbox.set(email, [...(inbox.get(email) ?? []), address]);
      },
    };
    const reverseProxy = { trustedProxyIp: '127.0.0.1' };
    app = await buildApp({
      cfg: {
        postgres: { host: '', port: 0, database: '', user: '', password: '' },
        apiHost: '127.0.0.1', apiPort: 0, masterKey: 'integration', opencodeUrl: '', publicApiUrl: visibleOrigin,
      },
      pool,
      web: {
        ...mailFixture,
        ...reverseProxy,
        demoEnabled: false, demoRecipeVersion: 1, staticRoot: 'apps/web/dist', secureCookies: true,
        publicOrigin: visibleOrigin,
        invites: new Map([['employee:preserved', digest(legacyInvite)]]),
        convertCadImport: async () => { throw new Error('Проверка учётных записей не импортирует файлы.'); },
        runtime: {
          demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
          listModels: async () => ({ defaultId: '', models: [] }),
          applyPartDecor: () => { throw new Error('Проверка учётных записей не меняет декоры.'); },
          plan: async () => { throw new Error('Проверка учётных записей не обращается к ИИ.'); },
          exportB3d: async () => { throw new Error('Проверка учётных записей не экспортирует файлы.'); },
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

  function request(path: string, options: { method?: string; body?: object; cookie?: string } = {}) {
    return fetch(`${origin}/api/web/${path}`, {
      method: options.method ?? (options.body ? 'POST' : 'GET'),
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.cookie ? { cookie: options.cookie } : {}),
      },
      body: options.body && JSON.stringify(options.body),
    });
  }

  function tokenFor(email: string) {
    const link = inbox.get(email)?.at(-1);
    expect(link).toBeDefined();
    const address = new URL(link!);
    expect(address.origin).toBe(visibleOrigin);
    expect(address.pathname + address.search).toBe('/');
    const token = new URLSearchParams(address.hash.slice(1)).get('confirm-email');
    expect(token).toMatch(/^[\w-]{43}$/u);
    return token!;
  }

  async function login(email: string) {
    const response = await request('session', { body: { email, password } });
    expect(response.status).toBe(200);
    const header = response.headers.getSetCookie().find(value => value.startsWith('pero_web_session='));
    expect(header).toMatch(/HttpOnly/iu);
    expect(header).toMatch(/Secure/iu);
    expect(header).toMatch(/SameSite=Strict/iu);
    return { cookie: header!.split(';')[0], session: await response.json() };
  }

  it('подтверждает адрес один раз, выдаёт отдельную учётную запись и завершает сессию', async () => {
    const email = 'master-one@example.test';
    const state = await request('session');
    expect(await state.json()).toMatchObject({ authenticated: false, registrationAvailable: true });
    const registration = await request('registration', { body: { email: ' MASTER-ONE@Example.Test ', organizationName: 'Ателье мебели' } });
    expect(registration.status).toBe(202);
    expect(await registration.json()).toEqual({ accepted: true });
    expect(registration.headers.getSetCookie()).toEqual([]);
    expect((await request('session', { body: { email, password } })).status).toBe(401);
    expect((await request('registration', { body: { email, organizationName: 'Повтор' } })).status).toBe(202);
    expect(inbox.get(email)).toHaveLength(1);

    const token = tokenFor(email);
    const short = await request('registration/confirm', { body: { token, password: 'коротко' } });
    expect(short.status).toBe(400);
    const results = await Promise.all([1, 2].map(() => request('registration/confirm', { body: { token, password } })));
    expect(results.map(result => result.status).sort()).toEqual([200, 400]);
    expect(results.flatMap(result => result.headers.getSetCookie())).toEqual([]);
    for (const result of results) await result.json();

    const { rows } = await pool.query<{ email: string; password_hash: string }>(
      'SELECT email,password_hash FROM web_accounts WHERE email=$1', [email],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.password_hash).toMatch(/^scrypt:/u);
    expect(rows[0]?.password_hash).not.toContain(password);
    expect((await request('session', { body: { email, password: 'не тот пароль для кабинета' } })).status).toBe(401);
    const { cookie, session } = await login(email);
    expect(session).toMatchObject({ authenticated: true, demoSession: false, role: 'master', organization: { name: 'Ателье мебели' } });
    expect(await (await request('session', { cookie })).json()).toEqual(session);
    expect((await request('cad/planner/projects', { cookie })).status).toBe(403);
    expect((await request('projects', { cookie })).status).toBe(403);
    expect((await request('session', { method: 'DELETE', cookie })).status).toBe(200);
    expect((await request('cad/projects', { cookie })).status).toBe(401);
  });

  it('изолирует библиотеки организаций и прежние приглашения', async () => {
    const emails = ['alpha@example.test', 'beta@example.test'];
    const masters = [];
    for (const email of emails) {
      expect((await request('registration', { body: { email, organizationName: 'Одинаковое название' } })).status).toBe(202);
      expect((await request('registration/confirm', { body: { token: tokenFor(email), password } })).status).toBe(200);
      masters.push(await login(email));
    }
    const [alpha, beta] = masters;
    expect(alpha.session.organization.id).not.toBe(beta.session.organization.id);
    const body = new FormData();
    body.set('file', new Blob(['BZ85']), 'Закрытая модель.b3d');
    const added = await fetch(`${origin}/api/web/cad/imports`, {
      method: 'POST', headers: { cookie: alpha.cookie, 'Idempotency-Key': 'first-model-alpha' }, body,
    });
    expect(added.status).toBe(202);
    const { project: { id: project } } = await added.json();
    expect(await (await request('cad/projects', { cookie: alpha.cookie })).json()).toMatchObject({ projects: [{ id: project }] });
    expect(await (await request('cad/projects', { cookie: beta.cookie })).json()).toEqual({ projects: [] });
    expect((await request(`cad/projects/${project}`, { cookie: beta.cookie })).status).toBe(404);

    const old = await request('session', { body: { token: legacyInvite } });
    expect(old.status).toBe(200);
    const oldCookie = old.headers.getSetCookie()[0]!.split(';')[0];
    expect((await request('cad/planner/projects', { cookie: oldCookie })).status).toBe(200);
    expect(await (await request('cad/projects', { cookie: oldCookie })).json()).toEqual({ projects: [] });
  });

  it('отклоняет истёкшую ссылку и позволяет повторить отправку после сбоя', async () => {
    const email = 'retry@example.test';
    deliveryUnavailable = true;
    try {
      expect((await request('registration', { body: { email, organizationName: 'Повтор отправки' } })).status).toBe(503);
    } finally {
      deliveryUnavailable = false;
    }
    expect(inbox.has(email)).toBe(false);
    await pool.query("UPDATE web_account_registrations SET requested_at=now()-interval '2 minutes' WHERE email=$1", [email]);
    expect((await request('registration', { body: { email, organizationName: 'Повтор отправки' } })).status).toBe(202);
    const expired = tokenFor(email);
    await pool.query("UPDATE web_account_registrations SET expires_at=now()-interval '1 second' WHERE email=$1", [email]);
    expect((await request('registration/confirm', { body: { token: expired, password } })).status).toBe(400);
    expect((await request('session', { body: { email, password } })).status).toBe(401);
  });

  it('ограничивает частоту попыток входа по одному адресу', async () => {
    const email = 'limited@example.test';
    for (let attempt = 0; attempt < 8; attempt++) {
      expect((await request('session', { body: { email, password } })).status).toBe(401);
    }
    expect((await request('session', { body: { email, password } })).status).toBe(429);
  });

  it('разделяет лимиты клиентов известного прокси и игнорирует заголовок от других узлов', async () => {
    const confirm = (remoteAddress: string, client: string) => app.inject({
      method: 'POST', url: '/api/web/registration/confirm', remoteAddress,
      headers: { 'x-forwarded-for': client }, payload: { password: 'коротко' },
    });
    for (let attempt = 0; attempt < 24; attempt++) {
      expect((await confirm('127.0.0.1', '192.0.2.10')).statusCode).toBe(400);
      expect((await confirm('198.51.100.1', `192.0.2.${attempt + 30}`)).statusCode).toBe(400);
    }
    expect((await confirm('127.0.0.1', '192.0.2.10')).statusCode).toBe(429);
    expect((await confirm('127.0.0.1', '192.0.2.11')).statusCode).toBe(400);
    expect((await confirm('198.51.100.1', '192.0.2.99')).statusCode).toBe(429);
  });
});
