import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { migrate } from '@bazis/storage';
import { buildApp } from '../../apps/api/src/app.js';
import { createCadImportConverter } from '../../apps/api/src/web/cad-import-process.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import type { Scene } from '../../packages/web-model/src/spec.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const prefix = '/api/web/cad';
const fixtureScene = new URL('../../crates/b3d-export/fixtures/cabinet.json', import.meta.url);

function upload(file: Buffer, key: string, cookie: string, revision?: string) {
  const part = 'pero-import-boundary';
  const base = revision
    ? `--${part}\r\nContent-Disposition: form-data; name="baseRevisionId"\r\n\r\n${revision}\r\n`
    : '';
  return {
    method: 'POST' as const,
    headers: {
      cookie,
      'idempotency-key': key,
      'content-type': `multipart/form-data; boundary=${part}`,
    },
    payload: Buffer.concat([
      Buffer.from(`${base}--${part}\r\nContent-Disposition: form-data; name="file"; filename="kitchen.b3d"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      file,
      Buffer.from(`\r\n--${part}--\r\n`),
    ]),
  };
}

describe.skipIf(!database || !hasB3dExporter)('загрузка B3D через API и фоновый конвертер', () => {
  const schema = 'cad_import_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let alice: string;
  let bob: string;

  async function signIn(invite: string) {
    const response = await app.inject({ method: 'POST', url: '/api/web/session', payload: { token: invite } });
    expect(response.statusCode).toBe(200);
    return response.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url)));
    app = await buildApp({
      cfg: {
        postgres: { host: '', port: 0, database: '', user: '', password: '' },
        apiHost: '127.0.0.1', apiPort: 0, masterKey: 'integration',
        opencodeUrl: '', publicApiUrl: 'http://localhost',
      },
      pool,
      web: {
        demoEnabled: false, demoRecipeVersion: 1, staticRoot: 'apps/web/dist', secureCookies: false,
        invites: new Map([['employee:alice', digest('test-invite-alice')], ['employee:bob', digest('test-invite-bob')]]),
        runtime: {
          demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
          listModels: async () => ({ defaultId: '', models: [] }),
          applyPartDecor: () => { throw new Error('В задаче импорта декоры не изменяются.'); },
          plan: async () => { throw new Error('В задаче импорта ИИ не используется.'); },
          exportB3d: async () => { throw new Error('В задаче импорта повторный экспорт не используется.'); },
        },
        convertCadImport: createCadImportConverter(),
      },
    });
    await app.ready();
    alice = await signIn('test-invite-alice');
    bob = await signIn('test-invite-bob');
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  async function getProject(id: string) {
    const response = await app.inject({ url: `${prefix}/projects/${id}`, headers: { cookie: alice } });
    expect(response.statusCode).toBe(200);
    return response.json().project;
  }

  async function waitProject(id: string) {
    for (let attempt = 0; attempt < 160; attempt++) {
      const project = await getProject(id);
      if (project.status === 'ready' || project.status === 'failed') return project;
      await pause(125);
    }
    throw new Error('Истёк срок проверки фонового импорта.');
  }

  it('требует вход сотрудника', async () => {
    const response = await app.inject({ url: `${prefix}/projects` });
    expect(response.statusCode).toBe(401);
  });

  it('принимает файл, выпускает закрытую 3D-редакцию и сохраняет её при ошибке следующей загрузки', async () => {
    const scene: Scene = JSON.parse(await readFile(fixtureScene, 'utf8'));
    const bytes = exportB3dBytesForTest(scene);
    const input = upload(bytes, 'first-import', alice);
    const sent = await app.inject({ url: `${prefix}/imports`, ...input });
    expect(sent.statusCode, sent.body).toBe(202);
    const { id } = sent.json().project;
    const project = await waitProject(id);
    expect(project.status, project.error).toBe('ready');
    expect(project.revisions).toHaveLength(1);
    const revision = project.revisions[0].id;
    const address = `${prefix}/projects/${id}/revisions/${revision}`;

    const repeat = await app.inject({ url: `${prefix}/imports`, ...input });
    expect(repeat.json().project.id).toBe(id);
    expect((await app.inject({ url: `${prefix}/projects`, headers: { cookie: bob } })).json().projects).toEqual([]);

    for (const asset of ['scene', 'glb', 'source']) {
      const response = await app.inject({ url: `${address}/${asset}`, headers: { cookie: bob } });
      expect(response.statusCode).toBe(404);
    }
    const model = await app.inject({ url: `${address}/scene`, headers: { cookie: alice } });
    expect(model.json().panels).toHaveLength(scene.panels.length);
    const glb = await app.inject({ url: `${address}/glb`, headers: { cookie: alice } });
    expect(glb.rawPayload.subarray(0, 4).toString()).toBe('glTF');
    expect(glb.headers['cache-control']).toContain('no-store');
    const original = await app.inject({ url: `${address}/source`, headers: { cookie: alice } });
    expect(original.rawPayload.equals(bytes)).toBe(true);
    expect(original.headers['content-disposition']).toContain('attachment;');

    const bad = await app.inject({
      url: `${prefix}/projects/${id}/imports`,
      ...upload(Buffer.from('BZ85\0\0\0\0\0'), 'broken-import', alice, revision),
    });
    expect(bad.statusCode, bad.body).toBe(202);
    const failed = await waitProject(id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatch(/B3D|BZ85/u);
    expect(failed.revisions.map(({ id }: { id: string }) => id)).toEqual([revision]);
  });
});
