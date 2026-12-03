import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { WebError } from './types.js';

export type ZipMember = { path: string; data: Buffer; deflate?: boolean };
type ZipOptions = { maxBytes: number; maxEntries: number; assertCurrent?: () => Promise<void> };
type ZipRecord = {
  name: Buffer; flags: number; method: 0 | 8; crc: number; size: number; packedSize: number; offset: number;
};

const localHeaderBytes = 30;
const directoryHeaderBytes = 46;
const endBytes = 22;
const dosDate = 33;
const blockBytes = 4 * 1024 * 1024;
const maxZip32Bytes = 0xffff_fffe;
const maxZip32Entries = 0xfffe;
const maxNameBytes = 0xffff;
const deflate = promisify(zlib.deflateRaw);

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
  header.writeUInt16LE(file.flags, 6);
  header.writeUInt16LE(file.method, 8);
  header.writeUInt16LE(dosDate, 12);
  header.writeUInt32LE(file.crc, 14);
  header.writeUInt32LE(file.packedSize, 18);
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
  header.writeUInt16LE(file.flags, 8);
  header.writeUInt16LE(file.method, 10);
  header.writeUInt16LE(dosDate, 14);
  header.writeUInt32LE(file.crc, 16);
  header.writeUInt32LE(file.packedSize, 20);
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

const limitError = () => new WebError(413, 'Комплект превышает допустимый размер архива.');
const nameError = () => new WebError(422, 'Комплект содержит недопустимое или повторяющееся имя файла.');

function entryName(path: string) {
  if (!path || path.length > maxNameBytes || /[\u0000-\u001f\u007f:\\]/u.test(path) ||
      path.split('/').some(segment => !segment || segment === '.' || segment === '..')) throw nameError();
  const name = Buffer.from(path, 'utf8');
  if (name.length > maxNameBytes || name.toString('utf8') !== path) throw nameError();
  return name;
}

async function deflateMember(data: Buffer, maxBytes: number) {
  if (maxBytes < 2) throw limitError();
  try {
    return await deflate(data, { maxOutputLength: maxBytes });
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw limitError();
    throw error;
  }
}

export function storedZipBytes(entries: readonly Pick<ZipMember, 'path' | 'data'>[]) {
  return entries.reduce((sum, { path, data }) =>
    sum + localHeaderBytes + directoryHeaderBytes + 2 * Buffer.byteLength(path) + data.length, endBytes);
}

export function streamZip(entries: AsyncIterable<ZipMember>, options: ZipOptions): Readable {
  const { maxBytes, maxEntries, assertCurrent } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !Number.isSafeInteger(maxEntries) || maxEntries < 0)
    throw new RangeError('Требуются целочисленные ограничения размера и числа файлов архива.');
  const byteLimit = Math.min(maxBytes, maxZip32Bytes);
  const entryLimit = Math.min(maxEntries, maxZip32Entries);

  async function* generate() {
    const records: ZipRecord[] = [];
    const names = new Set<string>();
    let localBytes = 0, directoryBytes = 0;
    let nextAccessCheck = 0;
    async function checkAccess(force = false) {
      if (!assertCurrent || (!force && performance.now() < nextAccessCheck)) return;
      await assertCurrent();
      nextAccessCheck = performance.now() + 1_000;
    }

    if (endBytes > byteLimit) throw limitError();
    await checkAccess(true);
    for await (const entry of entries) {
      if (names.has(entry.path)) throw nameError();
      const name = entryName(entry.path);
      const localSize = localHeaderBytes + name.length;
      const directorySize = directoryHeaderBytes + name.length;
      const available = byteLimit - localBytes - directoryBytes - localSize - directorySize - endBytes;
      if (records.length >= entryLimit || available < 0 || entry.data.length > maxZip32Bytes) throw limitError();
      await checkAccess();
      const data = entry.deflate ? await deflateMember(entry.data, available) : entry.data;
      if (data.length > available) throw limitError();
      const file: ZipRecord = {
        name, flags: name.length === entry.path.length ? 0 : 0x0800, method: entry.deflate ? 8 : 0,
        crc: crc32(entry.data), size: entry.data.length, packedSize: data.length, offset: localBytes,
      };
      records.push(file);
      names.add(entry.path);
      localBytes += localSize + data.length;
      directoryBytes += directorySize;
      await checkAccess();
      yield localHeader(file);
      for (let offset = 0; offset < data.length; offset += blockBytes) {
        await checkAccess();
        yield data.subarray(offset, offset + blockBytes);
      }
    }
    await checkAccess(true);
    for (const file of records) {
      await checkAccess();
      yield directoryHeader(file);
    }
    await checkAccess();
    yield endOfDirectory(records.length, directoryBytes, localBytes);
  }

  return Readable.from(generate(), { objectMode: false });
}
