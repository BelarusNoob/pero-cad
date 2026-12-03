import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { CadObjects } from '../../apps/api/src/web/cad-objects.js';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import type { ApprovalSketch, SketchDraft, SketchSummary } from '../../packages/web-model/src/approval-sketch-types.js';
import { importB3d } from '../../packages/web-model/src/b3d-import.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { makeWorkshopB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const path = 'cad/sketches';

type Member = { id: string; ownerKey: string; cookie: string };
type Model = { projectId: string; revisionId: string };

function draftWithMarks(title: string, callout = 'Уточнить цвет фасада'): SketchDraft {
  return {
    title, orderNumber: 'ПЕ-042',
    sheets: [
      { id: 'main', viewId: 'blank', title: 'Основной вид', showAuto: false, marks: [
        { id: 'mark-width', kind: 'dimension', from: [100, 100], to: [300, 100], axis: 'horizontal', offsetMm: 30 },
        { id: 'mark-callout', kind: 'callout', from: [300, 260], to: [350, 240], text: callout },
      ] },
      { id: 'notes', viewId: 'blank', title: 'Примечания', showAuto: false, marks: [] },
    ],
  };
}

describe.skipIf(!database)('частные эскизы согласования через HTTP и PostgreSQL', () => {
  const schema = 'cad_sketch_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let objectRoot: string | undefined;
  let base: string;
  let master: Member;
  let other: Member;
  let assembler: Member;
  let original: Model;
  let latest: Model;
  let foreign: Model;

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

  async function seed(cad: CadStore, ownerKey: string, panels: number, previous?: Model): Promise<Model> {
    const bytes = makeWorkshopB3dFixture({ panels, references: 0, omittedCuts: 0 });
    const sourceName = 'Контрольные панели.b3d';
    const queued = await cad.queueImport(ownerKey, { requestKey: randomUUID(), sourceName, sourceFormat: 'b3d',
      source: bytes, projectId: previous?.projectId, baseRevisionId: previous?.revisionId });
    const job = await cad.claimImport();
    if (!job) throw Error('Не создано задание на контрольный импорт.');
    const scene = importB3d(bytes, sourceName);
    expect(await cad.finishImport(job, { scene, glb: makeGlb(scene) })).toBe(true);
    const project = await cad.project(ownerKey, queued.id);
    return { projectId: project.id, revisionId: project.revisions[0]!.id };
  }

  function request(route: string, actor?: Member, options: { body?: object; headers?: Record<string, string> } = {}) {
    return fetch(`${base}/api/web/${route}`, {
      method: options.body ? 'POST' : 'GET',
      headers: { ...(actor && { cookie: actor.cookie }), ...(options.body && { 'Content-Type': 'application/json' }), ...options.headers },
      body: options.body && JSON.stringify(options.body),
    });
  }

  async function blank() {
    const response = await request(path, master, { body: { kind: 'blank' } });
    expect(response.status).toBe(201);
    return (await response.json() as { sketch: ApprovalSketch }).sketch;
  }

  async function checkPdf(response: Response, count: number) {
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const pdf = await PDFDocument.load(await response.arrayBuffer());
    expect(pdf.getPageCount()).toBe(count);
    for (const { width, height } of pdf.getPages().map(page => page.getSize())) {
      expect(Math.max(width, height)).toBeCloseTo(1_190.551, 0);
      expect(Math.min(width, height)).toBeCloseTo(841.89, 0);
    }
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    const alpha = await organization('Первая мастерская эскизов');
    const beta = await organization('Вторая мастерская эскизов');
    [master, other, assembler] = await Promise.all([
      member('sketch-master', alpha, 'master'), member('sketch-other', beta, 'master'), member('sketch-assembler', alpha, 'assembler'),
    ]);
    objectRoot = await mkdtemp(join(tmpdir(), 'pero-sketch-test-'));
    const cad = new CadStore(pool, new CadObjects(objectRoot));
    original = await seed(cad, master.ownerKey, 1);
    latest = await seed(cad, master.ownerKey, 2, original);
    foreign = await seed(cad, other.ownerKey, 1);
    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', demoEnabled: false, demoRecipeVersion: 1, invites: new Map(), secureCookies: false,
      cadObjectRoot: objectRoot,
      runtime: {
        demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Проверка эскиза не меняет декор.'); },
        plan: async () => { throw Error('Проверка эскиза не вызывает ИИ.'); },
        exportB3d: async () => { throw Error('Проверка эскиза не экспортирует B3D.'); },
      },
      convertCadImport: async () => { throw Error('Контрольный B3D уже подготовлен.'); },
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

  it('создаёт чистый лист, сохраняет ровно одну конкурентную правку и выдаёт выбранные листы A3', async () => {
    const initial = await blank();
    expect(initial).toMatchObject({ version: 1, source: { kind: 'blank' }, projection: { views: [{ id: 'blank', paths: [] }] },
      draft: { orderNumber: '', sheets: [{ id: 'blank', viewId: 'blank', showAuto: false, marks: [] }] } });
    const route = path + '/' + initial.id;
    const text = '  Уточнить цвет фасада\r\nСогласовать номер\rСверить\tразмер  ';
    const saves = await Promise.all(['Шкаф 1', 'Шкаф 2'].map(title => request(route, master, {
      body: { expectedVersion: 1, draft: draftWithMarks(title, text) },
    })));
    expect(saves.map(reply => reply.status).sort()).toEqual([200, 409]);
    const saved = (await saves.find(reply => reply.ok)!.json() as { sketch: ApprovalSketch }).sketch;
    expect(saved).toMatchObject({ version: 2, draft: { orderNumber: 'ПЕ-042', sheets: [{ id: 'main' }, { id: 'notes' }] } });
    expect(saved.draft.sheets[0]?.marks[1]).toMatchObject({ text: 'Уточнить цвет фасада\nСогласовать номер\nСверить размер' });
    expect(saved.title).toBe(saved.draft.title);
    expect(await (await request(route, master)).json()).toEqual({ sketch: saved });
    const listed = await request(path, master);
    expect(listed.status).toBe(200);
    const { sketches } = await listed.json() as { sketches: SketchSummary[] };
    expect(sketches).toContainEqual({ id: saved.id, title: saved.title, version: 2, source: saved.source, updatedAt: saved.updatedAt });
    expect((await request(route + '/pdf?version=1', master)).status).toBe(409);
    const selected = await request(route + '/pdf?version=2&sheets=main', master);
    expect(selected.headers.get('x-pero-sketch-id')).toBe(saved.id);
    expect(selected.headers.get('x-pero-sketch-version')).toBe('2');
    expect(selected.headers.get('x-pero-revision-id')).toBeNull();
    expect(selected.headers.get('content-disposition')).toContain('sketch-v2.pdf');
    await checkPdf(selected, 1);
    await checkPdf(await request(route + '/pdf?version=2', master), 2);
    expect((await request(route + '/pdf?version=2&sheets=notes,notes', master)).status).toBe(400);
    expect((await request(route + '/pdf?version=2&sheets=unknown', master)).status).toBe(400);
  });

  it('читает геометрию точной более ранней редакции B3D и оставляет её в снимке', async () => {
    const create = async (model: Model) => {
      const response = await request(path, master, { body: { kind: 'model', ...model } });
      expect(response.status).toBe(201);
      return (await response.json() as { sketch: ApprovalSketch }).sketch;
    };
    const older = await create(original);
    const newer = await create(latest);
    expect(older.source).toMatchObject({ kind: 'model', ...original, revisionNumber: 1 });
    expect(newer.source).toMatchObject({ kind: 'model', ...latest, revisionNumber: 2 });
    expect(older.draft.sheets.map(sheet => sheet.viewId)).toEqual(['front', 'top', 'interior']);
    expect(older.projection.views.every(view => view.paths.length > 0 && view.anchors.length > 0)).toBe(true);
    expect(older.projection.materials.reduce((sum, item) => sum + item.count, 0)).toBe(1);
    expect(newer.projection.materials.reduce((sum, item) => sum + item.count, 0)).toBe(2);
    expect(await (await request(path + '/' + older.id, master)).json()).toEqual({ sketch: older });
    const pdf = await request(path + '/' + older.id + '/pdf?version=1&sheets=top,front', master);
    expect(pdf.headers.get('x-pero-revision-id')).toBe(original.revisionId);
    await checkPdf(pdf, 2);
  });

  it('закрывает эскиз чужому мастеру, назначенному сборщику и гостю с действующим обзором', async () => {
    const sketch = await blank();
    const route = path + '/' + sketch.id;
    const review = await request(`cad/projects/${original.projectId}/review`, master, { body: { revisionId: original.revisionId } });
    expect(review.status).toBe(201);
    const { token, review: publication } = await review.json() as { token: string; review: { id: string } };
    const guest = { Authorization: 'Bearer ' + token, 'X-Pero-Review-Id': publication.id };
    const assignment = await request(`cad/projects/${original.projectId}/assignments`, master, {
      body: { assemblerId: assembler.id, revisionId: original.revisionId },
    });
    expect(assignment.status).toBe(201);
    expect(await (await request(path, other)).json()).toEqual({ sketches: [] });
    for (const [actor, headers, status] of [[other, undefined, 404], [assembler, undefined, 403], [undefined, guest, 401]] as const) {
      expect((await request(route, actor, { headers })).status).toBe(status);
      expect((await request(route, actor, { headers, body: { expectedVersion: 1, draft: draftWithMarks('Чужая правка') } })).status).toBe(status);
      expect((await request(route + '/pdf?version=1', actor, { headers })).status).toBe(status);
    }
    expect((await request(path, assembler, { body: { kind: 'model', ...original } })).status).toBe(403);
    expect((await request(path, master, { body: { kind: 'model', ...foreign } })).status).toBe(404);
    expect((await request(path, master, { body: { kind: 'model', ...original, revisionId: foreign.revisionId } })).status).toBe(404);
  });

  it('не сохраняет повторные листы, чужие виды, произвольные ресурсы и выноски за пределами листа', async () => {
    const initial = await blank();
    const route = path + '/' + initial.id;
    const valid = draftWithMarks('Рабочий эскиз');
    const [main] = valid.sheets;
    const cases = [
      { draft: { ...valid, sheets: [main, main] }, status: 422 },
      { draft: { ...valid, sheets: [{ ...main, viewId: 'front' }] }, status: 422 },
      { draft: { ...valid, sheets: [{ ...main, marks: [main.marks[0], main.marks[0]] }] }, status: 422 },
      { draft: { ...valid, sheets: [{ ...main, marks: [
        { id: 'outside', kind: 'callout', from: [1_001, 12], to: [5, 6], text: 'Снаружи' },
      ] }] }, status: 422 },
      { draft: { ...valid, sheets: [{ ...main, marks: [
        { id: 'zero-width', kind: 'dimension', from: [100, 12], to: [100, 6], axis: 'horizontal', offsetMm: 50 },
      ] }] }, status: 422 },
      { draft: { ...valid, title: '\u0000' }, status: 400 },
      { draft: { ...valid, title: 'Шкаф\nФасад' }, status: 400 },
      { draft: { ...valid, orderNumber: 'ПЕ\n042' }, status: 400 },
      { draft: draftWithMarks('Шкаф', 'Строка\nТекст\u000b'), status: 400 },
      { draft: draftWithMarks('Шкаф', 'Т'.repeat(241)), status: 400 },
      { draft: { ...valid, remoteImage: 'https://example.test/asset' }, status: 400 },
    ];
    for (const { draft, status } of cases) {
      expect((await request(route, master, { body: { expectedVersion: 1, draft } })).status).toBe(status);
    }
    expect(await (await request(route, master)).json()).toEqual({ sketch: initial });
  });
});
