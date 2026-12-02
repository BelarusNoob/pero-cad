import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { changeWebMaterial, compileWebModel, defaultDecorCatalog, demoWebSpec, decorTextureParams, materialOptions } from '@bazis/web-model';
import { migrate } from '@bazis/storage';
import { buildApp } from '../../apps/api/src/app.js';
import { createCadImportConverter } from '../../apps/api/src/web/cad-import-process.js';
import { CadPlannerProposals } from '../../apps/api/src/web/cad-planner-proposals.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { readNativeArtifact } from '../../packages/web-model/src/native-artifact.js';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.js';
import { isReviewDecorMaterial } from '../../packages/web-model/src/review-decor-material.js';
import { getTextureAsset } from '../../packages/web-model/src/texture-library.js';
import type { callModel } from '../../packages/web-model/src/go.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const prefix = '/api/web/cad';
const fixtureScene = new URL('../../crates/b3d-export/fixtures/cabinet.json', import.meta.url);
const fixtureMachining = new URL('../../crates/b3d-export/fixtures/panel-machining.json', import.meta.url);
const knownMillingSource = process.env.BAZIS_PROFILED_B3D_TEST_FILE;

function upload(file: Buffer, key: string, cookie: string, revision?: string, fileName = 'kitchen.b3d') {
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
      Buffer.from(`${base}--${part}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      file,
      Buffer.from(`\r\n--${part}--\r\n`),
    ]),
  };
}

describe.skipIf(!database || !hasB3dExporter)('импорт и проекты CAD через веб-API', () => {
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
        cadObjectRoot,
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
    await app?.close();
    if (objectRoot) await rm(objectRoot, { recursive: true, force: true });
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

  it('выдаёт авторизованному владельцу скрипт подготовки открытой модели БАЗИС', async () => {
    const url = `${prefix}/bazis/open-model-script`;
    expect((await app.inject({ url })).statusCode).toBe(401);
    const reply = await app.inject({ url, headers: { cookie: alice } });
    expect(reply.statusCode).toBe(200);
    expect(reply.headers['content-type']).toContain('application/javascript');
    expect(reply.headers['content-disposition']).toContain('pero-bazis-export.js');
    expect(reply.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(reply.body).toContain('Action.SaveModel');
    expect([...reply.rawPayload].every(value => value <= 127)).toBe(true);
  });

  it('выдаёт авторизованному владельцу автономный упаковщик открытой модели', async () => {
    const url = `${prefix}/bazis/packager`;
    expect((await app.inject({ url })).statusCode).toBe(401);
    const response = await app.inject({ url, headers: { cookie: alice } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toContain('cad-pack-bazis.mjs');
    expect(response.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(response.rawPayload).toEqual(await readFile(new URL('../../scripts/cad-pack-bazis.mjs', import.meta.url)));
  });

  it('без закрытого тома возвращает недоступность возобновления и принимает прежний multipart', async () => {
    const legacy = await createApp();
    try {
      const request = {
        method: 'POST' as const, url: `${prefix}/uploads`,
        payload: { sourceName: 'legacy.b3d', size: 8 },
      };
      expect((await legacy.inject(request)).statusCode).toBe(401);
      const response = await legacy.inject({ ...request, headers: { cookie: alice, 'idempotency-key': 'legacy-upload' } });
      expect(response.statusCode, response.body).toBe(501);
      expect(response.json()).toMatchObject({ error: expect.stringMatching(/Возобновляемая загрузка/u) });
      const source = Buffer.from('BZ85\0\0\0\0');
      expect((await legacy.inject({ url: `${prefix}/imports`, ...upload(source, 'legacy-upload', alice) })).statusCode).toBe(202);
    } finally {
      await legacy.close();
    }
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
    const stored = await pool.query<{
      inline_source: boolean; inline_scene: boolean; inline_glb: boolean;
      source_sha: string; scene_sha: string; glb_sha: string;
    }>(`
      SELECT j.source IS NOT NULL AS inline_source, r.scene IS NOT NULL AS inline_scene,
        r.glb IS NOT NULL AS inline_glb,
        to_jsonb(j)->>'source_object_sha256' AS source_sha,
        to_jsonb(r)->>'scene_object_sha256' AS scene_sha, to_jsonb(r)->>'glb_object_sha256' AS glb_sha
      FROM cad_revisions r JOIN cad_import_jobs j ON j.id=r.import_job_id WHERE r.id=$1
    `, [revision]);
    expect(stored.rows[0]).toMatchObject({
      inline_source: false, inline_scene: false, inline_glb: false,
      source_sha: digest(bytes), scene_sha: expect.stringMatching(/^[0-9a-f]{64}$/u),
      glb_sha: digest(glb.rawPayload),
    });

    const root = objectRoot!;
    const files = await readdir(root, { recursive: true, withFileTypes: true });
    const sceneFile = files.find(item => item.isFile() && item.name === stored.rows[0].scene_sha);
    expect(sceneFile).toBeDefined();
    const scenePath = join(sceneFile!.parentPath, sceneFile!.name);
    expect(digest(await readFile(scenePath))).toBe(stored.rows[0].scene_sha);
    const missingPath = scenePath + '.missing';
    await rename(scenePath, missingPath);
    try {
      expect((await app.inject({ url: address + '/scene', headers: { cookie: alice } })).statusCode).toBe(503);
      expect((await app.inject({ url: address + '/scene', headers: { cookie: bob } })).statusCode).toBe(404);
    } finally {
      await rename(missingPath, scenePath);
    }

    const bad = await app.inject({
      url: `${prefix}/projects/${id}/imports`,
      ...upload(Buffer.from('BZ85\0\0\0\0\0'), 'broken-import', alice, revision),
    });
    expect(bad.statusCode, bad.body).toBe(202);
    const failed = await waitProject(id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatch(/B3D|BZ85/u);
    expect(failed.revisions.map(({ id }: { id: string }) => id)).toEqual([revision]);
    const failedStorage = await pool.query(`
      SELECT source, source_object_sha256 FROM cad_import_jobs WHERE project_id=$1 AND status='failed'
    `, [id]);
    expect(failedStorage.rows).toEqual([{ source: null, source_object_sha256: null }]);
  });

  it('показывает профильную выборку по замкнутой траектории после импорта B3D', async () => {
    const source: Scene = JSON.parse(await readFile(fixtureMachining, 'utf8'));
    const frame: [number, number][] = [[23, 18], [170, 18], [170, 82], [23, 82]];
    const path = frame.map((start, index) => ({ type: 'line' as const, start, end: frame[(index + 1) % frame.length] }));
    source.panels[0].milling = [{
      id: 'frame', name: 'Фрезеровка рамки', face: 'min', path,
      profile: [[-2, 0], [2, 0], [2, 1.3], [1, 2.4], [-1, 2.4], [-2, 1.2]],
    }];
    const bytes = exportB3dBytesForTest(source);
    const sent = await app.inject({ url: `${prefix}/imports`, ...upload(bytes, 'profiled-cut', alice) });
    expect(sent.statusCode, sent.body).toBe(202);
    const project = await waitProject(sent.json().project.id);
    expect(project.status, project.error).toBe('ready');
    const address = `${prefix}/projects/${project.id}/revisions/${project.revisions[0].id}`;
    const headers = { cookie: alice };
    const reply = await app.inject({ url: address + '/scene', headers });
    const scene: Scene = reply.json();
    expect(scene.panels[0].milling).toHaveLength(1);
    const cut = scene.panels[0].milling![0];
    expect(cut.face).toBe('min');
    expect(cut.path).toEqual(path);
    expect(Math.max(...cut.profile.map(([, depth]) => depth))).toBeCloseTo(2.4, 5);
    expect(scene.panels[0].holes).toHaveLength(3);
    expect(scene.importWarnings ?? []).toEqual([]);
    const glb = await app.inject({ url: address + '/glb', headers });
    expect(glb.statusCode).toBe(200);
    expect(() => verifyGlbParts(glb.rawPayload, scene)).not.toThrow();
    expect((await app.inject({ url: address + '/source', headers })).rawPayload.equals(bytes)).toBe(true);
  });

  it.skipIf(!knownMillingSource)('принимает исходный контрольный B3D с шестью выборками', async () => {
    const bytes = await readFile(knownMillingSource!);
    expect(digest(bytes)).toBe('890455e16db63e1c21afe0a7f77c61f65cb8d44f7bd37db2ce8b441de3b95b8c');
    const sent = await app.inject({ url: `${prefix}/imports`, ...upload(bytes, 'known-milling-source', alice) });
    expect(sent.statusCode, sent.body).toBe(202);
    const project = await waitProject(sent.json().project.id);
    expect(project.status, project.error).toBe('ready');
    const address = `${prefix}/projects/${project.id}/revisions/${project.revisions[0].id}`;
    const headers = { cookie: alice };
    const scene: Scene = (await app.inject({ url: address + '/scene', headers })).json();
    expect(scene.panels.length + (scene.solids?.length ?? 0)).toBe(40);
    expect(scene.groups?.some(group => group.parentId)).toBe(true);
    expect(scene.importWarnings ?? []).toEqual([]);
    const fronts = scene.panels.filter(panel => panel.milling?.length);
    expect(fronts.map(panel => panel.id).sort()).toEqual(['b3d-107', 'b3d-113']);
    for (const front of fronts) {
      expect(front.milling).toHaveLength(3);
      for (const cut of front.milling!) {
        expect(cut.path).toHaveLength(4);
        expect(Math.max(...cut.profile.map(([, depth]) => depth))).toBeCloseTo(3.9648, 4);
      }
    }
    const glb = await app.inject({ url: address + '/glb', headers });
    expect(glb.statusCode).toBe(200);
    expect(() => verifyGlbParts(glb.rawPayload, scene)).not.toThrow();
    expect((await app.inject({ url: address + '/source', headers })).rawPayload.equals(bytes)).toBe(true);
  });

  async function checkOwnerAppearance(bytes: Buffer, format: 'b3d' | 'skp') {
    const sent = await app.inject({
      url: `${prefix}/imports`, ...upload(bytes, 'owner-appearance-' + format, alice, undefined, `owner.${format}`),
    });
    expect(sent.statusCode, sent.body).toBe(202);
    const project = await waitProject(sent.json().project.id);
    expect(project.status, project.error).toBe('ready');
    const path = `${prefix}/projects/${project.id}`;
    const original = project.revisions[0].id;
    const owner = { cookie: alice };
    const originalPath = `${path}/revisions/${original}`;
    const originalScene = await app.inject({ url: originalPath + '/scene', headers: owner });
    const scene: Scene = originalScene.json();
    const part = [...scene.panels, ...(scene.previewParts ?? []).filter(entry => entry.appearanceEditable)]
      .find(entry => isReviewDecorMaterial(scene.materials.find(material => material.id === entry.materialId)));
    expect(part).toBeDefined();
    const decor = defaultDecorCatalog().page({ limit: 1 }).items[0];
    const archived = getTextureAsset(decor.id);
    expect(archived).toBeDefined();
    const appearanceUrl = path + '/appearance';
    const payload = { baseRevisionId: original, changes: [{ partId: part!.id, decorId: decor.id }] };
    const edit = (body: object, key: string, cookie = alice) => app.inject({
      method: 'POST', url: appearanceUrl, payload: body, headers: { cookie, 'idempotency-key': key },
    });
    const key = 'saved-owner-decor-' + format;
    const initialReview = await app.inject({
      method: 'POST', url: path + '/review', headers: owner, payload: { revisionId: original },
    });
    const former = initialReview.json();
    expect(initialReview.statusCode).toBe(201);
    const saved = await edit(payload, key);
    expect(saved.statusCode, saved.body).toBe(201);
    const latest = saved.json().project.revisions[0].id;
    expect(latest).not.toBe(original);
    expect((await edit(payload, key)).json().project.revisions[0].id).toBe(latest);
    expect((await edit(payload, key + '-stale')).statusCode).toBe(409);
    expect((await edit({ ...payload, baseRevisionId: latest }, key + '-foreign', bob)).statusCode).toBe(404);
    expect((await edit({ baseRevisionId: latest, changes: [{ partId: 'несуществующая', decorId: decor.id }] },
      key + '-invalid')).statusCode).toBe(422);

    const latestPath = `${path}/revisions/${latest}`;
    const savedLook = (await app.inject({ url: latestPath + '/appearance', headers: owner })).json();
    const imageSha256 = digest(archived!.bytes);
    const repeat = decorTextureParams(decor);
    expect(savedLook).toEqual({ overrides: [{ partId: part!.id, decorId: decor.id, imageSha256,
      scaleMm: repeat.scaleMm, scaleMmY: repeat.scaleMmY ?? repeat.scaleMm, rotationDeg: repeat.rotationDeg ?? 0 }] });
    expect((await app.inject({ url: latestPath + '/scene', headers: owner })).rawPayload.equals(originalScene.rawPayload)).toBe(true);
    const originalGlb = await app.inject({ url: originalPath + '/glb', headers: owner });
    expect((await app.inject({ url: latestPath + '/glb', headers: owner })).rawPayload.equals(originalGlb.rawPayload)).toBe(true);
    expect((await app.inject({ url: latestPath + '/source', headers: owner })).rawPayload.equals(bytes)).toBe(true);
    const imagePath = '/appearance/images/' + imageSha256;
    const ownerImage = await app.inject({ url: latestPath + imagePath, headers: owner });
    expect(ownerImage.rawPayload.equals(archived!.bytes)).toBe(true);
    expect(ownerImage.headers['content-type']).toBe(archived!.mimeType);
    expect((await app.inject({ url: originalPath + imagePath, headers: owner })).statusCode).toBe(404);
    expect((await app.inject({ url: latestPath + imagePath, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ url: `${prefix}/review/base-appearance`, headers: { authorization: `Bearer ${former.token}` } })).json())
      .toEqual({ overrides: [] });
    expect((await app.inject({ method: 'DELETE', url: path + '/review/' + former.review.id, headers: owner })).statusCode).toBe(204);

    const published = await app.inject({ method: 'POST', url: path + '/review', headers: owner, payload: { revisionId: latest } });
    expect(published.statusCode).toBe(201);
    const { review, token } = published.json();
    const guest = { authorization: `Bearer ${token}`, 'x-pero-review-id': review.id };
    expect(review.allowAppearance).toBe(false);
    expect((await app.inject({ url: `${prefix}/review/base-appearance`, headers: guest })).json()).toEqual(savedLook);
    const guestImagePath = `${prefix}/review/base-appearance/images/${imageSha256}`;
    expect((await app.inject({ url: guestImagePath, headers: guest })).rawPayload.equals(archived!.bytes)).toBe(true);
    expect((await app.inject({ url: guestImagePath })).statusCode).toBe(404);
    expect((await app.inject({ url: `${prefix}/review/base-appearance/images/${'0'.repeat(64)}`, headers: guest })).statusCode).toBe(404);
    expect((await app.inject({
      method: 'POST', url: `${prefix}/review/appearance`, headers: guest, payload: { partId: part!.id, decorId: decor.id },
    })).statusCode).toBe(403);
    const reset = await edit({ baseRevisionId: latest, changes: [{ partId: part!.id, decorId: null }] }, key + '-reset');
    expect(reset.statusCode).toBe(201);
    expect((await app.inject({ url: `${path}/revisions/${reset.json().project.revisions[0].id}/appearance`, headers: owner })).json())
      .toEqual({ overrides: [] });
    expect((await app.inject({ url: `${prefix}/review/base-appearance`, headers: guest })).json()).toEqual(savedLook);
    await app.inject({ method: 'DELETE', url: path + '/review/' + review.id, headers: owner });
    expect((await app.inject({ url: guestImagePath, headers: guest })).statusCode).toBe(404);
  }

  it('сохраняет декор владельца B3D и выдаёт его из закреплённой редакции без права редактировать', async () => {
    await checkOwnerAppearance(exportB3dBytesForTest(JSON.parse(await readFile(fixtureScene, 'utf8'))), 'b3d');
    const decor = defaultDecorCatalog().page({ limit: 1 }).items[0];
    const texture = await app.inject({ url: `/api/web/decors/${decor.id}/texture`, headers: { cookie: alice } });
    const transform = decorTextureParams(decor);
    expect(texture.headers['x-pero-repeat-x-mm']).toBe(String(transform.scaleMm));
    expect(texture.headers['x-pero-repeat-y-mm']).toBe(String(transform.scaleMmY));
    expect(texture.headers['x-pero-rotation-deg']).toBe(String(transform.rotationDeg));
    expect(texture.headers['x-pero-decor-color']).toBe(transform.color);
  });

  it.skipIf(!process.env.BAZIS_SKP_TEST_FILE)('сохраняет декор владельца SKP без изменения исходной сетки', async () => {
    await checkOwnerAppearance(await readFile(process.env.BAZIS_SKP_TEST_FILE!), 'skp');
  });

  it('сохраняет движение детали импорта и позу комментария в закреплённой редакции', async () => {
    const bytes = exportB3dBytesForTest(JSON.parse(await readFile(fixtureScene, 'utf8')));
    const accepted = await app.inject({ url: `${prefix}/imports`, ...upload(bytes, 'owner-motion-project', alice) });
    expect(accepted.statusCode).toBe(202);
    const project = await waitProject(accepted.json().project.id);
    expect(project.status, project.error).toBe('ready');
    const route = `${prefix}/projects/${project.id}`;
    const original = project.revisions[0].id;
    const owner = { cookie: alice };
    const rev = (revisionId: string) => `${route}/revisions/${revisionId}`;
    const scene: Scene = (await app.inject({ url: rev(original) + '/scene', headers: owner })).json();
    const part = scene.panels.find(part => isReviewDecorMaterial(scene.materials.find(candidate => candidate.id === part.materialId)))!;
    const decor = defaultDecorCatalog().page({ limit: 1 }).items[0];
    const styled = await app.inject({ method: 'POST', url: route + '/appearance',
      headers: { ...owner, 'idempotency-key': 'motion-with-owner-decor' },
      payload: { baseRevisionId: original, changes: [{ partId: part.id, decorId: decor.id }] },
    });
    expect(styled.statusCode).toBe(201);
    const before = styled.json().project.revisions[0].id;
    const frozen = (await app.inject({ url: rev(before) + '/appearance', headers: owner })).json();
    const beforeGlb = await app.inject({ url: rev(before) + '/glb', headers: owner });
    const publish = (revisionId: string) => app.inject({ method: 'POST', url: route + '/review', headers: owner,
      payload: { revisionId, allowComments: true } });
    const readOnly = await publish(before);
    expect(readOnly.statusCode).toBe(201);
    const pinnedBefore = readOnly.json();
    const unchangedHeaders = { authorization: `Bearer ${pinnedBefore.token}` };

    const edit = (baseRevisionId: string, motion: object | null, key: string, cookie = alice) => app.inject({
      method: 'POST', url: route + '/motions', headers: { cookie, 'idempotency-key': key },
      payload: { baseRevisionId, targetId: part.id, motion },
    });
    const hinge = { kind: 'door', axis: [0, 1, 0], pivot: part.min, angleDegrees: 90 };
    const modified = await edit(before, hinge, 'owner-hinge');
    expect(modified.statusCode, modified.body).toBe(201);
    const after = modified.json().project.revisions[0].id;
    expect(after).not.toBe(before);
    expect((await edit(before, hinge, 'owner-hinge')).json().project.revisions[0].id).toBe(after);
    expect((await edit(before, hinge, 'owner-hinge-stale')).statusCode).toBe(409);
    expect((await edit(after, hinge, 'owner-hinge-foreign', bob)).statusCode).toBe(404);
    const motionId = 'import-motion-' + part.id;
    const movedScene: Scene = (await app.inject({ url: rev(after) + '/scene', headers: owner })).json();
    expect(movedScene.motions).toMatchObject([{ id: motionId, kind: 'door',
      tracks: [{ type: 'hinge', partIds: [part.id], axis: [0, 1, 0], pivot: part.min, angleDegrees: 90 }],
    }]);
    expect(movedScene.panels).toEqual(scene.panels);
    expect((await app.inject({ url: rev(after) + '/appearance', headers: owner })).json()).toEqual(frozen);
    expect((await app.inject({ url: rev(after) + '/glb', headers: owner })).rawPayload.equals(beforeGlb.rawPayload)).toBe(true);
    expect((await app.inject({ url: rev(after) + '/source', headers: owner })).rawPayload.equals(bytes)).toBe(true);
    const preserved: Scene = (await app.inject({ url: prefix + '/review/scene', headers: unchangedHeaders })).json();
    expect(preserved.motions ?? []).toEqual([]);
    await app.inject({ method: 'DELETE', url: route + '/review/' + pinnedBefore.review.id, headers: owner });
    const published = await publish(after);
    expect(published.statusCode).toBe(201);
    const active = published.json();
    const guest = { authorization: `Bearer ${active.token}`, 'x-pero-review-id': active.review.id };
    const view = { position: [1, 2, 3], target: [0, 0, 0], up: [0, 1, 0], zoom: 1 };
    const note = (ids: string[] | undefined, key: string) => app.inject({
      method: 'POST', url: prefix + '/review/comments', headers: { ...guest, 'idempotency-key': key },
      payload: { partId: part.id, text: 'Проверить дверцу открытой', view: { ...view, openMotionIds: ids } },
    });
    expect((await note(['motion-not-in-revision'], 'outside-pose')).statusCode).toBe(422);
    expect((await note(['import-motion-b3d-path-' + '1'.repeat(214)], 'outside-long-pose')).statusCode).toBe(422);
    expect((await note([motionId, motionId], 'duplicate-pose')).statusCode).toBe(400);
    const placed = await note([motionId], 'visible-pose');
    expect(placed.statusCode).toBe(200);
    expect(placed.json().comments[0].view.openMotionIds).toEqual([motionId]);
    expect((await note(undefined, 'old-client-camera')).json().comments[1].view.openMotionIds).toBeUndefined();
    const reset = await edit(after, null, 'owner-hinge-reset');
    expect(reset.statusCode).toBe(201);
    const current: Scene = (await app.inject({ url: rev(reset.json().project.revisions[0].id) + '/scene', headers: owner })).json();
    expect(current.motions ?? []).toEqual([]);
    const comments = await app.inject({ url: rev(after) + '/comments', headers: owner });
    expect(comments.json().comments[0].view.openMotionIds).toEqual([motionId]);
    const remembered: Scene = (await app.inject({ url: prefix + '/review/scene', headers: guest })).json();
    expect(remembered.motions?.[0].id).toBe(motionId);
  });

  it('публикует выбранную 3D-редакцию без входа гостя и отзывает открытый обзор', async () => {
    const scene: Scene = JSON.parse(await readFile(fixtureScene, 'utf8'));
    const bytes = exportB3dBytesForTest(scene);
    const sent = await app.inject({ url: `${prefix}/imports`, ...upload(bytes, 'review-import', alice) });
    expect(sent.statusCode, sent.body).toBe(202);
    const project = await waitProject(sent.json().project.id);
    expect(project.status, project.error).toBe('ready');
    const revisionId = project.revisions[0].id;
    const ownerRoute = `${prefix}/projects/${project.id}/review`;
    const guestRoute = `${prefix}/review`;

    const initial = await app.inject({ url: ownerRoute, headers: { cookie: alice } });
    expect(initial.statusCode, initial.body).toBe(200);
    expect(initial.json()).toEqual({ review: null });
    const foreign = await app.inject({ method: 'POST', url: ownerRoute, headers: { cookie: bob }, payload: { revisionId } });
    expect(foreign.statusCode).toBe(404);

    const publication = await app.inject({ method: 'POST', url: ownerRoute, headers: { cookie: alice }, payload: { revisionId } });
    expect(publication.statusCode, publication.body).toBe(201);
    const { review, token } = publication.json();
    expect(review.revisionId).toBe(revisionId);
    expect(token).toMatch(/^[a-zA-Z0-9_-]{43}$/u);
    const current = await app.inject({ url: ownerRoute, headers: { cookie: alice } });
    expect(current.json()).toEqual({ review });

    const guest = { authorization: `Bearer ${token}`, 'x-pero-review-id': review.id };
    const meta = await app.inject({ url: guestRoute, headers: guest });
    expect(meta.statusCode).toBe(200);
    expect(meta.json().review).toEqual({ ...review, name: project.name });
    const unauthenticated = await app.inject({ url: guestRoute + '/glb' });
    expect(unauthenticated.statusCode).toBe(404);
    const original = await app.inject({ url: guestRoute + '/source', headers: guest });
    expect(original.statusCode).toBeGreaterThanOrEqual(400);
    const glb = await app.inject({ url: guestRoute + '/glb', headers: guest });
    expect(glb.headers['cache-control']).toContain('no-store');
    expect(glb.headers['referrer-policy']).toBe('no-referrer');
    expect(glb.rawPayload.subarray(0, 4).toString()).toBe('glTF');

    const head = await fetch(httpOrigin + guestRoute + '/events', {
      method: 'HEAD', headers: guest, signal: AbortSignal.timeout(3_000),
    });
    expect(head.status).toBeGreaterThanOrEqual(400);
    const response = await fetch(httpOrigin + guestRoute + '/events', {
      headers: guest, signal: AbortSignal.timeout(10_000),
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let content = '';
    async function readEvent(name: string) {
      while (!content.includes(`event: ${name}\n`)) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('Поток закрыт до события ' + name);
        content += decoder.decode(chunk.value, { stream: true });
      }
    }
    try {
      await readEvent('access');
      const revocation = await app.inject({ method: 'DELETE', url: ownerRoute + '/' + review.id, headers: { cookie: alice } });
      expect(revocation.statusCode).toBe(204);
      await readEvent('revoked');
      for (const asset of ['', '/scene', '/glb', '/events'])
        expect((await app.inject({ url: guestRoute + asset, headers: guest })).statusCode).toBe(404);
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  });

  it('обновляет обзор по прежнему адресу, завершает старый поток и проверяет версию действий гостя', async () => {
    const source: Scene = JSON.parse(await readFile(fixtureScene, 'utf8'));
    const bytes = exportB3dBytesForTest(source);
    const start = await app.inject({ url: prefix + '/imports', ...upload(bytes, 'republish-first', alice) });
    expect(start.statusCode).toBe(202);
    const first = await waitProject(start.json().project.id);
    expect(first.status).toBe('ready');
    const projectPath = prefix + '/projects/' + first.id;
    const ownerRoute = projectPath + '/review';
    const guestRoute = prefix + '/review';
    const firstRevision = first.revisions[0].id;
    const published = await app.inject({
      method: 'POST', url: ownerRoute, headers: { cookie: alice },
      payload: { revisionId: firstRevision, allowAppearance: true, allowComments: true },
    });
    expect(published.statusCode).toBe(201);
    const { review: previous, token } = published.json();
    const authorization = 'Bearer ' + token;
    const previousGuest = { authorization, 'x-pero-review-id': previous.id };
    const uploaded = await app.inject({
      url: projectPath + '/imports', ...upload(bytes, 'republish-next', alice, firstRevision),
    });
    expect(uploaded.statusCode).toBe(202);
    const next = await waitProject(first.id);
    expect(next.status).toBe('ready');
    const nextRevision = next.revisions[0].id;
    expect(nextRevision).not.toBe(firstRevision);
    expect((await app.inject({ url: guestRoute, headers: { authorization } })).json().review.revisionId).toBe(firstRevision);

    const events = await fetch(httpOrigin + guestRoute + '/events', {
      headers: previousGuest, signal: AbortSignal.timeout(12_000),
    });
    expect(events.status).toBe(200);
    const reader = events.body!.getReader();
    const decoder = new TextDecoder();
    let stream = '';
    try {
      while (!stream.includes('event: access')) {
        const chunk = await reader.read();
        if (chunk.done) throw Error('Поток закрыт без состояния обзора.');
        stream += decoder.decode(chunk.value, { stream: true });
      }
      expect(stream).toContain(previous.id);
      const replace = () => app.inject({
        method: 'POST', url: ownerRoute + '/' + previous.id + '/publish', headers: { cookie: alice },
        payload: { revisionId: nextRevision },
      });
      const updated = await replace();
      expect(updated.statusCode).toBe(200);
      const { review: current } = updated.json();
      expect(current).toMatchObject({ revisionId: nextRevision, allowAppearance: true, allowComments: true });
      expect(updated.json()).not.toHaveProperty('token');
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        stream += decoder.decode(chunk.value, { stream: true });
      }
      expect(stream).not.toContain('event: revoked');
      expect((await replace()).statusCode).toBe(409);
      const currentGuest = { authorization, 'x-pero-review-id': current.id };
      expect((await app.inject({ url: guestRoute, headers: { authorization } })).json().review.id).toBe(current.id);
      for (const asset of ['/scene', '/glb', '/base-appearance', '/base-appearance/images/' + '0'.repeat(64),
        '/appearance', '/comments', '/decors']) {
        expect((await app.inject({ url: guestRoute + asset, headers: previousGuest })).statusCode).toBe(412);
      }
      const scene: Scene = (await app.inject({ url: guestRoute + '/scene', headers: currentGuest })).json();
      const comment = { partId: scene.panels[0]!.id, text: 'Комментарий к новой редакции',
        view: { position: [1, 2, 3], target: [0, 0, 0], up: [0, 1, 0], zoom: 1 } };
      const save = (headers: Record<string, string>) => app.inject({
        method: 'POST', url: guestRoute + '/comments', headers: { ...headers, 'idempotency-key': 'republished-comment' }, payload: comment,
      });
      expect((await save({ authorization })).statusCode).toBe(428);
      expect((await save(previousGuest)).statusCode).toBe(412);
      expect((await save(currentGuest)).statusCode).toBe(200);
      expect((await app.inject({ method: 'DELETE', url: ownerRoute + '/' + previous.id, headers: { cookie: alice } })).statusCode).toBe(204);
      expect((await app.inject({ url: guestRoute, headers: { authorization } })).statusCode).toBe(200);
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  });

  async function publishForAccessTest(key: string) {
    const source: Scene = JSON.parse(await readFile(fixtureScene, 'utf8'));
    const bytes = exportB3dBytesForTest(source);
    const sent = await app.inject({ url: prefix + '/imports', ...upload(bytes, key, alice) });
    expect(sent.statusCode).toBe(202);
    const project = await waitProject(sent.json().project.id);
    expect(project.status).toBe('ready');
    const projectPath = prefix + '/projects/' + project.id;
    const ownerRoute = projectPath + '/review';
    const revision = project.revisions[0].id;
    const create = () => app.inject({
      method: 'POST', url: ownerRoute, headers: { cookie: alice },
      payload: { revisionId: revision, allowAppearance: true, allowComments: true },
    });
    const publication = await create();
    expect(publication.statusCode).toBe(201);
    return { bytes, project, projectPath, ownerRoute, create, ...publication.json() };
  }

  it('выдаёт точный исходник только по разрешению владельца и выбранной публикации', async () => {
    const { bytes, ownerRoute, review, token } = await publishForAccessTest('source-permission');
    const guest = { authorization: 'Bearer ' + token, 'x-pero-review-id': review.id };
    const source = prefix + '/review/source';
    expect((await app.inject({ url: source, headers: guest })).statusCode).toBe(403);
    const permissions = (cookie: string, allowOriginal: boolean) => app.inject({
      method: 'POST', url: ownerRoute + '/' + review.id + '/permissions', headers: { cookie },
      payload: { allowOriginal, allowDrawings: true },
    });
    expect((await permissions(bob, true)).statusCode).toBe(404);
    const enabled = await permissions(alice, true);
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().review).toMatchObject({ id: review.id, allowOriginal: true, allowDrawings: true });
    const download = await app.inject({ url: source, headers: guest });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload.equals(bytes)).toBe(true);
    expect(download.headers['content-disposition']).toMatch(/^attachment;.*\.b3d/u);
    expect(download.headers['cache-control']).toContain('no-store');
    expect((await app.inject({ url: source, headers: { ...guest, 'x-pero-review-id': randomUUID() } })).statusCode).toBe(412);
    expect((await permissions(alice, false)).statusCode).toBe(200);
    expect((await app.inject({ url: source, headers: guest })).statusCode).toBe(403);
  });

  it('ведёт отдельный ключ iframe через новые публикации и отзывает его независимо от гостя', async () => {
    const { bytes, project, projectPath, ownerRoute, create, review, token } = await publishForAccessTest('embed-permission');
    expect((await app.inject({
      method: 'POST', url: ownerRoute + '/' + review.id + '/permissions', headers: { cookie: alice },
      payload: { allowOriginal: true, allowDrawings: true },
    })).statusCode).toBe(200);
    const ownerEmbed = (id: string) => ownerRoute + '/' + id + '/embed';
    const mint = (id: string, cookie = alice) => app.inject({ method: 'POST', url: ownerEmbed(id), headers: { cookie } });
    expect((await mint(review.id, bob)).statusCode).toBe(404);
    const issued = await mint(review.id);
    expect(issued.statusCode).toBe(201);
    const { embed, token: embedToken } = issued.json();
    const guest = { authorization: 'Bearer ' + token };
    const iframe = { authorization: 'Bearer ' + embedToken };
    expect((await mint(review.id)).statusCode).toBe(409);
    expect((await app.inject({ url: prefix + '/review', headers: iframe })).statusCode).toBe(404);
    expect((await app.inject({ url: prefix + '/embed', headers: guest })).statusCode).toBe(404);
    expect((await app.inject({ url: prefix + '/embed/source', headers: iframe })).statusCode).toBeGreaterThanOrEqual(400);
    const first = await app.inject({ url: prefix + '/embed', headers: iframe });
    expect(first.statusCode).toBe(200);
    expect(first.json().review).toMatchObject({
      id: review.id, allowAppearance: false, allowComments: false, allowOriginal: false, allowDrawings: false,
    });
    const glb = await app.inject({
      url: prefix + '/embed/glb', headers: { ...iframe, 'x-pero-review-id': review.id },
    });
    expect(glb.statusCode).toBe(200);
    expect(glb.rawPayload.subarray(0,4).toString('ascii')).toBe('glTF');

    const pending = await app.inject({
      url: projectPath + '/imports', ...upload(bytes, 'embed-permission-next', alice, review.revisionId),
    });
    expect(pending.statusCode).toBe(202);
    const next = await waitProject(project.id);
    expect(next.status).toBe('ready');
    const changed = await app.inject({
      method: 'POST', url: ownerRoute + '/' + review.id + '/publish', headers: { cookie: alice },
      payload: { revisionId: next.revisions[0].id },
    });
    expect(changed.statusCode).toBe(200);
    const { review: current } = changed.json();
    expect(current).toMatchObject({ allowOriginal: true, allowDrawings: true });
    expect((await app.inject({ url: prefix + '/embed', headers: iframe })).json().review.id).toBe(current.id);
    expect((await app.inject({
      url: prefix + '/embed/glb', headers: { ...iframe, 'x-pero-review-id': review.id },
    })).statusCode).toBe(412);
    async function openStream(kind: 'review' | 'embed', headers: Record<string, string>) {
      const response = await fetch(httpOrigin + prefix + '/' + kind + '/events', {
        headers: { ...headers, 'x-pero-review-id': current.id }, signal: AbortSignal.timeout(10_000),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      return {
        async next() {
          while (!buffer.includes('\n\n')) {
            const chunk = await reader.read();
            if (chunk.done) throw Error('Поток закрыт до сообщения.');
            buffer += decoder.decode(chunk.value, { stream: true });
          }
          const end = buffer.indexOf('\n\n');
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          return frame;
        },
        close: () => reader.cancel().catch(() => undefined),
      };
    }
    const embedStream = await openStream('embed', iframe);
    try {
      expect(await embedStream.next()).toContain('"allowOriginal":false');
      const guestStream = await openStream('review', guest);
      try {
        expect(await guestStream.next()).toContain('"allowOriginal":true');
        expect((await app.inject({
          method: 'DELETE', url: ownerEmbed(current.id) + '/' + embed.id, headers: { cookie: alice },
        })).statusCode).toBe(204);
        for (;;) {
          if ((await embedStream.next()).startsWith('event: revoked')) break;
        }
        expect(await guestStream.next()).toContain('event: access');
        expect(await guestStream.next()).toContain('event: access');
      } finally {
        await guestStream.close();
      }
    } finally {
      await embedStream.close();
    }
    expect((await app.inject({ url: prefix + '/embed', headers: iframe })).statusCode).toBe(404);
    expect((await app.inject({ url: prefix + '/review', headers: guest })).statusCode).toBe(200);
    const reissued = await mint(current.id);
    expect(reissued.statusCode).toBe(201);
    const lastIframe = { authorization: 'Bearer ' + reissued.json().token };
    expect((await app.inject({ url: prefix + '/embed', headers: lastIframe })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: ownerRoute + '/' + current.id,
      headers: { cookie: alice } })).statusCode).toBe(204);
    expect((await create()).statusCode).toBe(201);
    expect((await app.inject({ url: prefix + '/embed', headers: lastIframe })).statusCode).toBe(404);
  });

  it('сохраняет общий декор выбранной панели только в обзоре с разрешением владельца', async () => {
    const source: Scene = JSON.parse(await readFile(fixtureScene, 'utf8'));
    source.materials.push({ id: 'front-glass-proof', name: 'Панель для проверки', kind: 'front', color: '#b3cfa9', thickness: 4, unit: 'м²' });
    source.panels.find(panel => panel.id === 'back')!.materialId = 'front-glass-proof';
    const bytes = exportB3dBytesForTest(source);
    const sent = await app.inject({ url: `${prefix}/imports`, ...upload(bytes, 'appearance-import', alice) });
    expect(sent.statusCode, sent.body).toBe(202);
    const project = await waitProject(sent.json().project.id);
    expect(project.status, project.error).toBe('ready');
    const revisionId = project.revisions[0].id;
    const ownerRoute = `${prefix}/projects/${project.id}/review`;
    const guestRoute = `${prefix}/review`;
    const create = (allowAppearance: boolean) => app.inject({
      method: 'POST', url: ownerRoute, headers: { cookie: alice }, payload: { revisionId, allowAppearance },
    });

    const deniedLink = (await create(false)).json();
    const deniedGuest = { authorization: `Bearer ${deniedLink.token}` };
    const disabled = await app.inject({ url: guestRoute, headers: deniedGuest });
    expect(disabled.json().review.allowAppearance).toBe(false);
    expect((await app.inject({ url: guestRoute + '/decors', headers: deniedGuest })).statusCode).toBe(403);
    expect((await app.inject({ url: guestRoute + '/appearance', headers: deniedGuest })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'DELETE', url: ownerRoute + '/' + deniedLink.review.id, headers: { cookie: alice },
    })).statusCode).toBe(204);

    const publication = await create(true);
    expect(publication.statusCode, publication.body).toBe(201);
    const { review, token } = publication.json();
    expect(review.allowAppearance).toBe(true);
    const guest = { authorization: `Bearer ${token}`, 'x-pero-review-id': review.id };
    const glb = await app.inject({ url: guestRoute + '/glb', headers: guest });
    const model = await app.inject({ url: guestRoute + '/scene', headers: guest });
    const partId = model.json().panels[0].id;
    const page = await app.inject({ url: guestRoute + '/decors?category=wood&limit=1', headers: guest });
    expect(page.statusCode).toBe(200);
    const item = page.json().items[0];
    const thumb = await app.inject({ url: item.thumbUrl, headers: guest });
    expect(thumb.headers['content-type']).toContain('image/jpeg');
    expect(thumb.headers['cache-control']).toContain('no-store');
    expect((await app.inject({ url: item.textureUrl })).statusCode).toBe(404);
    const texture = await app.inject({ url: item.textureUrl, headers: guest });
    const params = decorTextureParams(defaultDecorCatalog().find(item.id)!);
    expect(texture.headers['x-pero-repeat-x-mm']).toBe(String(params.scaleMm));
    expect(texture.headers['x-pero-repeat-y-mm']).toBe(String(params.scaleMmY));
    expect(texture.headers['x-pero-rotation-deg']).toBe(String(params.rotationDeg));

    const set = (id: string, decorId: string | null) => app.inject({
      method: 'POST', url: guestRoute + '/appearance', headers: guest, payload: { partId: id, decorId },
    });
    expect((await set('unknown-part', item.id)).statusCode).toBe(422);
    const glassPart = (model.json() as Scene).panels.find(entry => entry.name === 'Стенка задняя');
    expect(glassPart).toBeDefined();
    expect((await set(glassPart!.id, item.id)).statusCode).toBe(422);
    expect((await set(partId, 'made-up-decor')).statusCode).toBe(422);
    const result = await set(partId, item.id);
    const current = { version: 1, overrides: [{ partId, decorId: item.id }] };
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual(current);
    expect((await app.inject({ url: guestRoute + '/appearance', headers: guest })).json()).toEqual(current);
    expect((await app.inject({ url: guestRoute + '/glb', headers: guest })).rawPayload.equals(glb.rawPayload)).toBe(true);
    expect((await set(partId, null)).json()).toEqual({ version: 2, overrides: [] });
  });

  it('привязывает комментарий гостя к детали и сохраняет его для владельца после отзыва', async () => {
    const source: Scene = JSON.parse(await readFile(fixtureScene, 'utf8'));
    const bytes = exportB3dBytesForTest(source);
    const sent = await app.inject({ url: `${prefix}/imports`, ...upload(bytes, 'comment-import', alice) });
    expect(sent.statusCode, sent.body).toBe(202);
    const project = await waitProject(sent.json().project.id);
    expect(project.status, project.error).toBe('ready');
    const revisionId = project.revisions[0].id;
    const ownerRoute = `${prefix}/projects/${project.id}/review`;
    const ownerComments = `${prefix}/projects/${project.id}/revisions/${revisionId}/comments`;
    const guestRoute = `${prefix}/review`;
    const create = (allowComments: boolean) => app.inject({
      method: 'POST', url: ownerRoute, headers: { cookie: alice }, payload: { revisionId, allowComments },
    });

    const deniedLink = (await create(false)).json();
    const denied = { authorization: `Bearer ${deniedLink.token}` };
    expect((await app.inject({ url: guestRoute, headers: denied })).json().review.allowComments).toBe(false);
    expect((await app.inject({ url: guestRoute + '/comments', headers: denied })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'DELETE', url: ownerRoute + '/' + deniedLink.review.id, headers: { cookie: alice },
    })).statusCode).toBe(204);

    const publication = await create(true);
    expect(publication.statusCode, publication.body).toBe(201);
    const { review, token } = publication.json();
    expect(review.allowComments).toBe(true);
    const guest = { authorization: `Bearer ${token}`, 'x-pero-review-id': review.id };
    const sceneReply = await app.inject({ url: guestRoute + '/scene', headers: guest });
    const part = (sceneReply.json() as Scene).panels[0];
    const view = { position: [1, 2, 3], target: [0, 0.3, 0], up: [0, 1, 0], zoom: 1.75 };
    const initial = { partId: part.id, text: 'Уточнить исполнение этой панели', view };
    const add = (input: unknown, key = 'control-comment-on-part') => app.inject({
      method: 'POST', url: guestRoute + '/comments', headers: { ...guest, 'idempotency-key': key }, payload: input,
    });
    expect((await add({ ...initial, view: { ...view, zoom: 0 } })).statusCode).toBe(400);
    expect((await add({ ...initial, partId: 'unknown-panel' })).statusCode).toBe(422);
    const first = await add(initial);
    expect(first.statusCode, first.body).toBe(200);
    const state = first.json();
    expect(state.version).toBe(1);
    expect(state.comments).toMatchObject([{ ...initial, partName: part.name }]);
    expect((await add(initial)).json()).toEqual(state);
    expect((await add({ ...initial, text: 'Другой текст с тем же ключом' })).statusCode).toBe(409);
    expect((await app.inject({ url: guestRoute + '/comments', headers: guest })).json()).toEqual(state);
    expect((await app.inject({ url: ownerComments, headers: { cookie: bob } })).statusCode).toBe(404);

    expect((await app.inject({
      method: 'DELETE', url: ownerRoute + '/' + review.id, headers: { cookie: alice },
    })).statusCode).toBe(204);
    expect((await app.inject({ url: guestRoute + '/comments', headers: guest })).statusCode).toBe(404);
    expect((await app.inject({ url: ownerComments, headers: { cookie: alice } })).json()).toEqual({ comments: state.comments });
  });

  it('принимает файл SKP и сообщает причину несовместимого или повреждённого файла', async () => {
    const sent = await app.inject({
      url: `${prefix}/imports`, ...upload(Buffer.from('invalid SketchUp fixture'), 'broken-skp', alice, undefined, 'broken.SKP'),
    });
    expect(sent.statusCode, sent.body).toBe(202);
    const failed = await waitProject(sent.json().project.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatch(/SKP|SketchUp/u);
    expect(failed.revisions).toEqual([]);
  });

  it.skipIf(!process.env.BAZIS_SKP_TEST_FILE)('создаёт GLB нативного SKP и предлагает скачать исходник владельцу', async () => {
    const bytes = await readFile(process.env.BAZIS_SKP_TEST_FILE!);
    const response = await app.inject({
      url: `${prefix}/imports`, ...upload(bytes, 'real-skp', alice, undefined, 'native-assembly.skp'),
    });
    expect(response.statusCode).toBe(202);
    const project = await waitProject(response.json().project.id);
    expect(project.status, project.error).toBe('ready');
    const [revision] = project.revisions;
    expect(revision.sourceFormat).toBe('skp');
    const address = `${prefix}/projects/${project.id}/revisions/${revision.id}`;
    const model = await app.inject({ url: address + '/scene', headers: { cookie: alice } });
    expect(model.json().panels).toHaveLength(0);
    expect(model.json().previewParts.length).toBeGreaterThan(0);
    const glb = await app.inject({ url: address + '/glb', headers: { cookie: alice } });
    expect(glb.rawPayload.subarray(0, 4).toString()).toBe('glTF');
    const download = await app.inject({ url: address + '/source', headers: { cookie: alice } });
    expect(download.rawPayload.equals(bytes)).toBe(true);
    expect(download.headers['content-disposition']).toContain('.skp');

    const meshPart = (model.json().previewParts as { id: string; appearanceEditable: boolean }[])
      .find(part => part.appearanceEditable);
    expect(meshPart).toBeDefined();
    const publish = await app.inject({
      method: 'POST', url: `${prefix}/projects/${project.id}/review`,
      headers: { cookie: alice }, payload: { revisionId: revision.id, allowAppearance: true, allowComments: true },
    });
    expect(publish.statusCode).toBe(201);
    const viewer = { authorization: `Bearer ${publish.json().token}`, 'x-pero-review-id': publish.json().review.id };
    const decor = defaultDecorCatalog().page({ limit: 1 }).items[0];
    const appearance = await app.inject({
      method: 'POST', url: `${prefix}/review/appearance`, headers: viewer,
      payload: { partId: meshPart!.id, decorId: decor.id },
    });
    expect(appearance.statusCode, appearance.body).toBe(200);
    const comment = await app.inject({
      method: 'POST', url: `${prefix}/review/comments`, headers: { ...viewer, 'idempotency-key': 'native-skp-note' },
      payload: { partId: meshPart!.id, text: 'Комментарий к компоненту SketchUp',
        view: { position: [1, 2, 3], target: [0, 0, 0], up: [0, 1, 0], zoom: 1 } },
    });
    expect(comment.statusCode, comment.body).toBe(200);
    expect(comment.json().comments[0].partId).toBe(meshPart!.id);
  });

  it('хранит пустую сцену, открытый контур и закрытое помещение с косой стеной', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 4000, depthMm: 2400, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const empty = { ...room, wallGraph: { vertices: [], walls: [] } };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-arbitrary-walls' },
      payload: { name: 'Пустая сцена для рисования', room: empty },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { project } = created.json();
    const path = `${route}/${project.id}`;
    const revisionPath = (revisionId: string) => `${path}/revisions/${revisionId}`;
    const scene = async (revisionId: string): Promise<Scene> =>
      (await app.inject({ url: revisionPath(revisionId) + '/scene', headers })).json();
    const parts = (model: Scene) => [...model.panels, ...(model.solids ?? [])];
    expect(parts(await scene(project.revision.id))).toHaveLength(0);
    const vertices = [
      { id: 'a', xMm: 0, zMm: 2400 }, { id: 'b', xMm: 4000, zMm: 2400 },
      { id: 'c', xMm: 2200, zMm: 0 }, { id: 'd', xMm: 0, zMm: 0 },
    ];
    const wall = (id: string, startVertexId: string, endVertexId: string) => ({ id, startVertexId, endVertexId });
    const open = [wall('wall-1', 'a', 'b'), wall('wall-2', 'b', 'c'), wall('wall-3', 'c', 'd')];
    const save = (baseRevisionId: string, walls: typeof open, key: string) => app.inject({
      method: 'POST', url: path + '/revisions', headers: { ...headers, 'idempotency-key': key },
      payload: { baseRevisionId, room: { ...room, wallGraph: { vertices, walls } }, blocks: [] },
    });
    const first = await save(project.revision.id, open, 'planner-open-chain');
    expect(first.statusCode, first.body).toBe(201);
    const initial = first.json().project.revision;
    expect(initial.snapshot.room.wallGraph).toEqual({ vertices, walls: open });
    const walls = parts(await scene(initial.id));
    expect(walls.filter(part => part.role === 'room-wall')).toHaveLength(3);
    expect(walls.some(part => part.role === 'room-floor')).toBe(false);
    const final = [ ...open, wall('wall-4', 'd', 'a') ];
    const closed = await save(initial.id, final, 'planner-closed-chain');
    expect(closed.statusCode, closed.body).toBe(201);
    const current = closed.json().project.revision;
    expect(current.snapshot.room.wallGraph).toEqual({ vertices, walls: final });
    const model = parts(await scene(current.id));
    expect(model.filter(part => part.role === 'room-wall')).toHaveLength(4);
    expect(model.filter(part => part.role === 'room-floor')).toHaveLength(1);
    expect((await app.inject({ url: revisionPath(current.id) + '/glb', headers })).rawPayload.subarray(0, 4).toString())
      .toBe('glTF');
    expect(parts(await scene(initial.id)).some(part => part.role === 'room-floor')).toBe(false);
    const crossed = await save(current.id, [
      wall('wall-1', 'a', 'c'), wall('wall-2', 'c', 'b'), wall('wall-3', 'b', 'd'), wall('wall-4', 'd', 'a'),
    ], 'planner-crossed-chain');
    expect(crossed.statusCode).toBe(422);
    await expect(pool.query(`
      INSERT INTO cad_revisions (project_id, kind, number, planner_snapshot, scene, glb)
      SELECT project_id, kind, number + 1, planner_snapshot #- '{room,wallGraph}', scene, glb
      FROM cad_revisions WHERE id=$1
    `, [current.id])).rejects.toMatchObject({ code: '23514' });
    const obsoleteSave = await app.inject({
      method: 'POST', url: path + '/revisions', headers: { ...headers, 'idempotency-key': 'planner-obsolete-contour-save' },
      payload: { baseRevisionId: current.id, room, blocks: [] },
    });
    expect(obsoleteSave.statusCode).toBe(422);
  });

  it('принимает максимально длинные идентификаторы графа в HTTP-запросе', async () => {
    const label = (prefix: string, index: number) => prefix + index.toString().padStart(127, '0');
    const vertices = Array.from({ length: 128 }, (_, index) => ({ id: label('v', index), xMm: index * 100, zMm: 0 }));
    const walls = vertices.slice(1).map((vertex, index) => ({
      id: label('w', index), startVertexId: vertices[index].id, endVertexId: vertex.id,
    }));
    const payload = { name: 'Максимальный контур', room: {
      widthMm: 12700, depthMm: 100, heightMm: 2600, wallThicknessMm: 100, openings: [], wallGraph: { vertices, walls },
    } };
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeGreaterThan(65_536);
    const result = await app.inject({
      method: 'POST', url: `${prefix}/planner/projects`, payload,
      headers: { cookie: alice, 'idempotency-key': 'planner-graph-max-input' },
    });
    expect(result.statusCode, result.body).toBe(201);
    expect(result.json().project.revision.snapshot.room.wallGraph.walls).toHaveLength(127);
  });

  it('хранит исходный чертёж и выбранную страницу только в проекте владельца', async () => {
    const root = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const created = await app.inject({ method: 'POST', url: root, headers: { ...headers, 'idempotency-key': 'planner-source-owner' },
      payload: { name: 'Проект с исходным чертежом', room } });
    expect(created.statusCode).toBe(201);
    const { project } = created.json();
    const path = `${root}/${project.id}/sources`;
    const bytes = await sharp({ create: { channels: 3, width: 120, height: 75, background: '#dededb' } }).png().toBuffer();
    const boundary = 'pero-room-plan-source';
    const form = {
      method: 'POST' as const, url: path,
      headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nroom-plan\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="room.png"\r\nContent-Type: image/png\r\n\r\n`),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    };
    const oversized = Buffer.concat([Buffer.alloc(13 * 1024 * 1024, 0x78), Buffer.from('\r\n'), form.payload]);
    expect((await app.inject({ ...form, headers: { ...form.headers, 'content-length': String(oversized.length) },
      payload: oversized })).statusCode).toBe(413);
    const upload = await app.inject(form);
    expect(upload.statusCode, upload.body).toBe(201);
    const { source, rendition } = upload.json();
    expect(source).toMatchObject({ kind: 'room-plan', name: 'room.png', pageCount: 1, mimeType: 'image/png', sha256: digest(bytes) });
    expect(rendition).toMatchObject({ sourceId: source.id, page: 1, widthPx: 120, heightPx: 75 });
    expect((await app.inject(form)).json()).toEqual({ source, rendition });
    expect((await app.inject({ url: path, headers })).json().sources).toEqual([source]);
    const download = await app.inject({ url: source.originalUrl, headers });
    expect(download.headers['content-disposition']).toContain('room.png');
    expect(download.rawPayload.equals(bytes)).toBe(true);
    expect((await app.inject({ url: source.originalUrl, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ url: rendition.previewUrl, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ url: rendition.previewUrl, headers })).headers['content-type']).toBe('image/png');
    expect((await app.inject({ method: 'POST', url: `${path}/${source.id}/renditions`, headers, payload: { page: 2 } })).statusCode).toBe(422);
    expect((await app.inject({ url: `${root}/${project.id}`, headers })).json().project.revision).toEqual(project.revision);
    const selected: { id: string; sourceId: string; page: number; kind: string; sha256: string }[] = [
      { id: rendition.id, sourceId: source.id, page: 1, kind: source.kind, sha256: source.sha256 },
    ];
    for (const purpose of ['furniture-diagram', 'reference']) {
      const variant = { ...form, payload: Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\n${purpose}\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="room.png"\r\nContent-Type: image/png\r\n\r\n`),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]) };
      const imported = await app.inject(variant);
      expect(imported.statusCode, imported.body).toBe(201);
      const added = imported.json();
      expect(added.source).toMatchObject({ kind: purpose, sha256: source.sha256 });
      expect(added.source.id).not.toBe(source.id);
      expect(added.rendition.sourceId).toBe(added.source.id);
      selected.push({ id: added.rendition.id, sourceId: added.source.id, page: 1, kind: purpose, sha256: added.source.sha256 });
    }
    const stored = await app.inject({ url: path, headers });
    expect(new Set(stored.json().sources.map((item: { kind: string }) => item.kind))).toEqual(new Set(['room-plan', 'furniture-diagram', 'reference']));
    const roomInput = { kind: 'rectangle', box: [100, 100, 900, 900], openings: [],
      width: { mm: 4200, quote: 'Длина задней стены 4200 мм' }, depth: { mm: 3000, quote: 'глубина комнаты 3000 мм' } };
    const furnitureInput = { kind: 'layout', rows: [{ wall: 'back', offset: { mm: 1500, quote: 'отступ слева 1500 мм' }, elevation: 0,
      height: { mm: 900, quote: 'высота модулей 900 мм' }, depth: { mm: 620, quote: 'глубина модулей 620 мм' },
      items: [{ name: 'Тумба с ящиками', family: 'drawers', width: { mm: 600, quote: 'ширина тумбы с ящиками 600 мм' } }] }],
    style: { category: 'wood', tone: 'light', material: 'Дуб', color: '#bc9a71' } };
    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(roomInput) });
    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(furnitureInput) });
    const projectPath = `${root}/${project.id}`;
    const proposal = await app.inject({ method: 'POST', url: projectPath + '/command-proposal', headers, payload: {
      baseRevisionId: project.revision.id, renditions: selected.map(item => item.id),
      instruction: 'Длина задней стены 4200 мм и глубина комнаты 3000 мм. Мебель вдоль задней стены, отступ слева 1500 мм. ' +
        'Ширина тумбы с ящиками 600 мм. Высота модулей 900 мм и глубина модулей 620 мм. Подбери фасады по референсу.',
    } });
    expect(proposal.statusCode, proposal.body).toBe(200);
    expect(proposal.json().kind, proposal.body).toBe('proposal');
    const previewPath = `${projectPath}/proposals/${proposal.json().id}`;
    expect(callPlannerModel.mock.calls.map(([call]) => call.outputValidator?.operation)).toEqual(['planner_room_plan', 'planner_furniture_plan']);
    expect((await app.inject({ url: projectPath, headers })).json().project.revision).toEqual(project.revision);
    const applied = await app.inject({ method: 'POST', url: previewPath + '/apply',
      headers: { ...headers, 'idempotency-key': 'planner-source-all-roles' }, payload: {} });
    expect(applied.statusCode, applied.body).toBe(201);
    const revision = applied.json().project.revision;
    expect(revision.snapshot.room).toMatchObject({ widthMm: 4200, depthMm: 3000 });
    expect(revision.snapshot.blocks[0]).toMatchObject({ templateId: 'base-drawers', wall: 'back', offsetMm: 1500,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 } });
    expect(revision.snapshot.appearance).toHaveLength(3);
    expect(revision.snapshot.sourceInputs).toEqual(selected.map(item => ({ sourceId: item.sourceId, renditionId: item.id,
      page: item.page, kind: item.kind, sourceSha256: item.sha256 })));
  });

  it('готовит точный 3D-предпросмотр команды ИИ и применяет его одной редакцией', async () => {
    const root = `${prefix}/planner/projects`;
    const owner = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const cabinet = { id: 'cabinet-one', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'back', offsetMm: 700, elevationMm: 0 };
    const initialRequest = await app.inject({ method: 'POST', url: root, headers: { ...owner, 'idempotency-key': 'planner-command-preview' },
      payload: { name: 'Проект для новой команды', room, blocks: [cabinet] } });
    expect(initialRequest.statusCode, initialRequest.body).toBe(201);
    const { project } = initialRequest.json();
    const baseId = project.revision.id;
    const address = `${root}/${project.id}`;
    callPlannerModel.mockImplementationOnce(async () => ({ role: 'assistant', content: JSON.stringify({
      kind: 'commands', commands: [{ op: 'room', heightMm: 2750 }],
    }) }));
    const proposed = await app.inject({ method: 'POST', url: address + '/command-proposal', headers: owner,
      payload: { baseRevisionId: baseId, instruction: 'Повысь потолок до 2750 мм.' } });
    expect(proposed.statusCode, proposed.body).toBe(200);
    const proposal = proposed.json();
    expect(proposal).toMatchObject({ kind: 'proposal', baseRevisionId: baseId });
    expect(proposal.summary.length).toBeGreaterThan(0);
    const previewRoute = `${address}/proposals/${proposal.id}`;
    const preview = await app.inject({ url: previewRoute + '/glb', headers: owner });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.rawPayload.subarray(0, 4).toString()).toBe('glTF');
    expect((await app.inject({ url: previewRoute + '/scene', headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ url: address, headers: owner })).json().project.revision).toEqual(project.revision);
    const mutation = { method: 'POST' as const, url: previewRoute + '/apply',
      headers: { ...owner, 'idempotency-key': 'planner-command-apply' }, payload: {} };
    const applied = await app.inject(mutation);
    expect(applied.statusCode, applied.body).toBe(201);
    const result = applied.json().project.revision;
    expect(result.id).not.toBe(baseId);
    expect(result.snapshot.room.heightMm).toBe(2750);
    expect(result.snapshot.blocks).toEqual([cabinet]);
    expect((await app.inject(mutation)).json().project.revision.id).toBe(result.id);
    const asset = await app.inject({ url: `${address}/revisions/${result.id}/glb`, headers: owner });
    expect(asset.rawPayload.equals(preview.rawPayload)).toBe(true);
    expect((await app.inject({ ...mutation, headers: { ...owner, 'idempotency-key': 'planner-command-stale-apply' } })).statusCode).toBe(409);
  });

  it('ограничивает время HTTP-предложения при зависшем вызове и освобождает владельца', async () => {
    const root = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const created = await app.inject({ method: 'POST', url: root, headers: { ...headers, 'idempotency-key': 'planner-command-deadline' },
      payload: { name: 'Проект для проверки срока ИИ', room } });
    expect(created.statusCode, created.body).toBe(201);
    const { project } = created.json();
    const address = `${root}/${project.id}`;
    const request = { method: 'POST' as const, url: address + '/command-proposal', headers,
      payload: { baseRevisionId: project.revision.id, instruction: 'Повысь потолок.' } };
    const answer = (heightMm: number) => ({ role: 'assistant' as const, content: JSON.stringify({
      kind: 'commands', commands: [{ op: 'room', heightMm }],
    }) });
    const entered = Promise.withResolvers<AbortSignal | undefined>();
    const stalled = Promise.withResolvers<Awaited<ReturnType<typeof callModel>>>();
    const retried = Promise.withResolvers<void>();
    const retryAnswer = Promise.withResolvers<Awaited<ReturnType<typeof callModel>>>();
    const remember = vi.spyOn(CadPlannerProposals.prototype, 'remember');
    callPlannerModel.mockImplementationOnce(call => { entered.resolve(call.signal); return stalled.promise; });
    callPlannerModel.mockImplementationOnce(() => { retried.resolve(); return retryAnswer.promise; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answered = false;
    const pending = app.inject(request).then(response => { answered = true; return response; });
    let retry: typeof pending | undefined;
    try {
      const signal = await Promise.race([entered.promise, pause(5_000, undefined, { ref: false })]);
      expect(signal).toBeDefined();
      expect((await app.inject(request)).statusCode).toBe(429);
      await vi.advanceTimersByTimeAsync(279_999);
      expect(answered).toBe(false);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const expired = await Promise.race([pending, pause(1_000, undefined, { ref: false })]);
      expect(expired?.statusCode).toBe(504);
      expect(expired?.json()).toEqual({ error: 'ИИ не ответил вовремя. Повторите запрос.' });
      expect(signal?.aborted).toBe(true);

      retry = app.inject(request);
      const started = await Promise.race([retried.promise.then(() => true), pause(5_000, false, { ref: false })]);
      expect(started).toBe(true);
      stalled.resolve(answer(2750));
      await pause(0);
      expect(remember).not.toHaveBeenCalled();
      expect((await app.inject(request)).statusCode).toBe(429);

      retryAnswer.resolve(answer(2800));
      const accepted = await retry;
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(accepted.json()).toMatchObject({ kind: 'proposal', baseRevisionId: project.revision.id });
      expect(remember).toHaveBeenCalledTimes(1);
      expect((await app.inject({ url: address, headers })).json().project.revision).toEqual(project.revision);
    } finally {
      stalled.resolve(answer(2750));
      retryAnswer.resolve(answer(2800));
      await Promise.allSettled([pending, retry]);
      vi.useRealTimers();
      remember.mockRestore();
    }
  });

  it('поставляет расширенный параметрический каталог и редактируемый шкаф на косой стене', async () => {
    const catalogue = `${prefix}/planner/catalog`;
    const headers = { cookie: alice };
    const response = await app.inject({ url: catalogue, headers });
    expect(response.statusCode).toBe(200);
    const templates = response.json().templates as { id: string; version: number; group: string;
      defaults: { widthMm: number; heightMm: number; depthMm: number }; max: { widthMm: number } }[];
    expect(templates.length).toBeGreaterThanOrEqual(36);
    expect(new Set(templates.map(item => `${item.id}@${item.version}`)).size).toBe(templates.length);
    expect(new Set(templates.map(item => item.group))).toEqual(new Set([
      'lower', 'upper', 'tall', 'filler', 'wardrobes', 'dressers', 'shelves', 'hallway',
    ]));
    const mirror = templates.find(item => item.id === 'wardrobe-mirror')!;
    const widths = { first: mirror.defaults.widthMm, edited: Math.min(mirror.defaults.widthMm + 100, mirror.max.widthMm) };
    expect(widths.edited).toBeGreaterThan(widths.first);
    const demo = await app.inject({ url: `${catalogue}/${mirror.id}/${mirror.version}/scene?widthMm=${widths.edited}`, headers });
    expect(demo.statusCode, demo.body).toBe(200);
    const demoScene: Scene = demo.json();
    expect(demoScene.bounds.max[0] - demoScene.bounds.min[0]).toBeCloseTo(widths.edited);
    expect(demoScene.motions?.length).toBeGreaterThan(0);
    expect(demoScene.materials.some(material => (material.baseMaterialId ?? material.id) === 'front-mirror-silver-4')).toBe(true);
    verifyGlbParts((await app.inject({ url: `${catalogue}/${mirror.id}/${mirror.version}/glb?widthMm=${widths.edited}`, headers })).rawPayload,
      demoScene);

    const vertices = [[0, 3200], [5200, 3200], [2800, 0], [0, 0]].map(([xMm, zMm], index) => ({ id: 'v-' + index, xMm, zMm }));
    const walls = ['north', 'diagonal', 'south', 'west'].map((id, index) => ({ id, startVertexId: vertices[index].id,
      endVertexId: vertices[(index + 1) % vertices.length].id }));
    const room = { widthMm: 5200, depthMm: 3200, heightMm: 2800, wallThicknessMm: 100, openings: [], wallGraph: { vertices, walls } };
    const wardrobe = { id: 'wardrobe', templateId: mirror.id, templateVersion: mirror.version, dimensions: mirror.defaults,
      wall: 'diagonal', offsetMm: 1050, elevationMm: 0 };
    const kitchen = { id: 'kitchen', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'north', offsetMm: 300, elevationMm: 0 };
    const route = `${prefix}/planner/projects`;
    const created = await app.inject({ method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-catalogue-native-37' },
      payload: { name: 'Шкаф и кухня на косых стенах', room, blocks: [wardrobe, kitchen] } });
    expect(created.statusCode, created.body).toBe(201);
    const { project } = created.json();
    const old = project.revision;
    const url = `${route}/${project.id}`;
    const edited = { ...wardrobe, dimensions: { ...wardrobe.dimensions, widthMm: widths.edited } };
    const saved = await app.inject({ method: 'POST', url: url + '/revisions', headers: { ...headers, 'idempotency-key': 'planner-catalogue-native-resize' },
      payload: { baseRevisionId: old.id, room, blocks: [edited, kitchen] } });
    expect(saved.statusCode, saved.body).toBe(201);
    const revision = saved.json().project.revision;
    expect(revision.snapshot.blocks).toEqual([edited, kitchen]);
    const asset = `${url}/revisions/${revision.id}`;
    const scene: Scene = (await app.inject({ url: asset + '/scene', headers })).json();
    const original: Scene = (await app.inject({ url: `${url}/revisions/${old.id}/scene`, headers })).json();
    expect(scene.panels.filter(part => part.moduleId === kitchen.id)).toEqual(original.panels.filter(part => part.moduleId === kitchen.id));
    const parts = scene.panels.filter(part => part.moduleId === wardrobe.id);
    expect(parts.length).toBeGreaterThan(4);
    expect(scene.groups?.some(group => group.moduleId === wardrobe.id)).toBe(true);
    expect(parts.some(part => part.frame?.thickness === 16 && Math.abs(part.frame.rotation[1]) > .05)).toBe(true);
    verifyGlbParts((await app.inject({ url: asset + '/glb', headers })).rawPayload, scene);
    const native = await app.inject({ url: asset + '/b3d', headers });
    expect(native.statusCode, native.statusCode === 200 ? undefined : native.body).toBe(200);
    const extracted = readNativeArtifact(native.rawPayload);
    expect(parts.every(part => extracted.get(part.id)?.kind === 'panel')).toBe(true);
    expect([...extracted.keys()].every(id => !id.startsWith('room-context'))).toBe(true);
  });

  it('публикует лицензированный каталог и сохраняет модель интерьера в неизменяемом обзоре', async () => {
    const catalogue = `${prefix}/planner/interior-catalog`;
    const headers = { cookie: alice };
    expect((await app.inject({ url: catalogue })).statusCode).toBe(401);
    const listing = await app.inject({ url: catalogue, headers });
    expect(listing.statusCode, listing.body).toBe(200);
    const items = listing.json().items as {
      id: string; version: string; name: string; category: string; kind: string; sha256: string;
      dimensions: { widthMm: number; heightMm: number; depthMm: number };
      credit: { author: string; sourceUrl: string; license: string };
    }[];
    expect(items.length).toBeGreaterThan(500);
    expect(new Set(items.map(item => item.id)).size).toBe(items.length);
    expect(new Set(items.map(item => item.category)).size).toBeGreaterThanOrEqual(7);
    const model = items.find(item => item.kind === 'object' && item.dimensions.widthMm <= 1000 &&
      item.dimensions.depthMm <= 700 && item.dimensions.heightMm <= 1100)!;
    expect(model.credit.author).toBeTruthy();
    expect(model.credit.sourceUrl).toMatch(/^https:\/\//u);
    expect(model.sha256).toMatch(/^[a-f0-9]{64}$/u);
    const preview = await app.inject({ url: `${catalogue}/${model.version}/${model.id}/glb`, headers });
    expect(preview.statusCode).toBe(200);
    expect(preview.rawPayload.subarray(0, 4).toString()).toBe('glTF');
    const thumbnail = await app.inject({ url: `${catalogue}/${model.version}/${model.id}/thumb`, headers });
    expect(thumbnail.headers['content-type']).toBe('image/webp');
    expect(thumbnail.rawPayload.subarray(8, 12).toString()).toBe('WEBP');

    const route = `${prefix}/planner/projects`;
    const room = { widthMm: 4000, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const asset = { ...model, dimensions: { ...model.dimensions, widthMm: 1 } };
    const item = { id: 'catalogue-chair', asset, anchor: { kind: 'floor', xMm: 1800, zMm: 1200, elevationMm: 0, yawDegrees: 30 } };
    const created = await app.inject({ method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-catalogue-floor' },
      payload: { name: 'Интерьер с открытой моделью', room, catalogItems: [item] } });
    expect(created.statusCode, created.body).toBe(201);
    const { project } = created.json();
    const revision = project.revision;
    expect(revision.snapshot.catalogItems[0].asset.dimensions).toEqual(model.dimensions);
    const ownerScene = await app.inject({ url: `${route}/${project.id}/revisions/${revision.id}/scene`, headers });
    expect(ownerScene.json().previewParts[0]).toMatchObject({ name: model.name, id: 'room-context/catalog/catalogue-chair/part',
      appearanceEditable: false });
    const ownerModel = await app.inject({ url: `${route}/${project.id}/revisions/${revision.id}/glb`, headers });
    expect(ownerModel.rawPayload.subarray(0, 4).toString()).toBe('glTF');
    expect(ownerModel.rawPayload.includes(Buffer.from(model.credit.sourceUrl))).toBe(true);
    expect((await app.inject({ url: `${route}/${project.id}/revisions/${revision.id}/b3d`, headers })).statusCode).toBe(409);
    const ownerReview = `${prefix}/projects/${project.id}/review`;
    const published = await app.inject({ method: 'POST', url: ownerReview, headers, payload: { revisionId: revision.id, allowComments: true } });
    expect(published.statusCode, published.body).toBe(201);
    const { token, review } = published.json();
    const guest = { authorization: `Bearer ${token}`, 'x-pero-review-id': review.id };
    const guestModel = await app.inject({ url: `${prefix}/review/glb`, headers: guest });
    expect(guestModel.rawPayload.equals(ownerModel.rawPayload)).toBe(true);
    const matching = (await app.inject({ url: `${prefix}/review/scene`, headers: guest })).json();
    expect(matching.groups.find((group: { properties?: { catalogItemId?: string } }) => group.properties?.catalogItemId === item.id)
      .properties).toMatchObject(model.credit);
    const revised = await app.inject({ method: 'POST', url: `${route}/${project.id}/revisions`,
      headers: { ...headers, 'idempotency-key': 'planner-catalogue-retained' },
      payload: { baseRevisionId: revision.id, room: { ...room, widthMm: 4100 } } });
    expect(revised.statusCode, revised.body).toBe(201);
    expect(revised.json().project.revision.snapshot.catalogItems).toEqual(revision.snapshot.catalogItems);
    expect((await app.inject({ url: `${prefix}/review/glb`, headers: guest })).rawPayload.equals(ownerModel.rawPayload)).toBe(true);
    expect((await app.inject({ method: 'DELETE', url: `${ownerReview}/${review.id}`, headers })).statusCode).toBe(204);
    expect((await app.inject({ url: `${prefix}/review/glb`, headers: guest })).statusCode).toBe(404);
  });

  it('сохраняет перенесённые проёмы и мебель на произвольных стенах и выдаёт мебельный B3D', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const wallGraph = {
      vertices: [
        { id: 'a', xMm: 0, zMm: 2400 }, { id: 'b', xMm: 4000, zMm: 2400 },
        { id: 'c', xMm: 2200, zMm: 0 }, { id: 'd', xMm: 0, zMm: 0 },
      ],
      walls: [
        { id: 'north', startVertexId: 'a', endVertexId: 'b' }, { id: 'diagonal', startVertexId: 'b', endVertexId: 'c' },
        { id: 'south', startVertexId: 'c', endVertexId: 'd' }, { id: 'west', startVertexId: 'd', endVertexId: 'a' },
      ],
    };
    const window = { id: 'window', wall: 'north', kind: 'window', offsetMm: 300, widthMm: 1100, bottomMm: 950, heightMm: 1100 };
    const door = { id: 'door', wall: 'south', kind: 'door', offsetMm: 200, widthMm: 800, bottomMm: 0, heightMm: 2100 };
    const room = { widthMm: 4000, depthMm: 2400, heightMm: 2600, wallThicknessMm: 100, wallGraph, openings: [window, door] };
    const block = { id: 'cabinet', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'north', offsetMm: 900, elevationMm: 0 };
    const response = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-modelled-openings' },
      payload: { name: 'Проёмы и шкаф на косой стене', room, blocks: [block] },
    });
    expect(response.statusCode, response.body).toBe(201);
    const { project } = response.json();
    const path = `${route}/${project.id}`;
    const initial = project.revision.id;
    const movedWindow = { ...window, wall: 'diagonal' };
    const movedDoor = { ...door, wall: 'west' };
    const movedBlock = { ...block, wall: 'diagonal' };
    const save = (baseRevisionId: string, openings: typeof room.openings, key: string) => app.inject({
      method: 'POST', url: path + '/revisions', headers: { ...headers, 'idempotency-key': key },
      payload: { baseRevisionId, room: { ...room, openings }, blocks: [movedBlock] },
    });
    const moved = await save(initial, [movedWindow, movedDoor], 'planner-moved-openings');
    expect(moved.statusCode, moved.body).toBe(201);
    const revision = moved.json().project.revision;
    expect(revision.snapshot.room.openings).toEqual([movedWindow, movedDoor]);
    expect(revision.snapshot.blocks).toEqual([movedBlock]);
    const sceneUrl = `${path}/revisions/${revision.id}`;
    const current: Scene = (await app.inject({ url: sceneUrl + '/scene', headers })).json();
    const prior: Scene = (await app.inject({ url: `${path}/revisions/${initial}/scene`, headers })).json();
    const glass = current.solids!.find(part => part.role === 'room-window-glass')!;
    expect(glass.id).toBe(prior.solids!.find(part => part.role === 'room-window-glass')?.id);
    expect(glass.frame.rotation).not.toEqual(prior.solids!.find(part => part.role === 'room-window-glass')?.frame.rotation);
    expect(current.groups?.find(group => group.properties?.openingId === 'door')?.parentId).toBe('room-context/west');
    expect(current.panels.find(part => part.id === 'cabinet/side-l')?.frame?.thickness).toBe(16);
    verifyGlbParts((await app.inject({ url: sceneUrl + '/glb', headers })).rawPayload, current);
    const b3d = await app.inject({ url: sceneUrl + '/b3d', headers });
    expect(b3d.statusCode, b3d.statusCode === 200 ? undefined : b3d.body).toBe(200);
    const native = readNativeArtifact(b3d.rawPayload);
    expect(native.has('cabinet/side-l')).toBe(true);
    expect([...native.keys()].every(id => id.startsWith('cabinet/'))).toBe(true);

    const collision = await save(revision.id, [movedWindow, { ...movedDoor, wall: 'diagonal', offsetMm: 1460 }], 'planner-door-overlap');
    expect(collision.statusCode).toBe(422);
    expect(collision.body).toMatch(/перекрывает проём/u);
    expect((await app.inject({ url: path, headers })).json().project.revision.id).toBe(revision.id);
  });

  it('сохраняет размеры помещения, проёмы и неизменяемые редакции с доступом владельца', async () => {
    const route = `${prefix}/planner/projects`;
    const room = {
      widthMm: 3600, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100,
      openings: [
        { id: 'door', kind: 'door', wall: 'front', offsetMm: 300, widthMm: 900, bottomMm: 0, heightMm: 2100 },
        { id: 'window', kind: 'window', wall: 'back', offsetMm: 1200, widthMm: 900, bottomMm: 900, heightMm: 1100 },
      ],
    };
    const creating = {
      method: 'POST' as const, url: route,
      headers: { cookie: alice, 'idempotency-key': 'planner-room-first' },
      payload: { name: 'Контрольное помещение', room },
    };
    const result = await app.inject(creating);
    expect(result.statusCode, result.body).toBe(201);
    const project = result.json().project;
    expect(project.kind).toBe('planner');
    expect(project.revision.snapshot).toEqual({ schemaVersion: 1, room });
    expect((await app.inject(creating)).json().project.id).toBe(project.id);
    const address = `${route}/${project.id}`;
    const oldRevision = project.revision.id;
    const asset = `${address}/revisions/${oldRevision}`;
    const ownHeaders = { cookie: alice };
    expect((await app.inject({ url: address, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ url: asset + '/glb', headers: { cookie: bob } })).statusCode).toBe(404);
    const view = await app.inject({ url: asset + '/scene', headers: ownHeaders });
    expect(view.statusCode).toBe(200);
    const scene: Scene = view.json();
    expect(scene.panels.length).toBeGreaterThan(5);
    expect(scene.panels.every(panel => panel.moduleId === 'room-context')).toBe(true);
    function occupies(point: [number, number, number]) {
      return scene.panels.some(panel =>
        point.every((coordinate, axis) => coordinate > panel.min[axis] && coordinate < panel.max[axis]));
    }
    expect(occupies([2850, 1000, -50])).toBe(false);
    expect(occupies([1400, 1200, 2850])).toBe(false);
    expect(occupies([400, 1200, 2850])).toBe(true);
    const glb = await app.inject({ url: asset + '/glb', headers: ownHeaders });
    expect(glb.rawPayload.subarray(0, 4).toString()).toBe('glTF');

    const update = (key: string, value: unknown, baseRevisionId = oldRevision) => app.inject({
      method: 'POST', url: address + '/revisions', headers: { ...ownHeaders, 'idempotency-key': key },
      payload: { room: value, baseRevisionId },
    });
    const overlap = { ...room, openings: [...room.openings, { ...room.openings[0], id: 'overlap', offsetMm: 350 }] };
    expect((await update('invalid-overlap', overlap)).statusCode).toBe(422);
    const resized = { ...room, widthMm: 3900 };
    const changed = await update('resized-room', resized);
    expect(changed.statusCode, changed.body).toBe(201);
    const revision = changed.json().project.revision;
    expect(revision.snapshot.room.widthMm).toBe(3900);
    expect(revision.id).not.toBe(oldRevision);
    expect((await update('resized-room', resized)).json().project.revision.id).toBe(revision.id);
    expect((await update('stale-room', room)).statusCode).toBe(409);
    expect((await app.inject({ url: asset + '/glb', headers: ownHeaders })).rawPayload.equals(glb.rawPayload)).toBe(true);

    const legacy = await app.inject({ url: prefix + '/projects', headers: ownHeaders });
    expect(legacy.json().projects.some((item: { id: string }) => item.id === project.id)).toBe(false);
    const publish = await app.inject({
      method: 'POST', url: `${prefix}/projects/${project.id}/review`,
      headers: ownHeaders, payload: { revisionId: revision.id },
    });
    expect(publish.statusCode).toBe(404);
  });

  it('сохраняет семь исходных шаблонов и строит превью с заданными размерами', async () => {
    const route = `${prefix}/planner/catalog`;
    const headers = { cookie: alice };
    expect((await app.inject({ url: route })).statusCode).toBe(401);
    const list = await app.inject({ url: route, headers });
    expect(list.statusCode, list.body).toBe(200);
    const items = list.json().templates.slice(0, 7);
    expect(items.map((item: { id: string }) => item.id).sort()).toEqual([
      'appliance-base', 'base-door', 'base-drawers', 'corner-filler', 'sink-base', 'tall-pantry', 'wall-door',
    ]);
    expect(items.every((item: { version: number }) => item.version === 1)).toBe(true);
    const standard = await app.inject({ url: route + '/base-door/1/scene', headers });
    const resized = await app.inject({ url: route + '/base-door/1/scene?widthMm=800', headers });
    expect(resized.statusCode, resized.body).toBe(200);
    const before: Scene = standard.json();
    const after: Scene = resized.json();
    expect(after.bounds.max[0] - after.bounds.min[0]).toBe(800);
    expect(after.bounds.max[1] - after.bounds.min[1]).toBe(900);
    const beforeSide = before.panels.find(part => part.id.endsWith('/side-l'));
    const afterSide = after.panels.find(part => part.id.endsWith('/side-l'));
    expect(beforeSide).toBeDefined();
    expect(afterSide).toBeDefined();
    expect(afterSide!.id).toBe(beforeSide!.id);
    expect(beforeSide!.max[0] - beforeSide!.min[0]).toBe(16);
    expect(afterSide!.max[0] - afterSide!.min[0]).toBe(16);
    const model = await app.inject({ url: route + '/base-door/1/glb?widthMm=800', headers });
    expect(model.headers['content-type']).toContain('model/gltf-binary');
    expect(model.rawPayload.subarray(0, 4).toString()).toBe('glTF');
    expect((await app.inject({ url: route + '/base-door/2/scene', headers })).statusCode).toBe(404);
    expect((await app.inject({ url: route + '/base-door/1/scene?widthMm=20', headers })).statusCode).toBe(422);
    expect((await app.inject({ url: route + '/base-door/1/scene?widthMm=600.1234', headers })).statusCode).toBe(200);
  });

  it('собирает прямой ряд и Г-образную кухню из каталога, защищая проёмы и размеры', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100,
      openings: [{ id: 'win', kind: 'window', wall: 'back', offsetMm: 1200, widthMm: 900, bottomMm: 900, heightMm: 1100 }] };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'layout-create' },
      payload: { name: 'Проект кухни', room },
    });
    expect(created.statusCode).toBe(201);
    const project = created.json().project;
    const address = `${route}/${project.id}`;
    const lower = { widthMm: 600, heightMm: 900, depthMm: 620 };
    const first = { id: 'block-a', templateId: 'base-door', templateVersion: 1, dimensions: lower,
      wall: 'back', offsetMm: 2700, elevationMm: 0 };
    const second = { ...first, id: 'block-b', templateId: 'base-drawers', offsetMm: 3300 };
    const perpendicular = { ...first, id: 'block-c', wall: 'right', offsetMm: 620 };
    function revise(baseRevisionId: string, key: string, blocks?: readonly unknown[], widthMm = room.widthMm) {
      return app.inject({ method: 'POST', url: address + '/revisions', headers: { ...headers, 'idempotency-key': key },
        payload: { baseRevisionId, room: { ...room, widthMm }, ...(blocks !== undefined && { blocks }) } });
    }
    async function readScene(revision: string): Promise<Scene> {
      const response = await app.inject({ url: `${address}/revisions/${revision}/scene`, headers });
      expect(response.statusCode).toBe(200);
      return response.json();
    }

    const straight = await revise(project.revision.id, 'layout-direct', [first, second]);
    expect(straight.statusCode, straight.body).toBe(201);
    const direct = straight.json().project.revision;
    expect(direct.snapshot.blocks).toEqual([first, second]);
    const priorScene = await readScene(direct.id);
    expect(priorScene.panels.filter(part => part.role === 'countertop')).toHaveLength(1);
    const prohibited = await revise(direct.id, 'layout-collision', [first, second, { ...perpendicular, offsetMm: 619 }]);
    expect(prohibited.statusCode).toBe(422);
    const windowCabinet = { ...first, id: 'upper', templateId: 'wall-door', elevationMm: 1300,
      offsetMm: 1300, dimensions: { widthMm: 600, heightMm: 720, depthMm: 340 } };
    expect((await revise(direct.id, 'layout-opening', [first, second, windowCabinet])).statusCode).toBe(422);

    const assembled = await revise(direct.id, 'layout-corner', [first, second, perpendicular]);
    expect(assembled.statusCode, assembled.body).toBe(201);
    const corner = assembled.json().project.revision;
    const cornerScene = await readScene(corner.id);
    expect(cornerScene.panels.filter(part => part.role === 'countertop')).toHaveLength(2);
    expect(cornerScene.modules.some(module => module.id === 'room-context')).toBe(true);
    const resized = { ...first, offsetMm: 2500, dimensions: { ...lower, widthMm: 800 } };
    const changed = await revise(corner.id, 'layout-resize', [resized, second, perpendicular]);
    expect(changed.statusCode, changed.body).toBe(201);
    const revision = changed.json().project.revision;
    const after = await readScene(revision.id);
    const neighbor = (scene: Scene) => scene.panels.filter(panel => panel.moduleId === second.id);
    expect(neighbor(after)).toEqual(neighbor(cornerScene));
    const side = after.panels.find(panel => panel.id === 'block-a/side-l');
    expect(side!.max[0] - side!.min[0]).toBe(16);
    const inherited = await revise(revision.id, 'layout-room-only', undefined, 4100);
    expect(inherited.statusCode, inherited.body).toBe(201);
    expect(inherited.json().project.revision.snapshot.blocks).toEqual([resized, second, perpendicular]);
    const replay = await revise(direct.id, 'layout-corner', [first, second, perpendicular]);
    expect(replay.statusCode).toBe(201);
    expect(replay.json().project.revision.id).toBe(inherited.json().project.revision.id);
  });

  it('принимает пределы числа проёмов и блоков в одном запросе', async () => {
    const room = {
      widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100,
      openings: Array.from({ length: 64 }, (_, n) => ({
        id: 'я'.repeat(120) + n, kind: 'window', wall: 'front', offsetMm: n * 60, widthMm: 50, bottomMm: 900, heightMm: 400,
      })),
    };
    const blocks = Array.from({ length: 80 }, (_, n) => ({
      id: 'filler-' + n, templateId: 'corner-filler', templateVersion: 1,
      dimensions: { widthMm: 30, heightMm: 750, depthMm: 18 }, wall: 'back', offsetMm: n * 35, elevationMm: 0,
    }));
    const response = await app.inject({
      method: 'POST', url: prefix + '/planner/projects', headers: { cookie: alice, 'idempotency-key': 'planner-large-input' },
      payload: { name: 'Проект с длинными именами проёмов', room, blocks },
    });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().project.revision.snapshot.blocks).toHaveLength(80);
  });

  it('выдаёт владельцу проверенный B3D мебели выбранной редакции без стен и пола', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const dimensions = { widthMm: 600, heightMm: 900, depthMm: 620 };
    const standard = { id: 'cabinet-one', templateId: 'base-door', templateVersion: 1, dimensions,
      wall: 'back', offsetMm: 3300, elevationMm: 0 };
    const corner = { ...standard, id: 'cabinet-two', wall: 'right', offsetMm: 620 };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'native-layout' },
      payload: { name: 'Кухня для БАЗИС', room, blocks: [standard, corner] },
    });
    expect(created.statusCode).toBe(201);
    const project = created.json().project;
    const asset = `${route}/${project.id}/revisions/${project.revision.id}`;
    const denied = await app.inject({ url: asset + '/b3d', headers: { cookie: bob } });
    expect(denied.statusCode).toBe(404);
    const before = nativeExports;
    const [result, concurrent] = await Promise.all([
      app.inject({ url: asset + '/b3d', headers }), app.inject({ url: asset + '/b3d', headers }),
    ]);
    expect(result.statusCode, result.statusCode === 200 ? undefined : result.body).toBe(200);
    expect(concurrent.rawPayload.equals(result.rawPayload)).toBe(true);
    expect(nativeExports - before).toBe(1);
    expect((await app.inject({ method: 'HEAD', url: asset + '/b3d', headers })).statusCode).toBe(404);
    expect(result.headers['content-disposition']).toContain('.b3d');
    expect(result.headers['cache-control']).toContain('no-store');
    const native = readNativeArtifact(result.rawPayload);
    const source: Scene = (await app.inject({ url: asset + '/scene', headers })).json();
    const parts = [...source.panels, ...(source.solids ?? [])].filter(part => part.moduleId !== 'room-context');
    expect([...native.keys()].sort()).toEqual(parts.map(part => part.id).sort());
    expect(parts.length).toBeGreaterThan(10);
    expect((await app.inject({ url: asset + '/b3d', headers })).rawPayload.equals(result.rawPayload)).toBe(true);
    const empty = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'native-empty' },
      payload: { name: 'Пустая комната', room },
    });
    const draft = empty.json().project;
    expect((await app.inject({ url: `${route}/${draft.id}/revisions/${draft.revision.id}/b3d`, headers })).statusCode).toBe(409);
  });

  it('публикует кухню и переносит согласованный декор в новую редакцию мебели', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const block = { id: 'approval-cabinet', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'back', offsetMm: 3300, elevationMm: 0 };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-approval-project' },
      payload: { name: 'Кухня на согласование', room, blocks: [block] },
    });
    expect(created.statusCode).toBe(201);
    const project = created.json().project;
    const baseRevisionId = project.revision.id;
    const address = `${route}/${project.id}`;
    const priorUrl = `${address}/revisions/${baseRevisionId}`;
    const share = `${prefix}/projects/${project.id}/review`;
    const historyUrl = address + '/reviewed-revisions';
    expect((await app.inject({ url: historyUrl, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ url: historyUrl, headers })).json()).toEqual({ revisions: [] });
    const response = await app.inject({
      method: 'POST', url: share, headers,
      payload: { revisionId: baseRevisionId, allowAppearance: true, allowComments: true },
    });
    expect(response.statusCode, response.body).toBe(201);
    const { review, token } = response.json();
    const guest = { authorization: `Bearer ${token}`, 'x-pero-review-id': review.id };
    const guestPath = `${prefix}/review`;
    const original: Scene = (await app.inject({ url: guestPath + '/scene', headers: guest })).json();
    const front = original.panels.find(part => part.moduleId === block.id &&
      original.materials.some(material => material.id === part.materialId && material.kind === 'front'))!;
    expect(front).toBeDefined();
    const decor = defaultDecorCatalog().page({ limit: 1 }).items[0];
    const changed = await app.inject({
      method: 'POST', url: guestPath + '/appearance', headers: guest, payload: { partId: front.id, decorId: decor.id },
    });
    expect(changed.statusCode).toBe(200);
    const version = changed.json().version;
    expect((await app.inject({ url: priorUrl + '/review-appearance', headers: { cookie: bob } })).statusCode).toBe(404);
    const choices = await app.inject({ url: priorUrl + '/review-appearance', headers });
    expect(choices.json()).toEqual({ appearance: { reviewId: review.id, revisionId: baseRevisionId,
      appearanceVersion: version,
      overrides: [{ partId: front.id, decorId: decor.id, decorName: decor.name, decorCode: decor.code }] } });

    const transfer = (key: string, appearanceVersion = version) => app.inject({
      method: 'POST', url: address + '/review-appearance', headers: { ...headers, 'idempotency-key': key },
      payload: { baseRevisionId, reviewId: review.id, appearanceVersion },
    });
    expect((await transfer('stale-decor-transfer', version - 1)).statusCode).toBe(409);
    const saved = await transfer('real-decor-transfer');
    expect(saved.statusCode, saved.body).toBe(201);
    const adopted = saved.json().project.revision;
    expect(adopted.id).not.toBe(baseRevisionId);
    expect(adopted.snapshot.appearance).toEqual([{ partId: front.id, decorId: decor.id }]);
    expect((await transfer('real-decor-transfer')).json().project.revision.id).toBe(adopted.id);
    expect((await transfer('old-revision-transfer')).statusCode).toBe(409);

    const newerUrl = `${address}/revisions/${adopted.id}`;
    const edited: Scene = (await app.inject({ url: newerUrl + '/scene', headers })).json();
    const updated = edited.panels.find(part => part.id === front.id)!;
    const material = edited.materials.find(entry => entry.id === updated.materialId);
    expect(material).toMatchObject({ baseMaterialId: front.materialId, texture: { image: decor.id } });
    expect({ ...updated, materialId: front.materialId }).toEqual(front);
    expect(edited.panels.filter(part => part.id !== front.id)).toEqual(original.panels.filter(part => part.id !== front.id));
    expect((await app.inject({ url: guestPath + '/scene', headers: guest })).json()).toEqual(original);
    const b3d = await app.inject({ url: newerUrl + '/b3d', headers });
    expect(b3d.statusCode).toBe(200);
    expect(readNativeArtifact(b3d.rawPayload).get(front.id)?.properties.get('PERO_TEXTURE_IMAGE')).toBe(decor.id);

    expect((await app.inject({ method: 'DELETE', url: share + '/' + review.id, headers })).statusCode).toBe(204);
    expect((await app.inject({ url: guestPath, headers: guest })).statusCode).toBe(404);
    expect((await app.inject({ url: priorUrl + '/review-appearance', headers })).json()).toEqual(choices.json());
    expect((await app.inject({ url: historyUrl, headers })).json()).toEqual({
      revisions: [{ id: baseRevisionId, number: 1, createdAt: project.revision.createdAt }],
    });
    const resized = await app.inject({
      method: 'POST', url: address + '/revisions', headers: { ...headers, 'idempotency-key': 'adopted-layout-resize' },
      payload: { baseRevisionId: adopted.id, room,
        blocks: [{ ...block, offsetMm: 3250, dimensions: { ...block.dimensions, widthMm: 650 } }] },
    });
    expect(resized.statusCode, resized.body).toBe(201);
    const resizedRevision = resized.json().project.revision;
    expect(resizedRevision.snapshot.appearance).toEqual(adopted.snapshot.appearance);
    const resizedScene: Scene = (await app.inject({ url: `${address}/revisions/${resizedRevision.id}/scene`, headers })).json();
    const resizedFront = resizedScene.panels.find(part => part.id === front.id);
    expect(resizedScene.materials.find(part => part.id === resizedFront?.materialId)?.texture?.image).toBe(decor.id);
  });

  it('сохраняет и сбрасывает декор владельца мебели из конструктора с отдельной выгрузкой B3D', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const block = { id: 'cabinet-owner-decor', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'back', offsetMm: 400, elevationMm: 0 };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-owner-appearance-project' },
      payload: { name: 'Шкаф с декором владельца', room, blocks: [block] },
    });
    expect(created.statusCode).toBe(201);
    const project = created.json().project;
    const address = `${route}/${project.id}`;
    const from = project.revision.id;
    const revisionPath = (revisionId: string) => `${address}/revisions/${revisionId}`;
    const readScene = async (revisionId: string): Promise<Scene> =>
      (await app.inject({ url: revisionPath(revisionId) + '/scene', headers })).json();
    const original = await readScene(from);
    const front = original.panels.find(part => part.moduleId === block.id &&
      original.materials.some(material => material.id === part.materialId && material.kind === 'front'));
    expect(front).toBeDefined();
    const decor = defaultDecorCatalog().page({ limit: 1 }).items[0];
    const save = (baseRevisionId: string, decorId: string | null, key: string, cookie = alice) => app.inject({
      method: 'POST', url: address + '/appearance', headers: { cookie, 'idempotency-key': key },
      payload: { baseRevisionId, changes: [{ partId: front!.id, decorId }] },
    });
    expect((await save(from, decor.id, 'planner-owner-foreign', bob)).statusCode).toBe(404);
    const styled = await save(from, decor.id, 'planner-owner-style');
    expect(styled.statusCode, styled.body).toBe(201);
    const revision = styled.json().project.revision;
    expect(revision.snapshot.appearance).toEqual([{ partId: front!.id, decorId: decor.id }]);
    expect((await save(from, decor.id, 'planner-owner-style')).json().project.revision.id).toBe(revision.id);
    expect((await save(from, decor.id, 'planner-owner-stale')).statusCode).toBe(409);
    const scene = await readScene(revision.id);
    const changed = scene.panels.find(part => part.id === front!.id)!;
    expect({ ...changed, materialId: front!.materialId }).toEqual(front);
    expect(scene.panels.filter(part => part.id !== changed.id)).toEqual(original.panels.filter(part => part.id !== changed.id));
    expect(scene.materials.find(material => material.id === changed.materialId)?.texture?.image).toBe(decor.id);
    expect(await readScene(from)).toEqual(original);
    const file = await app.inject({ url: revisionPath(revision.id) + '/b3d', headers });
    expect(file.statusCode).toBe(200);
    expect(readNativeArtifact(file.rawPayload).get(front!.id)?.properties.get('PERO_TEXTURE_IMAGE')).toBe(decor.id);
    const reset = await save(revision.id, null, 'planner-owner-reset');
    expect(reset.statusCode, reset.body).toBe(201);
    const resetRevision = reset.json().project.revision;
    expect(resetRevision.snapshot.appearance).toEqual([]);
    expect((await readScene(resetRevision.id)).panels).toEqual(original.panels);
  });

  it('проверяет предложение ИИ для выбранного шкафа и сохраняет его общей командой планировщика', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const block = { id: 'ai-target', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'back', offsetMm: 300, elevationMm: 0 };
    const neighbor = { ...block, id: 'ai-neighbor', templateId: 'base-drawers', offsetMm: 1150 };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-resize-project' },
      payload: { name: 'Шкаф и соседний блок', room, blocks: [block, neighbor] },
    });
    expect(created.statusCode).toBe(201);
    const { project: { id, revision } } = created.json();
    const projectPath = `${route}/${id}`;
    const address = projectPath + '/resize-proposal';
    const payload = { baseRevisionId: revision.id, blockId: block.id, instruction: 'Сделай его на 20 сантиметров шире' };
    const request = { method: 'POST' as const, url: address, payload };
    expect((await app.inject(request)).statusCode).toBe(401);
    expect((await app.inject({ ...request, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ ...request, headers, payload: { ...payload, blockId: 'missing' } })).statusCode).toBe(404);
    expect((await app.inject({ ...request, headers, payload: { ...payload, baseRevisionId: randomUUID() } })).statusCode).toBe(409);
    expect(callPlannerModel).not.toHaveBeenCalled();

    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: '{"kind":"resize","dimensions":{"widthMm":{"mode":"delta","mm":200}}}' });
    const result = await app.inject({ ...request, headers });
    expect(result.statusCode, result.body).toBe(200);
    const wider = { ...block, dimensions: { ...block.dimensions, widthMm: 800 } };
    expect(result.json()).toEqual({ proposal: { kind: 'resize', baseRevisionId: revision.id, blockId: block.id,
      before: block.dimensions, after: wider.dimensions, blocks: [wider, neighbor] } });
    expect((await app.inject({ url: projectPath, headers })).json().project.revision.id).toBe(revision.id);

    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: '{"kind":"resize","dimensions":{"widthMm":{"mode":"set","mm":900}}}' });
    const collision = await app.inject({ ...request, headers });
    expect(collision.statusCode).toBe(422);
    expect(collision.json().error).toMatch(/пересекаются/i);

    const connected = Promise.withResolvers<AbortSignal | undefined>();
    const disconnected = Promise.withResolvers<void>();
    const lateAnswer = Promise.withResolvers<Awaited<ReturnType<typeof callModel>>>();
    callPlannerModel.mockImplementationOnce(call => {
      connected.resolve(call.signal);
      call.signal?.addEventListener('abort', () => disconnected.resolve(), { once: true });
      return lateAnswer.promise;
    });
    const customer = new AbortController();
    const realHttp = fetch(httpOrigin + address, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: customer.signal,
    });
    const aborted = expect(realHttp).rejects.toMatchObject({ name: 'AbortError' });
    try {
      expect(await connected.promise).toBeDefined();
      customer.abort();
      await aborted;
      const observed = await Promise.race([disconnected.promise.then(() => true), pause(1_000, false, { ref: false })]);
      expect(observed).toBe(true);
      callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: '{"kind":"resize","dimensions":{"widthMm":{"mode":"set","mm":800}}}' });
      expect((await app.inject({ ...request, headers })).statusCode).toBe(200);
    } finally {
      customer.abort();
      await aborted;
      lateAnswer.resolve({ role: 'assistant', content: '{"kind":"resize","dimensions":{"widthMm":{"mode":"set","mm":800}}}' });
    }

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Awaited<ReturnType<typeof callModel>>>();
    callPlannerModel.mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    });
    const pending = app.inject({ ...request, headers });
    try {
      await entered.promise;
      expect((await app.inject({ ...request, headers })).statusCode).toBe(429);
      const saved = await app.inject({
        method: 'POST', url: projectPath + '/revisions', headers: { ...headers, 'idempotency-key': 'planner-resize-apply' },
        payload: { baseRevisionId: revision.id, room, blocks: result.json().proposal.blocks },
      });
      expect(saved.statusCode, saved.body).toBe(201);
      const next = saved.json().project.revision;
      expect(next.snapshot).toMatchObject({ room, blocks: [wider, neighbor] });
      const shape: Scene = (await app.inject({ url: `${projectPath}/revisions/${next.id}/scene`, headers })).json();
      const side = shape.panels.find(part => part.id === block.id + '/side-l')!;
      expect(side.max[0] - side.min[0]).toBe(16);
    } finally {
      release.resolve({ role: 'assistant', content: '{"kind":"resize","dimensions":{"widthMm":{"mode":"set","mm":800}}}' });
    }
    expect((await pending).statusCode).toBe(409);
    expect((await app.inject({ ...request, headers })).statusCode).toBe(409);
    expect(callPlannerModel).toHaveBeenCalledTimes(5);
  });

  it('предлагает прямую и Г-образную кухни вместе с точными отступами и сохраняет их только при применении', async () => {
    callPlannerModel.mockClear();
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = {
      widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100,
      openings: [{ id: 'existing-door', wall: 'back', kind: 'door', offsetMm: 0, widthMm: 800, bottomMm: 0, heightMm: 2100 }],
    };
    const existing = { id: 'existing-cabinet', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'front', offsetMm: 300, elevationMm: 0 };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-kitchen-project' },
      payload: { name: 'Проверка двух кухонь', room, blocks: [existing] },
    });
    expect(created.statusCode).toBe(201);
    const { project: { id, revision } } = created.json();
    const address = `${route}/${id}`;
    const propose = (baseRevisionId: string, instruction: string, cookie = alice) => app.inject({
      method: 'POST', url: address + '/kitchen-proposal', headers: { cookie },
      payload: { baseRevisionId, instruction },
    });
    const make = async (baseRevisionId: string, blocks: unknown[], key: string) => {
      const saved = await app.inject({
        method: 'POST', url: address + '/revisions', headers: { ...headers, 'idempotency-key': key },
        payload: { baseRevisionId, room, blocks },
      });
      expect(saved.statusCode, saved.body).toBe(201);
      return saved.json().project.revision;
    };
    const answer = (layout: object) => callPlannerModel.mockResolvedValueOnce({
      role: 'assistant', content: JSON.stringify({ kind: 'kitchen', layout }),
    });

    expect((await propose(revision.id, 'Прямая кухня 2400 мм', bob)).statusCode).toBe(404);
    expect((await propose(randomUUID(), 'Прямая кухня 2400 мм')).statusCode).toBe(409);
    expect(callPlannerModel).not.toHaveBeenCalled();

    const roles = [
      { templateId: 'sink-base', widthMm: 800 }, { templateId: 'base-drawers', widthMm: 600 },
      { templateId: 'appliance-base', widthMm: 600 }, { templateId: 'base-door' },
    ];
    const wall = { wall: 'back', lengthMm: 2400, roles };
    answer({ shape: 'straight', legs: [{ ...wall, offsetMm: 0 }] });
    const blocked = await propose(revision.id, 'Прямая от левого угла задней стены на 2400 мм');
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json().error).toMatch(/про[её]м/i);

    answer({ shape: 'straight', legs: [wall] });
    const proposed = await propose(revision.id, 'Прямая вдоль задней стены на 2400 мм, мойка шириной 800 мм');
    expect(proposed.statusCode, proposed.body).toBe(200);
    const straight = proposed.json().proposal;
    expect(straight).toMatchObject({ kind: 'kitchen', shape: 'straight', baseRevisionId: revision.id,
      legs: [{ wall: 'back', lengthMm: 2400, offsetMm: 800, reservedMm: 0 }] });
    expect(straight.blocks.map((block: typeof existing) => block.dimensions.widthMm)).toEqual([800, 600, 600, 400]);
    expect((await app.inject({ url: address, headers })).json().project.revision).toEqual(revision);
    const applied = await make(revision.id, straight.blocks, 'planner-straight-apply');
    expect(applied.snapshot).toMatchObject({ room, blocks: straight.blocks });

    answer({ shape: 'corner', legs: [{ ...wall, lengthMm: 3000 },
      { wall: 'right', lengthMm: 1800, roles: [{ templateId: 'base-door' }, { templateId: 'base-drawers' }] }] });
    const cornerResponse = await propose(applied.id, 'Г-образная кухня 3000 мм по задней и 1800 мм по правой стене');
    expect(cornerResponse.statusCode, cornerResponse.body).toBe(200);
    const corner = cornerResponse.json().proposal;
    expect(corner).toMatchObject({ kind: 'kitchen', shape: 'corner', baseRevisionId: applied.id, legs: [
      { wall: 'back', lengthMm: 3000, offsetMm: 900, reservedMm: 0 },
      { wall: 'right', lengthMm: 1800, offsetMm: 620, reservedMm: 620 },
    ] });
    expect((await app.inject({ url: address, headers })).json().project.revision.id).toBe(applied.id);
    const newRevision = await make(applied.id, corner.blocks, 'planner-corner-apply');
    const scene: Scene = (await app.inject({ url: `${address}/revisions/${newRevision.id}/scene`, headers })).json();
    expect(scene.panels.filter(part => part.role === 'countertop')).toHaveLength(2);
    expect((await propose(applied.id, 'Г-образная кухня')).statusCode).toBe(409);
    expect(callPlannerModel).toHaveBeenCalledTimes(3);
  });
});
