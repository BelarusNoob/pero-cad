import { randomBytes, randomUUID } from 'node:crypto';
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
import type { CadLabelIndex, CadLabelLookup } from '../../packages/web-model/src/cad-label-types.js';
import type { CuttingSettings } from '../../packages/web-model/src/cutting-types.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { makeWorkshopB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));

type Member = { id: string; ownerKey: string; cookie: string };
type Revision = { projectId: string; revisionId: string };

const fixture = makeWorkshopB3dFixture({ panels: 2, references: 0, omittedCuts: 0 });
const sourceName = 'Контрольные детали.b3d';
const scene = importB3d(fixture, sourceName);

function settings(widthMm: number): CuttingSettings {
  return {
    kerfMm: 3, allowanceMm: 2, trimMm: 5, minOffcutMm: 20, grainByPart: {},
    stock: [{ id: 'sheet', label: 'Лист контрольный', kind: 'sheet', materialId: scene.panels[0]!.materialId,
      thicknessMm: 18, widthMm, heightMm: 94, quantity: 1, grain: 'x' }],
  };
}

function revisionPath(revision: Revision) {
  return `cad/projects/${revision.projectId}/revisions/${revision.revisionId}`;
}

function labelPath(key: string) {
  return `cad/labels/${encodeURIComponent(key)}`;
}

function expectPrivateLabel(response: Response, revisionId: string) {
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  expect(response.headers.get('x-pero-revision-id')).toBe(revisionId);
}

describe.skipIf(!database)('бирки редакции через HTTP и PostgreSQL', () => {
  const schema = 'cad_labels_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let base: string;
  let master: Member;
  let other: Member;
  let assembler: Member;
  let first: Revision;
  let second: Revision;
  let raced: Revision;

  async function organization(name: string) {
    const id = randomUUID();
    await pool.query('INSERT INTO web_organizations (id,name) VALUES ($1,$2)', [id, name]);
    return id;
  }

  async function member(label: string, organizationId: string, role: 'master' | 'assembler'): Promise<Member> {
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const ownerKey = role === 'master' ? `organization:${organizationId}` : `assembler:${id}`;
    await pool.query(`
      INSERT INTO web_accounts (id,organization_id,email,password_hash,email_confirmed_at,role)
      VALUES ($1,$2,$3,'unused-fixture-hash',clock_timestamp(),$4)
    `, [id, organizationId, `${label}@example.test`, role]);
    await pool.query(`
      INSERT INTO web_sessions (token_hash,owner_key,account_id,expires_at)
      VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')
    `, [digest(token), ownerKey, id]);
    return { id, ownerKey, cookie: `pero_web_session=${token}` };
  }

  async function seed(cad: CadStore, baseRevision?: Revision): Promise<Revision> {
    const queued = await cad.queueImport(master.ownerKey, {
      ...(baseRevision && { projectId: baseRevision.projectId, baseRevisionId: baseRevision.revisionId }),
      requestKey: randomUUID(), sourceName, sourceFormat: 'b3d', source: fixture,
    });
    const job = await cad.claimImport();
    if (!job) throw Error('Не создано задание на контрольный импорт.');
    expect(await cad.finishImport(job, { scene, glb: makeGlb(scene) })).toBe(true);
    const project = await cad.project(master.ownerKey, queued.id);
    return { projectId: project.id, revisionId: project.revisions[0]!.id };
  }

  function request(path: string, actor?: Member, options: { body?: object; method?: 'DELETE'; headers?: Record<string, string> } = {}) {
    return fetch(`${base}/api/web/${path}`, {
      method: options.method ?? (options.body ? 'POST' : 'GET'),
      headers: { ...(actor && { cookie: actor.cookie }), ...(options.body && { 'Content-Type': 'application/json' }), ...options.headers },
      body: options.body && JSON.stringify(options.body),
    });
  }

  async function readIndex(revision: Revision, response?: Response) {
    const reply = response ?? await request(`${revisionPath(revision)}/labels`, master);
    expectPrivateLabel(reply, revision.revisionId);
    return await reply.json() as CadLabelIndex;
  }

  async function saveCutting(revision: Revision, expectedVersion: number, widthMm: number) {
    const reply = await request(`${revisionPath(revision)}/cutting`, master, { body: { expectedVersion, settings: settings(widthMm) } });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ draft: { version: expectedVersion + 1 } });
  }

  async function accessLabel(revision: Revision, key: string, actor: Member) {
    const reply = await request(labelPath(key), actor);
    expectPrivateLabel(reply, revision.revisionId);
    return await reply.json() as CadLabelLookup;
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog`, application_name: schema });
    await migrate(pool, migrations);
    const alpha = await organization('Первая мастерская бирок');
    const beta = await organization('Вторая мастерская бирок');
    [master, other, assembler] = await Promise.all([
      member('labels-master', alpha, 'master'), member('labels-other', beta, 'master'), member('labels-assembler', alpha, 'assembler'),
    ]);
    const cad = new CadStore(pool);
    first = await seed(cad);
    second = await seed(cad, first);
    raced = await seed(cad);
    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', demoEnabled: false, demoRecipeVersion: 1, invites: new Map(), secureCookies: false,
      runtime: {
        demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Проверка бирок не меняет декор.'); },
        plan: async () => { throw Error('Проверка бирок не вызывает ИИ.'); },
        exportB3d: async () => { throw Error('Проверка бирок не экспортирует B3D.'); },
      },
      convertCadImport: async () => { throw Error('Контрольные редакции заранее импортированы.'); },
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

  it('показывает бирку детали владельцу и только сборщику с действующим назначением на её редакцию', async () => {
    const index = await readIndex(first);
    const updated = await readIndex(second);
    expect(index).toMatchObject({ revisionId: first.revisionId, revisionNumber: 1, offcuts: [], currentOffcuts: null });
    expect(index.parts).toHaveLength(2);
    expect(updated.revisionNumber).toBe(2);
    const part = index.parts[0]!;
    const newPart = updated.parts[0]!;
    expect(part).toMatchObject({ kind: 'part', sizeMm: [140, 80, 18], drawingAvailable: true });
    expect(newPart.partId).toBe(part.partId);
    expect(newPart.key).not.toBe(part.key);
    expect(await readIndex(first)).toEqual(index);
    expect(await accessLabel(first, part.key, master)).toEqual({ ...first, revisionNumber: 1, label: part });
    expect((await request(labelPath(part.key), other)).status).toBe(404);
    expect((await request(labelPath(part.key), assembler)).status).toBe(404);
    const wrongProject = part.key.replace(first.projectId, raced.projectId);
    const wrongRevision = part.key.replace(first.revisionId, second.revisionId);
    const forged = `${part.key.slice(0, -1)}${part.key.endsWith('0') ? '1' : '0'}`;
    for (const key of [wrongProject, wrongRevision, forged, 'invalid']) {
      expect((await request(labelPath(key), master)).status).toBe(404);
    }

    const projectPath = `cad/projects/${first.projectId}`;
    const publication = await request(`${projectPath}/review`, master, { body: { revisionId: first.revisionId } });
    expect(publication.status).toBe(201);
    const { token, review } = await publication.json() as { token: string; review: { id: string } };
    const guest = { Authorization: `Bearer ${token}`, 'X-Pero-Review-Id': review.id };
    const denied = await request(labelPath(part.key), undefined, { headers: guest });
    expect(denied.status).toBe(401);
    expect(denied.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect((await request(`${revisionPath(first)}/labels`, other)).status).toBe(404);
    expect((await request(`${revisionPath(first)}/labels`, assembler)).status).toBe(403);
    expect((await request(`${revisionPath(first)}/labels`, undefined, { headers: guest })).status).toBe(401);

    const assignments = `${projectPath}/assignments`;
    const assigned = await request(assignments, master, { body: { assemblerId: assembler.id, revisionId: first.revisionId } });
    expect(assigned.status).toBe(201);
    const { assignment } = await assigned.json() as { assignment: { id: string } };
    expect(await accessLabel(first, part.key, assembler)).toEqual({ ...first, revisionNumber: 1, assignmentId: assignment.id, label: part });
    expect((await request(labelPath(newPart.key), assembler)).status).toBe(404);
    const reassigned = await request(assignments, master, { body: { assemblerId: assembler.id, revisionId: second.revisionId } });
    expect(reassigned.status).toBe(201);
    expect(await accessLabel(second, newPart.key, assembler)).toMatchObject({ ...second, assignmentId: assignment.id, label: newPart });
    expect((await request(labelPath(part.key), assembler)).status).toBe(404);
    expect((await request(`${assignments}/${assignment.id}`, master, { method: 'DELETE' })).status).toBe(204);
    expect((await request(labelPath(newPart.key), assembler)).status).toBe(404);
  });

  it('выпускает один неизменяемый снимок на версию раскроя и хранит прежние бирки после правки', async () => {
    const path = `${revisionPath(first)}/labels/offcuts`;
    const issue = (cuttingVersion: number, actor = master) => request(path, actor, { body: { cuttingVersion } });
    expect((await issue(1)).status).toBe(409);
    await saveCutting(first, 0, 400);
    expect(await readIndex(first)).toMatchObject({ currentOffcuts: { cuttingVersion: 1, count: 1 }, offcuts: [] });
    expect((await issue(1, other)).status).toBe(404);
    expect((await issue(1, assembler)).status).toBe(403);
    expect((await request(path, master, { body: { cuttingVersion: 1, widthMm: 999 } })).status).toBe(400);

    const replies = await Promise.all([issue(1), issue(1)]);
    const indexes = await Promise.all(replies.map(reply => readIndex(first, reply)));
    expect(indexes[0]).toEqual(indexes[1]);
    const issued = indexes[0]!.offcuts;
    expect(issued).toHaveLength(1);
    const old = issued[0]!;
    expect(old).toMatchObject({ kind: 'offcut', sizeMm: [96, 84, 18], cuttingVersion: 1, grain: 'x', stockLabel: 'Лист контрольный' });
    expect(await accessLabel(first, old.key, master)).toMatchObject({ ...first, label: old });
    expect((await request(labelPath(old.key), assembler)).status).toBe(404);
    const assigned = await request(`cad/projects/${first.projectId}/assignments`, master, {
      body: { assemblerId: assembler.id, revisionId: first.revisionId },
    });
    expect(assigned.status).toBe(201);
    const { assignment } = await assigned.json() as { assignment: { id: string } };
    expect(await accessLabel(first, old.key, assembler)).toMatchObject({ assignmentId: assignment.id, label: old });

    await saveCutting(first, 1, 500);
    expect((await issue(1)).status).toBe(409);
    const next = await readIndex(first, await issue(2));
    expect(next.offcuts).toHaveLength(2);
    expect(next.offcuts).toContainEqual(old);
    const current = next.offcuts.find(label => label.cuttingVersion === 2)!;
    expect(current).toMatchObject({ sizeMm: [196, 84, 18], cuttingVersion: 2 });
    expect(current.key).not.toBe(old.key);
    expect(await accessLabel(first, old.key, master)).toMatchObject({ label: old });
    expect(await readIndex(second)).toMatchObject({ offcuts: [], currentOffcuts: null });
    expect((await request(`cad/projects/${first.projectId}/assignments/${assignment.id}`, master, { method: 'DELETE' })).status).toBe(204);
    expect((await request(labelPath(old.key), assembler)).status).toBe(404);
  });

  it('перепроверяет версию под блокировкой, если раскрой изменили во время выпуска', async () => {
    await saveCutting(raced, 0, 400);
    const locker = await pool.connect();
    let response: Promise<Response> | undefined;
    try {
      await locker.query('BEGIN');
      await locker.query('UPDATE cad_cut_drafts SET version=2 WHERE project_id=$1 AND revision_id=$2', [raced.projectId, raced.revisionId]);
      response = request(`${revisionPath(raced)}/labels/offcuts`, master, { body: { cuttingVersion: 1 } });
      const observed = await Promise.race([
        response.then(reply => `HTTP ${reply.status}`),
        vi.waitFor(async () => {
          const { rows } = await pool.query<{ waiting: boolean }>(`SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'
              AND query LIKE '%INSERT INTO cad_offcut_labels%'
          ) AS waiting`, [schema]);
          expect(rows[0]?.waiting).toBe(true);
        }, { timeout: 6_000 }).then(() => 'блокировка'),
      ]);
      expect(observed).toBe('блокировка');
      await locker.query('COMMIT');
      expect((await response).status).toBe(409);
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
      await response?.catch(() => undefined);
    }
    expect(await readIndex(raced)).toMatchObject({ currentOffcuts: { cuttingVersion: 2, count: 1 }, offcuts: [] });
  });
});
