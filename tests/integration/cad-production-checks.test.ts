import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { CadStore, type CadProject } from '../../apps/api/src/web/cad-store.js';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { Scene } from '../../packages/web-model/src/spec.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));

function projection(overlap: boolean) {
  const scene: Scene = {
    name: 'Проверка замкнутых панелей',
    units: 'mm',
    modules: [{ id: 'm', name: 'Модуль' }],
    materials: [{ id: 'board', name: 'Контрольная плита', kind: 'board', unit: 'м²', thickness: 18, color: '#b5a997' }],
    bounds: { min: [0, 0, 0], max: [200, 100, 18] },
    panels: [
      { id: 'left', moduleId: 'm', name: 'Левая', materialId: 'board', role: 'loose', plane: 'xy',
        min: [0, 0, 0], max: [100, 100, 18], edges: [], holes: [] },
      { id: 'right', moduleId: 'm', name: 'Правая', materialId: 'board', role: 'loose', plane: 'xy',
        min: [overlap ? 80 : 100, 0, 0], max: [200, 100, 18], edges: [], holes: [] },
    ],
  };
  return { scene, glb: makeGlb(scene) };
}

describe.skipIf(!database)('проверки деталей по закрытой редакции через HTTP', () => {
  const schema = 'cad_checks_http_' + randomUUID().replaceAll('-', '');
  const invite = () => randomBytes(24).toString('hex');
  const ownerKey = 'employee:checks-owner';
  const ownerInvite = invite();
  const foreignInvite = invite();
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let base: string;
  let ownerCookie: string;
  let foreignCookie: string;
  let project: CadProject;

  async function signIn(token: string) {
    const response = await fetch(base + '/api/web/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
    });
    expect(response.status).toBe(200);
    const cookie = response.headers.getSetCookie().find(value => value.startsWith('pero_web_session='));
    if (!cookie) throw Error('Сессия сотрудника не установлена.');
    return cookie.split(';', 1)[0];
  }

  function checksPath(revisionId: string) {
    return `${base}/api/web/cad/projects/${project.id}/revisions/${revisionId}/production-checks`;
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    const cad = new CadStore(pool);
    const queued = await cad.queueImport(ownerKey, { requestKey: randomUUID(), sourceName: 'Наложение.b3d',
      sourceFormat: 'b3d', source: Buffer.from('Закрытый тестовый исходник') });
    const job = await cad.claimImport();
    if (!job) throw Error('Очередь не приняла контрольную модель.');
    expect(await cad.finishImport(job, projection(true))).toBe(true);
    project = await cad.project(ownerKey, queued.id);
    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', demoEnabled: false, demoRecipeVersion: 1, secureCookies: false,
      invites: new Map([[ownerKey, digest(ownerInvite)], ['employee:checks-foreign', digest(foreignInvite)]]),
      runtime: {
        demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Проверки не меняют декор.'); },
        plan: async () => { throw Error('Проверки не вызывают ИИ.'); },
        exportB3d: async () => { throw Error('Проверки не экспортируют файлы.'); },
      },
      convertCadImport: async () => projection(false),
    }), { prefix: '/api/web' });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
    ownerCookie = await signIn(ownerInvite);
    foreignCookie = await signIn(foreignInvite);
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it('подтверждает положительный объём в старой редакции и исключает касание в новой', async () => {
    const old = project.revisions[0]!;
    const read = async (revision: string) => {
      const response = await fetch(checksPath(revision), { headers: { cookie: ownerCookie } });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      return response.json();
    };
    const first = await read(old.id);
    expect(first).toMatchObject({ revisionId: old.id, result: { findings: expect.arrayContaining([
      expect.objectContaining({ kind: 'overlap', partIds: expect.arrayContaining(['left', 'right']) }),
    ]) } });
    expect(first.result.findings.find((finding: { kind: string }) => finding.kind === 'overlap')?.volumeMm3).toBeCloseTo(36_000, 0);
    const form = new FormData();
    form.set('baseRevisionId', old.id);
    form.set('file', new Blob(['Закрытая модель без наложения']), 'Касание.b3d');
    const queued = await fetch(`${base}/api/web/cad/projects/${project.id}/imports`, { method: 'POST',
      headers: { cookie: ownerCookie, 'Idempotency-Key': randomUUID() }, body: form });
    expect(queued.status).toBe(202);
    const newRevision = await vi.waitFor(async () => {
      const response = await fetch(`${base}/api/web/cad/projects/${project.id}`, { headers: { cookie: ownerCookie } });
      const current = (await response.json() as { project: CadProject }).project;
      expect(current.status).toBe('ready');
      expect(current.revisions[0]).toMatchObject({ number: 2 });
      return current.revisions[0]!.id;
    }, { timeout: 5_000 });
    const latest = await read(newRevision);
    expect(latest).toMatchObject({ revisionId: newRevision,
      result: { checks: expect.arrayContaining([expect.objectContaining({ kind: 'overlap', coverage: 'checked' })]) } });
    expect(latest.result.findings.some((finding: { kind: string }) => finding.kind === 'overlap')).toBe(false);
    expect(await read(old.id)).toEqual(first);
  });

  it('не выдаёт проверки другому владельцу и по гостевой ссылке', async () => {
    const revisionId = project.revisions[0]!.id;
    const foreign = await fetch(checksPath(revisionId), { headers: { cookie: foreignCookie } });
    expect(foreign.status).toBe(404);
    const publication = await fetch(`${base}/api/web/cad/projects/${project.id}/review`, {
      method: 'POST', headers: { cookie: ownerCookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ revisionId }),
    });
    expect(publication.status).toBe(201);
    const { token } = await publication.json() as { token: string };
    const guest = await fetch(checksPath(revisionId), { headers: { Authorization: 'Bearer ' + token } });
    expect(guest.status).toBe(401);
  });
});
