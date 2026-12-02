import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { calculateProductionSheet, changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { CadStore, type CadProject } from '../../apps/api/src/web/cad-store.js';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { compileScene } from '../../packages/web-model/src/scene.js';
import { webSpecSchema } from '../../packages/web-model/src/spec.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));

type Member = { id: string; ownerKey: string; cookie: string };
type Saved = { projectId: string; revisionId: string };

function productionScene(width: number) {
  return compileScene(webSpecSchema.parse({ version: 1, name: 'Производственная проверка', panels: [{
    id: 'shelf', name: 'Полка', plane: 'xy', uSize: width, vSize: 500, thickness: 18, materialId: 'board-oak',
  }] }));
}

function projection(width: number) {
  const scene = productionScene(width);
  return { scene, glb: makeGlb(scene) };
}

describe.skipIf(!database)('закрытая ведомость CAD через HTTP и PostgreSQL', () => {
  const schema = 'cad_production_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let objectRoot: string | undefined;
  let base: string;
  let master: Member;
  let foreignMaster: Member;
  let assembler: Member;
  let colleague: Member;
  let foreignAssembler: Member;
  let ownerProject: Saved;
  let assemblyProject: Saved;
  let assignmentId: string;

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

  async function legacyProject(cad: CadStore, ownerKey: string) {
    const queued = await cad.queueImport(ownerKey, { requestKey: randomUUID(), sourceName: 'Контрольная полка.b3d',
      sourceFormat: 'b3d', source: Buffer.from('Закрытый тестовый исходник') });
    const job = await cad.claimImport();
    if (!job) throw Error('Очередь не создала задание для старой редакции.');
    expect(await cad.finishImport(job, projection(1_000))).toBe(true);
    const project = await cad.project(ownerKey, queued.id);
    return { projectId: queued.id, revisionId: project.revisions[0]!.id };
  }

  function request(path: string, actor?: Member, options: { method?: string; body?: object; headers?: Record<string, string> } = {}) {
    return fetch(`${base}/api/web/${path}`, {
      method: options.method ?? (options.body ? 'POST' : 'GET'),
      headers: { ...(actor && { cookie: actor.cookie }), ...(options.body && { 'Content-Type': 'application/json' }), ...options.headers },
      body: options.body && JSON.stringify(options.body),
    });
  }

  async function addRevision(previous: Saved): Promise<Saved> {
    const form = new FormData();
    form.set('baseRevisionId', previous.revisionId);
    form.set('file', new Blob(['Закрытый тестовый исходник новой редакции']), 'Новая полка.b3d');
    const queued = await fetch(`${base}/api/web/cad/projects/${previous.projectId}/imports`, { method: 'POST',
      headers: { cookie: master.cookie, 'Idempotency-Key': randomUUID() }, body: form });
    expect(queued.status).toBe(202);
    const revisionId = await vi.waitFor(async () => {
      const { project } = await (await request(`cad/projects/${previous.projectId}`, master)).json() as { project: CadProject };
      expect(project.status).toBe('ready');
      expect(project.revisions[0]).toMatchObject({ number: 2 });
      return project.revisions[0]!.id;
    }, { timeout: 5_000 });
    const { rows } = await pool.query<{ inline: boolean; has_object: boolean }>(`
      SELECT scene IS NOT NULL AS inline, scene_object_sha256 IS NOT NULL AS has_object FROM cad_revisions WHERE id=$1
    `, [revisionId]);
    expect(rows).toEqual([{ inline: false, has_object: true }]);
    return { projectId: previous.projectId, revisionId };
  }

  async function assign(project: Saved) {
    const response = await request(`cad/projects/${project.projectId}/assignments`, master, {
      body: { assemblerId: assembler.id, revisionId: project.revisionId },
    });
    expect(response.status).toBe(201);
    const { assignment } = await response.json() as { assignment: { id: string; revision: { id: string } } };
    expect(assignment.revision.id).toBe(project.revisionId);
    return assignment.id;
  }

  function ownerPath({ projectId, revisionId }: Saved) {
    return `cad/projects/${projectId}/revisions/${revisionId}/production-sheet`;
  }

  async function sheet(path: string, actor: Member, revisionId: string, width: number) {
    const response = await request(path, actor);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const body = await response.json();
    expect(body).toEqual({ revisionId, sheet: calculateProductionSheet(productionScene(width)) });
    expect(body).toMatchObject({ sheet: { totals: { panelCount: 1, areaMm2: width * 500 } } });
    return body;
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    const alpha = await organization('Первая мастерская');
    const beta = await organization('Вторая мастерская');
    [master, foreignMaster, assembler, colleague, foreignAssembler] = await Promise.all([
      member('sheet-master', alpha, 'master'), member('sheet-foreign-master', beta, 'master'), member('sheet-assembler', alpha, 'assembler'),
      member('sheet-colleague', alpha, 'assembler'), member('sheet-foreign-assembler', beta, 'assembler'),
    ]);
    const legacy = new CadStore(pool);
    ownerProject = await legacyProject(legacy, master.ownerKey);
    assemblyProject = await legacyProject(legacy, master.ownerKey);
    objectRoot = await mkdtemp(join(tmpdir(), 'pero-production-sheet-test-'));
    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', demoEnabled: false, demoRecipeVersion: 1, invites: new Map(), secureCookies: false,
      cadObjectRoot: objectRoot,
      runtime: {
        demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Проверка ведомости не меняет декор.'); },
        plan: async () => { throw Error('Проверка ведомости не вызывает ИИ.'); },
        exportB3d: async () => { throw Error('Проверка ведомости не экспортирует файлы.'); },
      },
      convertCadImport: async () => projection(1_400),
    }), { prefix: '/api/web' });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
    assignmentId = await assign(assemblyProject);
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

  it('владелец получает точную историю для встроенной сцены и нового объекта, другая организация не видит ведомость', async () => {
    const previousPath = ownerPath(ownerProject);
    const previous = await sheet(previousPath, master, ownerProject.revisionId, 1_000);
    expect((await request(previousPath)).status).toBe(401);
    expect((await request(previousPath, assembler)).status).toBe(403);
    expect((await request(previousPath, foreignMaster)).status).toBe(404);
    expect((await request(ownerPath({ ...ownerProject, revisionId: assemblyProject.revisionId }), master)).status).toBe(404);

    const current = await addRevision(ownerProject);
    await sheet(ownerPath(current), master, current.revisionId, 1_400);
    expect(await sheet(previousPath, master, ownerProject.revisionId, 1_000)).toEqual(previous);
  });

  it('сборщик получает назначенную редакцию до переназначения или отзыва, и только по своему назначению', async () => {
    const basePath = `assembly/assignments/${assignmentId}`;
    const address = `${basePath}/production-sheet`;
    const previous = await sheet(address, assembler, assemblyProject.revisionId, 1_000);
    expect((await request(address)).status).toBe(401);
    expect((await request(address, master)).status).toBe(403);
    expect((await request(address, colleague)).status).toBe(404);
    expect((await request(address, foreignAssembler)).status).toBe(404);
    expect((await request(`${basePath}/revisions/${assemblyProject.revisionId}/source`, assembler)).status).toBe(404);

    const current = await addRevision(assemblyProject);
    expect(await sheet(`${address}?revisionId=${current.revisionId}`, assembler, assemblyProject.revisionId, 1_000)).toEqual(previous);
    expect(await assign(current)).toBe(assignmentId);
    await sheet(address, assembler, current.revisionId, 1_400);
    const revokePath = `cad/projects/${assemblyProject.projectId}/assignments/${assignmentId}`;
    expect((await request(revokePath, foreignMaster, { method: 'DELETE' })).status).toBe(404);
    expect((await request(revokePath, master, { method: 'DELETE' })).status).toBe(204);
    expect((await request(address, assembler)).status).toBe(404);
  });

  it('действующая гостевая ссылка открывает обзор и не предоставляет доступ к ведомости', async () => {
    const publication = await request(`cad/projects/${ownerProject.projectId}/review`, master, { body: { revisionId: ownerProject.revisionId } });
    expect(publication.status).toBe(201);
    const { token } = await publication.json() as { token: string };
    const headers = { authorization: `Bearer ${token}` };
    expect((await request('cad/review', undefined, { headers })).status).toBe(200);
    expect((await request('cad/review/production-sheet', undefined, { headers })).status).toBe(404);
    expect((await request(ownerPath(ownerProject), undefined, { headers })).status).toBe(401);
  });

  it('выдаёт тот же чертёж владельцу, назначенному сборщику и гостю с разрешением на эту публикацию', async () => {
    const saved = await legacyProject(new CadStore(pool), master.ownerKey);
    const index = `cad/projects/${saved.projectId}/revisions/${saved.revisionId}/drawings`;
    const ownerList = await request(index, master);
    expect(ownerList.status).toBe(200);
    const { revisionId, parts } = await ownerList.json() as { revisionId: string; parts: { partId: string }[] };
    expect(revisionId).toBe(saved.revisionId);
    const partPath = '/' + encodeURIComponent(parts[0]!.partId) + '?view=face-a';
    const ownerSvg = await request(index + partPath, master);
    expect(ownerSvg.status).toBe(200);
    expect(ownerSvg.headers.get('x-pero-revision-id')).toBe(revisionId);
    expect(ownerSvg.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const body = await ownerSvg.text();
    expect(body).toContain('Редакция 01');
    expect((await request(index + partPath, foreignMaster)).status).toBe(404);
    expect((await request(index + '/' + encodeURIComponent(parts[0]!.partId) + '?view=edge&edge=500', master)).status).toBe(422);

    const assigned = await assign(saved);
    const assignmentPath = `assembly/assignments/${assigned}/drawings` + partPath;
    expect((await request(assignmentPath, colleague)).status).toBe(404);
    const assemblerSvg = await request(assignmentPath, assembler);
    expect(assemblerSvg.status).toBe(200);
    expect(await assemblerSvg.text()).toBe(body);

    const publication = await request(`cad/projects/${saved.projectId}/review`, master, { body: { revisionId } });
    expect(publication.status).toBe(201);
    const { token, review } = await publication.json() as { token: string; review: { id: string } };
    const reviewPath = `cad/projects/${saved.projectId}/review/${review.id}`;
    const guest = 'cad/review/drawings' + partPath;
    const headers = { authorization: `Bearer ${token}`, 'x-pero-review-id': review.id };
    expect((await request(guest, undefined, { headers })).status).toBe(403);
    const allow = (allowDrawings: boolean) => request(reviewPath + '/permissions', master, { body: { allowDrawings, allowOriginal: false } });
    expect((await allow(true)).status).toBe(200);
    const guestSvg = await request(guest, undefined, { headers });
    expect(guestSvg.status).toBe(200);
    expect(await guestSvg.text()).toBe(body);
    expect((await request(guest, undefined, { headers: { ...headers, 'x-pero-review-id': randomUUID() } })).status).toBe(412);
    const embed = await request(reviewPath + '/embed', master, { method: 'POST' });
    expect(embed.status).toBe(201);
    const { token: embedToken } = await embed.json() as { token: string };
    expect((await request(guest, undefined, { headers: { ...headers, authorization: `Bearer ${embedToken}` } })).status).toBe(404);

    expect((await allow(false)).status).toBe(200);
    expect((await request(guest, undefined, { headers })).status).toBe(403);
    expect((await request(`cad/projects/${saved.projectId}/assignments/${assigned}`, master, { method: 'DELETE' })).status).toBe(204);
    expect((await request(assignmentPath, assembler)).status).toBe(404);
  });

  it('выдаёт комплект и виды одной редакции в SVG, PNG, PDF и ZIP по разрешённой области', async () => {
    const saved = await legacyProject(new CadStore(pool), master.ownerKey);
    const drawings = `cad/projects/${saved.projectId}/revisions/${saved.revisionId}/drawings`;
    const basePath = `cad/projects/${saved.projectId}/revisions/${saved.revisionId}/assembly-documents`;
    const response = await request(basePath, master);
    expect(response.status).toBe(200);
    const { revisionId, plan } = await response.json() as { revisionId: string; plan: {
      scopes: { key: string; kind: string; views: { key: string }[] }[]; orderNote: string;
    } };
    expect(revisionId).toBe(saved.revisionId);
    expect(plan.orderNote).toMatch(/Порядок монтажа не подтверждён/u);
    const product = plan.scopes.find(scope => scope.kind === 'product')!;
    const model = plan.scopes.find(scope => scope.kind === 'module')!;
    expect(product.views[0]?.key).toBe('overview');
    expect(model.views[0]?.key).toBe('overview');

    const selection = `scope=${encodeURIComponent(product.key)}&view=overview`;
    const view = await request(`${basePath}/view?${selection}&format=svg`, master);
    expect(view.status).toBe(200);
    expect(view.headers.get('x-pero-revision-id')).toBe(revisionId);
    expect(await view.text()).toContain('Редакция 01');
    const png = await request(`${basePath}/view?${selection}&format=png`, master);
    expect(png.status).toBe(200);
    expect(Buffer.from(await png.arrayBuffer()).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    const pdf = await request(`${basePath}/package?scope=${encodeURIComponent(model.key)}&format=pdf`, master);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect((await PDFDocument.load(await pdf.arrayBuffer())).getPageCount()).toBeGreaterThan(1);
    const zip = await request(`${basePath}/package?scope=${encodeURIComponent(product.key)}&format=zip`, master);
    expect(zip.status).toBe(200);
    expect(zip.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    expect(Object.keys(files).some(path => /\.b3d$|\.skp$/iu.test(path))).toBe(false);
    expect(JSON.parse(Buffer.from(files['manifest.json']!).toString('utf8'))).toMatchObject({ revisionId });

    const { parts } = await (await request(drawings, master)).json() as { parts: { partId: string }[] };
    const partPdf = await request(`${drawings}/${encodeURIComponent(parts[0]!.partId)}?view=face-a&format=pdf`, master);
    expect(partPdf.status).toBe(200);
    expect((await PDFDocument.load(await partPdf.arrayBuffer())).getPageCount()).toBeGreaterThan(0);
    expect((await request(basePath, foreignMaster)).status).toBe(404);
    const assigned = await assign(saved);
    expect((await request(`assembly/assignments/${assigned}/assembly-documents/view?${selection}&format=svg`, assembler)).status).toBe(200);
    expect((await request(`assembly/assignments/${assigned}/assembly-documents`, colleague)).status).toBe(404);

    const published = await request(`cad/projects/${saved.projectId}/review`, master, { body: { revisionId } });
    expect(published.status).toBe(201);
    const { token, review } = await published.json() as { token: string; review: { id: string } };
    const guest = `cad/review/assembly-documents/view?${selection}&format=png`;
    const headers = { authorization: `Bearer ${token}`, 'x-pero-review-id': review.id };
    expect((await request(guest, undefined, { headers })).status).toBe(403);
    const setPermission = (allowDrawings: boolean) => request(`cad/projects/${saved.projectId}/review/${review.id}/permissions`, master,
      { body: { allowDrawings, allowOriginal: false } });
    expect((await setPermission(true)).status).toBe(200);
    expect((await request(guest, undefined, { headers })).headers.get('x-pero-revision-id')).toBe(revisionId);
    expect((await setPermission(false)).status).toBe(200);
    expect((await request(guest, undefined, { headers })).status).toBe(403);
  });
});
