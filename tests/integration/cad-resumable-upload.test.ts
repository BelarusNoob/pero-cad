import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, lstat, mkdtemp, open, rm, truncate, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { Scene } from '../../packages/web-model/src/spec.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const chunkSize = 4 * 1024 * 1024;
const scene: Scene = { units: 'mm', name: 'Проверка транспорта', modules: [], materials: [], panels: [],
  bounds: { min: [0, 0, 0], max: [1, 1, 1] } };
const glb = makeGlb(scene);
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
type UploadView = { id: string; size: number; offset: number; completed: boolean;
  chunks: { offset: number; size: number; sha256: string }[] };

describe.skipIf(!database)('возобновляемые загрузки CAD через HTTP и PostgreSQL', () => {
  const schema = 'cad_resume_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let objectRoot: string | undefined;
  let base: string;
  let alice: string;
  let bob: string;

  async function listen() {
    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      cadObjectRoot: objectRoot, staticRoot: 'apps/web/dist', demoEnabled: false, demoRecipeVersion: 1,
      secureCookies: false, invites: new Map([['employee:alice', digest('test-upload-alice')], ['employee:bob', digest('test-upload-bob')]]),
      runtime: {
        demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw new Error('В проверке загрузки декор не изменяется.'); },
        plan: async () => { throw new Error('В проверке загрузки планировщик не используется.'); },
        exportB3d: async () => { throw new Error('В проверке загрузки экспорт не требуется.'); },
      },
      // Транспорт проверяется на синтетических байтах. Конвертация нативной модели здесь не выполняется.
      convertCadImport: async () => ({ scene, glb }),
    }), { prefix: '/api/web' });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    objectRoot = await mkdtemp(join(tmpdir(), 'pero-resumable-upload-'));
    await listen();
    alice = await login('test-upload-alice');
    bob = await login('test-upload-bob');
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

  function start(body: unknown, key: string = randomUUID(), cookie = alice) {
    return fetch(base + '/api/web/cad/uploads', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    });
  }

  function get(id: string, cookie = alice) {
    return fetch(`${base}/api/web/cad/uploads/${id}`, { headers: { cookie } });
  }

  function chunk(id: string, offset: number, bytes: Uint8Array, cookie = alice) {
    return fetch(`${base}/api/web/cad/uploads/${id}/chunks`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/octet-stream', 'upload-offset': String(offset) },
      body: Uint8Array.from(bytes),
    });
  }

  function complete(id: string, cookie = alice) {
    return fetch(`${base}/api/web/cad/uploads/${id}/complete`, { method: 'POST', headers: { cookie } });
  }

  async function uploadFrom(response: Response, status: number): Promise<UploadView> {
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(status);
    return body.upload;
  }

  async function queuedProject(response: Response): Promise<string> {
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(202);
    return body.project.id;
  }

  function spool(id: string) {
    return join(objectRoot!, '.uploads', id + '.part');
  }

  async function waitRevision(projectId: string, number: number) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const { rows } = await pool.query<{ id: string }>('SELECT id FROM cad_revisions WHERE project_id=$1 AND number=$2',
        [projectId, number]);
      if (rows[0]) return rows[0].id;
      await pause(75);
    }
    throw new Error('Контрольный импорт не завершился.');
  }

  it('возобновляет фиксированные части после перезапуска, защищает владельца и завершает один импорт', async () => {
    const key = randomUUID();
    const request = { sourceName: 'Возобновляемый импорт.b3d', size: chunkSize + 7 };
    const upload = await uploadFrom(await start(request, key), 201);
    expect(upload).toEqual({ id: expect.any(String), offset: 0, size: request.size, chunkSize, chunks: [], completed: false });
    expect(await uploadFrom(await start(request, key), 201)).toEqual(upload);
    expect((await start({ ...request, size: request.size + 1 }, key)).status).toBe(409);
    expect((await get(upload.id, bob)).status).toBe(404);
    expect((await chunk(upload.id, 0, Buffer.alloc(7), bob)).status).toBe(404);
    expect((await complete(upload.id, bob)).status).toBe(404);
    await expect(lstat(spool(upload.id))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await chunk(upload.id, 0, Buffer.alloc(7))).status).toBe(400);

    const bytes = Buffer.alloc(chunkSize, 0x7f);
    const acknowledgements = await Promise.all([chunk(upload.id, 0, bytes), chunk(upload.id, 0, bytes)]);
    const accepted = acknowledgements.find(response => response.status === 200)!;
    const conflict = acknowledgements.find(response => response.status === 409)!;
    expect(await conflict.json()).toMatchObject({ offset: chunkSize });
    const saved = await uploadFrom(accepted, 200);
    expect(saved).toMatchObject({ offset: chunkSize, chunks: [{ offset: 0, size: chunkSize, sha256: sha256(bytes) }] });
    expect((await complete(upload.id)).status).toBe(409);

    await app?.close();
    app = undefined;
    await appendFile(spool(upload.id), 'Хвост незавершённой записи');
    await listen();
    expect(await uploadFrom(await get(upload.id), 200)).toEqual(saved);
    const tail = Uint8Array.from([0, 1, 2, 3, 4, 5, 6]);
    const final = await uploadFrom(await chunk(upload.id, chunkSize, tail), 200);
    expect(final).toMatchObject({ offset: request.size, completed: false });
    expect((await lstat(spool(upload.id))).size).toBe(request.size);
    expect(final.chunks[1]).toEqual({ offset: chunkSize, size: 7, sha256: sha256(tail) });

    const savedFile = await open(spool(upload.id), 'r+');
    try {
      await savedFile.write(Uint8Array.of(255), 0, 1, chunkSize);
      expect((await complete(upload.id)).status).toBe(503);
      expect((await uploadFrom(await get(upload.id), 200)).completed).toBe(false);
    } finally {
      await savedFile.write(tail, 0, tail.length, chunkSize);
      await savedFile.close();
    }

    const projects = await Promise.all([complete(upload.id), complete(upload.id)]).then(responses => Promise.all(responses.map(queuedProject)));
    expect(new Set(projects).size).toBe(1);
    await expect(lstat(spool(upload.id))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await uploadFrom(await get(upload.id), 200)).completed).toBe(true);
    expect((await uploadFrom(await start(request, key), 201)).id).toBe(upload.id);
    const hash = createHash('sha256').update(bytes).update(tail).digest('hex');
    expect((await pool.query('SELECT source_object_sha256 FROM cad_import_jobs WHERE project_id=$1', [projects[0]])).rows)
      .toEqual([{ source_object_sha256: hash }]);
  });

  it('открывает новую сессию с теми же параметрами после истечения срока или утраты спула', async () => {
    const key = randomUUID();
    const request = { sourceName: 'Повтор.skp', size: 1 };
    const first = await uploadFrom(await start(request, key), 201);
    await uploadFrom(await chunk(first.id, 0, Uint8Array.of(7)), 200);
    await pool.query("UPDATE cad_resumable_uploads SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [first.id]);
    expect((await get(first.id)).status).toBe(404);
    expect((await start({ ...request, size: 2 }, key)).status).toBe(409);
    const restarted = await uploadFrom(await start(request, key), 201);
    expect(restarted).toMatchObject({ offset: 0, chunks: [] });
    expect(restarted.id).not.toBe(first.id);
    await expect(lstat(spool(first.id))).rejects.toMatchObject({ code: 'ENOENT' });

    await uploadFrom(await chunk(restarted.id, 0, Uint8Array.of(8)), 200);
    await unlink(spool(restarted.id));
    expect((await get(restarted.id, bob)).status).toBe(404);
    expect((await get(restarted.id)).status).toBe(410);
    const restored = await uploadFrom(await start(request, key), 201);
    expect(restored).toMatchObject({ offset: 0, chunks: [] });
    expect(restored.id).not.toBe(restarted.id);

    await uploadFrom(await chunk(restored.id, 0, Uint8Array.of(9)), 200);
    await truncate(spool(restored.id), 0);
    expect((await get(restored.id)).status).toBe(410);
    const reset = await uploadFrom(await start(request, key), 201);
    expect(reset).toMatchObject({ offset: 0, chunks: [] });
    expect(reset.id).not.toBe(restored.id);
    await expect(lstat(spool(restored.id))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('повторно проверяет базовую редакцию перед постановкой импорта в очередь', async () => {
    const model = { sourceName: 'Версии.b3d', size: 1 };
    const initial = await uploadFrom(await start(model), 201);
    await uploadFrom(await chunk(initial.id, 0, Uint8Array.of(0)), 200);
    const projectId = await queuedProject(await complete(initial.id));
    const baseRevisionId = await waitRevision(projectId, 1);
    const target = { ...model, projectId, baseRevisionId };
    expect((await start(target, randomUUID(), bob)).status).toBe(404);

    const pending = await uploadFrom(await start(target), 201);
    await uploadFrom(await chunk(pending.id, 0, Uint8Array.of(1)), 200);
    const winner = await uploadFrom(await start(target), 201);
    await uploadFrom(await chunk(winner.id, 0, Uint8Array.of(2)), 200);
    expect(await queuedProject(await complete(winner.id))).toBe(projectId);
    await waitRevision(projectId, 2);

    expect((await complete(pending.id)).status).toBe(409);
    expect((await uploadFrom(await get(pending.id), 200)).completed).toBe(false);
    expect((await lstat(spool(pending.id))).size).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM cad_import_jobs WHERE project_id=$1', [projectId])).rows)
      .toEqual([{ count: 2 }]);
  });

  it('переносит 250 МиБ 63 HTTP-частями и сверяет объект потоково', async () => {
    const size = 250 * 1024 * 1024;
    expect((await start({ sourceName: 'Размер.b3d', size: size + 1 })).status).toBe(413);
    const upload = await uploadFrom(await start({ sourceName: 'Проверка 250 МиБ.b3d', size }), 201);
    const data = Buffer.alloc(chunkSize, 0xa5);
    const expected = createHash('sha256');
    let offset = 0;
    let parts = 0;
    while (offset < size) {
      data.writeUInt32LE(parts++);
      const bytes = data.subarray(0, Math.min(chunkSize, size - offset));
      expected.update(bytes);
      const saved = await uploadFrom(await chunk(upload.id, offset, bytes), 200);
      expect(saved.chunks.at(-1)).toEqual({ offset, size: bytes.length, sha256: sha256(bytes) });
      offset += bytes.length;
      expect(saved.offset).toBe(offset);
    }
    expect(parts).toBe(63);

    const projectId = await queuedProject(await complete(upload.id));
    const hash = expected.digest('hex');
    const { rows } = await pool.query('SELECT source IS NULL AS external, source_object_sha256 FROM cad_import_jobs WHERE project_id=$1',
      [projectId]);
    expect(rows).toEqual([{ external: true, source_object_sha256: hash }]);
    const path = join(objectRoot!, hash);
    expect((await lstat(path)).size).toBe(size);
    const actual = createHash('sha256');
    for await (const bytes of createReadStream(path)) actual.update(bytes);
    expect(actual.digest('hex')).toBe(hash);
    await expect(lstat(spool(upload.id))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
