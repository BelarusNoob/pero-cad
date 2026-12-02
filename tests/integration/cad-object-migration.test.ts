import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { buildApp } from '../../apps/api/src/app.js';
import { migrateCadObjects } from '../../apps/api/src/web/cad-object-migration.js';
import { CadObjects } from '../../apps/api/src/web/cad-objects.js';
import { CadReviewStore } from '../../apps/api/src/web/cad-review-store.js';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { Scene } from '../../packages/web-model/src/spec.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const owner = { ownerKey: 'employee:before-object-storage', canUsePlanner: false };
const scene: Scene = {
  units: 'mm', name: 'Шкаф', bounds: { min: [0, 0, 0], max: [600, 720, 16] },
  modules: [{ id: 'cabinet', name: 'Шкаф' }],
  materials: [{ id: 'white', name: 'Белый', color: '#ffffff', kind: 'front', thickness: 16, unit: 'м²' }],
  panels: [{ id: 'cabinet/front', moduleId: 'cabinet', name: 'Фасад', plane: 'xy', role: 'front',
    materialId: 'white', min: [0, 0, 0], max: [600, 720, 16], edges: [], holes: [] }],
};
const glb = makeGlb(scene);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function legacyUpload(tag = 0) {
  return {
    requestKey: randomUUID(), sourceName: `Шкаф-${tag}.b3d`, sourceFormat: 'b3d' as const,
    source: Buffer.from([0x42, 0x5a, 0x38, 0x35, 0, 255, 13, 10, tag]),
  };
}

type StoredFiles = {
  source: Buffer | null;
  scene: Buffer | null;
  glb: Buffer | null;
  source_hash: string | null;
  scene_hash: string | null;
  glb_hash: string | null;
  status: string;
  revision: string;
  owner_key: string;
};

describe.skipIf(!database)('пакетный перенос импортов в объектное хранилище CAD', () => {
  const schema = 'cad_object_transfer_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let root: string | undefined;
  let objects: CadObjects;
  let legacy: CadStore;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    legacy = new CadStore(pool);
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE "${schema}".cad_projects, "${schema}".web_projects RESTART IDENTITY CASCADE`);
    root = await mkdtemp(join(tmpdir(), 'pero-cad-object-transfer-'));
    objects = new CadObjects(join(root, 'objects'));
    await objects.prepare();
  });

  afterEach(async () => {
    if (root) await rm(root, { force: true, recursive: true });
    root = undefined;
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  async function importLegacy(tag = 0) {
    const request = legacyUpload(tag);
    const project = await legacy.queueImport(owner.ownerKey, request);
    const job = await legacy.claimImport();
    if (!job) throw new Error('Контрольный импорт не получен.');
    expect(await legacy.finishImport(job, { scene, glb })).toBe(true);
    const saved = await legacy.project(owner.ownerKey, project.id);
    return { project: project.id, job: job.id, revision: saved.revisions[0].id, source: request.source };
  }

  async function stored(revision: string) {
    const { rows } = await pool.query<StoredFiles>(`
      SELECT j.source, convert_to(r.scene::text,'UTF8') AS scene, r.glb,
             j.source_object_sha256 AS source_hash, r.scene_object_sha256 AS scene_hash, r.glb_object_sha256 AS glb_hash,
             j.status, r.id AS revision, j.owner_key
      FROM cad_revisions r
      JOIN cad_import_jobs j ON j.project_id=r.project_id AND j.id=r.import_job_id
      WHERE r.id=$1
    `, [revision]);
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  async function openGuest(address: URL, publication: string, objectRoot: string) {
    const app = await buildApp({
      cfg: {
        postgres: { host: '', port: 0, database: '', user: '', password: '' },
        apiPort: 0, apiHost: '127.0.0.1', masterKey: 'integration', opencodeUrl: '', publicApiUrl: address.origin,
      },
      pool,
      web: {
        staticRoot: 'apps/web/dist', cadObjectRoot: objectRoot, demoEnabled: false, demoRecipeVersion: 1,
        invites: new Map(), secureCookies: false,
        runtime: {
          demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
          listModels: async () => ({ defaultId: '', models: [] }),
          applyPartDecor: () => { throw new Error('Декор в этой проверке не требуется.'); },
          plan: async () => { throw new Error('Планирование в этой проверке не требуется.'); },
          exportB3d: async () => { throw new Error('Экспорт в этой проверке не требуется.'); },
        },
        convertCadImport: async () => { throw new Error('Проверка читает уже готовый импорт.'); },
      },
    });
    const token = new URLSearchParams(address.hash.slice(1)).get('review');
    const headers = { authorization: `Bearer ${token}`, 'x-pero-review-id': publication };
    try {
      const request = async (path = '') => {
        const reply = await app.inject({ url: '/api/web/cad/review' + path, headers });
        expect(reply.statusCode).toBe(200);
        return reply;
      };
      return {
        metadata: (await request()).json(), scene: (await request('/scene')).json(),
        source: (await request('/source')).rawPayload, glb: (await request('/glb')).rawPayload,
      };
    } finally {
      await app.close();
    }
  }

  it('сохраняет байты, старую ссылку и данные из копии тома после переноса', async () => {
    const model = await importLegacy();
    // Проверяем JSONB, в котором число не представимо без потерь в JavaScript.
    await pool.query(`UPDATE cad_revisions SET scene=scene || jsonb_build_object('probe', $2::numeric) WHERE id=$1`,
      [model.revision, '9007199254740993']);
    const planner = await pool.query<{ id: string }>(`
      INSERT INTO cad_projects (kind,owner_key,name) VALUES ('planner',$1,'Контрольный планировщик') RETURNING id
    `, [owner.ownerKey]);
    await pool.query(`
      INSERT INTO cad_revisions (project_id,kind,number,planner_snapshot,scene,glb)
      VALUES ($1,'planner',1,$2::jsonb,$3,$4)
    `, [planner.rows[0].id, JSON.stringify({ schemaVersion: 1, room: { widthMm: 3000, depthMm: 2000, heightMm: 2500,
      wallThicknessMm: 100, openings: [] } }), scene, glb]);
    await pool.query(`INSERT INTO web_projects (owner_key,name) VALUES ($1,'Прежний архив')`, [owner.ownerKey]);

    const reviews = new CadReviewStore(pool);
    const { token, review } = await reviews.publish(owner, model.project, model.revision);
    await reviews.setDocumentPermissions(owner, model.project, review.id, { allowOriginal: true, allowDrawings: false });
    const address = new URL(`/#review=${token}`, 'http://127.0.0.1');
    const originalRoot = join(root!, 'objects');
    const before = await stored(model.revision);
    expect(before).toMatchObject({ source: model.source, scene: expect.any(Buffer), glb,
      source_hash: null, scene_hash: null, glb_hash: null, status: 'ready' });
    expect(before.scene?.toString('utf8')).toContain('9007199254740993');
    const oldGuest = await openGuest(address, review.id, originalRoot);

    expect(await migrateCadObjects(pool, objects, 1)).toEqual({ sources: 1, revisions: 1, remainingSources: 0, remainingRevisions: 0 });
    const after = await stored(model.revision);
    expect(after).toEqual({
      source: null, scene: null, glb: null,
      source_hash: sha256(model.source), scene_hash: sha256(before.scene!), glb_hash: sha256(glb),
      status: 'ready', revision: model.revision, owner_key: owner.ownerKey,
    });
    expect(await objects.read(after.source_hash!)).toEqual(model.source);
    expect(await objects.read(after.scene_hash!)).toEqual(before.scene);
    expect(await objects.read(after.glb_hash!)).toEqual(glb);
    expect(await migrateCadObjects(pool, objects, 1)).toEqual({ sources: 0, revisions: 0, remainingSources: 0, remainingRevisions: 0 });

    const recovered = join(root!, 'recovered');
    await new CadObjects(recovered).prepare();
    await cp(originalRoot, recovered, { recursive: true });
    expect(await openGuest(address, review.id, recovered)).toEqual(oldGuest);
    expect((await pool.query(`
      SELECT EXISTS (SELECT 1 FROM web_projects WHERE owner_key=$1) AS legacy,
             EXISTS (SELECT 1 FROM cad_revisions WHERE project_id=$2 AND kind='planner' AND scene IS NOT NULL AND glb IS NOT NULL) AS planner
    `, [owner.ownerKey, planner.rows[0].id])).rows[0]).toEqual({ legacy: true, planner: true });
  });

  it('оставляет неперенесённую редакцию в БД после сбоя и продолжает со следующего состояния', async () => {
    const model = await importLegacy();
    const before = await stored(model.revision);
    const corrupt = join(root!, 'objects', sha256(glb));
    await writeFile(corrupt, Buffer.from('Повреждённый GLB'), { flag: 'wx', mode: 0o600 });

    await expect(migrateCadObjects(pool, objects, 1)).rejects.toThrow();
    expect(await stored(model.revision)).toEqual({ ...before, source: null, source_hash: sha256(model.source) });
    const sceneDigest = sha256(before.scene!);
    expect(await objects.read(sceneDigest)).toEqual(before.scene);

    await unlink(corrupt);
    const restarted = new CadObjects(join(root!, 'objects'));
    expect(await migrateCadObjects(pool, restarted, 1)).toEqual({ sources: 0, revisions: 1, remainingSources: 0, remainingRevisions: 0 });
    expect(await stored(model.revision)).toMatchObject({ scene: null, glb: null, scene_hash: sceneDigest, glb_hash: sha256(glb) });
    expect(await restarted.read(sha256(glb))).toEqual(glb);
  });

  it('ограничивает пакет, пропускает заблокированную строку и сохраняет действующую аренду импорта', async () => {
    const first = await importLegacy(1);
    await importLegacy(2);
    const runningProject = await legacy.queueImport(owner.ownerKey, legacyUpload(3));
    const running = await legacy.claimImport();
    const queuedProject = await legacy.queueImport(owner.ownerKey, legacyUpload(4));
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT id FROM cad_import_jobs WHERE id=$1 FOR UPDATE', [first.job]);
      expect(await migrateCadObjects(pool, objects, 1)).toEqual({ sources: 0, revisions: 1, remainingSources: 4, remainingRevisions: 1 });
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    expect(await migrateCadObjects(pool, objects, 1)).toEqual({ sources: 1, revisions: 1, remainingSources: 3, remainingRevisions: 0 });
    expect(await migrateCadObjects(pool, objects, 10)).toEqual({ sources: 2, revisions: 0, remainingSources: 1, remainingRevisions: 0 });
    expect((await pool.query(`
      SELECT status, lease_token, attempts, source IS NOT NULL AS inline, source_object_sha256
      FROM cad_import_jobs WHERE project_id IN ($1,$2) ORDER BY position
    `, [runningProject.id, queuedProject.id])).rows).toEqual([
      { status: 'running', lease_token: running?.leaseToken, attempts: 1, inline: true, source_object_sha256: null },
      { status: 'queued', lease_token: null, attempts: 0, inline: false, source_object_sha256: sha256(legacyUpload(4).source) },
    ]);
  });
});
