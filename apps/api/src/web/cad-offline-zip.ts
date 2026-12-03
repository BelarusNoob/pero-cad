import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import {
  isOfflineFilePath, offlineBundleByteLimit, offlineBundleFormat, offlineChunkBytes, offlineEntryLimit,
  offlineManifestPath, type OfflineAssignment, type OfflineFile, type OfflineManifest, type OfflineMime,
} from '../../../../packages/web-model/src/assembly-offline-contract.js';
import { WebError } from './types.js';

export type OfflineZipEntry = { path: string; mime: OfflineMime; data: Buffer };
type ZipRecord = { name: Buffer; size: number; crc: number; offset: number };

const localHeaderBytes = 30;
const directoryHeaderBytes = 46;
const endBytes = 22;
const dosDate = 33;

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});

function crc32(data: Buffer) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(data);
  let value = 0xffffffff;
  for (const byte of data) value = (value >>> 8) ^ crcTable[(value ^ byte) & 255];
  return (~value) >>> 0;
}

function localHeader(file: ZipRecord) {
  // Размер и CRC в заголовке позволяют декодеру читать любые байты сохранённого GLB.
  const header = Buffer.alloc(localHeaderBytes + file.name.length);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(dosDate, 12);
  header.writeUInt32LE(file.crc, 14);
  header.writeUInt32LE(file.size, 18);
  header.writeUInt32LE(file.size, 22);
  header.writeUInt16LE(file.name.length, 26);
  file.name.copy(header, localHeaderBytes);
  return header;
}

function directoryHeader(file: ZipRecord) {
  const header = Buffer.alloc(directoryHeaderBytes + file.name.length);
  header.writeUInt32LE(0x02014b50);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(dosDate, 14);
  header.writeUInt32LE(file.crc, 16);
  header.writeUInt32LE(file.size, 20);
  header.writeUInt32LE(file.size, 24);
  header.writeUInt16LE(file.name.length, 28);
  header.writeUInt32LE(file.offset, 42);
  file.name.copy(header, directoryHeaderBytes);
  return header;
}

function endOfDirectory(count: number, size: number, offset: number) {
  const end = Buffer.alloc(endBytes);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return end;
}

function checkLimits(bytes: number, count: number) {
  if (bytes > offlineBundleByteLimit || count > offlineEntryLimit)
    throw new WebError(413, 'Комплект превышает допустимый размер для работы без сети.');
}

export function checkOfflineZipMinimum(entries: readonly OfflineZipEntry[], extraEntryCount: number) {
  const bytes = entries.reduce((sum, entry) =>
    sum + entry.data.length + localHeaderBytes + directoryHeaderBytes + 2 * entry.path.length, endBytes);
  checkLimits(bytes, entries.length + extraEntryCount + 1);
}

export function streamOfflineZip(
  assignment: OfflineAssignment, entries: AsyncIterable<OfflineZipEntry>, assertCurrent: () => Promise<void>,
) {
  async function* generate() {
    const records: ZipRecord[] = [];
    const files: OfflineFile[] = [];
    const names = new Set<string>();
    let localBytes = 0, directoryBytes = 0;
    let nextAccessCheck = performance.now() + 1_000;

    async function* write(path: string, data: Buffer, manifest = false): AsyncGenerator<Buffer, string[]> {
      if (names.has(path) || (path !== offlineManifestPath && !isOfflineFilePath(path)))
        throw new WebError(422, 'Комплект содержит недопустимое имя файла.');
      const name = Buffer.from(path, 'ascii');
      const nextLocal = localBytes + localHeaderBytes + name.length + data.length;
      const nextDirectory = directoryBytes + directoryHeaderBytes + name.length;
      checkLimits(nextLocal + nextDirectory + endBytes, records.length + (manifest ? 1 : 2));
      const record = { name, size: data.length, crc: crc32(data), offset: localBytes };
      records.push(record);
      names.add(path);
      localBytes = nextLocal;
      directoryBytes = nextDirectory;
      const hashes: string[] = [];
      yield localHeader(record);
      for (let offset = 0; offset < data.length; offset += offlineChunkBytes) {
        if (performance.now() >= nextAccessCheck) {
          await assertCurrent();
          nextAccessCheck = performance.now() + 1_000;
        }
        const chunk = data.subarray(offset, offset + offlineChunkBytes);
        if (!manifest) hashes.push(createHash('sha256').update(chunk).digest('hex'));
        yield chunk;
      }
      return hashes;
    }

    for await (const entry of entries) {
      const chunkSha256 = yield* write(entry.path, entry.data);
      files.push({ path: entry.path, mime: entry.mime, bytes: entry.data.length, chunkSha256 });
    }
    await assertCurrent();
    const manifest: OfflineManifest = { format: offlineBundleFormat, assignment, files };
    yield* write(offlineManifestPath, Buffer.from(JSON.stringify(manifest)), true);
    await assertCurrent();
    yield Buffer.concat(records.map(directoryHeader), directoryBytes);
    yield endOfDirectory(records.length, directoryBytes, localBytes);
  }
  return Readable.from(generate(), { objectMode: false });
}
