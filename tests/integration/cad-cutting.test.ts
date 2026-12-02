import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { CadStore, type CadProject } from '../../apps/api/src/web/cad-store.js';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { importB3d } from '../../packages/web-model/src/b3d-import.js';
import type { CuttingPart, CuttingReply, CuttingSettings } from '../../packages/web-model/src/cutting-types.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { makeWorkshopB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));

type Member = { id: string; ownerKey: string; cookie: string };
type Model = { projectId: string; revisionId: string };

function rectangularScene(width: number): Scene {
  return {
    name: 'Форматный раскрой', units: 'mm', modules: [{ id: 'm', name: 'Модуль' }],
    materials: [{ id: 'board', name: 'Контрольная плита', kind: 'board', color: '#b5a997', thickness: 18, unit: 'м²' }],
    panels: ['left', 'right'].map((id, index) => ({
      id, moduleId: 'm', name: index ? 'Правая' : 'Левая', materialId: 'board', role: 'loose', plane: 'xy',
      min: [index * width, 0, 0], max: [(index + 1) * width, 500, 18], edges: [], holes: [],
    })),
    bounds: { min: [0, 0, 0], max: [2 * width, 500, 18] },
  };
}

function settings(part?: CuttingPart): CuttingSettings {
  return { kerfMm: 3, allowanceMm: 2, trimMm: 5, minOffcutMm: 20, grainByPart: {}, stock: [{
    id: 'sheet', label: 'Лист контрольный', kind: 'sheet', materialId: part?.materialId ?? 'board',
    thicknessMm: part?.thicknessMm ?? 18, widthMm: 1_400, heightMm: 514, quantity: 1, grain: 'x',
  }] };
}

function cuttingPath(model: Model) {
  return `cad/projects/${model.projectId}/revisions/${model.revisionId}/cutting`;
}

describe.skipIf(!database)('раскрой редакции через HTTP и PostgreSQL', () => {
  const schema = 'cad_cutting_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let objectRoot: string | undefined;
  let base: string;
  let master: Member;
  let other: Member;
  let assembler: Member;
  let concurrent: Model;
  let history: Model;
  let foreign: Model;
  let preview: Model;
  let invalid: Model;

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

  async function seed(cad: CadStore, ownerKey: string, scene = rectangularScene(600), skp = false): Promise<Model> {
    const queued = await cad.queueImport(ownerKey, { requestKey: randomUUID(), sourceName: skp ? 'Просмотр.skp' : 'Детали.b3d',
      sourceFormat: skp ? 'skp' : 'b3d', source: Buffer.from('Закрытый тестовый исходник') });
    const job = await cad.claimImport();
    if (!job) throw Error('Не создано задание на контрольный импорт.');
    expect(await cad.finishImport(job, { scene, glb: makeGlb(scene) })).toBe(true);
    const project = await cad.project(ownerKey, queued.id);
    return { projectId: project.id, revisionId: project.revisions[0]!.id };
  }

  function request(path: string, actor?: Member, options: { body?: object; headers?: Record<string, string> } = {}) {
    return fetch(`${base}/api/web/${path}`, {
      method: options.body ? 'POST' : 'GET',
      headers: { ...(actor && { cookie: actor.cookie }), ...(options.body && { 'Content-Type': 'application/json' }), ...options.headers },
      body: options.body && JSON.stringify(options.body),
    });
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    const alpha = await organization('Первая мастерская раскроя');
    const beta = await organization('Вторая мастерская раскроя');
    [master, other, assembler] = await Promise.all([
      member('cutting-master', alpha, 'master'), member('cutting-other', beta, 'master'), member('cutting-assembler', alpha, 'assembler'),
    ]);
    const legacy = new CadStore(pool);
    concurrent = await seed(legacy, master.ownerKey);
    history = await seed(legacy, master.ownerKey);
    foreign = await seed(legacy, other.ownerKey);
    invalid = await seed(legacy, master.ownerKey);
    const previewScene = rectangularScene(600);
    previewScene.previewParts = previewScene.panels.map(part => ({ id: part.id, name: part.name, moduleId: part.moduleId,
      materialId: part.materialId, min: part.min, max: part.max, role: 'component', appearanceEditable: false }));
    previewScene.panels = [];
    preview = await seed(legacy, master.ownerKey, previewScene, true);
    objectRoot = await mkdtemp(join(tmpdir(), 'pero-cutting-test-'));
    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', demoEnabled: false, demoRecipeVersion: 1, invites: new Map(), secureCookies: false,
      cadObjectRoot: objectRoot,
      runtime: {
        demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Проверка раскроя не меняет декор.'); },
        plan: async () => { throw Error('Проверка раскроя не вызывает ИИ.'); },
        exportB3d: async () => { throw Error('Проверка раскроя не экспортирует B3D.'); },
      },
      convertCadImport: async job => {
        const scene = importB3d(Buffer.isBuffer(job.source) ? job.source : await buffer(job.source), job.sourceName);
        return { scene, glb: makeGlb(scene) };
      },
    }), { prefix: '/api/web' });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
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

  it('атомарно создаёт и обновляет одну версию, выгружает только сохранённый план', async () => {
    const path = cuttingPath(concurrent);
    const initial = await request(path, master);
    expect(initial.status).toBe(200);
    expect(initial.headers.get('cache-control')).toBe('private, no-store');
    expect(await initial.json()).toMatchObject({ revisionId: concurrent.revisionId, draft: null, source: { parts: [
      { partId: 'left', widthMm: 600, heightMm: 500, thicknessMm: 18 },
      { partId: 'right', widthMm: 600, heightMm: 500, thicknessMm: 18 },
    ] } });
    expect((await request(path, master, { body: { expectedVersion: 1, settings: settings() } })).status).toBe(409);
    expect((await request(path + '/export?format=csv&version=1', master)).status).toBe(409);
    const first = await Promise.all([2, 1].map(allowanceMm => request(path, master, {
      body: { expectedVersion: 0, settings: { ...settings(), allowanceMm } },
    })));
    expect(first.map(item => item.status).sort()).toEqual([200, 409]);
    const opened = await first.find(item => item.ok)!.json() as CuttingReply;
    expect(opened.draft).toMatchObject({ version: 1, plan: { unplacedPartIds: [] } });
    expect(await (await request(path, master)).json()).toEqual(opened);

    const coordinates = (xMm: number) => [{ partId: 'left', stockId: 'sheet', copy: 1, rotation: 0, xMm, yMm: 5 }];
    const changes = await Promise.all([10, 20].map(xMm => request(path, master, {
      body: { expectedVersion: 1, settings: opened.draft!.settings, placements: coordinates(xMm) },
    })));
    expect(changes.map(item => item.status).sort()).toEqual([200, 409]);
    const saved = await changes.find(item => item.ok)!.json() as CuttingReply;
    expect(saved.draft).toMatchObject({ version: 2, plan: { unplacedPartIds: ['right'] } });
    expect(await (await request(path, master)).json()).toEqual(saved);
    expect((await request(path + '/export?format=csv&version=1', master)).status).toBe(409);
    const csv = await request(path + '/export?format=csv&version=2', master);
    expect(csv.status).toBe(200);
    expect(csv.headers.get('cache-control')).toBe('private, no-store');
    expect(csv.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(csv.headers.get('x-pero-revision-id')).toBe(concurrent.revisionId);
    expect(csv.headers.get('x-pero-cutting-version')).toBe('2');
    expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(csv.headers.get('content-disposition')).toContain('cutting-rev-01-v2.csv');
    expect(await csv.text()).toMatch(/Правая/u);
    const dxf = await request(path + '/export?format=dxf&version=2', master);
    expect(dxf.status).toBe(200);
    expect(dxf.headers.get('content-type')).toBe('image/vnd.dxf');
    expect(dxf.headers.get('content-disposition')).toContain('cutting-rev-01-v2.dxf');
    expect(await dxf.text()).toContain('$INSUNITS');
  });

  it('привязывает раскрой и экспорт к старой редакции после загрузки новой в объектное хранилище', async () => {
    const previousPath = cuttingPath(history);
    const made = await request(previousPath, master, { body: { expectedVersion: 0, settings: settings() } });
    expect(made.status).toBe(200);
    const old = await made.json() as CuttingReply;
    const before = await request(previousPath + '/export?format=csv&version=1', master);
    expect(before.status).toBe(200);
    const originalCsv = await before.text();
    const form = new FormData();
    const input = new Uint8Array(makeWorkshopB3dFixture());
    form.set('baseRevisionId', history.revisionId);
    form.set('file', new Blob([input]), 'Новая редакция.b3d');
    const queued = await fetch(`${base}/api/web/cad/projects/${history.projectId}/imports`, { method: 'POST',
      headers: { cookie: master.cookie, 'Idempotency-Key': randomUUID() }, body: form });
    expect(queued.status).toBe(202);
    const revisionId = await vi.waitFor(async () => {
      const { project } = await (await request(`cad/projects/${history.projectId}`, master)).json() as { project: CadProject };
      expect(project.status).toBe('ready');
      expect(project.revisions[0]).toMatchObject({ number: 2 });
      return project.revisions[0]!.id;
    }, { timeout: 8_000 });
    const { rows } = await pool.query(
      'SELECT scene IS NULL AND scene_object_sha256 IS NOT NULL AS stored FROM cad_revisions WHERE id=$1', [revisionId],
    );
    expect(rows).toEqual([{ stored: true }]);
    const nextPath = cuttingPath({ projectId: history.projectId, revisionId });
    const next = await request(nextPath, master);
    expect(next.status).toBe(200);
    const nextRevision = await next.json() as CuttingReply;
    expect(nextRevision).toMatchObject({ revisionId, draft: null, source: { parts: [{ widthMm: 140, heightMm: 80 }] } });
    const after = await request(previousPath + '/export?format=csv&version=1', master);
    expect(after.status).toBe(200);
    expect(await after.text()).toEqual(originalCsv);
    expect(await (await request(previousPath, master)).json()).toEqual(old);
    const savedNext = await request(nextPath, master, {
      body: { expectedVersion: 0, settings: settings(nextRevision.source.parts[0]) },
    });
    expect(savedNext.status).toBe(200);
    const savedNextBody = await savedNext.json() as CuttingReply;
    expect(savedNextBody.draft?.version).toBe(1);
    const savedOld = await request(previousPath, master, {
      body: { expectedVersion: 1, settings: { ...settings(), allowanceMm: 1 } },
    });
    expect(savedOld.status).toBe(200);
    expect(await savedOld.json()).toMatchObject({ revisionId: history.revisionId, draft: { version: 2 } });
    expect(await (await request(nextPath, master)).json()).toEqual(savedNextBody);
  });

  it('закрывает черновик, запись и экспорт от чужой организации, сборщика и гостя', async () => {
    const path = cuttingPath(concurrent);
    const review = await request(`cad/projects/${concurrent.projectId}/review`, master, { body: { revisionId: concurrent.revisionId } });
    expect(review.status).toBe(201);
    const { token, review: publication } = await review.json() as { token: string; review: { id: string } };
    const guest = { Authorization: 'Bearer ' + token, 'X-Pero-Review-Id': publication.id };
    const assignment = await request(`cad/projects/${concurrent.projectId}/assignments`, master, {
      body: { assemblerId: assembler.id, revisionId: concurrent.revisionId },
    });
    expect(assignment.status).toBe(201);
    for (const [actor, headers, status] of [[other, undefined, 404], [assembler, undefined, 403], [undefined, guest, 401]] as const) {
      expect((await request(path, actor, { headers })).status).toBe(status);
      expect((await request(path, actor, { headers, body: { expectedVersion: 0, settings: settings() } })).status).toBe(status);
      expect((await request(path + '/export?format=csv&version=2', actor, { headers })).status).toBe(status);
    }
    const mixed = cuttingPath({ projectId: concurrent.projectId, revisionId: foreign.revisionId });
    expect((await request(mixed, master)).status).toBe(404);
    expect((await request(mixed, master, { body: { expectedVersion: 0, settings: settings() } })).status).toBe(404);
  });

  it('отклоняет чужие поля, конфликт ручных координат и сохранение SKP без производственных данных', async () => {
    const path = cuttingPath(invalid);
    const initial = await request(path, master, { body: { expectedVersion: 0, settings: settings() } });
    expect(initial.status).toBe(200);
    const old = await initial.json() as CuttingReply;
    const expectedVersion = old.draft!.version;
    expect((await request(path, master, { body: { expectedVersion, settings: { ...settings(), unchecked: true } } })).status).toBe(400);
    const unsafe = Object.fromEntries([['constructor', 'u']]);
    expect((await request(path, master, { body: { expectedVersion, settings: { ...settings(), grainByPart: unsafe } } })).status).toBe(400);
    const stock = settings().stock.map(item => ({ ...item, label: 'Лист\u0000' }));
    expect((await request(path, master, { body: { expectedVersion, settings: { ...settings(), stock } } })).status).toBe(400);
    const placements = ['left', 'right'].map(partId => ({ partId, stockId: 'sheet', copy: 1, rotation: 0, xMm: 5, yMm: 5 }));
    expect((await request(path, master, { body: { expectedVersion, settings: settings(), placements } })).status).toBe(422);
    expect((await request(path + '/export?format=svg&version=1', master)).status).toBe(400);
    expect(await (await request(path, master)).json()).toEqual(old);

    const skpPath = cuttingPath(preview);
    const read = await request(skpPath, master);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ draft: null, source: { previewOnly: true, parts: [] } });
    expect((await request(skpPath, master, { body: { expectedVersion: 0, settings: settings() } })).status).toBe(422);
  });
});
