import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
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
});
