import { createHash } from 'node:crypto';
import {
  isOfflineFilePath, offlineBundleByteLimit, offlineBundleFormat, offlineChunkBytes, offlineEntryLimit,
  offlineManifestPath, type OfflineAssignment, type OfflineFile, type OfflineManifest, type OfflineMime,
} from '../../../../packages/web-model/src/assembly-offline-contract.js';
import { WebError } from './types.js';
import { storedZipBytes, streamZip, type ZipMember } from './zip-stream.js';

export type OfflineZipEntry = { path: string; mime: OfflineMime; data: Buffer };

function checkLimits(bytes: number, count: number) {
  if (bytes > offlineBundleByteLimit || count > offlineEntryLimit)
    throw new WebError(413, 'Комплект превышает допустимый размер для работы без сети.');
}

export function checkOfflineZipMinimum(entries: readonly OfflineZipEntry[], extraEntryCount: number) {
  checkLimits(storedZipBytes(entries), entries.length + extraEntryCount + 1);
}

export function streamOfflineZip(
  assignment: OfflineAssignment, entries: AsyncIterable<OfflineZipEntry>, assertCurrent: () => Promise<void>,
) {
  async function* members(): AsyncGenerator<ZipMember> {
    const files: OfflineFile[] = [];
    for await (const { path, mime, data } of entries) {
      if (!isOfflineFilePath(path)) throw new WebError(422, 'Комплект содержит недопустимое имя файла.');
      checkLimits(0, files.length + 2);
      yield { path, data };
      const chunkSha256: string[] = [];
      for (let offset = 0; offset < data.length; offset += offlineChunkBytes)
        chunkSha256.push(createHash('sha256').update(data.subarray(offset, offset + offlineChunkBytes)).digest('hex'));
      files.push({ path, mime, bytes: data.length, chunkSha256 });
    }
    await assertCurrent();
    const manifest: OfflineManifest = { format: offlineBundleFormat, assignment, files };
    yield { path: offlineManifestPath, data: Buffer.from(JSON.stringify(manifest)) };
  }

  return streamZip(members(), { maxBytes: offlineBundleByteLimit, maxEntries: offlineEntryLimit, assertCurrent });
}
