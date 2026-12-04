import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { changeWebMaterial, compileWebModel, defaultDecorCatalog, demoWebSpec, materialOptions } from '@bazis/web-model';
import type { CadImportConvert } from '../../apps/api/src/web/cad-import-process.js';
import { CadObjects } from '../../apps/api/src/web/cad-objects.js';
import { CadStore, type CadProject } from '../../apps/api/src/web/cad-store.js';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { importedMotionId } from '../../packages/web-model/src/imported-motion.js';
import type { Motion, Scene } from '../../packages/web-model/src/spec.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const ownerKey = 'employee:alice';
const path = '/api/web/cad';
const materialId = 'b3d-material-1';
const offsets = (distance: number) => [0, 0, distance] as const;
const motion = (target: string, parts: readonly string[], distance: number): Motion => ({
  id: importedMotionId(target), label: 'Контрольный ящик', kind: 'drawer', base: 0,
  tracks: [{ type: 'slide', partIds: [...parts], offset: [...offsets(distance)] }],
});

const seededScene: Scene = {
  units: 'mm', name: 'Контрольные движения', modules: [{ id: 'cabinet', name: 'Шкаф' }],
  bounds: { min: [0, 0, 0], max: [100, 100, 136] },
  materials: [{ id: materialId, name: 'Дуб', kind: 'board', color: '#b9b6b1', unit: 'м²', thickness: 16 }],
  groups: [{ id: 'b3d-90', moduleId: 'cabinet', name: 'Группа' }],
  panels: Array.from({ length: 7 }, (_, index) => ({
    id: 'b3d-' + (index + 1), moduleId: 'cabinet', name: 'Панель ' + (index + 1),
    ...(index === 1 || index === 4 ? { groupId: 'b3d-90' } : {}),
    plane: 'xy', role: 'panel', materialId,
    min: [0, 0, index * 20], max: [100, 100, index * 20 + 16], edges: [], holes: [],
  })),
  motions: [motion('b3d-1', ['b3d-1'], 110), motion('b3d-7', ['b3d-7'], 70)],
  estimatedMotionIds: [importedMotionId('b3d-7')],
};
const originalGlb = makeGlb(seededScene);
const source = Buffer.from('BZ85 контрольный исходник старой редакции');
const incompatibleSource = Buffer.from('BZ85 контрольное несовпадение геометрии');
const raceSource = Buffer.from('BZ85 контроль изменения редакции во время чтения');
const changingSource = Buffer.from('BZ85 контроль замены исходника во время чтения');
const skpSource = Buffer.from('SKP контроль другого формата');

describe.skipIf(!database)('повторное чтение нативных движений B3D', () => {
  const schema = 'cad_native_motions_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let objectRoot: string | undefined;
  let alice: string;
  let bob: string;
  let old: CadProject;
  let fresh: CadProject;
  let incompatible: CadProject;
  let edited: CadProject;
  let changedSource: CadProject;
  let skp: CadProject;

  const raceStarted = Promise.withResolvers<void>();
  const finishRace = Promise.withResolvers<void>();
  const sourceRead = Promise.withResolvers<void>();
  const finishSourceRead = Promise.withResolvers<void>();
  const convert = vi.fn<CadImportConvert>(async job => {
    const bytes = Buffer.isBuffer(job.source) ? job.source : await buffer(job.source);
    if (bytes.equals(raceSource)) {
      raceStarted.resolve();
      await finishRace.promise;
    }
    if (bytes.equals(changingSource)) {
      sourceRead.resolve();
      await finishSourceRead.promise;
    }
    const converted: Scene = {
      ...seededScene,
      panels: seededScene.panels.map(part => part.id !== 'b3d-6' ? part : {
        ...part, min: [0, 0, 101], max: [100, 100, 117],
      }),
      estimatedMotionIds: [importedMotionId('b3d-4')],
      motions: bytes.equals(incompatibleSource) ? [motion('b3d-6', ['b3d-6'], 310)] : [
        motion('b3d-1', ['b3d-1'], 310), motion('b3d-90', ['b3d-2', 'b3d-5'], 320),
        motion('b3d-3', ['b3d-3'], 330), motion('b3d-4', ['b3d-4'], 340), motion('b3d-6', ['b3d-6'], 360),
      ],
    };
    return { scene: converted, glb: makeGlb(converted) };
  });

  async function seed(cad: CadStore, raw: Buffer, sourceFormat: 'b3d' | 'skp' = 'b3d', nativeMotionsRead?: true) {
    const queued = await cad.queueImport(ownerKey, { requestKey: randomUUID(), sourceName: `Контроль.${sourceFormat}`, sourceFormat, source: raw });
    const job = await cad.claimImport();
    if (!job) throw Error('Не создано контрольное задание.');
    expect(await cad.finishImport(job, { scene: seededScene, glb: originalGlb, ...(nativeMotionsRead && { nativeMotionsRead }) })).toBe(true);
    return cad.project(ownerKey, queued.id);
  }

  async function login(token: string) {
    const response = await app!.inject({ method: 'POST', url: '/api/web/session', payload: { token } });
    expect(response.statusCode).toBe(200);
    return response.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    objectRoot = await mkdtemp(join(tmpdir(), 'pero-native-motions-http-'));
    const objects = new CadObjects(objectRoot);
    await objects.prepare();
    const persistent = new CadStore(pool, objects);
    const inline = new CadStore(pool);
    old = await seed(persistent, source);
    fresh = await seed(persistent, Buffer.from('BZ85 контроль нового импорта'), 'b3d', true);
    incompatible = await seed(inline, incompatibleSource);
    edited = await seed(inline, raceSource);
    changedSource = await seed(inline, changingSource);
    skp = await seed(inline, skpSource, 'skp', true);
    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', cadObjectRoot: objectRoot, demoEnabled: false, demoRecipeVersion: 1, secureCookies: false,
      invites: new Map([[ownerKey, digest('test-native-motions-alice')], ['employee:bob', digest('test-native-motions-bob')]]),
      runtime: {
        demo: demoWebSpec, compile: async spec => compileWebModel(spec), materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Декор конструктора в этой проверке не меняется.'); },
        plan: async () => { throw Error('Планировщик в этой проверке не используется.'); },
        exportB3d: async () => { throw Error('Исходник не пересохраняется.'); },
      },
      convertCadImport: convert,
    }), { prefix: '/api/web' });
    alice = await login('test-native-motions-alice');
    bob = await login('test-native-motions-bob');
  });

  afterAll(async () => {
    finishRace.resolve();
    finishSourceRead.resolve();
    await app?.close();
    if (objectRoot) await rm(objectRoot, { recursive: true, force: true });
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  const projectPath = (project: CadProject) => `${path}/projects/${project.id}`;
  const asset = (project: CadProject, revisionId: string, name: string) =>
    app!.inject({ url: `${projectPath(project)}/revisions/${revisionId}/${name}`, headers: { cookie: alice } });
  const readNative = (project: CadProject, baseRevisionId: string, cookie = alice) =>
    app!.inject({ method: 'POST', url: projectPath(project) + '/native-motions', headers: { cookie }, payload: { baseRevisionId } });
  const edit = (project: CadProject, baseRevisionId: string, targetId: string, motion: object | null) =>
    app!.inject({ method: 'POST', url: projectPath(project) + '/motions', headers: { cookie: alice, 'idempotency-key': randomUUID() },
      payload: { baseRevisionId, targetId, motion } });

  it('получает допуск до открытия исходника', async () => {
    const objects = new CadObjects(objectRoot!);
    const open = vi.spyOn(objects, 'open');
    const cad = new CadStore(pool, objects);
    const busy = vi.fn(async () => { throw new Error('Обработчик занят'); });
    const neverConvert = vi.fn<CadImportConvert>();
    await expect(cad.readNativeMotions(ownerKey, old.id, old.revisions[0].id, neverConvert, busy))
      .rejects.toThrow('Обработчик занят');
    expect(busy).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(neverConvert).not.toHaveBeenCalled();
  });

  it('помечает новый импорт B3D и возвращает его при повторном чтении без конвертации', async () => {
    convert.mockClear();
    expect(fresh.revisions[0].nativeMotionsRead).toBe(true);
    const repeat = await readNative(fresh, fresh.revisions[0].id);
    expect(repeat.statusCode, repeat.body).toBe(200);
    expect(repeat.json().project).toEqual(fresh);
    expect(convert).not.toHaveBeenCalled();
    expect((await pool.query('SELECT request_key FROM cad_owner_appearance_requests WHERE project_id=$1', [skp.id])).rows).toEqual([]);
  });

  it('добавляет совместимый нативный ход один раз и сохраняет отмену, правку, декор и опубликованную редакцию', async () => {
    const original = old.revisions[0].id;
    const decor = defaultDecorCatalog().page({ limit: 1 }).items[0];
    const styled = await app!.inject({ method: 'POST', url: projectPath(old) + '/appearance',
      headers: { cookie: alice, 'idempotency-key': randomUUID() },
      payload: { baseRevisionId: original, changes: [{ partId: 'b3d-3', decorId: decor.id }] },
    });
    expect(styled.statusCode, styled.body).toBe(201);
    const reset = await edit(old, styled.json().project.revisions[0].id, 'b3d-1', null);
    expect(reset.statusCode, reset.body).toBe(201);
    const manual = await edit(old, reset.json().project.revisions[0].id, 'b3d-2', { kind: 'drawer', offset: [0, 0, 52] });
    expect(manual.statusCode, manual.body).toBe(201);
    const current: CadProject = manual.json().project;
    const baseId = current.revisions[0].id;
    const before = (await asset(current, baseId, 'scene')).json<Scene>();
    const appearance = (await asset(current, baseId, 'appearance')).json();
    const posted = await app!.inject({ method: 'POST', url: projectPath(current) + '/review', headers: { cookie: alice },
      payload: { revisionId: baseId, allowComments: true } });
    expect(posted.statusCode, posted.body).toBe(201);

    expect((await readNative(current, baseId, bob)).statusCode).toBe(404);
    expect((await readNative(current, original)).statusCode).toBe(409);
    expect(convert).not.toHaveBeenCalled();

    const [first, second] = await Promise.all([readNative(current, baseId), readNative(current, baseId)]);
    expect(first.statusCode, first.body).toBe(200);
    expect(second.statusCode, second.body).toBe(200);
    const next: CadProject = first.json().project;
    expect(second.json().project).toEqual(next);
    expect(next.revisions).toHaveLength(current.revisions.length + 1);
    expect(next.revisions[0].nativeMotionsRead).toBe(true);
    expect(next.revisions[1].nativeMotionsRead).toBe(true);
    expect(convert).toHaveBeenCalledTimes(1);
    expect(Buffer.isBuffer(convert.mock.calls[0][0].source)).toBe(false);

    const rev = next.revisions[0].id;
    const after = (await asset(next, rev, 'scene')).json<Scene>();
    expect(after).toEqual({ ...before, motions: [...before.motions!, motion('b3d-3', ['b3d-3'], 330)] });
    expect((await asset(next, rev, 'appearance')).json()).toEqual(appearance);
    expect((await asset(next, rev, 'glb')).rawPayload).toEqual(originalGlb);
    expect((await asset(next, rev, 'source')).rawPayload).toEqual(source);
    const published = await app!.inject({ url: `${path}/review/scene`, headers: { authorization: 'Bearer ' + posted.json().token } });
    expect(published.statusCode, published.body).toBe(200);
    expect(published.json()).toEqual(before);
    expect((await readNative(next, baseId)).json().project).toEqual(next);
    expect(convert).toHaveBeenCalledTimes(1);
  });

  it('помечает несовместимую геометрию без новой редакции и отклоняет SKP', async () => {
    convert.mockClear();
    const skpResult = await readNative(skp, skp.revisions[0].id);
    expect(skpResult.statusCode, skpResult.body).toBe(415);
    expect(convert).not.toHaveBeenCalled();
    const result = await readNative(incompatible, incompatible.revisions[0].id);
    expect(result.statusCode, result.body).toBe(200);
    const next: CadProject = result.json().project;
    expect(next.revisions).toEqual([{ ...incompatible.revisions[0], nativeMotionsRead: true }]);
    expect((await readNative(next, next.revisions[0].id)).json().project).toEqual(next);
    expect(convert).toHaveBeenCalledTimes(1);
  });

  it('не блокирует ручную правку при конвертации и отклоняет результат старой редакции', async () => {
    const baseId = edited.revisions[0].id;
    const pending = readNative(edited, baseId);
    try {
      await Promise.race([raceStarted.promise, pending.then(result => {
        throw new Error(`Конвертация не началась. HTTP ${result.statusCode}`);
      })]);
      const manual = await edit(edited, baseId, 'b3d-2', { kind: 'drawer', offset: [0, 0, 44] });
      expect(manual.statusCode, manual.body).toBe(201);
      expect(manual.json().project.revisions[0].nativeMotionsRead).toBeUndefined();
    } finally { finishRace.resolve(); }
    const result = await pending;
    expect(result.statusCode, result.body).toBe(409);
    const active = await app!.inject({ url: projectPath(edited), headers: { cookie: alice } });
    expect(active.json().project.revisions).toHaveLength(2);
    expect(active.json().project.revisions[0].nativeMotionsRead).toBeUndefined();
  });

  it('сверяет SHA исходника после конвертации перед сохранением результата', async () => {
    const pending = readNative(changedSource, changedSource.revisions[0].id);
    try {
      await Promise.race([sourceRead.promise, pending.then(result => {
        throw new Error(`Конвертация не началась. HTTP ${result.statusCode}`);
      })]);
      await pool.query('UPDATE cad_import_jobs SET source=$2 WHERE project_id=$1 AND status=\'ready\'',
        [changedSource.id, Buffer.from('BZ85 другие контрольные байты')]);
    } finally { finishSourceRead.resolve(); }
    const result = await pending;
    expect(result.statusCode, result.body).toBe(409);
    const active = await app!.inject({ url: projectPath(changedSource), headers: { cookie: alice } });
    expect(active.json().project.revisions).toEqual(changedSource.revisions);
  });
});
