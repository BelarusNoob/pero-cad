import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CadStore, cadImportFingerprintPrefix } from '../../apps/api/src/web/cad-store.js';
import { CadObjects } from '../../apps/api/src/web/cad-objects.js';
import { CadReviewStore } from '../../apps/api/src/web/cad-review-store.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { Scene } from '../../packages/web-model/src/spec.js';

const connectionString = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const alice = 'employee:cad-alice';
const bob = 'employee:cad-bob';
const scene: Scene = {
  units: 'mm', name: 'Шкаф', bounds: { min: [0, 0, 0], max: [600, 720, 16] },
  modules: [{ id: 'cabinet', name: 'Шкаф' }],
  materials: [{ id: 'white', name: 'Белый', color: '#ffffff', kind: 'front', thickness: 16, unit: 'м²' }],
  panels: [{
    id: 'cabinet/front', moduleId: 'cabinet', name: 'Фасад', plane: 'xy', role: 'front',
    materialId: 'white', min: [0, 0, 0], max: [600, 720, 16], edges: [], holes: [],
  }],
};
const glb = makeGlb(scene);
function upload(sourceName = 'Шкаф.b3d', sourceFormat: 'b3d' | 'skp' = 'b3d') {
  return { requestKey: randomUUID(), sourceName, sourceFormat, source: Buffer.from(sourceName) };
}

describe.skipIf(!connectionString)('хранилище импорта CAD', () => {
  const schema = `cad_store_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let store: CadStore;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    store = new CadStore(pool);
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE "${schema}".cad_projects RESTART IDENTITY CASCADE`);
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it('применяет отдельную схему импорта рядом с действующим веб-хранилищем', async () => {
    const result = await pool.query(`
      SELECT to_regclass('web_projects')::text AS legacy,
             to_regclass('cad_projects')::text AS projects,
             to_regclass('cad_revisions')::text AS revisions,
             to_regclass('cad_import_jobs')::text AS jobs
    `);
    expect(result.rows).toEqual([{
      legacy: 'web_projects', projects: 'cad_projects', revisions: 'cad_revisions', jobs: 'cad_import_jobs',
    }]);
  });

  it('принимает завершённую загрузку в транзакции вызывающего и сохраняет прежний ключ повтора', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pero-cad-resumable-store-'));
    const objects = new CadObjects(join(root, 'objects'));
    const cad = new CadStore(pool, objects);
    const reviews = new CadReviewStore(pool, objects);
    const metadata = upload();
    const staged = join(root, 'staged');
    try {
      await writeFile(staged, metadata.source);
      const { sha256, requestHash } = await objects.putFile(staged, {
        size: metadata.source.length, requestPrefix: cadImportFingerprintPrefix(metadata),
      });
      const input = { ...metadata, sourceSha256: sha256, requestHash };
      async function finishUpload(commit: boolean) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const project = await cad.queueUploadedImport(client, alice, input);
          await client.query(commit ? 'COMMIT' : 'ROLLBACK');
          return project;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      }

      await finishUpload(false);
      expect(await cad.list(alice)).toEqual([]);
      const project = await finishUpload(true);
      expect((await cad.queueImport(alice, metadata)).id).toBe(project.id);
      expect((await finishUpload(true)).id).toBe(project.id);
      const { rows } = await pool.query(`SELECT source, source_object_sha256 FROM cad_import_jobs WHERE project_id=$1`, [project.id]);
      expect(rows).toEqual([{ source: null, source_object_sha256: sha256 }]);

      const job = await cad.claimImport(true);
      expect(job).not.toBeNull();
      if (!job || Buffer.isBuffer(job.source)) throw new Error('Воркер не открыл поток исходника.');
      expect(await buffer(job.source)).toEqual(metadata.source);
      expect(await cad.finishImport(job, { scene, glb })).toBe(true);
      const revision = (await cad.project(alice, project.id)).revisions[0];
      const owner = await cad.openOriginal(alice, project.id, revision.id);
      expect(owner).toMatchObject({ size: metadata.source.length, sourceName: metadata.sourceName });
      if (Buffer.isBuffer(owner.data)) throw new Error('Исходник владельца выдан без потока.');
      expect(await buffer(owner.data)).toEqual(metadata.source);
      await expect(cad.openOriginal(bob, project.id, revision.id)).rejects.toMatchObject({ statusCode: 404 });

      const ownerAccess = { ownerKey: alice, canUsePlanner: false };
      const { review, token } = await reviews.publish(ownerAccess, project.id, revision.id);
      await expect(reviews.openOriginal(token, review.id)).rejects.toMatchObject({ statusCode: 403 });
      await reviews.setDocumentPermissions(ownerAccess, project.id, review.id, { allowOriginal: true, allowDrawings: false });
      const shared = await reviews.openOriginal(token, review.id);
      expect(shared).toMatchObject({ size: metadata.source.length, sourceName: metadata.sourceName, number: 1 });
      if (Buffer.isBuffer(shared.data)) throw new Error('Гостевой исходник выдан без потока.');
      expect(await buffer(shared.data)).toEqual(metadata.source);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it('публикует редакции целиком и сохраняет старые после ошибки, повтора и замены исходника', async () => {
    await pool.query('INSERT INTO web_projects (owner_key,name) VALUES ($1,$2)', [alice, 'Старый проект']);
    const firstUpload = upload();
    const queued = await store.queueImport(alice, firstUpload);
    expect(queued).toMatchObject({ kind: 'import', name: 'Шкаф', status: 'queued', error: null, revisions: [] });
    const firstJob = await store.claimImport();
    expect(firstJob).toMatchObject({
      sourceName: firstUpload.sourceName, sourceFormat: firstUpload.sourceFormat, source: firstUpload.source,
    });
    expect((await store.project(alice, queued.id)).status).toBe('running');
    expect(await store.finishImport(firstJob!, { scene, glb })).toBe(true);
    expect(await store.finishImport(firstJob!, { scene, glb })).toBe(false);
    const first = (await store.project(alice, queued.id)).revisions[0];
    expect(first).toMatchObject({ number: 1, sourceName: 'Шкаф.b3d', sourceFormat: 'b3d' });
    expect((await store.revisionAsset(alice, queued.id, first.id, 'scene')).data).toEqual(scene);
    expect((await store.revisionAsset(alice, queued.id, first.id, 'glb')).data).toEqual(glb);

    await expect(store.queueImport(alice, { ...upload(), projectId: queued.id })).rejects.toMatchObject({ statusCode: 409 });
    const wrongFile = { ...upload(), projectId: queued.id, baseRevisionId: first.id };
    await store.queueImport(alice, wrongFile);
    const failed = await store.claimImport();
    expect(await store.finishImport(failed!, { error: 'Не удалось прочитать CAD-файл.' })).toBe(true);
    expect(await store.project(alice, queued.id)).toMatchObject({
      status: 'failed', error: 'Не удалось прочитать CAD-файл.', revisions: [first],
    });

    const replacement = { ...upload('Вторая версия.skp', 'skp'), projectId: queued.id, baseRevisionId: first.id };
    await store.queueImport(alice, replacement);
    const next = await store.claimImport();
    expect(await store.finishImport(next!, { scene, glb })).toBe(true);
    const ready = await store.project(alice, queued.id);
    expect(ready).toMatchObject({
      status: 'ready', error: null, name: 'Шкаф',
      revisions: [{ number: 2, sourceName: 'Вторая версия.skp', sourceFormat: 'skp' }, first],
    });
    expect(await store.queueImport(alice, replacement)).toEqual(ready);
    await expect(store.queueImport(alice, { ...replacement, requestKey: randomUUID() }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(await store.revisionAsset(alice, queued.id, first.id, 'source')).toEqual({
      data: firstUpload.source, sourceName: firstUpload.sourceName, sourceFormat: firstUpload.sourceFormat,
    });
    expect((await store.revisionAsset(alice, queued.id, ready.revisions[0].id, 'source')).data).toEqual(replacement.source);
    expect(await store.list(alice)).toEqual([{
      id: ready.id, kind: 'import', name: 'Шкаф', status: 'ready', updatedAt: ready.updatedAt,
    }]);
    expect((await pool.query('SELECT name FROM web_projects WHERE owner_key=$1', [alice])).rows)
      .toEqual([{ name: 'Старый проект' }]);
  });

  it('выдаёт один проект при одновременном повторе и изолирует загрузки разных владельцев', async () => {
    const request = upload();
    const [opened, replayed] = await Promise.all([store.queueImport(alice, request), store.queueImport(alice, request)]);
    expect(replayed).toEqual(opened);
    await expect(store.queueImport(alice, { ...request, source: Buffer.from('другой файл') }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect((await store.list(alice)).map(project => project.id)).toEqual([opened.id]);
    expect(await store.list(bob)).toEqual([]);
    await expect(store.project(bob, opened.id)).rejects.toMatchObject({ statusCode: 404 });
    const active = await store.claimImport();
    expect(await store.finishImport(active!, { scene, glb })).toBe(true);
    const revision = (await store.project(alice, opened.id)).revisions[0];
    const ownProject = await store.queueImport(bob, request);
    expect(ownProject.id).not.toBe(opened.id);
    await expect(store.revisionAsset(bob, opened.id, revision.id, 'source')).rejects.toMatchObject({ statusCode: 404 });
    await expect(store.revisionAsset(bob, ownProject.id, revision.id, 'glb')).rejects.toMatchObject({ statusCode: 404 });
    await expect(store.queueImport(bob, { ...upload(), projectId: opened.id, baseRevisionId: revision.id }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it('блокирует новые загрузки во время выпуска и разрешает завершить принятую', async () => {
    const request = upload();
    const queued = await store.queueImport(alice, request);
    await pool.query('UPDATE web_release_gate SET paused=true WHERE singleton');
    try {
      await expect(store.queueImport(alice, upload())).rejects.toMatchObject({ statusCode: 503 });
      expect((await store.queueImport(alice, request)).id).toBe(queued.id);
      const active = await store.claimImport();
      expect(await store.finishImport(active!, { scene, glb })).toBe(true);
    } finally {
      await pool.query('UPDATE web_release_gate SET paused=false WHERE singleton');
    }
    expect((await store.project(alice, queued.id)).status).toBe('ready');
  });

  it('перехватывает истёкшую аренду и завершает задание после исчерпания попыток', async () => {
    const queued = await store.queueImport(alice, upload());
    const first = await store.claimImport();
    expect(first).not.toBeNull();
    const lease = await pool.query<{ seconds: number }>(
      'SELECT EXTRACT(epoch FROM lease_until-clock_timestamp())::float8 AS seconds FROM cad_import_jobs WHERE id=$1',
      [first!.id],
    );
    expect(lease.rows[0].seconds).toBeGreaterThan(90);
    expect(await store.claimImport()).toBeNull();
    const expire = () => pool.query(
      "UPDATE cad_import_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [first!.id],
    );
    await expire();
    const second = await store.claimImport();
    expect(second?.id).toBe(first!.id);
    expect(second?.leaseToken).not.toBe(first!.leaseToken);
    expect(await store.finishImport(first!, { scene, glb })).toBe(false);
    await expire();
    const third = await store.claimImport();
    expect(third?.id).toBe(first!.id);
    expect(third?.leaseToken).not.toBe(second?.leaseToken);
    await expire();
    expect(await store.claimImport()).toBeNull();
    const failed = await store.project(alice, queued.id);
    expect(failed).toMatchObject({ status: 'failed', revisions: [] });
    expect(failed.error).toBeTruthy();
    expect(await store.finishImport(third!, { scene, glb })).toBe(false);
    expect((await store.queueImport(alice, { ...upload(), projectId: queued.id })).status).toBe('queued');
  });

  it('сохраняет задание при недоступном исходнике или ошибке записи и завершает его после восстановления тома', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pero-cad-object-retry-'));
    try {
      const objects = new CadObjects(root);
      await objects.prepare();
      const persistent = new CadStore(pool, objects);
      const request = upload();
      const project = await persistent.queueImport(alice, request);
      const sibling = await persistent.queueImport(bob, upload('Полка.b3d'));
      const sourceId = createHash('sha256').update(request.source).digest('hex');
      const source = join(root, sourceId);
      const heldSource = source + '.held';
      const readJob = async () => (await pool.query(`
        SELECT status, attempts, source_object_sha256 FROM cad_import_jobs WHERE project_id=$1
      `, [project.id])).rows[0];
      const pending = { status: 'queued', attempts: 0, source_object_sha256: sourceId };
      const endDelay = () => pool.query(`
        UPDATE cad_import_jobs SET storage_retry_at=clock_timestamp()-interval '1 second' WHERE project_id=$1
      `, [project.id]);

      await rename(source, heldSource);
      await expect(persistent.claimImport(true)).rejects.toMatchObject({ statusCode: 503 });
      expect(await readJob()).toEqual(pending);
      const next = await persistent.claimImport();
      expect(next?.sourceName).toBe('Полка.b3d');
      const siblingScene = { ...scene, name: 'Полка', panels: [] };
      expect(await persistent.finishImport(next!, { scene: siblingScene, glb: makeGlb(siblingScene) })).toBe(true);
      expect((await persistent.project(bob, sibling.id)).status).toBe('ready');
      expect(await persistent.claimImport()).toBeNull();
      await rename(heldSource, source);
      await endDelay();

      const job = await persistent.claimImport();
      expect(job?.source).toEqual(request.source);
      const glbPath = join(root, createHash('sha256').update(glb).digest('hex'));
      await writeFile(glbPath, 'испорченный файл', { mode: 0o600, flag: 'wx' });
      await expect(persistent.finishImport(job!, { scene, glb })).rejects.toMatchObject({ statusCode: 503 });
      expect(await readJob()).toEqual(pending);
      expect((await persistent.project(alice, project.id)).revisions).toEqual([]);
      expect(await persistent.claimImport()).toBeNull();
      await rm(glbPath);
      await endDelay();

      const retried = await persistent.claimImport();
      expect(retried?.leaseToken).not.toBe(job?.leaseToken);
      expect(await persistent.finishImport(job!, { scene, glb })).toBe(false);
      expect(await persistent.finishImport(retried!, { scene, glb })).toBe(true);
      const revision = (await persistent.project(alice, project.id)).revisions[0];
      const reopened = new CadStore(pool, new CadObjects(root));
      expect((await reopened.revisionAsset(alice, project.id, revision.id, 'source')).data).toEqual(request.source);
      expect((await reopened.revisionAsset(alice, project.id, revision.id, 'scene')).data).toEqual(scene);
      expect((await reopened.revisionAsset(alice, project.id, revision.id, 'glb')).data).toEqual(glb);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
