import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { expect, it, vi } from 'vitest';
import { streamOfflineZip, type OfflineZipEntry } from '../../apps/api/src/web/cad-offline-zip.js';
import { readVerifiedOfflineBundle } from '../../apps/web/src/offline-assembly-bundle.js';
import {
  offlineChunkBytes, offlineCoreFiles, offlineManifestPath, type OfflineAssignment,
} from '../../packages/web-model/src/assembly-offline-contract.js';

const assignment: OfflineAssignment = {
  id: '550e8400-e29b-41d4-a716-446655440000',
  projectId: '550e8400-e29b-41d4-a716-446655440001',
  projectName: 'Пробный проект',
  revision: { id: '550e8400-e29b-41d4-a716-446655440002', number: 2 },
  assignedAt: '2026-12-03T08:00:00.000Z',
};

const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

async function archiveBytes(glb: Buffer) {
  async function* entries(): AsyncGenerator<OfflineZipEntry> {
    for (const path of offlineCoreFiles) {
      if (path === 'model.glb') yield { path, mime: 'model/gltf-binary', data: glb };
      else yield { path, mime: 'application/json', data: Buffer.from('{}') };
    }
  }
  const chunks: Buffer[] = [];
  for await (const chunk of streamOfflineZip(assignment, entries(), async () => {})) chunks.push(chunk);
  return Buffer.concat(chunks);
}

it('сохраняет байты офлайн ZIP и SHA-256 блоков GLB с внутренними сигнатурами ZIP', async () => {
  const glb = Buffer.alloc(offlineChunkBytes + 4, 17);
  Buffer.from('504b0708504b0102', 'hex').copy(glb, offlineChunkBytes - 4);
  const bytes = await archiveBytes(glb);
  // SHA-256 исходного офлайн-архива до выделения общего потокового ZIP.
  expect(sha(bytes)).toBe('93f89825c61ceb149f6a9a679dd1989f93dd0f88b8695d6b6f7878ccaa9c0201');
  const archive = unzipSync(bytes);
  expect(Object.keys(archive)).toEqual([...offlineCoreFiles, offlineManifestPath]);
  expect(glb.equals(archive['model.glb'])).toBe(true);

  const response = new Response(new Uint8Array(bytes), { headers: {
    'Content-Type': 'application/zip',
    'X-Pero-Revision-Id': assignment.revision.id,
    'Content-Length': String(bytes.length),
  } });
  const write = vi.fn<(path: string, index: number, blob: Blob) => Promise<void>>().mockResolvedValue(undefined);
  const manifest = await readVerifiedOfflineBundle(response, assignment, new AbortController().signal, write);
  expect(manifest.files.find(file => file.path === 'model.glb')?.chunkSha256).toEqual([
    sha(glb.subarray(0, offlineChunkBytes)), sha(glb.subarray(offlineChunkBytes)),
  ]);
  expect(write.mock.calls.filter(([path]) => path === 'model.glb').map(([, index, blob]) => [index, blob.size]))
    .toEqual([[0, offlineChunkBytes], [1, 4]]);
});

it.each(['gzip', 'zstd'])('проверяет декодированный Fetch архив при HTTP Content-Encoding %s', async encoding => {
  const glb = Buffer.alloc(4096, 17);
  const bytes = await archiveBytes(glb);
  // Fetch возвращает декодированный ZIP, сохраняя исходные заголовки сжатого ответа.
  const response = new Response(new Uint8Array(bytes), { headers: {
    'Content-Type': 'application/zip',
    'X-Pero-Revision-Id': assignment.revision.id,
    'Content-Encoding': encoding,
    'Content-Length': '512',
  } });
  const write = vi.fn<(path: string, index: number, blob: Blob) => Promise<void>>().mockResolvedValue(undefined);
  const manifest = await readVerifiedOfflineBundle(response, assignment, new AbortController().signal, write);
  expect(manifest.files.find(file => file.path === 'model.glb')?.chunkSha256).toEqual([sha(glb)]);
  const block = write.mock.calls.find(([path]) => path === 'model.glb')?.[2];
  expect(block && Buffer.from(await block.arrayBuffer())).toEqual(glb);
});

it.each([undefined, 'identity'])('отклоняет короткую длину ZIP без HTTP-сжатия (%s)', async encoding => {
  const bytes = await archiveBytes(Buffer.alloc(4096, 17));
  const headers = new Headers({
    'Content-Type': 'application/zip',
    'X-Pero-Revision-Id': assignment.revision.id,
    'Content-Length': String(bytes.length - 1),
  });
  if (encoding) headers.set('Content-Encoding', encoding);
  await expect(readVerifiedOfflineBundle(new Response(new Uint8Array(bytes), { headers }), assignment,
    new AbortController().signal, async () => {})).rejects.toThrow('Комплект не прошёл проверку целостности.');
});
