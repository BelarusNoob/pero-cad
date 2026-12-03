import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { readVerifiedOfflineBundle } from '../../apps/web/src/offline-assembly-bundle';
import {
  offlineAssemblyPath, offlineBundleFormat, offlineChunkBytes, offlineCoreFiles, offlineDrawingPath, offlineManifestPath,
  type OfflineAssignment, type OfflineManifest,
} from '../../packages/web-model/src/assembly-offline-contract';

const assignment: OfflineAssignment = {
  id: '00000000-0000-4000-8000-000000000001', projectId: '00000000-0000-4000-8000-000000000002', projectName: 'Кухня',
  revision: { id: '00000000-0000-4000-8000-000000000003', number: 2 }, assignedAt: '2026-12-03T00:00:00.000Z',
};

function fixture(edit?: (manifest: OfflineManifest) => void, includeManifest = true, extra: Record<string, Uint8Array> = {}) {
  const contents: Record<string, Uint8Array> = {};
  for (const path of offlineCoreFiles) contents[path] = strToU8('{}');
  contents['model.glb'] = new Uint8Array(offlineChunkBytes + 11);
  // Сигнатуры ZIP в самих байтах модели не должны разрывать файл.
  contents['model.glb'].set([0x50, 0x4b, 0x07, 0x08, 0x50, 0x4b, 0x01, 0x02], offlineChunkBytes - 3);
  Object.assign(contents, extra);
  const manifest: OfflineManifest = { format: offlineBundleFormat, assignment, files: Object.entries(contents).map(([path, data]) => ({
    path,
    mime: path === 'model.glb' ? 'model/gltf-binary' : path.endsWith('.svg') ? 'image/svg+xml' : 'application/json',
    bytes: data.length,
    chunkSha256: Array.from({ length: Math.ceil(data.length / offlineChunkBytes) }, (_, index) => createHash('sha256')
      .update(data.subarray(index * offlineChunkBytes, (index + 1) * offlineChunkBytes)).digest('hex')),
  })) };
  edit?.(manifest);
  if (includeManifest) contents[offlineManifestPath] = strToU8(JSON.stringify(manifest));
  return { bytes: zipSync(contents, { level: 0 }), manifest };
}

function response(bytes: Uint8Array, revisionId = assignment.revision.id) {
  let at = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at === bytes.length) { controller.close(); return; }
      const end = Math.min(at + 65539, bytes.length);
      controller.enqueue(bytes.subarray(at, end));
      at = end;
    },
  }), { headers: { 'Content-Type': 'application/zip', 'Content-Length': String(bytes.length), 'X-Pero-Revision-Id': revisionId } });
}

const abortSignal = () => new AbortController().signal;

describe('Поток сохранённого офлайн-комплекта', () => {
  it('проверяет все файлы и складывает модель блоками без разрыва на внутренних сигнатурах ZIP', async () => {
    const { bytes, manifest } = fixture();
    const staged = vi.fn(async (_path: string, _block: number, _bytes: Blob) => {});
    const loaded = await readVerifiedOfflineBundle(response(bytes), assignment, abortSignal(), staged);
    expect(loaded).toEqual(manifest);
    expect(staged.mock.calls.filter(([path]) => path === 'model.glb').map(([, block, blob]) => [block, blob.size]))
      .toEqual([[0, offlineChunkBytes], [1, 11]]);
    expect(staged.mock.calls.some(([path]) => path === offlineManifestPath)).toBe(false);
  });

  it('проверяет SHA сжатого вида сборки и передаёт в хранилище исходные байты gzip', async () => {
    const path = offlineAssemblyPath(7, 2);
    const plain = offlineDrawingPath(1, 'face-a');
    const svg = strToU8('<svg xmlns="http://www.w3.org/2000/svg"><title>Вид сборки</title></svg>');
    const compressed = new Uint8Array(gzipSync(svg));
    const { bytes, manifest } = fixture(value => {
      value.files.find(file => file.path === path)!.mime = 'application/gzip';
    }, true, { [path]: compressed, [plain]: svg });
    const staged = vi.fn(async (_path: string, _block: number, _bytes: Blob) => {});
    await expect(readVerifiedOfflineBundle(response(bytes), assignment, abortSignal(), staged)).resolves.toEqual(manifest);
    const block = staged.mock.calls.find(([file]) => file === path)![2];
    expect(new Uint8Array(await block.arrayBuffer())).toEqual(compressed);
    const plainBlock = staged.mock.calls.find(([file]) => file === plain)![2];
    expect(new Uint8Array(await plainBlock.arrayBuffer())).toEqual(svg);
  });

  it.each(['model.glb', offlineDrawingPath(0, 'face-a')])('запрещает MIME gzip у файла %s', async path => {
    const { bytes } = fixture(value => {
      value.files.find(file => file.path === path)!.mime = 'application/gzip';
    }, true, { [path]: new Uint8Array(gzipSync('данные')) });
    await expect(readVerifiedOfflineBundle(response(bytes), assignment, abortSignal(), async () => {}))
      .rejects.toThrow('Комплект не прошёл проверку целостности.');
  });

  it('отклоняет отсутствие манифеста или файла, неверный SHA-256 и повреждённый каталог', async () => {
    const missing = fixture(undefined, false).bytes;
    const absentCore = fixture(manifest => { manifest.files = manifest.files.slice(1); }).bytes;
    const wrongHash = fixture(manifest => { manifest.files[1].chunkSha256[1] = '0'.repeat(64); }).bytes;
    const intact = fixture().bytes;
    const badDirectory = intact.slice(0, -22);
    for (const bytes of [missing, absentCore, wrongHash, badDirectory]) {
      await expect(readVerifiedOfflineBundle(response(bytes), assignment, abortSignal(), async () => {})).rejects.toThrow();
    }
  });

  it('проверяет заголовок редакции, MIME и отменяет оставшиеся блоки после остановки', async () => {
    const invalidMime = fixture(manifest => { manifest.files[1].mime = 'application/json'; }).bytes;
    await expect(readVerifiedOfflineBundle(response(invalidMime), assignment, abortSignal(), async () => {})).rejects.toThrow();
    const { bytes } = fixture();
    await expect(readVerifiedOfflineBundle(response(bytes, '00000000-0000-4000-8000-000000000004'), assignment, abortSignal(), async () => {})).rejects.toThrow();
    const controller = new AbortController();
    const write = vi.fn(async () => { controller.abort(); });
    await expect(readVerifiedOfflineBundle(response(bytes), assignment, controller.signal, write)).rejects.toHaveProperty('name', 'AbortError');
    expect(write).toHaveBeenCalledOnce();
  });
});
