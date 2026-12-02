import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import type { CadOwnerAppearanceChange } from '../../apps/api/src/web/cad-store.js';
import { CadReviewStore } from '../../apps/api/src/web/cad-review-store.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { Scene } from '../../packages/web-model/src/spec.js';

const connectionString = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const alice = 'employee:decor-alice';
const bob = 'employee:decor-bob';
const aliceReviewAccess = { ownerKey: alice, canUsePlanner: false };
const partId = 'cabinet/front';
const decorId = 'facade-control';
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN7kAAAAASUVORK5CYII=', 'base64');
const imageSha256 = createHash('sha256').update(bytes).digest('hex');
const asset = { bytes, mimeType: 'image/png' as const };
const appearance = { decorId, imageSha256, scaleMm: 550, scaleMmY: 930, rotationDeg: 31 };
const scene: Scene = {
  units: 'mm', name: 'Шкаф', bounds: { min: [0, 0, 0], max: [600, 720, 16] },
  modules: [{ id: 'cabinet', name: 'Шкаф' }],
  materials: [{ id: 'white', name: 'Белый', color: '#ffffff', kind: 'front', thickness: 16, unit: 'м²' }],
  panels: [{
    id: partId, moduleId: 'cabinet', name: 'Фасад', plane: 'xy', role: 'front',
    materialId: 'white', min: [0, 0, 0], max: [600, 720, 16], edges: [], holes: [],
  }],
};
const glb = makeGlb(scene);
const changes: CadOwnerAppearanceChange[] = [{ partId, decorId }];
const prepare = (_base: Scene, edits: readonly CadOwnerAppearanceChange[]) => edits.map(edit => edit.decorId === null
  ? { partId: edit.partId, appearance: null }
  : { partId: edit.partId, appearance: { ...appearance, decorId: edit.decorId }, asset });
const motionChange = { kind: 'door', partIds: [partId], angleDegrees: 90 };
const prepareMotion = (base: Scene, angleDegrees = 90): Scene => ({ ...base, motions: [{
  id: 'editor-door', label: 'Дверь', kind: 'door', base: 0,
  tracks: [{ type: 'hinge', partIds: [partId], axis: [0, 1, 0], pivot: [0, 0, 0], angleDegrees }],
}] });

describe.skipIf(!connectionString)('неизменяемые редакции декора импортированных моделей', () => {
  const schema = `cad_owner_appearance_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let store: CadStore;
  let reviews: CadReviewStore;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    store = new CadStore(pool);
    reviews = new CadReviewStore(pool);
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

  async function importModel(owner = alice, sourceFormat: 'b3d' | 'skp' = 'b3d') {
    const source = Buffer.from('Контрольный исходник ' + sourceFormat);
    const project = await store.queueImport(owner, {
      requestKey: randomUUID(), sourceName: 'Шкаф.' + sourceFormat, sourceFormat, source,
    });
    const converted: Scene = sourceFormat === 'b3d' ? scene : { ...scene, panels: [],
      previewParts: [{ id: partId, moduleId: 'cabinet', name: 'Фасад', materialId: 'white',
        role: 'component', appearanceEditable: true, min: [0, 0, 0], max: [600, 720, 16] }],
    };
    const job = await store.claimImport();
    expect(await store.finishImport(job!, { scene: converted, glb })).toBe(true);
    const ready = await store.project(owner, project.id);
    return { projectId: ready.id, revisionId: ready.revisions[0].id, source, scene: converted };
  }

  it.each(['b3d', 'skp'] as const)('сохраняет декор %s отдельной редакцией поверх исходной геометрии', async format => {
    const base = await importModel(alice, format);
    const styled = await store.setImportedAppearance(alice, base.projectId, base.revisionId, randomUUID(), changes, prepare);
    expect(styled.revisions).toHaveLength(2);
    const revisionId = styled.revisions[0].id;
    expect(await store.getOwnerAppearance(alice, base.projectId, revisionId))
      .toEqual([{ partId, ...appearance }]);
    expect(await store.getOwnerAppearance(alice, base.projectId, base.revisionId)).toEqual([]);
    for (const id of [base.revisionId, revisionId]) {
      expect((await store.revisionAsset(alice, base.projectId, id, 'scene')).data).toEqual(base.scene);
      expect((await store.revisionAsset(alice, base.projectId, id, 'glb')).data).toEqual(glb);
      expect((await store.revisionAsset(alice, base.projectId, id, 'source')).data).toEqual(base.source);
    }
    const lineage = await pool.query<{ import_job_id: string; appearance_parent_revision_id: string | null }>(`
      SELECT import_job_id, appearance_parent_revision_id FROM cad_revisions WHERE project_id=$1 ORDER BY number
    `, [base.projectId]);
    expect(lineage.rows).toEqual([
      { import_job_id: expect.any(String), appearance_parent_revision_id: null },
      { import_job_id: lineage.rows[0].import_job_id, appearance_parent_revision_id: base.revisionId },
    ]);
  });

  it('показывает замороженный декор только для доступной редакции, в том числе в обзоре без права правки', async () => {
    const base = await importModel();
    const styled = await store.setImportedAppearance(alice, base.projectId, base.revisionId, randomUUID(), changes, prepare);
    const revisionId = styled.revisions[0].id;
    expect(await store.getOwnerAppearanceImage(alice, base.projectId, revisionId, imageSha256)).toEqual(asset);
    await expect(store.getOwnerAppearanceImage(alice, base.projectId, base.revisionId, imageSha256)).rejects.toMatchObject({ statusCode: 404 });
    await expect(store.getOwnerAppearance(bob, base.projectId, revisionId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(store.getOwnerAppearanceImage(bob, base.projectId, revisionId, imageSha256)).rejects.toMatchObject({ statusCode: 404 });

    const shared = await reviews.publish(aliceReviewAccess, base.projectId, revisionId, false, false);
    expect(shared.review.allowAppearance).toBe(false);
    expect(await store.getReviewedOwnerAppearance(shared.review.id, revisionId)).toEqual([{ partId, ...appearance }]);
    expect(await store.getReviewedOwnerAppearanceImage(shared.review.id, revisionId, imageSha256)).toEqual(asset);
    await expect(store.getReviewedOwnerAppearance(shared.review.id, base.revisionId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(store.getReviewedOwnerAppearanceImage(shared.review.id, revisionId, 'a'.repeat(64))).rejects.toMatchObject({ statusCode: 404 });

    const reset = await store.setImportedAppearance(alice, base.projectId, revisionId, randomUUID(), [{ partId, decorId: null }], prepare);
    expect(reset.revisions).toHaveLength(3);
    expect(await store.getOwnerAppearance(alice, base.projectId, reset.revisions[0].id)).toEqual([]);
    expect(await store.getReviewedOwnerAppearance(shared.review.id, revisionId)).toEqual([{ partId, ...appearance }]);
    await expect(store.getOwnerAppearanceImage(alice, base.projectId, reset.revisions[0].id, imageSha256)).rejects.toMatchObject({ statusCode: 404 });
    await reviews.revoke(aliceReviewAccess, base.projectId, shared.review.id);
    await expect(store.getReviewedOwnerAppearanceImage(shared.review.id, revisionId, imageSha256)).rejects.toMatchObject({ statusCode: 404 });
    await expect(store.getReviewedOwnerAppearance(shared.review.id, revisionId)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('повторяет команду до проверки состояния импорта и защищает голову от параллельной правки', async () => {
    const base = await importModel();
    const key = randomUUID();
    const prepares = vi.fn(prepare);
    const save = () => store.setImportedAppearance(alice, base.projectId, base.revisionId, key, changes, prepares);
    const [first, replayed] = await Promise.all([save(), save()]);
    expect(first).toEqual(replayed);
    expect(prepares).toHaveBeenCalledTimes(1);
    const head = first.revisions[0].id;
    await expect(store.setImportedAppearance(alice, base.projectId, base.revisionId, key,
      [{ partId, decorId: 'facade-other' }], prepares)).rejects.toMatchObject({ statusCode: 409 });
    await expect(store.setImportedAppearance(alice, base.projectId, base.revisionId, randomUUID(), changes, prepares))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(store.setImportedAppearance(bob, base.projectId, head, randomUUID(), changes, prepares))
      .rejects.toMatchObject({ statusCode: 404 });

    const results = await Promise.allSettled([
      store.setImportedAppearance(alice, base.projectId, head, randomUUID(), [{ partId, decorId: 'facade-another' }], prepares),
      store.setImportedAppearance(alice, base.projectId, head, randomUUID(), [{ partId, decorId: null }], prepares),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')?.reason).toMatchObject({ statusCode: 409 });
    expect(prepares).toHaveBeenCalledTimes(2);
    const current = await store.project(alice, base.projectId);
    const queued = await store.queueImport(alice, { projectId: base.projectId, baseRevisionId: current.revisions[0].id,
      requestKey: randomUUID(), sourceName: 'Новый.skp', sourceFormat: 'skp', source: Buffer.from('new source') });
    expect(queued.status).toBe('queued');
    expect(await save()).toEqual(queued);
    await expect(store.setImportedAppearance(alice, base.projectId, current.revisions[0].id,
      randomUUID(), changes, prepares)).rejects.toMatchObject({ statusCode: 409 });
    expect(prepares).toHaveBeenCalledTimes(2);
    const job = await store.claimImport();
    expect(await store.finishImport(job!, { scene, glb })).toBe(true);
    const replaced = await store.project(alice, base.projectId);
    expect(await store.getOwnerAppearance(alice, base.projectId, replaced.revisions[0].id)).toEqual([]);
    expect((await store.revisionAsset(alice, base.projectId, replaced.revisions[0].id, 'source')).data).toEqual(Buffer.from('new source'));
  });

  it('не смешивает исходные загрузки и откатывает невалидные замороженные данные', async () => {
    const base = await importModel();
    const bad = () => [{ partId, appearance: { ...appearance, imageSha256: 'a'.repeat(64) }, asset }];
    await expect(store.setImportedAppearance(alice, base.projectId, base.revisionId, randomUUID(), changes, bad))
      .rejects.toMatchObject({ statusCode: 422 });
    expect((await store.project(alice, base.projectId)).revisions).toHaveLength(1);
    const replacement = await store.queueImport(alice, { projectId: base.projectId, baseRevisionId: base.revisionId,
      requestKey: randomUUID(), sourceName: 'Новый.b3d', sourceFormat: 'b3d', source: Buffer.from('next native model') });
    const claim = await store.claimImport();
    expect(await store.finishImport(claim!, { scene, glb })).toBe(true);
    const { rows } = await pool.query<{ id: string; import_job_id: string }>(
      'SELECT id, import_job_id FROM cad_revisions WHERE project_id=$1 ORDER BY number', [replacement.id],
    );
    const insert = (job: string, parent: string | null, number: number | null) => pool.query(`
      INSERT INTO cad_revisions (project_id, import_job_id, number, scene, glb, appearance_parent_revision_id, appearance_parent_revision_number)
      VALUES ($1,$2,3,$3,$4,$5,$6)
    `, [base.projectId, job, JSON.stringify(scene), glb, parent, number]);
    await expect(insert(rows[0].import_job_id, null, null)).rejects.toMatchObject({ code: '23505' });
    await expect(insert(rows[0].import_job_id, rows[1].id, 2)).rejects.toMatchObject({ code: '23503' });
    await expect(insert(rows[0].import_job_id, rows[0].id, 1)).rejects.toMatchObject({ code: '23514' });
  });

  it.each(['b3d', 'skp'] as const)('сохраняет открывание %s отдельной редакцией с тем же исходником, GLB и декором', async format => {
    const base = await importModel(alice, format);
    const styled = await store.setImportedAppearance(alice, base.projectId, base.revisionId, randomUUID(), changes, prepare);
    const baseRevisionId = styled.revisions[0].id;
    const shared = await reviews.publish(aliceReviewAccess, base.projectId, baseRevisionId);
    const prepared = vi.fn(prepareMotion);
    const next = await store.setImportedMotion(alice, base.projectId, baseRevisionId, randomUUID(), motionChange, prepared);
    const revisionId = next.revisions[0].id;
    expect(next.revisions).toHaveLength(3);
    expect(prepared).toHaveBeenCalledOnce();
    expect(prepared).toHaveBeenCalledWith(base.scene);
    expect((await store.revisionAsset(alice, base.projectId, revisionId, 'scene')).data).toEqual(prepareMotion(base.scene));
    expect((await store.revisionAsset(alice, base.projectId, revisionId, 'glb')).data).toEqual(glb);
    expect((await store.revisionAsset(alice, base.projectId, revisionId, 'source')).data).toEqual(base.source);
    expect(await store.getOwnerAppearance(alice, base.projectId, revisionId)).toEqual([{ partId, ...appearance }]);
    expect(await store.getOwnerAppearanceImage(alice, base.projectId, revisionId, imageSha256)).toEqual(asset);
    expect((await reviews.guest(shared.token)).revisionId).toBe(baseRevisionId);
    expect(await reviews.asset(shared.token, 'scene')).toEqual(base.scene);
    expect(await store.getReviewedOwnerAppearance(shared.review.id, baseRevisionId)).toEqual([{ partId, ...appearance }]);
    const lineage = await pool.query<{ import_job_id: string; appearance_parent_revision_id: string | null }>(`
      SELECT import_job_id, appearance_parent_revision_id FROM cad_revisions WHERE project_id=$1 ORDER BY number
    `, [base.projectId]);
    expect(new Set(lineage.rows.map(row => row.import_job_id)).size).toBe(1);
    expect(lineage.rows[2].appearance_parent_revision_id).toBe(baseRevisionId);
  });

  it('повторяет открывание без новой сборки и проверяет неизменность головы и очереди', async () => {
    const base = await importModel();
    const decorKey = randomUUID();
    const styled = await store.setImportedAppearance(alice, base.projectId, base.revisionId, decorKey, changes, prepare);
    const baseRevisionId = styled.revisions[0].id;
    const motionKey = randomUUID();
    const prepared = vi.fn(prepareMotion);
    const save = (change = motionChange) => store.setImportedMotion(alice, base.projectId, baseRevisionId, motionKey, change, prepared);
    const [saved, repeated] = await Promise.all([save(), save()]);
    expect(saved).toEqual(repeated);
    expect(await save({ angleDegrees: 90, partIds: [partId], kind: 'door' })).toEqual(saved);
    expect(prepared).toHaveBeenCalledOnce();
    const headId = saved.revisions[0].id;
    await expect(save({ ...motionChange, angleDegrees: 120 })).rejects.toMatchObject({ statusCode: 409 });
    await expect(store.setImportedMotion(alice, base.projectId, headId, decorKey, motionChange, prepared))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(store.setImportedAppearance(alice, base.projectId, headId, motionKey, changes, prepare))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(store.setImportedMotion(bob, base.projectId, headId, randomUUID(), motionChange, prepared))
      .rejects.toMatchObject({ statusCode: 404 });

    const competing = await Promise.allSettled([45, 70].map(angleDegrees => store.setImportedMotion(
      alice, base.projectId, headId, randomUUID(), { ...motionChange, angleDegrees },
      source => prepared(source, angleDegrees),
    )));
    expect(competing.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(competing.find(result => result.status === 'rejected')?.reason).toMatchObject({ statusCode: 409 });
    const current = await store.project(alice, base.projectId);
    expect(current.revisions).toHaveLength(4);
    const queued = await store.queueImport(alice, { projectId: base.projectId, baseRevisionId: current.revisions[0].id,
      requestKey: randomUUID(), sourceName: 'Новый.skp', sourceFormat: 'skp', source: Buffer.from('new source') });
    expect(queued.status).toBe('queued');
    expect(await save()).toEqual(queued);
    const neverPrepare = vi.fn(prepare);
    expect(await store.setImportedAppearance(alice, base.projectId, base.revisionId, decorKey, changes, neverPrepare)).toEqual(queued);
    expect(neverPrepare).not.toHaveBeenCalled();
    await expect(store.setImportedMotion(alice, base.projectId, current.revisions[0].id,
      randomUUID(), motionChange, prepared)).rejects.toMatchObject({ statusCode: 409 });
    expect(prepared).toHaveBeenCalledTimes(2);
  });
});
