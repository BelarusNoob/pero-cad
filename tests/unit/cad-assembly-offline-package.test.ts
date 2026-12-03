import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import * as zlib from 'node:zlib';
import Fastify from 'fastify';
import { unzipSync } from 'fflate';
import { expect, it, vi } from 'vitest';
import { createAssemblyDocumentRenderer, materialOptions, type Scene } from '@bazis/web-model';
import { registerCadAssemblyRoutes } from '../../apps/api/src/web/cad-assembly-routes.js';
import type { CadAssemblyStore } from '../../apps/api/src/web/cad-assembly-store.js';
import { buildOfflineAssemblyPackage } from '../../apps/api/src/web/cad-offline-package.js';
import type { CadStore } from '../../apps/api/src/web/cad-store.js';
import type { AssemblyDocumentScope, AssemblyDocumentView } from '../../packages/web-model/src/assembly-document-types.js';
import {
  isOfflineAssemblySvgPath, offlineArchiveFormatHeader, offlineAssemblyPath, offlineAssemblySvgByteLimit,
  offlineChunkBytes, offlineGzipAssemblySvg, offlineManifestPath, type OfflineAssignment, type OfflineManifest,
} from '../../packages/web-model/src/assembly-offline-contract.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';

vi.mock('@bazis/web-model', async importOriginal => {
  const actual = await importOriginal<typeof import('@bazis/web-model')>();
  return { ...actual, createAssemblyDocumentRenderer: vi.fn(actual.createAssemblyDocumentRenderer) };
});

const assignment: OfflineAssignment = {
  id: '550e8400-e29b-41d4-a716-446655440000',
  projectId: '550e8400-e29b-41d4-a716-446655440001',
  projectName: 'Контрольный шкаф',
  revision: { id: '550e8400-e29b-41d4-a716-446655440002', number: 12 },
  assignedAt: '2026-12-03T08:00:00.000Z',
};
const scene: Scene = { name: assignment.projectName, units: 'mm', modules: [{ id: 'case', name: 'Шкаф' }],
  materials: materialOptions(), bounds: { min: [0, 0, 0], max: [600, 400, 18] },
  panels: [{ id: 'case/shelf', moduleId: 'case', name: 'Полка', role: 'shelf', materialId: 'board-oak', plane: 'xy',
    min: [0, 0, 0], max: [600, 400, 18], holes: [{ face: 'min', center: [100, 100], diameter: 8, depth: 10 }], edges: [] }],
};
const glb = makeGlb(scene);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const readManifest = (files: Record<string, Uint8Array>) =>
  JSON.parse(Buffer.from(files[offlineManifestPath]).toString('utf8')) as OfflineManifest;

it('сжимает только сборочные SVG по запросу и хеширует фактические байты в манифесте', async () => {
  const store = {
    getForAssembler: vi.fn().mockResolvedValue(assignment),
    asset: vi.fn(async (_session: string, _key: string, _revisionId: string, kind: string) => kind === 'glb' ? glb : scene),
  } as unknown as CadAssemblyStore;
  const cad = { getAssignedOwnerAppearance: async () => [] } as unknown as CadStore;
  const app = Fastify();
  registerCadAssemblyRoutes(app, { store, cad, requireMaster: async () => 'organization', requireAssembler: async () => 'session' });
  const url = `/assembly/assignments/${assignment.id}/revisions/${assignment.revision.id}/offline`;
  try {
    const raw = await app.inject({ url });
    const unknown = await app.inject({ url, headers: { [offlineArchiveFormatHeader]: `${offlineGzipAssemblySvg}-unknown` } });
    const gzip = await app.inject({ url, headers: { [offlineArchiveFormatHeader]: offlineGzipAssemblySvg } });
    for (const response of [raw, unknown, gzip]) {
      expect(response.statusCode).toBe(200);
      expect(response.headers).toMatchObject({
        'content-type': 'application/zip', 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex, nofollow',
        'x-pero-revision-id': assignment.revision.id,
      });
      expect(response.headers['content-encoding']).toBeUndefined();
    }
    expect(unknown.rawPayload.equals(raw.rawPayload)).toBe(true);

    const rawFiles = unzipSync(raw.rawPayload);
    const gzipFiles = unzipSync(gzip.rawPayload);
    const rawManifest = readManifest(rawFiles);
    const gzipManifest = readManifest(gzipFiles);
    expect(Object.keys(gzipFiles)).toEqual(Object.keys(rawFiles));
    expect(Object.keys(gzipFiles).at(-1)).toBe(offlineManifestPath);
    expect(gzipManifest.assignment).toEqual(assignment);
    expect(gzipManifest.files.some(({ path }) => isOfflineAssemblySvgPath(path))).toBe(true);
    expect(gzipManifest.files.some(({ path }) => path.startsWith('drawings/') && path.endsWith('.svg'))).toBe(true);
    for (const [index, file] of gzipManifest.files.entries()) {
      const { path, mime, bytes, chunkSha256 } = file;
      if (isOfflineAssemblySvgPath(path)) {
        expect(rawManifest.files[index].mime).toBe('image/svg+xml');
        expect(mime).toBe('application/gzip');
        expect(zlib.gunzipSync(gzipFiles[path]).equals(rawFiles[path])).toBe(true);
        expect(bytes).toBeLessThan(rawManifest.files[index].bytes);
        const content = gzipFiles[path];
        const expected = [];
        for (let offset = 0; offset < content.length; offset += offlineChunkBytes)
          expected.push(digest(content.subarray(offset, offset + offlineChunkBytes)));
        expect(bytes).toBe(content.length);
        expect(chunkSha256).toEqual(expected);
      } else {
        expect(file).toEqual(rawManifest.files[index]);
        expect(Buffer.from(gzipFiles[path]).equals(rawFiles[path])).toBe(true);
      }
    }
    expect(gzip.rawPayload.length).toBeLessThan(raw.rawPayload.length);
    expect(store.getForAssembler).toHaveBeenCalledWith('session', assignment.id);
  } finally {
    await app.close();
  }
});

it('передаёт ZIP назначения с согласованным HTTP-кодированием и прежним SHA-256', async () => {
  const store = {
    getForAssembler: vi.fn().mockResolvedValue(assignment),
    asset: vi.fn(async (_session: string, _key: string, _revisionId: string, kind: string) => kind === 'glb' ? glb : scene),
  } as unknown as CadAssemblyStore;
  const cad = { getAssignedOwnerAppearance: async () => [] } as unknown as CadStore;
  const app = Fastify();
  registerCadAssemblyRoutes(app, { store, cad, requireMaster: async () => 'organization', requireAssembler: async () => 'session' });
  const url = `/assembly/assignments/${assignment.id}/revisions/${assignment.revision.id}/offline`;
  try {
    const format = { [offlineArchiveFormatHeader]: offlineGzipAssemblySvg };
    const raw = await app.inject({ url, headers: format });
    const gzip = await app.inject({ url, headers: { ...format, 'accept-encoding': 'gzip, zstd;q=0.1' } });
    const preferred = await app.inject({ url, headers: { ...format, 'accept-encoding': 'zstd, gzip;q=0.8' } });
    expect(raw.statusCode).toBe(200);
    expect(raw.headers['content-encoding']).toBeUndefined();
    expect(gzip.statusCode).toBe(200);
    expect(gzip.headers).toMatchObject({
      'content-type': 'application/zip', 'content-encoding': 'gzip', 'cache-control': 'private, no-store',
      'x-robots-tag': 'noindex, nofollow', 'x-pero-revision-id': assignment.revision.id,
      'content-disposition': raw.headers['content-disposition'],
    });
    expect(gzip.headers.vary).toMatch(/\baccept-encoding\b/iu);
    expect(gzip.headers['content-length']).toBeUndefined();
    const decoded = zlib.gunzipSync(gzip.rawPayload);
    expect(digest(decoded)).toBe(digest(raw.rawPayload));
    expect(digest(unzipSync(decoded)['model.glb'])).toBe(digest(glb));
    const zstd = typeof zlib.createZstdCompress === 'function';
    expect(preferred.headers['content-encoding']).toBe(zstd ? 'zstd' : 'gzip');
    expect(digest(zstd ? zlib.zstdDecompressSync(preferred.rawPayload) : zlib.gunzipSync(preferred.rawPayload)))
      .toBe(digest(raw.rawPayload));
    expect(store.getForAssembler).toHaveBeenCalledWith('session', assignment.id);
  } finally {
    await app.close();
  }
});

it('сохраняет сборочный лист ровно в пределах 6 МиБ UTF-8 и пропускает лист сверх предела', async () => {
  const start = '<svg xmlns="http://www.w3.org/2000/svg"><title>';
  const end = '</title></svg>';
  const available = offlineAssemblySvgByteLimit - Buffer.byteLength(start + end);
  const atLimit = start + 'я'.repeat(Math.floor(available / 2)) + 'x'.repeat(available % 2) + end;
  const tooLarge = atLimit.replace(end, 'я' + end);
  const scope: AssemblyDocumentScope = { key: 'product', kind: 'product', title: 'Изделие', partIds: ['case/shelf'],
    views: ['bound', 'over', 'missing'].map(key => ({ key, title: key, partIds: ['case/shelf'] })) };
  vi.mocked(createAssemblyDocumentRenderer).mockReturnValueOnce({
    plan: { scopes: [scope], orderNote: '' },
    render: (_scope: AssemblyDocumentScope, view: AssemblyDocumentView) =>
      view.key === 'bound' ? atLimit : view.key === 'over' ? tooLarge : undefined,
  });
  const files = unzipSync(await buffer(buildOfflineAssemblyPackage({ assignment, glb, scene, appearance: [],
    gzipAssemblySvg: true, assertCurrent: async () => {},
    readTexture: async () => { throw new Error('В образце нет текстур.'); },
  })));
  const archived = readManifest(files).files.filter(file => isOfflineAssemblySvgPath(file.path));
  expect(archived.map(file => [file.path, file.mime])).toEqual([[offlineAssemblyPath(0, 0), 'application/gzip']]);
  expect(zlib.gunzipSync(files[offlineAssemblyPath(0, 0)]).length).toBe(offlineAssemblySvgByteLimit);
  expect(files[offlineAssemblyPath(0, 1)]).toBeUndefined();
  expect(files[offlineAssemblyPath(0, 2)]).toBeUndefined();
});
