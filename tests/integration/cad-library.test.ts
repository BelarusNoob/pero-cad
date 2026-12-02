import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { Scene } from '../../packages/web-model/src/spec.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const scene: Scene = { units: 'mm', name: 'Проверка библиотеки', modules: [], materials: [], panels: [],
  bounds: { min: [0, 0, 0], max: [1, 1, 1] } };
const glb = makeGlb(scene);
type Member = { ownerKey: string; cookie: string };
type Folder = { id: string; name: string; parentId: string | null };
type Project = { id: string; name: string; folderId: string | null; orderNumber: string | null; priceByn: string | null };

describe.skipIf(!database)('библиотека CAD через HTTP и PostgreSQL', () => {
  const schema = 'cad_library_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let base: string;
  let alice: Member;
  let bob: Member;
  let oldProject: string;
  let unrelatedProject: string;

  async function member(label: string) {
    const organization = randomUUID();
    const account = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const ownerKey = 'organization:' + organization;
    await pool.query('INSERT INTO web_organizations (id,name) VALUES ($1,$2)', [organization, label]);
    await pool.query(`
      INSERT INTO web_accounts (id,organization_id,email,password_hash,email_confirmed_at)
      VALUES ($1,$2,$3,'test-unused-hash',clock_timestamp())
    `, [account, organization, label + '@example.test']);
    await pool.query(`
      INSERT INTO web_sessions (token_hash,owner_key,account_id,expires_at)
      VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')
    `, [digest(token), ownerKey, account]);
    return { ownerKey, cookie: 'pero_web_session=' + token };
  }

  async function legacyProject(cad: CadStore, ownerKey: string, name: string) {
    const project = await cad.queueImport(ownerKey, { requestKey: randomUUID(), sourceName: name + '.b3d',
      sourceFormat: 'b3d', source: Buffer.from('Контрольный исходник') });
    const job = await cad.claimImport();
    if (!job) throw Error('Предыдущая очередь не создала задание.');
    expect(await cad.finishImport(job, { scene, glb })).toBe(true);
    return project.id;
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await pool.query('CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const legacy = (await readdir(migrations)).filter(file => file.endsWith('.sql') && Number(file.slice(0, 3)) < 31).sort();
    for (const file of legacy) {
      await pool.query(await readFile(join(migrations, file), 'utf8'));
      await pool.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    }
    alice = await member('library-owner-a');
    bob = await member('library-owner-b');
    const cad = new CadStore(pool);
    oldProject = await legacyProject(cad, alice.ownerKey, 'Первый шкаф');
    unrelatedProject = await legacyProject(cad, alice.ownerKey, 'Другой стол');
    await migrate(pool, migrations);

    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', demoEnabled: false, demoRecipeVersion: 1, invites: new Map(), secureCookies: false,
      runtime: {
        demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Декор в этой проверке не требуется.'); },
        plan: async () => { throw Error('ИИ в этой проверке не требуется.'); },
        exportB3d: async () => { throw Error('Экспорт в этой проверке не требуется.'); },
      },
      convertCadImport: async () => ({ scene, glb }),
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

  function request(path: string, owner?: Member, options: { method?: string; body?: unknown } = {}) {
    return fetch(base + '/api/web/cad' + path, {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      headers: { ...(owner && { cookie: owner.cookie }), ...(options.body !== undefined && { 'content-type': 'application/json' }) },
      ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
    });
  }

  async function result<T>(response: Response, status = 200): Promise<T> {
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(status);
    return body as T;
  }

  async function createFolder(name: string, owner: Member, parentId?: string | null) {
    return (await result<{ folder: Folder }>(await request('/library/folders', owner, { body: { name, parentId } }), 201)).folder;
  }

  async function list(owner: Member, query = '') {
    return result<{ folders: Folder[]; projects: Project[] }>(await request('/library' + query, owner));
  }

  it('показывает старые проекты, сохраняет точную сумму и ищет по названию и номеру заказа', async () => {
    const before = await result<{ projects: Project[] }>(await request('/projects', alice));
    expect(before.projects.some(project => project.id === oldProject)).toBe(true);
    expect(before.projects[0]).not.toHaveProperty('folderId');

    const library = await list(alice);
    expect(library.folders).toEqual([]);
    expect(library.projects.find(project => project.id === oldProject)).toMatchObject({
      folderId: null, orderNumber: null, priceByn: null,
    });
    expect((await request('/library')).status).toBe(401);
    expect((await list(bob)).projects).toEqual([]);

    const root = await createFolder('Папка А', alice);
    const child = await createFolder('Заказы', alice, root.id);
    const otherOwnerFolder = await createFolder('Чужая папка', bob);
    const path = '/library/projects/' + oldProject;
    const updated = (await result<{ project: Project }>(await request(path, alice, { body: {
      folderId: child.id, orderNumber: 'Заказ_% 17', priceByn: '000123,4',
    } }))).project;
    expect(updated).toMatchObject({ id: oldProject, folderId: child.id, orderNumber: 'Заказ_% 17', priceByn: '123.40' });
    expect((await result<{ project: Project }>(await request(path, alice))).project).toEqual(updated);
    expect((await request(path, bob)).status).toBe(404);
    expect((await request(path, bob, { body: { priceByn: '1' } })).status).toBe(404);
    expect((await request(path, alice, { body: { folderId: otherOwnerFolder.id } })).status).toBe(404);
    expect((await request('/library?folder=' + otherOwnerFolder.id, alice)).status).toBe(404);
    await expect(pool.query('UPDATE cad_projects SET folder_id=$2 WHERE id=$1', [oldProject, otherOwnerFolder.id]))
      .rejects.toMatchObject({ code: '23503', constraint: 'cad_projects_library_folder_fk' });
    await expect(pool.query('UPDATE cad_library_folders SET parent_id=$2 WHERE id=$1', [child.id, otherOwnerFolder.id]))
      .rejects.toMatchObject({ code: '23503' });

    expect((await list(alice, '?q=' + encodeURIComponent('пЕРВЫЙ'))).projects.map(({ id }) => id)).toEqual([oldProject]);
    expect((await list(alice, '?q=' + encodeURIComponent('ЗАКАЗ_%'))).projects.map(({ id }) => id)).toEqual([oldProject]);
    expect((await list(alice, '?q=' + encodeURIComponent('%_'))).projects).toEqual([]);
    expect((await list(alice, '?folder=' + root.id)).projects).toEqual([]);
    expect((await list(alice, '?folder=' + child.id)).projects.map(({ id }) => id)).toEqual([oldProject]);
    expect((await list(alice, '?folder=unfiled')).projects.map(({ id }) => id)).toEqual([unrelatedProject]);
    expect((await list(alice, '?q=')).folders).toEqual([expect.objectContaining({ id: child.id, parentId: root.id }),
      expect.objectContaining({ id: root.id, parentId: null })]);

    for (const invalid of [-1, 123.45, '', '-0.01', '1e2', '1 234,56', '1.001', '10000000000.00']) {
      expect((await request(path, alice, { body: { priceByn: invalid } })).status).toBe(400);
    }
    const largest = (await result<{ project: Project }>(await request(path, alice, { body: { priceByn: '9999999999.99' } }))).project;
    expect(largest).toMatchObject({ priceByn: '9999999999.99', orderNumber: updated.orderNumber, folderId: child.id });
    expect((await request('/library/folders/' + child.id, alice, { method: 'DELETE' })).status).toBe(409);
    expect((await result<{ project: Project }>(await request(path, alice, {
      body: { priceByn: null, orderNumber: null, folderId: null },
    }))).project).toMatchObject({ priceByn: null, orderNumber: null, folderId: null });
  });

  it('сериализует встречные перемещения и удаляет пустые папки', async () => {
    const first = await createFolder('Папка 1', alice, null);
    const second = await createFolder('Папка 2', alice);
    const foreign = await createFolder('Папка Б', bob);
    const path = (id: string) => '/library/folders/' + id;
    const move = (id: string, parentId: string, owner = alice) => request(path(id), owner, { body: { parentId } });
    expect((await move(first.id, first.id)).status).toBe(409);
    expect((await move(first.id, foreign.id)).status).toBe(404);
    expect((await move(first.id, second.id, bob)).status).toBe(404);
    const attempts = await Promise.all([move(first.id, second.id), move(second.id, first.id)]);
    expect(attempts.map(response => response.status).sort()).toEqual([200, 409]);
    const moved = (await result<{ folder: Folder }>(attempts.find(response => response.status === 200)!)).folder;
    const parent = moved.parentId!;
    expect((await request(path(parent), alice, { method: 'DELETE' })).status).toBe(409);
    expect((await result<{ folder: Folder }>(await request(path(moved.id), alice, { body: { name: 'Новое имя' } }))).folder)
      .toEqual({ id: moved.id, name: 'Новое имя', parentId: parent });
    expect((await request(path(moved.id), alice, { method: 'DELETE' })).status).toBe(204);
    expect((await request(path(parent), alice, { method: 'DELETE' })).status).toBe(204);
    expect((await request(path(foreign.id), alice, { method: 'DELETE' })).status).toBe(404);
  });
});
