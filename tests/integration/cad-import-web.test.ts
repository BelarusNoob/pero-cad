import { randomUUID } from 'node:crypto';
import { readFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { defaultDecorCatalog, decorTextureParams } from '@bazis/web-model';
import { digest } from '../../apps/api/src/web/storage.js';
import { exportB3dBytesForTest } from '../../packages/web-model/tests/b3d-test-helper.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.js';
import { isReviewDecorMaterial } from '../../packages/web-model/src/review-decor-material.js';
import { getTextureAsset } from '../../packages/web-model/src/texture-library.js';
import { cadWebEnabled, cadWebPrefix as prefix, useCadWebFixture } from './cad-web-fixture.js';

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

describe.skipIf(!cadWebEnabled)('импорт и проекты CAD через веб-API', () => {
  const fixture = useCadWebFixture();
  const { createApp, waitProject } = fixture;
  let app: FastifyInstance;
  let pool: pg.Pool;
  let objectRoot: string | undefined;
  let httpOrigin: string;
  let alice: string;
  let bob: string;

  beforeAll(() => {
    ({ app, pool, objectRoot, httpOrigin, alice, bob } = fixture.resources());
  });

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
    const note = (ids: string[] | undefined, key: string, camera: object = view) => app.inject({
      method: 'POST', url: prefix + '/review/comments', headers: { ...guest, 'idempotency-key': key },
      payload: { partId: part.id, text: 'Проверить дверцу открытой', view: { ...camera, openMotionIds: ids } },
    });
    expect((await note(['motion-not-in-revision'], 'outside-pose')).statusCode).toBe(422);
    expect((await note(['import-motion-b3d-path-' + '1'.repeat(214)], 'outside-long-pose')).statusCode).toBe(422);
    expect((await note([motionId, motionId], 'duplicate-pose')).statusCode).toBe(400);
    const placed = await note([motionId], 'visible-pose');
    expect(placed.statusCode).toBe(200);
    expect(placed.json().comments[0].view).toStrictEqual({ ...view, openMotionIds: [motionId] });
    expect((await note(undefined, 'old-client-camera')).json().comments[1].view).toStrictEqual(view);
    const perspective = { ...view, zoom: 1.7, projection: 'perspective' };
    const rotated = await note([], 'perspective-camera', perspective);
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().comments[2].view).toStrictEqual({ ...perspective, openMotionIds: [] });
    expect((await note([], 'perspective-camera', perspective)).json()).toStrictEqual(rotated.json());
    expect((await note(undefined, 'perspective-camera', perspective)).statusCode).toBe(409);
    expect((await note([], 'perspective-camera', { ...view, zoom: perspective.zoom })).statusCode).toBe(409);
    const defaultPose = await note(undefined, 'perspective-default-pose', perspective);
    expect(defaultPose.statusCode, defaultPose.body).toBe(200);
    expect(defaultPose.json().comments[3].view).toStrictEqual(perspective);
    for (const projection of ['unknown', 'orthographic', null]) {
      expect((await note([], 'invalid-projection', { ...view, projection })).statusCode).toBe(400);
    }
    const guestComments = await app.inject({ url: prefix + '/review/comments', headers: guest });
    expect(guestComments.statusCode).toBe(200);
    expect(guestComments.json()).toStrictEqual(defaultPose.json());
    const reset = await edit(after, null, 'owner-hinge-reset');
    expect(reset.statusCode).toBe(201);
    const current: Scene = (await app.inject({ url: rev(reset.json().project.revisions[0].id) + '/scene', headers: owner })).json();
    expect(current.motions ?? []).toEqual([]);
    const comments = await app.inject({ url: rev(after) + '/comments', headers: owner });
    expect(comments.statusCode).toBe(200);
    expect(comments.json().comments).toStrictEqual(guestComments.json().comments);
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
});
