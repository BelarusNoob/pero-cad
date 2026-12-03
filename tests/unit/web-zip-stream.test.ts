import type { Readable } from 'node:stream';
import { unzipSync } from 'fflate';
import { afterEach, expect, it, vi } from 'vitest';
import { streamZip, type ZipMember } from '../../apps/api/src/web/zip-stream.js';

async function* members(...entries: ZipMember[]) {
  yield* entries;
}

async function collect(stream: Readable, chunks: Buffer[] = []) {
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const limits = { maxBytes: 4 * 1024 * 1024, maxEntries: 8 };

afterEach(() => vi.restoreAllMocks());

it('пишет ZIP32 с CRC, русскими именами и сохранённым или сжатым содержимым', async () => {
  const first: ZipMember = { path: 'index.csv', data: Buffer.from('123456789') };
  const second: ZipMember = { path: 'Сборка/Шкаф.svg', data: Buffer.from('<path d="M 0 0 L 1 1"/>'.repeat(500)), deflate: true };
  const bytes = await collect(streamZip(members(first, second), limits));
  const files = unzipSync(bytes);
  expect(Object.keys(files)).toEqual([first.path, second.path]);
  expect(Buffer.from(files[first.path])).toEqual(first.data);
  expect(Buffer.from(files[second.path])).toEqual(second.data);

  const startSecond = 30 + Buffer.byteLength(first.path) + first.data.length;
  expect(bytes.readUInt16LE(6)).toBe(0);
  expect(bytes.readUInt16LE(8)).toBe(0);
  expect(bytes.readUInt32LE(14)).toBe(0xcbf43926);
  expect(bytes.readUInt16LE(startSecond + 6)).toBe(0x0800);
  expect(bytes.readUInt16LE(startSecond + 8)).toBe(8);
  const compressed = bytes.readUInt32LE(startSecond + 18);
  expect(compressed).toBeLessThan(second.data.length);
  expect(bytes.readUInt32LE(startSecond + 22)).toBe(second.data.length);

  const end = bytes.length - 22;
  const directory = bytes.readUInt32LE(end + 16);
  expect(bytes.readUInt32LE(end)).toBe(0x06054b50);
  expect(bytes.readUInt16LE(end + 10)).toBe(2);
  expect(directory).toBe(startSecond + 30 + Buffer.byteLength(second.path) + compressed);
  expect(bytes.readUInt32LE(directory)).toBe(0x02014b50);
  expect(bytes.readUInt32LE(directory + 16)).toBe(0xcbf43926);
  const secondDirectory = directory + 46 + Buffer.byteLength(first.path);
  expect(bytes.readUInt16LE(secondDirectory + 8)).toBe(0x0800);
  expect(bytes.readUInt16LE(secondDirectory + 10)).toBe(8);
  expect(bytes.readUInt32LE(secondDirectory + 42)).toBe(startSecond);
});

it('учитывает байты UTF-8 и оба заголовка в лимитах размера и числа файлов', async () => {
  const file: ZipMember = { path: 'Схема.svg', data: Buffer.from('<svg/>') };
  const maxBytes = 30 + 46 + 22 + 2 * Buffer.byteLength(file.path) + file.data.length;
  expect(await collect(streamZip(members(file), { maxBytes, maxEntries: 1 }))).toHaveLength(maxBytes);
  await expect(collect(streamZip(members(file), { maxBytes: maxBytes - 1, maxEntries: 1 })))
    .rejects.toMatchObject({ statusCode: 413 });
  await expect(collect(streamZip(members(file), { maxBytes, maxEntries: 0 })))
    .rejects.toMatchObject({ statusCode: 413 });
  await expect(collect(streamZip(members(), { maxBytes: 21, maxEntries: 0 })))
    .rejects.toMatchObject({ statusCode: 413 });

  const barelyHeader = maxBytes - file.data.length + 1;
  const chunks: Buffer[] = [];
  await expect(collect(streamZip(members({ ...file, deflate: true }), { maxBytes: barelyHeader, maxEntries: 1 }), chunks))
    .rejects.toMatchObject({ statusCode: 413 });
  expect(chunks).toHaveLength(0);
});

it('отклоняет недопустимые и повторные пути', async () => {
  const data = Buffer.from('данные');
  for (const path of ['../item', 'folder/../item', '/item', 'C:/item', 'folder\\item', 'folder//item', 'item\u0000.svg']) {
    await expect(collect(streamZip(members({ path, data }), limits))).rejects.toMatchObject({ statusCode: 422 });
  }
  const item = { path: 'folder/item', data };
  await expect(collect(streamZip(members(item, item), limits))).rejects.toMatchObject({ statusCode: 422 });
});

it('прекращает выдачу после отзыва доступа во время скачивания или перед каталогом ZIP', async () => {
  let time = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  const revoked = new Error('Доступ отозван');
  const authorize = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(revoked);
  const first: ZipMember = { path: 'first', data: Buffer.from('data') };
  const second: ZipMember = { path: 'second', data: Buffer.from('more') };
  async function* slow() {
    yield first;
    time = 1001;
    yield second;
  }
  const chunks: Buffer[] = [];
  await expect(collect(streamZip(slow(), { ...limits, assertCurrent: authorize }), chunks)).rejects.toBe(revoked);
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(chunks.length).toBeGreaterThan(0);
  const allowed = Buffer.concat(chunks);
  expect(allowed.includes(Buffer.from(second.path))).toBe(false);
  expect(allowed.includes(Buffer.from('504b0102', 'hex'))).toBe(false);

  const finalCheck = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(revoked);
  const beforeDirectory: Buffer[] = [];
  await expect(collect(streamZip(members(first), { ...limits, assertCurrent: finalCheck }), beforeDirectory)).rejects.toBe(revoked);
  expect(Buffer.concat(beforeDirectory).includes(Buffer.from('504b0102', 'hex'))).toBe(false);
});

it('закрывает источник при отмене после первой записи', async () => {
  const done = vi.fn();
  const other = vi.fn();
  async function* entries() {
    try {
      yield { path: 'first', data: Buffer.alloc(512 * 1024) };
      other();
      yield { path: 'second', data: Buffer.from('data') };
    } finally {
      done();
    }
  }
  const stream = streamZip(entries(), limits);
  for await (const chunk of stream) {
    expect(chunk.readUInt32LE()).toBe(0x04034b50);
    break;
  }
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
  expect(stream.destroyed).toBe(true);
  expect(other).not.toHaveBeenCalled();
});
