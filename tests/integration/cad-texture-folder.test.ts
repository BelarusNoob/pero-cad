import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { CadObjects } from '../../apps/api/src/web/cad-objects.js';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { Scene } from '../../packages/web-model/src/spec.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const source = Buffer.from('BZ85 контрольные байты исходной модели');
const material = (index: number) => 'b3d-material-' + index;
const scene: Scene = {
  units: 'mm', name: 'Проверка текстур', modules: [{ id: 'cabinet', name: 'Шкаф' }],
  bounds: { min: [0, 0, 0], max: [100, 100, 76] },
  materials: [
    { id: material(1), name: 'Дуб', kind: 'board', color: '#b9b6b1', unit: 'м²', thickness: 16 },
    { id: material(2), name: 'Дуб', kind: 'board', color: '#b9b6b1', unit: 'м²', thickness: 18 },
    { id: material(3), name: 'Стекло', kind: 'front', color: '#b9b6b1', unit: 'м²', thickness: 16 },
  ],
  panels: [1, 1, 2, 3].map<Scene['panels'][number]>((stock, index) => ({
    id: 'b3d-' + (index + 1), moduleId: 'cabinet', name: 'Деталь ' + (index + 1),
    materialId: material(stock), plane: 'xy', role: 'panel', min: [0, 0, index * 20],
    max: [100, 100, index * 20 + (stock === 2 ? 18 : 16)], edges: [], holes: [],
  })),
};
const glb = makeGlb(scene);
const ownerKey = 'employee:alice';
type PreparedProject = { id: string; revisions: { id: string }[] };
type Binding = { materialId: string; fileId: string; scaleMm: number; scaleMmY?: number; rotationDeg?: number };
type Image = { fileId: string; bytes: Buffer; mime: string };

describe.skipIf(!database)('текстуры папки через HTTP и PostgreSQL', () => {
  const schema = 'cad_texture_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let objectRoot: string | undefined;
  let base: string;
  let alice: string;
  let bob: string;
  let model: PreparedProject;
  let control: PreparedProject;
  let image: Buffer;
  let otherImage: Buffer;
  let jpeg: Buffer;

  async function seed(cad: CadStore, name: string) {
    const queued = await cad.queueImport(ownerKey, { requestKey: randomUUID(), sourceName: name + '.b3d', sourceFormat: 'b3d', source });
    const job = await cad.claimImport();
    if (!job) throw Error('Предыдущее задание импорта не создано.');
    expect(await cad.finishImport(job, { scene, glb })).toBe(true);
    return cad.project(ownerKey, queued.id);
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    const cad = new CadStore(pool);
    model = await seed(cad, 'Материалы');
    objectRoot = await mkdtemp(join(tmpdir(), 'pero-texture-folder-'));
    const objects = new CadObjects(objectRoot);
    await objects.prepare();
    control = await seed(new CadStore(pool, objects), 'Проверки');
    image = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#775533' } }).png().toBuffer();
    otherImage = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#335577' } }).png().toBuffer();
    jpeg = await sharp(image).jpeg().toBuffer();
    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', cadObjectRoot: objectRoot, demoEnabled: false, demoRecipeVersion: 1, secureCookies: false,
      invites: new Map([['employee:alice', digest('test-texture-alice')], ['employee:bob', digest('test-texture-bob')]]),
      runtime: {
        demo: demoWebSpec, compile: async spec => compileWebModel(spec), materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Общий декор в этой проверке не меняется.'); },
        plan: async () => { throw Error('ИИ в этой проверке не требуется.'); },
        exportB3d: async () => { throw Error('Экспорт в этой проверке не требуется.'); },
      },
      convertCadImport: async () => ({ scene, glb }),
    }), { prefix: '/api/web' });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
    alice = await login('test-texture-alice');
    bob = await login('test-texture-bob');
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

  async function login(token: string) {
    const response = await fetch(base + '/api/web/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
    });
    expect(response.status).toBe(200);
    await response.json();
    return response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  }

  function request(path: string, init?: RequestInit) {
    return fetch(base + '/api/web/cad' + path, init);
  }

  function ownerGet(path: string, cookie = alice) {
    return request(path, { headers: { cookie } });
  }

  function ownerPost(path: string, body: unknown) {
    return request(path, { method: 'POST', headers: { cookie: alice, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  async function json<T>(response: Response, status = 200): Promise<T> {
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(status);
    return body as T;
  }

  async function data(response: Response) {
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  }

  function apply(project: PreparedProject, mappings: unknown, options: {
    cookie?: string; key?: string; modelSha256?: string; images?: Image[]; baseRevisionId?: string;
  } = {}) {
    const body = new FormData();
    body.append('baseRevisionId', options.baseRevisionId ?? project.revisions[0].id);
    body.append('mappings', JSON.stringify(mappings));
    if (options.modelSha256 !== undefined) body.append('modelSha256', options.modelSha256);
    for (const { fileId, bytes, mime } of options.images ?? [{ fileId: 'oak', bytes: image, mime: 'image/png' }]) {
      // Имя файла не участвует в сопоставлении.
      body.append('texture:' + fileId, new Blob([Uint8Array.from(bytes)], { type: mime }), 'дуб.png');
    }
    return request('/projects/' + project.id + '/texture-folder', {
      method: 'POST', headers: { cookie: options.cookie ?? alice, 'idempotency-key': options.key ?? randomUUID() }, body,
    });
  }

  const binding: Binding = { materialId: material(1), fileId: 'oak', scaleMm: 418 };
  const expected = (bytes: Buffer) => ['b3d-1', 'b3d-2'].map(partId => expect.objectContaining({
    partId, imageSha256: digest(bytes), scaleMm: 418, scaleMmY: 418, rotationDeg: 0,
  }));

  it('связывает именно выбранный исходный материал и сохраняет байты старой редакции', async () => {
    const original = model.revisions[0].id;
    const path = '/projects/' + model.id;
    const old = path + '/revisions/' + original;
    expect((await json<{ project: PreparedProject }>(await ownerGet(path))).project.revisions[0].id).toBe(original);
    const shared = await json<{ token: string; review: { id: string } }>(
      await ownerPost(path + '/review', { revisionId: original, allowAppearance: true }), 201);
    const guest = (path: string, expectedId?: string) => request('/review' + path, { headers: {
      authorization: 'Bearer ' + shared.token, ...(expectedId && { 'x-pero-review-id': expectedId }),
    } });
    const rawScene = await data(await ownerGet(old + '/scene'));
    const key = randomUUID();
    const confirmed = await json<{ project: PreparedProject }>(
      await apply(model, [binding], { key, modelSha256: digest(source) }), 201);
    const latest = confirmed.project.revisions[0].id;
    const current = path + '/revisions/' + latest;
    expect(latest).not.toBe(original);
    expect(confirmed.project.revisions).toHaveLength(2);
    expect(await data(await ownerGet(current + '/source'))).toEqual(source);
    expect(await data(await ownerGet(current + '/glb'))).toEqual(glb);
    expect(await data(await ownerGet(current + '/scene'))).toEqual(rawScene);
    expect(await json(await ownerGet(old + '/appearance'))).toEqual({ overrides: [] });
    expect(await json(await ownerGet(current + '/appearance'))).toEqual({ overrides: expected(image) });
    expect(await data(await ownerGet(current + '/appearance/images/' + digest(image)))).toEqual(image);
    expect((await ownerGet(current + '/appearance/images/' + digest(image), bob)).status).toBe(404);
    expect(await json(await guest('/base-appearance', shared.review.id))).toEqual({ overrides: [] });
    expect((await guest('/base-appearance/images/' + digest(image), shared.review.id)).status).toBe(404);

    const replay = await json<{ project: PreparedProject }>(
      await apply(model, [{ ...binding, fileId: 'renamed', scaleMmY: 418, rotationDeg: 0 }], {
        key, modelSha256: digest(source), images: [{ fileId: 'renamed', bytes: image, mime: 'image/png' }],
      }), 201);
    expect(replay.project.revisions[0].id).toBe(latest);
    expect(replay.project.revisions).toHaveLength(2);
    expect((await apply(model, [binding], { key, modelSha256: digest(source),
      images: [{ fileId: 'oak', bytes: otherImage, mime: 'image/png' }] })).status).toBe(409);
    expect((await apply(model, [{ ...binding, scaleMm: 419 }], { key, modelSha256: digest(source) })).status).toBe(409);
    expect((await apply(model, [binding], { modelSha256: digest(source) })).status).toBe(409);

    const moved = await json<{ review: { id: string } }>(
      await ownerPost(path + '/review/' + shared.review.id + '/publish', { revisionId: latest }));
    expect((await guest('/base-appearance', shared.review.id)).status).toBe(412);
    expect(await json(await guest('/base-appearance', moved.review.id))).toEqual({ overrides: expected(image) });
    expect(await data(await guest('/base-appearance/images/' + digest(image), moved.review.id))).toEqual(image);
  });

  it('отклоняет чужую модель, несопоставленные материалы и неверные файлы без новой редакции', async () => {
    expect((await apply(control, [binding], { cookie: bob })).status).toBe(404);
    expect((await apply(control, [binding], { modelSha256: '0'.repeat(64) })).status).toBe(409);
    expect((await apply(control, [{ ...binding, materialId: material(3) }])).status).toBe(422);
    expect((await apply(control, [{ ...binding, materialId: 'missing-material' }])).status).toBe(422);
    expect((await apply(control, [binding, binding])).status).toBe(400);
    expect((await apply(control, [{ ...binding, fileId: '../oak' }])).status).toBe(400);
    expect((await apply(control, [{ ...binding, fileId: 'missing-file' }])).status).toBe(400);
    expect((await apply(control, [{ ...binding, scaleMm: 0 }])).status).toBe(400);
    expect((await apply(control, [binding], { images: [{
      fileId: 'oak', bytes: Buffer.from('PNG не является изображением'), mime: 'image/png',
    }] })).status).toBe(415);
    expect((await apply(control, [binding], { images: [{ fileId: 'oak', bytes: image, mime: 'image/jpeg' }] })).status).toBe(415);
    expect((await apply(control, [binding], { images: [{
      fileId: 'oak', bytes: Buffer.alloc(8 * 1024 * 1024 + 1), mime: 'image/png',
    }] })).status).toBe(413);
    const loaded = await json<{ project: PreparedProject }>(await ownerGet('/projects/' + control.id));
    expect(loaded.project.revisions).toHaveLength(1);
    expect(loaded.project.revisions[0].id).toBe(control.revisions[0].id);
    expect(await json(await ownerGet('/projects/' + control.id + '/revisions/' + control.revisions[0].id + '/appearance')))
      .toEqual({ overrides: [] });
    expect((await pool.query('SELECT source IS NULL AS external, source_object_sha256 FROM cad_import_jobs WHERE project_id=$1',
      [control.id])).rows).toEqual([{ external: true, source_object_sha256: digest(source) }]);
    const second: Binding = { materialId: material(2), fileId: 'blue', scaleMm: 120, scaleMmY: 360, rotationDeg: -90 };
    const matched = await json<{ project: PreparedProject }>(await apply(control, [binding, second], {
      modelSha256: digest(source), images: [{ fileId: 'oak', bytes: jpeg, mime: 'image/jpeg' },
        { fileId: 'blue', bytes: otherImage, mime: 'image/png' }],
    }), 201);
    expect(matched.project.revisions).toHaveLength(2);
    const applied = await ownerGet('/projects/' + control.id + '/revisions/' + matched.project.revisions[0].id + '/appearance');
    expect(await json(applied)).toEqual({ overrides: [...expected(jpeg), expect.objectContaining({
      partId: 'b3d-3', imageSha256: digest(otherImage), scaleMm: 120, scaleMmY: 360, rotationDeg: -90,
    })] });
  });
});
