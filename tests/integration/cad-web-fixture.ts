import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, expect, vi } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { migrate } from '@bazis/storage';
import { buildApp } from '../../apps/api/src/app.js';
import type { WebOptions } from '../../apps/api/src/web/config.js';
import { createCadImportConverter } from '../../apps/api/src/web/cad-import-process.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import type { callModel } from '../../packages/web-model/src/go.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;

export const cadWebEnabled = Boolean(database && hasB3dExporter);
export const cadWebPrefix = '/api/web/cad';

export function useCadWebFixture(productionKit?: WebOptions['productionKit'], knowledge?: WebOptions['knowledge'],
  runners?: WebOptions['runners']) {
  const schema = 'cad_import_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let objectRoot: string | undefined;
  let httpOrigin: string;
  let alice: string;
  let bob: string;
  let nativeExports = 0;
  const callPlannerModel = vi.fn<typeof callModel>();
  afterEach(() => callPlannerModel.mockReset());

  async function signIn(invite: string) {
    const response = await app.inject({ method: 'POST', url: '/api/web/session', payload: { token: invite } });
    expect(response.statusCode).toBe(200);
    return response.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  }

  function createApp(cadObjectRoot?: string) {
    return buildApp({
      cfg: {
        postgres: { host: '', port: 0, database: '', user: '', password: '' },
        apiHost: '127.0.0.1', apiPort: 0, masterKey: 'integration',
        opencodeUrl: '', publicApiUrl: 'http://localhost',
      },
      pool,
      web: {
        demoEnabled: false, demoRecipeVersion: 1, staticRoot: 'apps/web/dist', secureCookies: false,
        cadObjectRoot, productionKit, knowledge, runners,
        invites: new Map([['employee:alice', digest('test-invite-alice')], ['employee:bob', digest('test-invite-bob')]]),
        systemAdministratorOwners: new Set(['employee:alice', 'employee:bob']),
        runtime: {
          demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
          listModels: async () => ({ defaultId: '', models: [] }),
          applyPartDecor: () => { throw new Error('В задаче импорта декоры не изменяются.'); },
          plan: async () => { throw new Error('В задаче импорта ИИ не используется.'); },
          exportB3d: async scene => {
            nativeExports++;
            await pause(120);
            return exportB3dBytesForTest(scene);
          },
        },
        convertCadImport: createCadImportConverter(),
        callPlannerModel,
      },
    });
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url)));
    objectRoot = await mkdtemp(join(tmpdir(), 'pero-cad-objects-integration-'));
    app = await createApp(objectRoot);
    httpOrigin = await app.listen({ host: '127.0.0.1', port: 0 });
    alice = await signIn('test-invite-alice');
    bob = await signIn('test-invite-bob');
  });

  afterAll(async () => {
    if (app) {
      // Тесты уже проверили закрытие SSE. Завершаем оставшиеся клиентские соединения стенда.
      app.server.closeAllConnections();
      await app.close();
    }
    if (objectRoot) await rm(objectRoot, { recursive: true, force: true });
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  async function getProject(id: string) {
    const response = await app.inject({ url: `${cadWebPrefix}/projects/${id}`, headers: { cookie: alice } });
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

  return {
    resources: () => ({ app, pool, objectRoot, httpOrigin, alice, bob }),
    createApp,
    waitProject,
    callPlannerModel,
    nativeExportCount: () => nativeExports,
  };
}
