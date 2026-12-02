import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '@bazis/storage';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { buildApp } from '../../apps/api/src/app.js';
import { AccountStore } from '../../apps/api/src/web/account-store.js';
import { CadObjects } from '../../apps/api/src/web/cad-objects.js';
import { digest } from '../../apps/api/src/web/storage.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const password = 'Фасады и двери 2026';
const visibleOrigin = 'https://cad-organization.example.test';
const legacyInvite = 'organization-auth-invite-fixture';
const adminInvite = 'organization-auth-system-admin-fixture';

describe.skipIf(!database)('регистрация мастера через HTTP и PostgreSQL', () => {
  const schema = 'organization_auth_' + randomUUID().replaceAll('-', '');
  const inbox = new Map<string, string[]>();
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let objectRoot: string | undefined;
  let origin: string;
  let deliveryUnavailable = false;
  const systemAdministratorOwners = new Set(['employee:sysadmin']);

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url)));
    objectRoot = await mkdtemp(join(tmpdir(), 'pero-cad-assignments-integration-'));
    const mailFixture = {
      async sendConfirmation(email: string, address: string) {
        if (deliveryUnavailable) throw new Error('Временный отказ почтового стенда.');
        inbox.set(email, [...(inbox.get(email) ?? []), address]);
      },
    };
    const reverseProxy = { trustedProxyIp: '127.0.0.1' };
    const administration = { systemAdministratorOwners };
    app = await buildApp({
      cfg: {
        postgres: { host: '', port: 0, database: '', user: '', password: '' },
        apiHost: '127.0.0.1', apiPort: 0, masterKey: 'integration', opencodeUrl: '', publicApiUrl: visibleOrigin,
      },
      pool,
      web: {
        ...mailFixture,
        ...reverseProxy,
        ...administration,
        demoEnabled: false, demoRecipeVersion: 1, staticRoot: 'apps/web/dist', secureCookies: true,
        cadObjectRoot: objectRoot,
        publicOrigin: visibleOrigin,
        invites: new Map([['employee:preserved', digest(legacyInvite)], ['employee:sysadmin', digest(adminInvite)]]),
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
    if (objectRoot) await rm(objectRoot, { recursive: true, force: true });
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  function request(path: string, options: { method?: string; body?: object; cookie?: string; headers?: Record<string, string> } = {}) {
    return fetch(`${origin}/api/web/${path}`, {
      method: options.method ?? (options.body ? 'POST' : 'GET'),
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.cookie ? { cookie: options.cookie } : {}),
        ...options.headers,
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

  async function login(email: string, value = password) {
    const response = await request('session', { body: { email, password: value } });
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
    expect((await request('cad/planner/projects', { cookie: oldCookie })).status).toBe(403);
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

  it('позволяет мастеру создать сборщика, требует новый пароль и отзывает старые сессии', async () => {
    async function masterEmail(email: string) {
      expect((await request('registration', { body: { email, organizationName: 'Организация сборщика' } })).status).toBe(202);
      expect((await request('registration/confirm', { body: { token: tokenFor(email), password } })).status).toBe(200);
      return login(email);
    }
    const master = await masterEmail('assembler-master@example.test');
    const outside = await masterEmail('assembler-outside@example.test');
    const email = 'assembler-one@example.test';
    const temporaryPassword = 'Первый пароль сборщика';
    const newPassword = 'Пароль для работы в цехе';
    const resetPassword = 'Снова временный пароль сборщика';
    const created = await request('assemblers', { cookie: master.cookie, body: { email, temporaryPassword } });
    expect(created.status).toBe(201);
    const { assembler } = await created.json();
    expect(assembler).toEqual({ id: expect.any(String), email, mustChangePassword: true });
    const list = await request('assemblers', { cookie: master.cookie });
    expect(await list.json()).toEqual({ assemblers: [assembler] });
    expect(await (await request('assemblers', { cookie: outside.cookie })).json()).toEqual({ assemblers: [] });
    const resetPath = `assemblers/${assembler.id}/temporary-password`;
    expect((await request(resetPath, { cookie: outside.cookie, body: { temporaryPassword: resetPassword } })).status).toBe(404);
    const old = await request('session', { body: { token: legacyInvite } });
    const oldCookie = old.headers.getSetCookie()[0]!.split(';')[0];
    expect((await request('assemblers', { cookie: oldCookie })).status).toBe(403);

    const initial = await login(email, temporaryPassword);
    const simultaneous = await login(email, temporaryPassword);
    expect(initial.session).toMatchObject({ role: 'assembler', mustChangePassword: true, organization: master.session.organization });
    expect((await request('cad/projects', { cookie: initial.cookie })).status).toBe(403);
    expect((await request('assemblers', { cookie: initial.cookie })).status).toBe(403);
    const change = (cookie: string, currentPassword: string, nextPassword: string) => request('account/password', {
      cookie, body: { currentPassword, newPassword: nextPassword },
    });
    expect((await change(initial.cookie, temporaryPassword, temporaryPassword)).status).toBe(400);
    expect((await change(initial.cookie, 'Неверный пароль сборщика', newPassword)).status).toBe(401);
    const completed = await change(initial.cookie, temporaryPassword, newPassword);
    expect(completed.status).toBe(200);
    expect(await completed.json()).toMatchObject({ authenticated: false });
    for (const cookie of [initial.cookie, simultaneous.cookie]) {
      expect(await (await request('session', { cookie })).json()).toMatchObject({ authenticated: false });
    }
    expect((await request('session', { body: { email, password: temporaryPassword } })).status).toBe(401);
    const working = await login(email, newPassword);
    expect(working.session).toMatchObject({ role: 'assembler', mustChangePassword: false });
    expect((await request('cad/projects', { cookie: working.cookie })).status).toBe(403);

    const sampled = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const original = AccountStore.prototype.credentials;
    const delayedRead = vi.spyOn(AccountStore.prototype, 'credentials').mockImplementationOnce(async function (this: AccountStore, loginEmail) {
      const observed = await original.call(this, loginEmail);
      sampled.resolve();
      await resume.promise;
      return observed;
    });
    const delayed = request('session', { body: { email, password: newPassword } });
    try {
      await sampled.promise;
      expect((await request(resetPath, { cookie: master.cookie, body: { temporaryPassword: resetPassword } })).status).toBe(200);
    } finally {
      resume.resolve();
      delayedRead.mockRestore();
    }
    expect((await delayed).status).toBe(401);
    expect(await (await request('session', { cookie: working.cookie })).json()).toMatchObject({ authenticated: false });
    expect((await login(email, resetPassword)).session).toMatchObject({ role: 'assembler', mustChangePassword: true });
    expect(await (await request('session', { cookie: master.cookie })).json()).toMatchObject({ authenticated: true, role: 'master' });
  });

  it('проверяет роль системного администратора на конструкторе и общих ссылках владельца', async () => {
    const ordinary = await request('session', { body: { token: legacyInvite } });
    const ordinaryCookie = ordinary.headers.getSetCookie()[0]!.split(';')[0];
    expect((await ordinary.json()).role).toBeUndefined();
    expect((await request('cad/planner/projects', { cookie: ordinaryCookie })).status).toBe(403);
    expect((await request('cad/planner/catalog', { cookie: ordinaryCookie })).status).toBe(403);
    expect((await request('projects', { cookie: ordinaryCookie })).status).toBe(200);
    expect((await request('projects', { cookie: ordinaryCookie, body: { name: 'Проект без роли' } })).status).toBe(403);

    const privileged = await request('session', { body: { token: adminInvite } });
    expect(privileged.status).toBe(200);
    expect(await privileged.json()).toMatchObject({ role: 'sysadmin' });
    const cookie = privileged.headers.getSetCookie()[0]!.split(';')[0];
    const old = await request('projects', { cookie, body: { name: 'Существующий архивный проект' } });
    expect(old.status).toBe(201);
    const oldProject = (await old.json()).project.id;
    const created = await request('cad/planner/projects', {
      cookie, headers: { 'Idempotency-Key': 'sysadmin-model' },
      body: {
        name: 'Согласование конструктора',
        room: { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] },
        blocks: [{ id: 'cabinet', templateId: 'base-door', templateVersion: 1,
          dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'back', offsetMm: 400, elevationMm: 0 }],
      },
    });
    expect(created.status).toBe(201);
    const { project } = await created.json();
    const model = `cad/planner/projects/${project.id}`;
    const reviewPath = `cad/projects/${project.id}/review`;
    const commentsPath = `cad/projects/${project.id}/revisions/${project.revision.id}/comments`;
    const body = { revisionId: project.revision.id, allowComments: true };
    const review = await request(reviewPath, { cookie, body });
    expect(review.status).toBe(201);
    const { token, review: { id: reviewId } } = await review.json();
    expect((await request(commentsPath, { cookie })).status).toBe(200);

    systemAdministratorOwners.delete('employee:sysadmin');
    try {
      expect((await (await request('session', { cookie })).json()).role).toBeUndefined();
      for (const route of [model, `${model}/sources`, `${model}/revisions/${project.revision.id}/b3d`]) {
        expect((await request(route, { cookie })).status).toBe(403);
      }
      expect((await request(`${model}/command-proposal`, { cookie, body: {} })).status).toBe(403);
      expect((await request(reviewPath, { cookie })).status).toBe(404);
      expect((await request(reviewPath, { cookie, body })).status).toBe(404);
      expect((await request(`${reviewPath}/${reviewId}`, { method: 'DELETE', cookie })).status).toBe(404);
      expect((await request(commentsPath, { cookie })).status).toBe(404);
      expect((await request('cad/review', { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
      expect((await request(`projects/${oldProject}`, { cookie })).status).toBe(200);
      expect((await request(`projects/${oldProject}/messages`, { cookie, body: {} })).status).toBe(403);
    } finally {
      systemAdministratorOwners.add('employee:sysadmin');
    }
  });

  it('выдаёт сборщику только назначенную редакцию и отзывает доступ по прежней ссылке', async () => {
    async function masterEmail(email: string) {
      expect((await request('registration', { body: { email, organizationName: 'Сборочная бригада' } })).status).toBe(202);
      expect((await request('registration/confirm', { body: { token: tokenFor(email), password } })).status).toBe(200);
      return login(email);
    }
    const master = await masterEmail('assign-master@example.test');
    const foreign = await masterEmail('assign-foreign@example.test');
    const temporaryPassword = 'Временный пароль назначения';
    const newPassword = 'Рабочий пароль назначения';
    async function newAssembler(cookie: string, email: string) {
      const result = await request('assemblers', { cookie, body: { email, temporaryPassword } });
      expect(result.status).toBe(201);
      return (await result.json()).assembler.id as string;
    }
    const firstEmail = 'assign-one@example.test';
    const secondEmail = 'assign-two@example.test';
    const assemblerId = await newAssembler(master.cookie, firstEmail);
    await newAssembler(master.cookie, secondEmail);
    const foreignEmail = 'assign-outside@example.test';
    const foreignAssembler = await newAssembler(foreign.cookie, foreignEmail);

    const owner = 'organization:' + master.session.organization.id;
    const projectId = randomUUID();
    await pool.query('INSERT INTO cad_projects (id,owner_key,name) VALUES ($1,$2,$3)', [projectId, owner, 'Контрольный шкаф']);
    const revisions = [randomUUID(), randomUUID()];
    const objects = new CadObjects(objectRoot!);
    const secondScene = {
      name: 'Редакция 2', units: 'mm', bounds: { min: [0, 0, 0], max: [1, 1, 1] },
      materials: [], modules: [], panels: [],
    };
    for (const [index, revisionId] of revisions.entries()) {
      const job = randomUUID();
      await pool.query(`
        INSERT INTO cad_import_jobs (id,project_id,owner_key,request_key,request_hash,source_name,source_format,source,status,completed_at)
        VALUES ($1,$2,$3,$4,$5,'fixture.b3d','b3d',$6,'ready',now())`,
      [job, projectId, owner, 'assembly-fixture-' + index, digest(job), Buffer.from('BZ85')]);
      if (index === 0) {
        await pool.query(`
          INSERT INTO cad_revisions (id,project_id,import_job_id,number,scene,glb)
          VALUES ($1,$2,$3,1,$4,$5)`,
        [revisionId, projectId, job, { name: 'Редакция 1' }, Buffer.from('glTF')]);
      } else {
        const sceneObject = await objects.put(Buffer.from(JSON.stringify(secondScene)));
        const glbObject = await objects.put(Buffer.from('glTF'));
        await pool.query(`
          INSERT INTO cad_revisions (id,project_id,import_job_id,number,scene_object_sha256,glb_object_sha256)
          VALUES ($1,$2,$3,2,$4,$5)`,
        [revisionId, projectId, job, sceneObject, glbObject]);
      }
    }
    const texture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRykAAAAASUVORK5CYII=', 'base64');
    const textureSha = digest(texture);
    await pool.query(`INSERT INTO cad_owner_appearance_assets (image_sha256,bytes,mime_type) VALUES ($1,$2,'image/png')`, [textureSha, texture]);
    await pool.query(`
      INSERT INTO cad_owner_appearance (project_id,revision_id,part_id,decor_id,image_sha256,scale_mm,scale_mm_y,rotation_deg)
      VALUES ($1,$2,'part-one','facade-test',$3,120,240,90)`, [projectId, revisions[0], textureSha]);

    const path = `cad/projects/${projectId}/assignments`;
    const body = { assemblerId, revisionId: revisions[0] };
    expect(await (await request(path, { cookie: master.cookie })).json()).toEqual({ assignments: [] });
    expect((await request(path, { cookie: foreign.cookie })).status).toBe(404);
    const created = await request(path, { cookie: master.cookie, body });
    expect(created.status).toBe(201);
    const { assignment } = await created.json();
    expect(assignment).toMatchObject({ id: expect.any(String), revision: { id: revisions[0], number: 1 } });
    expect(await (await request(path, { cookie: master.cookie })).json()).toMatchObject({ assignments: [{
      id: assignment.id, assembler: { id: assemblerId, email: firstEmail },
    }] });
    expect((await request(path, { cookie: foreign.cookie, body })).status).toBe(404);
    expect((await request(path, { cookie: master.cookie, body: { ...body, assemblerId: foreignAssembler } })).status).toBe(404);

    const waiting = await login(firstEmail, temporaryPassword);
    const list = 'assembly/assignments';
    const address = `${list}/${assignment.id}`;
    expect((await request(list, { cookie: waiting.cookie })).status).toBe(403);
    const change = (cookie: string) => request('account/password', {
      cookie, body: { currentPassword: temporaryPassword, newPassword },
    });
    expect((await change(waiting.cookie)).status).toBe(200);
    const first = await login(firstEmail, newPassword);
    const secondTemp = await login(secondEmail, temporaryPassword);
    expect((await change(secondTemp.cookie)).status).toBe(200);
    const second = await login(secondEmail, newPassword);
    const outsiderTemp = await login(foreignEmail, temporaryPassword);
    expect((await change(outsiderTemp.cookie)).status).toBe(200);
    const outsider = await login(foreignEmail, newPassword);
    expect(await (await request(list, { cookie: first.cookie })).json()).toMatchObject({ assignments: [{ id: assignment.id }] });
    expect(await (await request(list, { cookie: second.cookie })).json()).toEqual({ assignments: [] });
    expect((await request(address, { cookie: second.cookie })).status).toBe(404);
    expect((await request(address, { cookie: outsider.cookie })).status).toBe(404);
    expect((await request(address, { cookie: foreign.cookie })).status).toBe(403);

    const chosen = `${address}/revisions/${revisions[0]}`;
    expect(await (await request(chosen + '/scene', { cookie: first.cookie })).json()).toEqual({ name: 'Редакция 1' });
    expect((await request(chosen + '/glb', { cookie: first.cookie })).status).toBe(200);
    expect((await request(chosen + '/source', { cookie: first.cookie })).status).toBe(404);
    expect((await request(`${address}/revisions/${revisions[1]}/scene`, { cookie: first.cookie })).status).toBe(404);
    expect((await request(chosen + '/glb', { cookie: second.cookie })).status).toBe(404);
    expect(await (await request(chosen + '/appearance', { cookie: first.cookie })).json()).toMatchObject({ overrides: [{
      partId: 'part-one', imageSha256: textureSha, scaleMm: 120, scaleMmY: 240, rotationDeg: 90,
    }] });
    const textureUrl = chosen + '/appearance/images/' + textureSha;
    const downloadedTexture = await request(textureUrl, { cookie: first.cookie });
    expect(downloadedTexture.status).toBe(200);
    expect(downloadedTexture.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await downloadedTexture.arrayBuffer())).toEqual(texture);
    expect((await request(textureUrl, { cookie: outsider.cookie })).status).toBe(404);

    const updated = await request(path, { cookie: master.cookie, body: { ...body, revisionId: revisions[1] } });
    expect(updated.status).toBe(201);
    expect((await updated.json()).assignment).toMatchObject({ id: assignment.id, revision: { id: revisions[1], number: 2 } });
    expect((await request(chosen + '/scene', { cookie: first.cookie })).status).toBe(404);
    expect((await request(textureUrl, { cookie: first.cookie })).status).toBe(404);
    const updatedPath = `${address}/revisions/${revisions[1]}`;
    expect(await (await request(updatedPath + '/scene', { cookie: first.cookie })).json()).toEqual(secondScene);
    expect(await (await request(updatedPath + '/glb', { cookie: first.cookie })).text()).toBe('glTF');
    expect((await request(updatedPath + '/glb', { cookie: second.cookie })).status).toBe(404);
    const revokePath = `${path}/${assignment.id}`;
    expect((await request(revokePath, { method: 'DELETE', cookie: foreign.cookie })).status).toBe(404);
    expect((await request(revokePath, { method: 'DELETE', cookie: master.cookie })).status).toBe(204);
    for (const link of [address, updatedPath + '/scene', updatedPath + '/glb', updatedPath + '/appearance']) {
      expect((await request(link, { cookie: first.cookie })).status).toBe(404);
    }
    const assignedAgain = await request(path, { cookie: master.cookie, body });
    expect(assignedAgain.status).toBe(201);
    expect((await assignedAgain.json()).assignment.id).not.toBe(assignment.id);
    expect((await request(address, { cookie: first.cookie })).status).toBe(404);
  });
});
