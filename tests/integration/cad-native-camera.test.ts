import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeWebMaterial, compileWebModel, defaultDecorCatalog, demoWebSpec, materialOptions } from '@bazis/web-model';
import type { CadNativeCameraReader } from '../../apps/api/src/web/cad-import-process.js';
import { CadObjects } from '../../apps/api/src/web/cad-objects.js';
import { CadStore, type CadProject } from '../../apps/api/src/web/cad-store.js';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { Scene } from '../../packages/web-model/src/spec.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const api = '/api/web';
const referenceView: NonNullable<Scene['referenceView']> = {
  direction: [0, .6, .8], flipDepth: true, perspectiveOnly: true,
};
const savedReference: NonNullable<Scene['referenceView']> = { direction: [.8, .6, 0], flipDepth: false };
const seededScene: Scene = {
  units: 'mm', name: 'Контрольный шкаф', modules: [{ id: 'm', name: 'Шкаф' }],
  bounds: { min: [0, 0, 0], max: [100, 100, 36] },
  materials: [{ id: 'board', name: 'Дуб', kind: 'board', color: '#b9b6b1', unit: 'м²', thickness: 16 }],
  panels: Array.from({ length: 2 }, (_, index) => ({
    id: 'b3d-' + (index + 1), moduleId: 'm', name: 'Панель ' + (index + 1), plane: 'xy', role: 'panel',
    materialId: 'board', min: [0, 0, index * 20], max: [100, 100, index * 20 + 16], edges: [], holes: [],
  })),
  motions: [{ id: 'drawer', label: 'Ящик', kind: 'drawer', base: 0,
    tracks: [{ type: 'slide', partIds: ['b3d-1'], offset: [0, 0, 45] }] }],
};
const glb = makeGlb(seededScene);
const original = Buffer.from('BZ85 контрольный источник камеры');
const noCamera = Buffer.from('BZ85 источник без камеры');
const corrupt = Buffer.from('BZ85 повреждённый источник');
const concurrentRead = Buffer.from('BZ85 источник меняется после чтения');
const concurrentRevision = Buffer.from('BZ85 редакция меняется после чтения');
const revokedSessionSource = Buffer.from('BZ85 сеанс отозван после чтения');

describe.skipIf(!database)('повторное чтение сохранённого ракурса B3D', () => {
  const schema = 'cad_native_camera_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let objectRoot: string | undefined;
  let inline: CadStore;
  let master: { owner: string; memberId: string; cookie: string };
  let colleague: typeof master;
  let assembler: typeof master;
  let old: CadProject;
  let without: CadProject;
  let withSavedCamera: CadProject;
  let fresh: CadProject;
  let damaged: CadProject;
  let changed: CadProject;
  let moved: CadProject;
  let revoked: CadProject;
  let twoSessions: CadProject;
  let waitingLock: CadProject;
  let skp: CadProject;
  let held: { source: Buffer; start: ReturnType<typeof Promise.withResolvers<void>>;
    finish: ReturnType<typeof Promise.withResolvers<void>> } | undefined;

  const readCadNativeCamera = vi.fn<CadNativeCameraReader>(async source => {
    const bytes = Buffer.isBuffer(source) ? source : await buffer(source);
    if (held?.source.equals(bytes)) {
      held.start.resolve();
      await held.finish.promise;
    }
    if (bytes.equals(corrupt)) return { error: 'Повреждён документ B3D.' };
    return { referenceView: bytes.equals(noCamera) ? null : referenceView };
  });

  async function organization(name: string) {
    const id = randomUUID();
    await pool.query('INSERT INTO web_organizations (id,name) VALUES ($1,$2)', [id, name]);
    return id;
  }

  async function member(label: string, organizationId: string, role: 'master' | 'assembler') {
    const memberId = randomUUID();
    const owner = role === 'master' ? 'organization:' + organizationId : 'assembler:' + memberId;
    const token = randomBytes(32).toString('base64url');
    await pool.query('INSERT INTO web_accounts (id,organization_id,email,password_hash,email_confirmed_at,role) ' +
      "VALUES ($1,$2,$3,'unused-fixture-hash',clock_timestamp(),$4)", [memberId, organizationId, label + '@example.test', role]);
    await pool.query('INSERT INTO web_sessions (token_hash,owner_key,account_id,expires_at) ' +
      "VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')", [digest(token), owner, memberId]);
    return { owner, memberId, cookie: 'pero_web_session=' + token };
  }

  async function seed(cad: CadStore, bytes: Buffer, format: 'b3d' | 'skp',
    options: { nativeMotionsRead?: true; nativeCameraRead?: true; project?: CadProject; scene?: Scene } = {}) {
    const { project, scene = seededScene, ...markers } = options;
    const queued = await cad.queueImport(master.owner, {
      requestKey: randomUUID(), sourceName: 'Контроль.' + format, sourceFormat: format, source: bytes,
      ...(project && { projectId: project.id, baseRevisionId: project.revisions[0].id }),
    });
    const job = await cad.claimImport();
    if (!job) throw Error('Не создано контрольное задание.');
    expect(await cad.finishImport(job, { ...markers, scene, glb })).toBe(true);
    return cad.project(master.owner, queued.id);
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new pg.Pool({ connectionString: database, options: '-c search_path=' + schema + ',pg_catalog' });
    await migrate(pool, migrations);
    const alpha = await organization('Мастерская камеры');
    const beta = await organization('Другая мастерская');
    [master, colleague, assembler] = await Promise.all([
      member('camera-master', alpha, 'master'), member('camera-outsider', beta, 'master'), member('camera-assembler', alpha, 'assembler'),
    ]);
    objectRoot = await mkdtemp(join(tmpdir(), 'pero-native-camera-http-'));
    const objects = new CadObjects(objectRoot);
    await objects.prepare();
    inline = new CadStore(pool);
    old = await seed(new CadStore(pool, objects), original, 'b3d', { nativeMotionsRead: true });
    without = await seed(inline, noCamera, 'b3d');
    withSavedCamera = await seed(new CadStore(pool, objects), original, 'b3d',
      { scene: { ...seededScene, referenceView: savedReference } });
    fresh = await seed(inline, noCamera, 'b3d', { nativeCameraRead: true });
    damaged = await seed(inline, corrupt, 'b3d');
    changed = await seed(inline, concurrentRead, 'b3d');
    moved = await seed(inline, concurrentRevision, 'b3d');
    revoked = await seed(inline, revokedSessionSource, 'b3d');
    twoSessions = await seed(inline, revokedSessionSource, 'b3d');
    waitingLock = await seed(inline, revokedSessionSource, 'b3d');
    skp = await seed(inline, Buffer.from('SKP контроль другого формата'), 'skp', { nativeCameraRead: true });

    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', cadObjectRoot: objectRoot, demoEnabled: false, demoRecipeVersion: 1, secureCookies: false,
      invites: new Map(),
      runtime: {
        demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Декор конструктора в этой проверке не меняется.'); },
        plan: async () => { throw Error('Планировщик в этой проверке не используется.'); },
        exportB3d: async () => { throw Error('Исходник не пересохраняется.'); },
      },
      convertCadImport: async () => { throw Error('Полный импорт для чтения ракурса не требуется.'); },
      readCadNativeCamera,
    }), { prefix: api });
  });

  beforeEach(() => { readCadNativeCamera.mockClear(); });

  afterAll(async () => {
    held?.finish.resolve();
    await app?.close();
    if (objectRoot) await rm(objectRoot, { recursive: true, force: true });
    await pool?.end();
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
      await admin.end();
    }
  });

  const projectPath = (project: CadProject) => api + '/cad/projects/' + project.id;
  const asset = (project: CadProject, revisionId: string, name: string) =>
    app!.inject({ url: projectPath(project) + '/revisions/' + revisionId + '/' + name, headers: { cookie: master.cookie } });
  const readNative = (project: CadProject, baseRevisionId = project.revisions[0].id, cookie = master.cookie) =>
    app!.inject({ method: 'POST', url: projectPath(project) + '/native-camera', headers: { cookie }, payload: { baseRevisionId } });

  it('создаёт одну редакцию и сохраняет публикацию, комментарий и назначение', async () => {
    const originalId = old.revisions[0].id;
    const decor = defaultDecorCatalog().page({ limit: 1 }).items[0];
    const styled = await app!.inject({ method: 'POST', url: projectPath(old) + '/appearance',
      headers: { cookie: master.cookie, 'idempotency-key': randomUUID() },
      payload: { baseRevisionId: originalId, changes: [{ partId: 'b3d-1', decorId: decor.id }] },
    });
    expect(styled.statusCode, styled.body).toBe(201);
    const base: CadProject = styled.json().project;
    const baseId = base.revisions[0].id;
    const appearance = (await asset(base, baseId, 'appearance')).json();
    const publication = await app!.inject({ method: 'POST', url: projectPath(base) + '/review',
      headers: { cookie: master.cookie }, payload: { revisionId: baseId, allowComments: true } });
    expect(publication.statusCode, publication.body).toBe(201);
    const { token, review } = publication.json();
    const reviewHeaders = { authorization: 'Bearer ' + token, 'x-pero-review-id': review.id };
    const comment = await app!.inject({ method: 'POST', url: api + '/cad/review/comments',
      headers: { ...reviewHeaders, 'idempotency-key': randomUUID() },
      payload: { partId: 'b3d-1', text: 'Уточнить вид фасада.',
        view: { position: [.2, .2, .3], target: [.05, .05, .01], up: [0, 1, 0], zoom: 1 } },
    });
    expect(comment.statusCode, comment.body).toBe(200);
    const assignment = await app!.inject({ method: 'POST', url: projectPath(base) + '/assignments',
      headers: { cookie: master.cookie }, payload: { assemblerId: assembler.memberId, revisionId: baseId } });
    expect(assignment.statusCode, assignment.body).toBe(201);

    expect((await readNative(base, originalId)).statusCode).toBe(409);
    expect(readCadNativeCamera).not.toHaveBeenCalled();
    const [first, second] = await Promise.all([readNative(base), readNative(base)]);
    expect(first.statusCode, first.body).toBe(200);
    expect(second.statusCode, second.body).toBe(200);
    const next: CadProject = first.json().project;
    expect(second.json().project).toEqual(next);
    expect(readCadNativeCamera).toHaveBeenCalledTimes(1);
    expect(Buffer.isBuffer(readCadNativeCamera.mock.calls[0][0])).toBe(false);
    expect(next.revisions).toHaveLength(base.revisions.length + 1);
    expect(next.revisions.every(revision => revision.nativeCameraRead && revision.nativeMotionsRead)).toBe(true);
    const revision = next.revisions[0].id;
    expect((await asset(next, revision, 'scene')).json()).toEqual({ ...seededScene, referenceView });
    expect((await asset(next, revision, 'appearance')).json()).toEqual(appearance);
    expect((await asset(next, revision, 'glb')).rawPayload).toEqual(glb);
    expect((await asset(next, revision, 'source')).rawPayload).toEqual(original);
    const published = await app!.inject({ url: api + '/cad/review/scene', headers: reviewHeaders });
    expect(published.statusCode, published.body).toBe(200);
    expect(published.json()).toEqual(seededScene);
    const savedComments = await app!.inject({ url: api + '/cad/review/comments', headers: reviewHeaders });
    expect(savedComments.json()).toEqual(comment.json());
    const assigned = await app!.inject({ url: api + '/assembly/assignments/' + assignment.json().assignment.id,
      headers: { cookie: assembler.cookie } });
    expect(assigned.statusCode, assigned.body).toBe(200);
    expect(assigned.json().assignment.revision.id).toBe(baseId);
    expect((await readNative(base)).json().project).toEqual(next);
    expect(readCadNativeCamera).toHaveBeenCalledTimes(1);

    const replacement = await seed(inline, noCamera, 'b3d', { project: next });
    expect((await readNative(replacement, baseId)).statusCode).toBe(409);
    expect(readCadNativeCamera).toHaveBeenCalledTimes(1);
    expect(replacement.revisions[0].nativeCameraRead).toBeUndefined();
  });

  it('помечает старый файл без камеры и не перечитывает штатно проверенный импорт', async () => {
    const empty = await readNative(without);
    expect(empty.statusCode, empty.body).toBe(200);
    const marked: CadProject = empty.json().project;
    expect(marked.revisions).toEqual([{ ...without.revisions[0], nativeCameraRead: true }]);
    expect((await readNative(without)).json().project).toEqual(marked);
    expect(readCadNativeCamera).toHaveBeenCalledTimes(1);

    expect(fresh.revisions[0].nativeCameraRead).toBe(true);
    expect(fresh.revisions[0].nativeMotionsRead).toBeUndefined();
    expect((await readNative(fresh)).json().project).toEqual(fresh);
    expect(readCadNativeCamera).toHaveBeenCalledTimes(1);
  });

  it('сохраняет уже заданный ракурс, не открывая исходный B3D', async () => {
    const open = vi.spyOn(CadObjects.prototype, 'open');
    try {
      const result = await readNative(withSavedCamera);
      expect(result.statusCode, result.body).toBe(200);
      const marked: CadProject = result.json().project;
      expect(marked.revisions).toEqual([{ ...withSavedCamera.revisions[0], nativeCameraRead: true }]);
      const scene = (await asset(marked, marked.revisions[0].id, 'scene')).json<Scene>();
      expect(scene).toEqual({ ...seededScene, referenceView: savedReference });
      expect(open).not.toHaveBeenCalledWith(digest(original.toString()));
      expect(readCadNativeCamera).not.toHaveBeenCalled();
    } finally { open.mockRestore(); }
  });

  it('проверяет роль, организацию и формат прежде чем открыть исходник', async () => {
    expect((await readNative(damaged, damaged.revisions[0].id, '')).statusCode).toBe(401);
    expect((await readNative(damaged, damaged.revisions[0].id, assembler.cookie)).statusCode).toBe(403);
    expect((await readNative(damaged, damaged.revisions[0].id, colleague.cookie)).statusCode).toBe(404);
    expect((await readNative(skp)).statusCode).toBe(415);
    expect(skp.revisions[0].nativeCameraRead).toBeUndefined();
    expect(readCadNativeCamera).not.toHaveBeenCalled();
  });

  it('после ошибки чтения оставляет редакцию доступной для повтора', async () => {
    const bad = await readNative(damaged);
    expect(bad.statusCode, bad.body).toBe(422);
    expect(await inline.project(master.owner, damaged.id)).toEqual(damaged);
    readCadNativeCamera.mockResolvedValueOnce({ referenceView });
    const repeat = await readNative(damaged);
    expect(repeat.statusCode, repeat.body).toBe(200);
    expect(repeat.json().project.revisions).toHaveLength(2);
    expect(readCadNativeCamera).toHaveBeenCalledTimes(2);
  });

  async function anotherMasterSession() {
    const token = randomBytes(32).toString('base64url');
    await pool.query('INSERT INTO web_sessions (token_hash,owner_key,account_id,expires_at) ' +
      "VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')", [digest(token), master.owner, master.memberId]);
    return 'pero_web_session=' + token;
  }

  it('проверяет право записи повторно, если сеанс отозван во время чтения', async () => {
    const cookie = await anotherMasterSession();
    held = { source: revokedSessionSource, start: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() };
    const pending = readNative(revoked, revoked.revisions[0].id, cookie);
    try {
      await Promise.race([held.start.promise, pending.then(result => { throw Error('Чтение не началось. HTTP ' + result.statusCode); })]);
      const logout = await app!.inject({ method: 'DELETE', url: api + '/session', headers: { cookie } });
      expect(logout.statusCode, logout.body).toBe(200);
    } finally { held.finish.resolve(); }
    const result = await pending;
    held = undefined;
    expect(result.statusCode, result.body).toBe(401);
    expect(await inline.project(master.owner, revoked.id)).toEqual(revoked);
    expect((await readNative(revoked)).statusCode).toBe(200);
  });

  it('отзыв первой сессии не отменяет чтение во второй сессии того же владельца', async () => {
    const cookie = await anotherMasterSession();
    const calls = vi.spyOn(CadStore.prototype, 'readNativeCamera');
    held = { source: revokedSessionSource, start: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() };
    const pending = readNative(twoSessions, twoSessions.revisions[0].id, cookie);
    let valid: ReturnType<typeof readNative> | undefined;
    try {
      await Promise.race([held.start.promise, pending.then(result => { throw Error('Чтение не началось. HTTP ' + result.statusCode); })]);
      valid = readNative(twoSessions);
      await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
      const logout = await app!.inject({ method: 'DELETE', url: api + '/session', headers: { cookie } });
      expect(logout.statusCode, logout.body).toBe(200);
    } finally {
      held.finish.resolve();
      calls.mockRestore();
    }
    const [loggedOut, active] = await Promise.all([pending, valid]);
    held = undefined;
    expect(loggedOut.statusCode, loggedOut.body).toBe(401);
    expect(active.statusCode, active.body).toBe(200);
    const project: CadProject = active.json().project;
    expect(project.revisions).toHaveLength(2);
    expect(project.revisions[0].nativeCameraRead).toBe(true);
    expect(readCadNativeCamera).toHaveBeenCalledTimes(2);
  });

  it('проверяет сеанс после ожидания блокировки проекта и не сохраняет результат после выхода', async () => {
    const cookie = await anotherMasterSession();
    const locking = await pool.connect();
    let pending: ReturnType<typeof readNative> | undefined;
    try {
      await locking.query('BEGIN');
      const { rows: [{ pid }] } = await locking.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await locking.query('SELECT id FROM cad_projects WHERE id=$1 FOR UPDATE', [waitingLock.id]);
      pending = readNative(waitingLock, waitingLock.revisions[0].id, cookie);
      const waiting = vi.waitFor(async () => {
        const { rows: [{ blocked }] } = await pool.query<{ blocked: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))) AS blocked', [pid]);
        expect(blocked).toBe(true);
      }, { timeout: 5000, interval: 50 });
      await Promise.race([waiting, pending.then(result => { throw Error('Запись не ждала блокировки. HTTP ' + result.statusCode); })]);
      const logout = await app!.inject({ method: 'DELETE', url: api + '/session', headers: { cookie } });
      expect(logout.statusCode, logout.body).toBe(200);
    } finally {
      try { await locking.query('ROLLBACK'); } finally { locking.release(); }
    }
    const result = await pending;
    expect(result.statusCode, result.body).toBe(401);
    expect(await inline.project(master.owner, waitingLock.id)).toEqual(waitingLock);
  });

  it.each(['source', 'revision'] as const)('повторно проверяет назначение источника после чтения (%s)', async kind => {
    const [project, source] = kind === 'source' ? [changed, concurrentRead] : [moved, concurrentRevision];
    held = { source, start: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() };
    const pending = readNative(project);
    try {
      await Promise.race([held.start.promise, pending.then(result => { throw Error('Чтение не началось. HTTP ' + result.statusCode); })]);
      if (kind === 'source') {
        await pool.query("UPDATE cad_import_jobs SET source=$2 WHERE project_id=$1 AND status='ready'",
          [project.id, Buffer.from('BZ85 проверенный источник заменён')]);
      } else {
        const updated = await app!.inject({ method: 'POST', url: projectPath(project) + '/motions',
          headers: { cookie: master.cookie, 'idempotency-key': randomUUID() },
          payload: { baseRevisionId: project.revisions[0].id, targetId: 'b3d-2', motion: { kind: 'drawer', offset: [0, 0, 50] } },
        });
        expect(updated.statusCode, updated.body).toBe(201);
      }
    } finally { held.finish.resolve(); }
    const result = await pending;
    held = undefined;
    expect(result.statusCode, result.body).toBe(409);
    const active = await inline.project(master.owner, project.id);
    expect(active.revisions).toHaveLength(kind === 'source' ? 1 : 2);
    expect(active.revisions[0].nativeCameraRead).toBeUndefined();
    expect((await asset(active, active.revisions[0].id, 'scene')).json().referenceView).toBeUndefined();
  });
});