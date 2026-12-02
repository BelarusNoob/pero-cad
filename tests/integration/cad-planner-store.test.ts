import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PlannerProjection } from '../../apps/api/src/web/cad-planner-store.js';
import { CadPlannerStore } from '../../apps/api/src/web/cad-planner-store.js';
import { CadReviewStore } from '../../apps/api/src/web/cad-review-store.js';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { PlannerSnapshot } from '../../packages/web-model/src/planner-room.js';
import type { Scene } from '../../packages/web-model/src/spec.js';

const connectionString = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const alice = 'employee:planner-alice';
const bob = 'employee:planner-bob';
const aliceReviewAccess = { ownerKey: alice, canUsePlanner: true };
const bobReviewAccess = { ownerKey: bob, canUsePlanner: true };
const source = Buffer.from('Закрытый исходник B3D');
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

function roomInput(widthMm: number, requestKey = randomUUID()) {
  const snapshot: PlannerSnapshot = {
    schemaVersion: 1,
    room: { widthMm, depthMm: 3200, heightMm: 2700, wallThicknessMm: 100, openings: [{
      id: 'win', kind: 'window', wall: 'back', offsetMm: 350, widthMm: 850, bottomMm: 900, heightMm: 1300,
    }] },
  };
  const projection = structuredClone(scene);
  projection.bounds.max[0] = projection.panels[0].max[0] = widthMm;
  return { snapshot, scene: projection, glb: makeGlb(projection), requestKey };
}

function kitchenInput(widthMm: number) {
  const input = roomInput(widthMm);
  const snapshot: PlannerSnapshot = { ...input.snapshot, blocks: [{
    id: 'cabinet', templateId: 'base-door', templateVersion: 1,
    dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 },
    wall: 'back', offsetMm: 100, elevationMm: 0,
  }] };
  return { ...input, snapshot };
}

describe.skipIf(!connectionString)('хранилище редакций планировщика', () => {
  const schema = `cad_planner_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let imports: CadStore;
  let planner: CadPlannerStore;
  let reviews: CadReviewStore;
  let importedProject: string;
  let importedRevision: string;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString, options: `-c search_path=${schema},pg_catalog` });
    await pool.query('CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const previous = (await readdir(migrations)).filter(file => file.endsWith('.sql') && Number(file.slice(0, 3)) < 17).sort();
    for (const file of previous) {
      await pool.query(await readFile(join(migrations, file), 'utf8'));
      await pool.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    }

    importedProject = randomUUID();
    importedRevision = randomUUID();
    const oldJob = randomUUID();
    await pool.query('INSERT INTO cad_projects (id, owner_key, name) VALUES ($1,$2,$3)', [importedProject, alice, 'Шкаф']);
    await pool.query(`
      INSERT INTO cad_import_jobs (id, project_id, owner_key, request_key, request_hash, source_name, source_format,
        source, status, completed_at)
      VALUES ($1,$2,$3,$4,$5,'Шкаф.b3d','b3d',$6,'ready',clock_timestamp())
    `, [oldJob, importedProject, alice, randomUUID(), createHash('sha256').update(source).digest('hex'), source]);
    await pool.query(`
      INSERT INTO cad_revisions (id, project_id, import_job_id, number, scene, glb) VALUES ($1,$2,$3,1,$4,$5)
    `, [importedRevision, importedProject, oldJob, JSON.stringify(scene), glb]);
    await migrate(pool, migrations);
    imports = new CadStore(pool);
    planner = new CadPlannerStore(pool);
    reviews = new CadReviewStore(pool);
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it('добавляет конструктор, сохраняя исходник и предыдущую редакцию импорта', async () => {
    const asset = await imports.revisionAsset(alice, importedProject, importedRevision, 'source');
    expect(asset.data).toEqual(source);
    expect((await imports.revisionAsset(alice, importedProject, importedRevision, 'glb')).data).toEqual(glb);
    expect((await imports.revisionAsset(alice, importedProject, importedRevision, 'scene')).data).toEqual(scene);
    expect(await imports.list(alice)).toMatchObject([{ id: importedProject, kind: 'import', status: 'ready' }]);
    await expect(planner.project(alice, importedProject)).rejects.toMatchObject({ statusCode: 404 });
    const result = await pool.query(`
      SELECT to_regclass('cad_planner_requests')::text AS requests
    `);
    expect(result.rows).toEqual([{ requests: 'cad_planner_requests' }]);
    const revision = await pool.query('SELECT kind, planner_snapshot FROM cad_revisions WHERE id=$1', [importedRevision]);
    expect(revision.rows).toEqual([{ kind: 'import', planner_snapshot: null }]);
  });

  it('сохраняет независимые 3D-редакции комнаты и возвращает проекты только владельцу', async () => {
    const first = roomInput(3400);
    const firstProject = await planner.create(alice, { ...first, name: 'Кухня' });
    // Имитация INSERT старой версии API, которая пока не знает о режимах проекта.
    await expect(pool.query(
      'INSERT INTO cad_reviews (project_id, revision_id, token_hash) VALUES ($1,$2,$3)',
      [firstProject.id, firstProject.revision.id, Buffer.alloc(32, 23)],
    )).rejects.toMatchObject({ code: '23503' });
    expect(firstProject).toMatchObject({
      kind: 'planner', name: 'Кухня', revision: { number: 1, snapshot: first.snapshot },
    });
    const baseRevisionId = firstProject.revision.id;
    const next = roomInput(3500);
    const updated = await planner.revise(alice, firstProject.id, { ...next, baseRevisionId });
    expect(updated).toMatchObject({ revision: { number: 2, snapshot: next.snapshot } });
    expect(await planner.project(alice, firstProject.id)).toEqual(updated);
    expect(await planner.list(alice)).toMatchObject([{ id: firstProject.id, kind: 'planner', name: 'Кухня' }]);
    expect(await planner.list(bob)).toEqual([]);
    expect(await planner.revisionAsset(alice, firstProject.id, baseRevisionId, 'scene')).toEqual(first.scene);
    expect(await planner.revisionAsset(alice, firstProject.id, baseRevisionId, 'glb')).toEqual(first.glb);
    expect(await planner.revisionAsset(alice, firstProject.id, updated.revision.id, 'glb')).toEqual(next.glb);
    await expect(planner.project(bob, firstProject.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.revisionAsset(bob, firstProject.id, baseRevisionId, 'scene')).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.revisionAsset(alice, firstProject.id, importedRevision, 'glb')).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.revise(bob, firstProject.id, { ...roomInput(3600), baseRevisionId }))
      .rejects.toMatchObject({ statusCode: 404 });
    expect((await imports.list(alice)).map(project => project.id)).toEqual([importedProject]);
    expect((await pool.query('SELECT id FROM cad_import_jobs WHERE project_id=$1', [firstProject.id])).rows).toEqual([]);
  });

  it('читает снимок указанной базовой редакции и проверяет владельца и проект', async () => {
    const first = roomInput(3600);
    const project = await planner.create(alice, { ...first, name: 'Комната с окном' });
    const baseRevisionId = project.revision.id;
    const next = roomInput(3700);
    const edited = await planner.revise(alice, project.id, { ...next, baseRevisionId });
    const older = await planner.revisionSnapshot(alice, project.id, baseRevisionId);
    expect(older).toEqual(first.snapshot);
    expect(older).not.toHaveProperty('blocks');
    expect(await planner.revisionSnapshot(alice, project.id, edited.revision.id)).toEqual(next.snapshot);
    await expect(planner.revisionSnapshot(bob, project.id, baseRevisionId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.revisionSnapshot(alice, project.id, importedRevision)).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.revisionSnapshot(alice, importedProject, importedRevision)).rejects.toMatchObject({ statusCode: 404 });
    const other = await planner.create(alice, { ...roomInput(3800), name: 'Другой проект' });
    await expect(planner.revisionSnapshot(alice, other.id, baseRevisionId)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('сохраняет блоки как часть снимка и повторяет сохранение комнаты из прежней версии', async () => {
    const project = await planner.create(alice, { ...roomInput(3900), name: 'Комната и блок' });
    const roomOnly = { ...roomInput(3950), baseRevisionId: project.revision.id };
    const previous = await planner.revise(alice, project.id, roomOnly);
    const block = {
      id: 'cabinet-one', templateId: 'base-door' as const, templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 },
      wall: 'back' as const, offsetMm: 600, elevationMm: 0,
    };
    const placed = {
      ...roomInput(3950), baseRevisionId: previous.revision.id,
      snapshot: { ...roomOnly.snapshot, blocks: [block] },
    };
    const arranged = await planner.revise(alice, project.id, placed);
    expect(await planner.revisionSnapshot(alice, project.id, previous.revision.id)).toEqual(roomOnly.snapshot);
    expect(await planner.revisionSnapshot(alice, project.id, arranged.revision.id)).toEqual(placed.snapshot);
    expect(await planner.revise(alice, project.id, roomOnly)).toEqual(arranged);

    const resized = { ...placed.snapshot, blocks: [{ ...block, dimensions: { ...block.dimensions, widthMm: 800 } }] };
    await expect(planner.revise(alice, project.id, { ...placed, snapshot: resized })).rejects.toMatchObject({ statusCode: 409 });
    const updated = await planner.revise(alice, project.id, {
      ...placed, baseRevisionId: arranged.revision.id, requestKey: randomUUID(), snapshot: resized,
    });
    expect(updated.revision.snapshot).toEqual(resized);
    // Старая версия редактора отправляет только комнату даже для обставленной ревизии.
    const oldWriter = { ...roomInput(4100), baseRevisionId: updated.revision.id };
    await expect(planner.revise(alice, project.id, oldWriter)).rejects.toMatchObject({ code: '23514' });
    const intentional = await planner.revise(alice, project.id, {
      ...oldWriter, snapshot: { ...oldWriter.snapshot, blocks: [] },
    });
    expect(intentional.revision.snapshot.blocks).toEqual([]);
    expect(await planner.revisionSnapshot(alice, project.id, arranged.revision.id)).toEqual(placed.snapshot);
  });

  it('возвращает исходную сцену указанной редакции для выгрузки и изолирует её от чужих проектов', async () => {
    const first = roomInput(3600);
    const project = await planner.create(alice, { ...first, name: 'Кухня для экспорта' });
    const baseRevisionId = project.revision.id;
    const next = roomInput(3700);
    const updated = await planner.revise(alice, project.id, { ...next, baseRevisionId });
    expect(await planner.revisionExportSource(alice, project.id, baseRevisionId)).toEqual({
      name: project.name, number: 1, scene: first.scene, b3d: null,
    });
    expect(await planner.revisionExportSource(alice, project.id, updated.revision.id)).toMatchObject({
      number: 2, scene: next.scene, b3d: null,
    });
    await expect(planner.revisionExportSource(bob, project.id, baseRevisionId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.revisionExportSource(alice, project.id, importedRevision)).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.revisionExportSource(alice, importedProject, importedRevision)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('сохраняет первый B3D при параллельной выгрузке и не изменяет ранее сохранённую сцену', async () => {
    const first = roomInput(3600);
    const project = await planner.create(alice, { ...first, name: 'Файл выбранной редакции' });
    const baseRevisionId = project.revision.id;
    const newer = await planner.revise(alice, project.id, { ...roomInput(3800), baseRevisionId });
    const generated = [Buffer.from('BZ85first'), Buffer.from('BZ85second')];
    const saved = await Promise.all(generated.map(bytes => planner.saveRevisionB3d(alice, project.id, baseRevisionId, bytes)));
    expect(saved[0]).toEqual(saved[1]);
    expect(generated).toContainEqual(saved[0]);
    expect(await planner.saveRevisionB3d(alice, project.id, baseRevisionId, Buffer.from('BZ85third'))).toEqual(saved[0]);
    expect(await planner.revisionExportSource(alice, project.id, baseRevisionId)).toEqual({
      name: project.name, number: 1, scene: first.scene, b3d: saved[0],
    });
    expect(await planner.revisionAsset(alice, project.id, baseRevisionId, 'glb')).toEqual(first.glb);
    expect(await planner.revisionSnapshot(alice, project.id, baseRevisionId)).toEqual(first.snapshot);
    expect(await planner.project(alice, project.id)).toEqual(newer);
    expect((await planner.revisionExportSource(alice, project.id, newer.revision.id)).b3d).toBeNull();
  });

  it('не кэширует повреждённый или чужой файл и защищает тип исходной редакции', async () => {
    const project = await planner.create(alice, { ...roomInput(3650), name: 'Проверка кэша' });
    const revisionId = project.revision.id;
    const wrong = [Buffer.from('glTFx'), Buffer.from('BZ85'), Buffer.from([0xc2, 0xda, 0xb8, 0xb5, 1])];
    for (const bytes of wrong) {
      await expect(planner.saveRevisionB3d(alice, project.id, revisionId, bytes)).rejects.toMatchObject({ statusCode: 422 });
    }
    const oversized = Buffer.alloc(32 * 1024 * 1024 + 1);
    oversized.write('BZ85');
    await expect(planner.saveRevisionB3d(alice, project.id, revisionId, oversized)).rejects.toMatchObject({ statusCode: 422 });
    const valid = Buffer.from('BZ85valid');
    await expect(planner.saveRevisionB3d(bob, project.id, revisionId, valid)).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.saveRevisionB3d(alice, project.id, importedRevision, valid)).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.saveRevisionB3d(alice, importedProject, importedRevision, valid)).rejects.toMatchObject({ statusCode: 404 });
    await expect(pool.query('UPDATE cad_revisions SET planner_b3d=$2 WHERE id=$1', [importedRevision, valid]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query('UPDATE cad_revisions SET planner_b3d=$2 WHERE id=$1', [revisionId, wrong[0]]))
      .rejects.toMatchObject({ code: '23514' });
    expect((await planner.revisionExportSource(alice, project.id, revisionId)).b3d).toBeNull();
    expect(await planner.saveRevisionB3d(alice, project.id, revisionId, valid)).toEqual(valid);
  });

  it('публикует только сохранённую редакцию конструктора с мебелью', async () => {
    const empty = await planner.create(alice, { ...roomInput(3600), name: 'Пустое помещение' });
    await expect(reviews.publish(aliceReviewAccess, empty.id, empty.revision.id, true, true)).rejects.toMatchObject({ statusCode: 404 });
    const input = kitchenInput(3600);
    const furnished = await planner.revise(alice, empty.id, { ...input, baseRevisionId: empty.revision.id });
    const { review, token } = await reviews.publish(aliceReviewAccess, furnished.id, furnished.revision.id, true, true);
    expect(await reviews.guest(token)).toEqual({ ...review, name: furnished.name });
    expect(await reviews.asset(token, 'scene')).toEqual(input.scene);
    expect(await reviews.asset(token, 'glb')).toEqual(input.glb);
    await expect(reviews.publish(bobReviewAccess, furnished.id, furnished.revision.id, true)).rejects.toMatchObject({ statusCode: 404 });
    expect((await pool.query('SELECT project_kind FROM cad_reviews WHERE id=$1', [review.id])).rows)
      .toEqual([{ project_kind: 'planner' }]);
  });

  it('перечисляет опубликованные редакции без дублей, включая отозванные ссылки', async () => {
    const first = await planner.create(alice, { ...kitchenInput(3600), name: 'История обзоров' });
    expect(await planner.reviewedRevisions(alice, first.id)).toEqual([]);
    await expect(planner.reviewedRevisions(bob, first.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.reviewedRevisions(alice, randomUUID())).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.reviewedRevisions(alice, importedProject)).rejects.toMatchObject({ statusCode: 404 });
    for (let attempt = 0; attempt < 2; attempt++) {
      const { review } = await reviews.publish(aliceReviewAccess, first.id, first.revision.id);
      await reviews.revoke(aliceReviewAccess, first.id, review.id);
    }

    const second = await planner.revise(alice, first.id, { ...kitchenInput(3700), baseRevisionId: first.revision.id });
    await reviews.publish(aliceReviewAccess, second.id, second.revision.id);
    await planner.revise(alice, second.id, { ...kitchenInput(3800), baseRevisionId: second.revision.id });
    const revision = ({ id, number, createdAt }: typeof first.revision) => ({ id, number, createdAt });
    expect(await planner.reviewedRevisions(alice, second.id)).toEqual([revision(second.revision), revision(first.revision)]);
  });

  it('читает один снимок со сценой и GLB из указанной редакции конструктора', async () => {
    const { requestKey, ...original } = kitchenInput(3600);
    const first = await planner.create(alice, { ...original, requestKey, name: 'Сцена и текстуры редакции' });
    const changed = kitchenInput(4000);
    const current = await planner.revise(alice, first.id, { ...changed, baseRevisionId: first.revision.id });
    expect(await planner.revisionProjection(alice, first.id, first.revision.id)).toEqual(original);
    expect(await planner.revisionProjection(alice, first.id, current.revision.id)).toEqual({
      snapshot: changed.snapshot, scene: changed.scene, glb: changed.glb,
    });
    await expect(planner.revisionProjection(bob, first.id, first.revision.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.revisionProjection(alice, first.id, importedRevision)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('переносит подтверждённый декор из отозванной ссылки в новую редакцию только один раз', async () => {
    const input = kitchenInput(3600);
    const project = await planner.create(alice, { ...input, name: 'Декор кухни' });
    const baseRevisionId = project.revision.id;
    expect(await planner.latestReviewAppearance(alice, project.id, baseRevisionId)).toBeNull();
    const { review, token } = await reviews.publish(aliceReviewAccess, project.id, baseRevisionId, true);
    const choice = { partId: input.scene.panels[0].id, decorId: 'facade-a' };
    const state = await reviews.saveAppearance(token, choice.partId, choice.decorId);
    await reviews.revoke(aliceReviewAccess, project.id, review.id);
    const disabled = await reviews.publish(aliceReviewAccess, project.id, baseRevisionId);
    expect(disabled.review.allowAppearance).toBe(false);
    expect(await reviews.check(token)).toBe(false);
    expect(await planner.latestReviewAppearance(alice, project.id, baseRevisionId)).toEqual({
      reviewId: review.id, revisionId: baseRevisionId, appearanceVersion: state.version, overrides: [choice],
    });
    await expect(planner.latestReviewAppearance(bob, project.id, baseRevisionId)).rejects.toMatchObject({ statusCode: 404 });

    const originalB3d = Buffer.from('BZ85before-appearance');
    await planner.saveRevisionB3d(alice, project.id, baseRevisionId, originalB3d);
    const newScene = structuredClone(input.scene);
    newScene.materials[0].color = '#aa99bb';
    const newGlb = makeGlb(newScene);
    const projectEdit = vi.fn((source: PlannerProjection, choices: readonly { partId: string; decorId: string }[]) => {
      expect(source).toEqual({ snapshot: input.snapshot, scene: input.scene, glb: input.glb });
      expect(choices).toEqual([choice]);
      return { snapshot: { ...source.snapshot, appearance: [...choices] }, scene: newScene, glb: newGlb };
    });
    const request = { baseRevisionId, reviewId: review.id, appearanceVersion: state.version, requestKey: randomUUID() };
    const revised = await planner.applyReviewAppearance(alice, project.id, request, projectEdit);
    expect(revised.revision.number).toBe(2);
    expect(revised.revision.id).not.toBe(baseRevisionId);
    expect(revised.revision.snapshot).toEqual({ ...input.snapshot, appearance: [choice] });
    expect(await planner.applyReviewAppearance(alice, project.id, request, projectEdit)).toEqual(revised);
    expect(projectEdit).toHaveBeenCalledTimes(1);
    expect(await planner.revisionAsset(alice, project.id, revised.revision.id, 'glb')).toEqual(newGlb);
    expect(await planner.revisionExportSource(alice, project.id, baseRevisionId)).toEqual({
      name: project.name, number: 1, scene: input.scene, b3d: originalB3d,
    });
    expect(await planner.revisionAsset(alice, project.id, baseRevisionId, 'glb')).toEqual(input.glb);
    expect(await reviews.asset(disabled.token, 'glb')).toEqual(input.glb);
    await expect(planner.applyReviewAppearance(alice, project.id, { ...request, requestKey: randomUUID() }, projectEdit))
      .rejects.toMatchObject({ statusCode: 409 });
    const oldWriter = { ...input, baseRevisionId: revised.revision.id, requestKey: randomUUID() };
    await expect(planner.revise(alice, project.id, oldWriter)).rejects.toMatchObject({ code: '23514' });
    const clear = { ...oldWriter, snapshot: { ...input.snapshot, appearance: [] } };
    expect((await planner.revise(alice, project.id, clear)).revision.snapshot).toEqual(clear.snapshot);
  });

  it('отклоняет чужой обзор, пустой декор, отсутствие разрешения и устаревшую версию', async () => {
    const input = kitchenInput(3600);
    const project = await planner.create(alice, { ...input, name: 'Проверка переноса' });
    const baseRevisionId = project.revision.id;
    const other = await planner.create(alice, { ...kitchenInput(4100), name: 'Другая кухня' });
    const wrong = await reviews.publish(aliceReviewAccess, other.id, other.revision.id, true);
    const disabled = await reviews.publish(aliceReviewAccess, project.id, baseRevisionId);
    const projectEdit = vi.fn((base: PlannerProjection) => base);
    const request = { baseRevisionId, reviewId: disabled.review.id, appearanceVersion: 0, requestKey: randomUUID() };
    await expect(planner.applyReviewAppearance(bob, project.id, request, projectEdit)).rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.applyReviewAppearance(alice, project.id, { ...request, reviewId: wrong.review.id }, projectEdit))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(planner.applyReviewAppearance(alice, project.id, request, projectEdit)).rejects.toMatchObject({ statusCode: 403 });
    await reviews.revoke(aliceReviewAccess, project.id, disabled.review.id);
    const enabled = await reviews.publish(aliceReviewAccess, project.id, baseRevisionId, true);
    const pending = { ...request, reviewId: enabled.review.id };
    await expect(planner.applyReviewAppearance(alice, project.id, pending, projectEdit)).rejects.toMatchObject({ statusCode: 422 });
    await reviews.saveAppearance(enabled.token, input.scene.panels[0].id, 'facade-b');
    await expect(planner.applyReviewAppearance(alice, project.id, pending, projectEdit)).rejects.toMatchObject({ statusCode: 409 });
    expect(projectEdit).not.toHaveBeenCalled();
    expect(await planner.project(alice, project.id)).toEqual(project);
  });

  it('после конкурентной записи применяет декор, соответствующий запрошенной версии', async () => {
    const input = kitchenInput(3600);
    const project = await planner.create(alice, { ...input, name: 'Параллельное согласование' });
    const baseRevisionId = project.revision.id;
    const { review, token } = await reviews.publish(aliceReviewAccess, project.id, baseRevisionId, true);
    const partId = input.scene.panels[0].id;
    await reviews.saveAppearance(token, partId, 'facade-a');
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      const { rows } = await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await writer.query('UPDATE cad_reviews SET appearance_version=2 WHERE id=$1', [review.id]);
      await writer.query("UPDATE cad_review_appearance SET decor_id='facade-b' WHERE review_id=$1", [review.id]);
      const edit = vi.fn((base: PlannerProjection) => base);
      const applying = planner.applyReviewAppearance(alice, project.id, {
        baseRevisionId, reviewId: review.id, appearanceVersion: 2, requestKey: randomUUID(),
      }, edit);
      void applying.catch(() => undefined);
      await vi.waitFor(async () => {
        const blocked = await pool.query<{ waiting: boolean }>(`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting
        `, [rows[0].pid]);
        expect(blocked.rows[0].waiting).toBe(true);
      }, { timeout: 2_000, interval: 20 });
      await writer.query('COMMIT');
      expect((await applying).revision.number).toBe(2);
      expect(edit).toHaveBeenCalledWith(
        { snapshot: input.snapshot, scene: input.scene, glb: input.glb }, [{ partId, decorId: 'facade-b' }],
      );
    } finally {
      await writer.query('ROLLBACK').catch(() => undefined);
      writer.release();
    }
  });

  it('повторяет тот же запрос и защищает редакцию от параллельной перезаписи', async () => {
    const request = { ...roomInput(3800), name: 'Комната' };
    const both = await Promise.all([planner.create(alice, request), planner.create(alice, request)]);
    expect(both[0]).toEqual(both[1]);
    const { id, revision } = both[0];
    expect(await planner.create(alice, { ...request, snapshot: { room: request.snapshot.room, schemaVersion: 1 } })).toEqual(both[0]);
    await expect(planner.create(alice, { ...request, name: 'Другая комната' })).rejects.toMatchObject({ statusCode: 409 });
    const otherOwner = await planner.create(bob, request);
    expect(otherOwner.id).not.toBe(id);

    const attempts = [
      { ...roomInput(3900), baseRevisionId: revision.id },
      { ...roomInput(4000), baseRevisionId: revision.id },
    ];
    const results = await Promise.allSettled(attempts.map(input => planner.revise(alice, id, input)));
    const winner = results.findIndex(result => result.status === 'fulfilled');
    const lost = results.find(result => result.status === 'rejected');
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(lost?.reason).toMatchObject({ statusCode: 409 });
    const saved = await planner.project(alice, id);
    expect(saved.revision.number).toBe(2);
    expect(await planner.revise(alice, id, attempts[winner])).toEqual(saved);
    await expect(planner.revise(alice, id, { ...attempts[1 - winner], requestKey: attempts[winner].requestKey }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(await planner.create(alice, request)).toEqual(saved);
  });

  it('во время выпуска блокирует новые записи и разрешает точный повтор', async () => {
    const input = { ...roomInput(4100), name: 'Кухня с окном' };
    const existing = await planner.create(alice, input);
    await pool.query('UPDATE web_release_gate SET paused=true WHERE singleton');
    try {
      await expect(planner.create(alice, { ...input, requestKey: randomUUID() })).rejects.toMatchObject({ statusCode: 503 });
      await expect(planner.revise(alice, existing.id, { ...roomInput(4200), baseRevisionId: existing.revision.id }))
        .rejects.toMatchObject({ statusCode: 503 });
      expect(await planner.create(alice, input)).toEqual(existing);
    } finally {
      await pool.query('UPDATE web_release_gate SET paused=false WHERE singleton');
    }
    expect(await planner.project(alice, existing.id)).toEqual(existing);
  });
});
