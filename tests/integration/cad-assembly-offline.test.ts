import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { Unzip, unzipSync } from 'fflate';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { CadObjects } from '../../apps/api/src/web/cad-objects.js';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import type { AssemblyDocumentPlan } from '../../packages/web-model/src/assembly-document-types.js';
import {
  isOfflineFilePath, offlineAssemblyPath, offlineBundleFormat, offlineChunkBytes, offlineCoreFiles, offlineDrawingPath,
  offlineManifestPath, offlineTexturePath, type OfflineAssignment, type OfflineManifest,
} from '../../packages/web-model/src/assembly-offline-contract.js';
import { importB3d } from '../../packages/web-model/src/b3d-import.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { PanelDrawingEntry } from '../../packages/web-model/src/part-drawing-types.js';
import { makeWorkshopB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const assemblerPath = 'assembly/assignments';
const fixturePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRykAAAAASUVORK5CYII=', 'base64');
const textureSha = digest(fixturePng);

type Member = { id: string; ownerKey: string; cookie: string };

function glbWithEmbeddedZipMarkers(glb: Buffer) {
  const jsonEnd = 20 + glb.readUInt32LE(12);
  const doc = JSON.parse(glb.toString('utf8', 20, jsonEnd)) as { buffers: { byteLength: number }[] };
  const bin = Buffer.alloc(offlineChunkBytes + 1024);
  glb.copy(bin, 0, jsonEnd + 8);
  bin.writeUInt32LE(0x08074b50, bin.length - 256);
  bin.writeUInt32LE(0x02014b50, bin.length - 128);
  doc.buffers[0].byteLength = bin.length;
  const json = Buffer.from(JSON.stringify(doc));
  const jsonPadded = Buffer.alloc(Math.ceil(json.length / 4) * 4, 0x20);
  json.copy(jsonPadded);
  const header = Buffer.alloc(20);
  header.write('glTF', 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + jsonPadded.length + 8 + bin.length, 8);
  header.writeUInt32LE(jsonPadded.length, 12);
  header.write('JSON', 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length);
  binHeader.write('BIN', 4);
  return Buffer.concat([header, jsonPadded, binHeader, bin]);
}

function readJson<T>(file: Uint8Array): T {
  return JSON.parse(Buffer.from(file).toString('utf8')) as T;
}

function archiveBytesWithStreamingUnzip(bytes: Buffer, target: string) {
  const chunks: Buffer[] = [];
  let final = false;
  const unzip = new Unzip(file => {
    if (file.name !== target) return;
    file.ondata = (error, data, done) => {
      if (error) throw error;
      chunks.push(Buffer.from(data));
      final ||= done;
    };
    file.start();
  });
  for (let offset = 0; offset < bytes.length; offset += 127_171) {
    const end = Math.min(offset + 127_171, bytes.length);
    unzip.push(bytes.subarray(offset, end), end === bytes.length);
  }
  expect(final).toBe(true);
  return Buffer.concat(chunks);
}

describe.skipIf(!database)('выдача закрытого офлайн-комплекта сборщика через HTTP и PostgreSQL', () => {
  const schema = 'cad_offline_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let objectRoot: string | undefined;
  let base: string;
  let master: Member;
  let assembler: Member;
  let colleague: Member;
  let outsider: Member;
  let pending: Member;
  let projectId: string;
  let firstRevision: string;
  let archivedRevision: string;
  let glb: Buffer;

  async function organization(name: string) {
    const id = randomUUID();
    await pool.query('INSERT INTO web_organizations (id,name) VALUES ($1,$2)', [id, name]);
    return id;
  }

  async function session(account: Pick<Member, 'id' | 'ownerKey'>) {
    const token = randomBytes(32).toString('base64url');
    await pool.query(`
      INSERT INTO web_sessions (token_hash,owner_key,account_id,expires_at)
      VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')
    `, [digest(token), account.ownerKey, account.id]);
    return { ...account, cookie: `pero_web_session=${token}` };
  }

  async function member(label: string, organizationId: string, role: 'master' | 'assembler', mustChange = false) {
    const id = randomUUID();
    const ownerKey = role === 'master' ? `organization:${organizationId}` : `assembler:${id}`;
    await pool.query(`
      INSERT INTO web_accounts (id,organization_id,email,password_hash,email_confirmed_at,role,must_change_password)
      VALUES ($1,$2,$3,'unused-fixture-hash',clock_timestamp(),$4,$5)
    `, [id, organizationId, `${label}@example.test`, role, mustChange]);
    return session({ id, ownerKey });
  }

  function request(route: string, actor?: Member, options: { method?: string; body?: object; headers?: Record<string, string> } = {}) {
    return fetch(`${base}/api/web/${route}`, {
      method: options.method ?? (options.body ? 'POST' : 'GET'),
      headers: { ...(actor && { cookie: actor.cookie }), ...(options.body && { 'Content-Type': 'application/json' }), ...options.headers },
      body: options.body && JSON.stringify(options.body),
    });
  }

  async function assign(revisionId: string) {
    const response = await request(`cad/projects/${projectId}/assignments`, master, {
      body: { assemblerId: assembler.id, revisionId },
    });
    expect(response.status).toBe(201);
    const { assignment } = await response.json() as { assignment: OfflineAssignment };
    return assignment;
  }

  async function revoke(assignment: OfflineAssignment) {
    expect((await request(`cad/projects/${projectId}/assignments/${assignment.id}`, master, { method: 'DELETE' })).status).toBe(204);
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    const alpha = await organization('Первая мастерская комплекта');
    const beta = await organization('Вторая мастерская комплекта');
    [master, assembler, colleague, outsider, pending] = await Promise.all([
      member('offline-master', alpha, 'master'), member('offline-assembler', alpha, 'assembler'),
      member('offline-colleague', alpha, 'assembler'), member('offline-outsider', beta, 'assembler'),
      member('offline-pending', alpha, 'assembler', true),
    ]);
    objectRoot = await mkdtemp(join(tmpdir(), 'pero-offline-assembly-test-'));
    const cad = new CadStore(pool, new CadObjects(objectRoot));
    const bytes = makeWorkshopB3dFixture({ panels: 2, references: 0, omittedCuts: 0 });
    const sourceName = 'Контрольные панели.b3d';
    const project = await cad.queueImport(master.ownerKey, { requestKey: randomUUID(), sourceName, sourceFormat: 'b3d', source: bytes });
    projectId = project.id;
    const job = await cad.claimImport();
    if (!job) throw Error('Не создано задание на контрольный импорт.');
    const scene = importB3d(bytes, sourceName);
    glb = glbWithEmbeddedZipMarkers(makeGlb(scene));
    expect(await cad.finishImport(job, { scene, glb })).toBe(true);
    firstRevision = (await cad.project(master.ownerKey, projectId)).revisions[0]!.id;
    const changes = scene.panels.map(part => ({ partId: part.id, decorId: 'facade-offline-archive-test' }));
    const archived = await cad.setImportedAppearance(master.ownerKey, projectId, firstRevision, randomUUID(), changes, () =>
      changes.map(({ partId, decorId }) => ({
        partId, appearance: { decorId, imageSha256: textureSha, scaleMm: 120, scaleMmY: 240, rotationDeg: 90 },
        asset: { bytes: fixturePng, mimeType: 'image/png' },
      })));
    archivedRevision = archived.revisions[0]!.id;
    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', demoEnabled: false, demoRecipeVersion: 1, invites: new Map(), secureCookies: false,
      cadObjectRoot: objectRoot,
      runtime: {
        demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Проверка комплекта не меняет декор.'); },
        plan: async () => { throw Error('Проверка комплекта не вызывает ИИ.'); },
        exportB3d: async () => { throw Error('Проверка комплекта не экспортирует B3D.'); },
      },
      convertCadImport: async () => { throw Error('Контрольный B3D уже подготовлен.'); },
    }), { prefix: '/api/web' });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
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

  it('публикует стабильный офлайн-ключ только для действующего сборщика и различает коллег', async () => {
    const readKey = async (actor?: Member) => {
      const reply = await request('session', actor);
      expect(reply.status).toBe(200);
      return (await reply.json() as { offlineAssemblerKey?: string }).offlineAssemblerKey;
    };
    const active = await readKey(assembler);
    expect(active).toMatch(/^[a-f0-9]{64}$/u);
    expect(await readKey(await session(assembler))).toBe(active);
    expect(await readKey(colleague)).toMatch(/^[a-f0-9]{64}$/u);
    expect(await readKey(colleague)).not.toBe(active);
    expect(await readKey(pending)).toBeUndefined();
    expect(await readKey(master)).toBeUndefined();
    expect(await readKey()).toBeUndefined();
  });

  it('выдаёт архив точной редакции со сверяемыми файлами и всеми доступными SVG', async () => {
    const assignment = await assign(archivedRevision);
    const view = `${assemblerPath}/${assignment.id}`;
    const revision = `${view}/revisions/${assignment.revision.id}`;
    const response = await request(revision + '/offline', assembler);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/zip');
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(response.headers.get('x-pero-revision-id')).toBe(archivedRevision);
    const payload = Buffer.from(await response.arrayBuffer());
    const archive = unzipSync(payload);
    const manifest = readJson<OfflineManifest>(archive[offlineManifestPath]);
    expect(Object.keys(archive).at(-1)).toBe(offlineManifestPath);
    expect(payload.readUInt32LE(payload.length - 22)).toBe(0x06054b50);
    expect(payload.readUInt16LE(6)).toBe(0);
    expect(manifest.format).toBe(offlineBundleFormat);
    expect(manifest.assignment).toEqual({ id: assignment.id, projectId, projectName: assignment.projectName,
      revision: assignment.revision, assignedAt: assignment.assignedAt });
    expect(manifest.files.map(file => file.path)).toEqual(Object.keys(archive).slice(0, -1));
    for (const file of manifest.files) {
      expect(isOfflineFilePath(file.path)).toBe(true);
      const entry = archive[file.path];
      expect(entry.length).toBe(file.bytes);
      const hashes = [];
      for (let offset = 0; offset < entry.length; offset += offlineChunkBytes) {
        hashes.push(digest(Buffer.from(entry.subarray(offset, offset + offlineChunkBytes))));
      }
      expect(file.chunkSha256).toEqual(hashes);
    }
    expect(Object.keys(archive)).toEqual(expect.arrayContaining(offlineCoreFiles));
    expect(manifest.files.find(file => file.path === 'model.glb')).toMatchObject({
      mime: 'model/gltf-binary', chunkSha256: expect.arrayContaining([digest(glb.subarray(0, offlineChunkBytes))]),
    });
    expect(Buffer.from(archive['model.glb']).equals(glb)).toBe(true);
    expect(archiveBytesWithStreamingUnzip(payload, 'model.glb').equals(glb)).toBe(true);
    expect(Buffer.from(archive[offlineTexturePath(textureSha)])).toEqual(fixturePng);
    expect(manifest.files.filter(file => file.path.startsWith('textures/')).length).toBe(1);
    expect(readJson(archive['appearance.json'])).toEqual(await (await request(revision + '/appearance', assembler)).json());
    expect(readJson(archive['scene.json'])).toEqual(await (await request(revision + '/scene', assembler)).json());
    expect(readJson(archive['production-sheet.json'])).toEqual(await (await request(view + '/production-sheet', assembler)).json());
    const drawingIndex = readJson<{ revisionId: string; parts: PanelDrawingEntry[] }>(archive['drawings/index.json']);
    expect(drawingIndex).toEqual(await (await request(view + '/drawings', assembler)).json());
    expect(drawingIndex.parts).toHaveLength(2);
    for (const [index, panel] of drawingIndex.parts.entries()) {
      for (const kind of ['face-a', 'face-b', 'machining'] as const) {
        expect(archive[offlineDrawingPath(index, kind)]?.length).toBeGreaterThan(0);
      }
      for (const edge of panel.edges) expect(archive[offlineDrawingPath(index, 'edge', edge.index)]?.length).toBeGreaterThan(0);
    }
    const panel = drawingIndex.parts[0];
    const drawing = await request(`${view}/drawings/${encodeURIComponent(panel.partId)}?view=face-a`, assembler);
    expect(Buffer.from(archive[offlineDrawingPath(0, 'face-a')]).toString('utf8')).toBe(await drawing.text());
    const assembly = readJson<{ revisionId: string; plan: AssemblyDocumentPlan }>(archive['assembly/index.json']);
    expect(assembly).toEqual(await (await request(view + '/assembly-documents', assembler)).json());
    const firstScope = assembly.plan.scopes[0];
    const assemblyView = await request(`${view}/assembly-documents/view?scope=${encodeURIComponent(firstScope.key)}&view=${firstScope.views[0].key}`, assembler);
    expect(Buffer.from(archive[offlineAssemblyPath(0, 0)]).toString('utf8')).toBe(await assemblyView.text());
    await revoke(assignment);
  });

  it('отказывает гостю, другим сборщикам, старой редакции после переназначения и отозванному назначению', async () => {
    const assignment = await assign(firstRevision);
    const offline = (revisionId: string) => `${assemblerPath}/${assignment.id}/revisions/${revisionId}/offline`;
    const review = await request(`cad/projects/${projectId}/review`, master, { body: { revisionId: firstRevision } });
    expect(review.status).toBe(201);
    const { token, review: publication } = await review.json() as { token: string; review: { id: string } };
    const guest = { Authorization: 'Bearer ' + token, 'X-Pero-Review-Id': publication.id };
    expect((await request(offline(firstRevision), undefined, { headers: guest })).status).toBe(401);
    expect((await request(offline(firstRevision), master)).status).toBe(403);
    expect((await request(offline(firstRevision), pending)).status).toBe(403);
    expect((await request(offline(firstRevision), colleague)).status).toBe(404);
    expect((await request(offline(firstRevision), outsider)).status).toBe(404);
    expect((await request(offline(archivedRevision), assembler)).status).toBe(404);
    const replaced = await assign(archivedRevision);
    expect(replaced.id).toBe(assignment.id);
    expect((await request(offline(firstRevision), assembler)).status).toBe(404);
    const active = await request(offline(archivedRevision), assembler);
    expect(active.status).toBe(200);
    await active.body?.cancel();
    await revoke(replaced);
    expect((await request(offline(archivedRevision), assembler)).status).toBe(404);
  });
});
