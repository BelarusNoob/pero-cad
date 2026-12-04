import { access, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { createDeflate, deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { inflateNativeDocument, readNativeArtifact, readNativeModel, readNativePreviewFile, readNativePreviewModel } from '../src/native-artifact.js';

const mib = 1024 * 1024;
const blobBytes = 4 * mib;
const prefix = Buffer.from([0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0]);
const marker = Buffer.from([1, 0, 0, 255, 1]);
const docNames = ['Document', 'VersionMajor', 'VersionMinor', 'Model', 'Entry'];
const entry = Buffer.from([4, 0, 0, 0, 0, 0, 0, 0, 0]);
type Profile = readonly [major: number, minor: number];
const legacy: Profile = [10, 13];
const modern23: Profile = [23, 15];
const modern25: Profile = [25, 17];

function word(value: number) {
  const result = Buffer.alloc(4);
  result.writeUInt32LE(value);
  return result;
}

function dictionary(names: string[]) {
  const fields = names.map(name => Buffer.from(name, 'latin1'));
  return Buffer.concat([word(fields.length), ...fields.flatMap(field => [word(field.length), field])]);
}

function record(index: number, children: number, type = 0) {
  const result = Buffer.alloc(9);
  result.writeInt32LE(index);
  result.writeUInt32LE(children, 4);
  result[8] = type;
  return result;
}

function integer(index: number, value: number) {
  return Buffer.concat([record(index, 0, 4), word(value)]);
}

function binary(index: number, length: number) {
  return Buffer.concat([record(index, 0, 7), word(length)]);
}

function document([major, minor]: Profile, entries: number, names = docNames) {
  return Buffer.concat([dictionary(names), record(0, 3), integer(1, major), integer(2, minor), record(3, entries)]);
}

function envelope([, minor]: Profile, compressed: Buffer, extraHeader = 0, headerBlob?: number) {
  const leaves = Buffer.alloc(extraHeader * 9).fill(record(2, 0));
  const opaque = headerBlob === undefined ? [] : [binary(2, headerBlob), Buffer.alloc(headerBlob)];
  return Buffer.concat([prefix, dictionary(['Header', 'Version', 'Entry']),
    record(0, 1 + extraHeader + opaque.length / 2), integer(1, minor), leaves, ...opaque, marker, compressed]);
}

function withRecords(profile: Profile, total: number) {
  const extraHeader = 11;
  // Header и Version, корень документа с двумя версиями и контейнером Model.
  const modelRecords = total - extraHeader - 6;
  const body = Buffer.concat([document(profile, modelRecords), Buffer.alloc(modelRecords * entry.length).fill(entry)]);
  return envelope(profile, deflateSync(body), extraHeader);
}

function withBlob(profile: Profile, size: number, inHeader = false) {
  const body = inHeader ? Buffer.concat([document(profile, 1), entry])
    : Buffer.concat([document(profile, 1), binary(4, size), Buffer.alloc(size)]);
  return envelope(profile, deflateSync(body), 0, inHeader ? size : undefined);
}

async function inflated(profile: Profile, size: number) {
  const prefixBytes = document(profile, 0).length;
  const fields = Math.ceil((size - prefixBytes) / (blobBytes + 13));
  const opaque = Buffer.alloc(blobBytes);
  function* chunks() {
    yield document(profile, fields);
    for (let left = size - prefixBytes - 13 * fields; left > 0; left -= blobBytes) {
      const length = Math.min(left, blobBytes);
      yield binary(4, length);
      yield opaque.subarray(0, length);
    }
  }
  const compressed = await buffer(Readable.from(chunks(), { objectMode: false }).pipe(createDeflate({ level: 1 })));
  return envelope(profile, compressed);
}

async function withNativeSource(bytes: Buffer, check: (source: string, scratch: string) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), 'pero-b3d-preview-file-test-'));
  const source = join(folder, 'source.b3d'), scratch = join(folder, 'unpacked.bin');
  try {
    await writeFile(source, bytes);
    await check(source, scratch);
  } finally {
    await Promise.all([rm(source, { force: true }), rm(scratch, { force: true })]);
    await rmdir(folder);
  }
}

describe('лимиты дерева B3D по профилям просмотра', () => {
  it.each([modern23, modern25])('ограничивает совокупное число записей профиля %s.%s', (...profile: Profile) => {
    const largest = readNativePreviewModel(withRecords(profile, 320_000));
    expect(largest.profile).toBe(profile.join('.'));
    expect(largest.model.children).toHaveLength(319_983);
    expect(() => readNativePreviewModel(withRecords(profile, 320_001))).toThrow(/слишком много записей/u);
  });

  it('сохраняет прежнюю границу числа записей у просмотра 10.13 и отдельный лимит читателя экспортёра', () => {
    expect(readNativePreviewModel(withRecords(legacy, 200_000)).model.children).toHaveLength(199_983);
    const over = withRecords(legacy, 200_001);
    expect(() => readNativePreviewModel(over)).toThrow(/слишком много записей/u);
    expect(() => readNativeModel(over, 200_000)).toThrow(/слишком много записей/u);
    expect(readNativeModel(over).children).toHaveLength(199_984);
  });

  it('распаковывает ровно 160 МиБ современного документа и останавливается на следующем байте', async () => {
    const atLimit = await inflated(modern23, 160 * mib);
    expect(readNativePreviewModel(atLimit).model.children).toHaveLength(40);
    const over = await inflated(modern25, 160 * mib + 1);
    expect(() => readNativePreviewModel(over)).toThrow(/распаковать документ/u);
    await withNativeSource(over, async (source, scratch) => {
      const file = await readNativePreviewFile(source, scratch);
      expect(file.profile).toBe('25.17');
      expect(file.model.children).toHaveLength(40);
      await expect(access(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('принимает файл 10.13 выше 96 МиБ при прежних пределах буферного просмотра и экспорта', async () => {
    const over = await inflated(legacy, 96 * mib + 1);
    expect(() => readNativePreviewModel(over)).toThrow(/распаковать документ/u);
    expect(() => readNativeArtifact(over)).toThrow(/распаковать документ/u);
    expect(() => readNativeArtifact(withBlob(modern23, 16))).toThrow(/структура документа/u);
    await withNativeSource(over, async (source, scratch) => {
      const file = await readNativePreviewFile(source, scratch);
      expect(file.profile).toBe('10.13');
      expect(file.model.children).toHaveLength(24);
      await expect(access(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('ограничивает каждое бинарное свойство современного документа и заголовка', async () => {
    expect(readNativePreviewModel(withBlob(modern25, blobBytes)).model.children[0]?.value)
      .toHaveLength(blobBytes);
    expect(() => readNativePreviewModel(withBlob(modern23, blobBytes + 1))).toThrow(/бинарное свойство/u);
    expect(() => readNativePreviewModel(withBlob(modern25, blobBytes + 1, true))).toThrow(/бинарное свойство/u);
    const legacyFile = withBlob(legacy, blobBytes + 1);
    expect(readNativePreviewModel(legacyFile).model.children[0]?.value).toHaveLength(blobBytes + 1);
    expect(readNativeModel(legacyFile).children[0]?.value).toHaveLength(blobBytes + 1);
    await withNativeSource(withBlob(modern25, blobBytes + 1, true), async (source, scratch) => {
      await expect(readNativePreviewFile(source, scratch)).rejects.toThrow(/бинарное свойство в заголовке/u);
      await expect(access(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('сохраняет проверку глубины дерева и словаря свойств', () => {
    const nested = Buffer.alloc(127 * entry.length).fill(record(4, 1));
    const tooDeep = envelope(modern25, deflateSync(Buffer.concat([document(modern25, 1), nested, entry])));
    expect(() => readNativePreviewModel(tooDeep)).toThrow(/некорректное дерево/u);
    const manyNames = docNames.concat(Array.from({ length: 8193 - docNames.length }, (_, i) => 'Extra' + i));
    const largeDictionary = envelope(modern23, deflateSync(Buffer.concat([document(modern23, 1, manyNames), entry])));
    expect(() => readNativePreviewModel(largeDictionary)).toThrow(/недопустимый словарь/u);
  });
});

describe('потоковая распаковка B3D с файловым источником', () => {
  it('сохраняет профиль и объекты при наличии подписи после zlib и поля за окном чтения заголовка', async () => {
    const body = Buffer.concat([document(modern23, 1), entry]);
    const signed = Buffer.concat([envelope(modern23, deflateSync(body), 0, 256 * 1024), Buffer.alloc(64, 0x7d)]);
    await withNativeSource(signed, async (source, scratch) => {
      await expect(readNativePreviewFile(source, scratch)).resolves.toEqual(readNativePreviewModel(signed));
      await expect(access(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('отказывает при обрыве zlib и лишнем байте внутри распакованного Document', async () => {
    const body = Buffer.concat([document(modern25, 1), entry]);
    const corrupt = envelope(modern25, deflateSync(body).subarray(0, -3));
    await withNativeSource(corrupt, async (source, scratch) => {
      await expect(readNativePreviewFile(source, scratch)).rejects.toThrow(/распаковать документ/u);
      await expect(access(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    const trailing = envelope(modern25, deflateSync(Buffer.concat([body, Buffer.alloc(1)])));
    await withNativeSource(trailing, async (source, scratch) => {
      await expect(readNativePreviewFile(source, scratch)).rejects.toThrow(/версия документа/u);
      await expect(access(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('сохраняет существующий временный файл при отказе эксклюзивного открытия', async () => {
    await withNativeSource(withBlob(modern25, 32), async (source, scratch) => {
      await writeFile(scratch, 'ранее созданный файл');
      await expect(readNativePreviewFile(source, scratch)).rejects.toThrow(/временный файл/u);
      await expect(readFile(scratch, 'utf8')).resolves.toBe('ранее созданный файл');
    });
  });

  it('записывает байты до точного предела и не передаёт превышающий его блок', async () => {
    const raw = Buffer.alloc(16 * 1024 + 8, 61);
    function destination(seen: Buffer[]) {
      return new Writable({ write(bytes: Buffer, _, done) { seen.push(bytes); done(); } });
    }
    const encoded = deflateSync(raw);
    const accepted: Buffer[] = [], refused: Buffer[] = [];
    await expect(inflateNativeDocument(Readable.from([encoded]), destination(accepted), raw.length)).resolves.toBe(raw.length);
    expect(Buffer.concat(accepted)).toEqual(raw);
    await expect(inflateNativeDocument(Readable.from([encoded]), destination(refused), raw.length - 1)).rejects.toThrow(/распакованный документ/u);
    const emitted = Buffer.concat(refused);
    expect(emitted.length).toBeLessThan(raw.length);
    expect(emitted).toEqual(raw.subarray(0, emitted.length));
  });

  it('передаёт причину сбоя временного хранилища для повторной попытки импорта', async () => {
    const diskFull = Object.assign(new Error('контрольный сбой записи'), { code: 'ENOSPC' });
    const output = new Writable({ write(_, __, done) { done(diskFull); } });
    const source = Readable.from([deflateSync(Buffer.from('данные'))]);
    await expect(inflateNativeDocument(source, output, 1024)).rejects.toBe(diskFull);
  });
});
