import { createHash, randomBytes } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';

export const PRIMARY = Object.freeze(['web_projects', 'web_turns', 'web_attachments', 'web_revisions']);
export const RECEIPTS = 'web_model_receipts';
export const DIMENSIONS = Object.freeze(['web_dimension_reviews', 'web_revision_dimension_reviews']);
export const CHECKPOINTS = 'web_turn_checkpoints';
export const OPTIONAL = Object.freeze([RECEIPTS, ...DIMENSIONS, CHECKPOINTS]);
export const RECEIPT_BEFORE_TELEMETRY = 'pre-009';
export const RECEIPT_WITH_TELEMETRY = '009';
export const RECEIPT_WITH_DIAGNOSTICS = '012';
const telemetry = ['operation', 'duration_ms', 'prompt_tokens', 'completion_tokens', 'reasoning_tokens', 'cached_tokens'];
const diagnostics = ['reasoning_effort', 'attempted_operation', 'rejection_kind', 'schema_path'];
export const RECEIPT_PROJECTIONS = Object.freeze({
  [RECEIPT_BEFORE_TELEMETRY]: Object.freeze([]),
  [RECEIPT_WITH_TELEMETRY]: Object.freeze(telemetry),
  [RECEIPT_WITH_DIAGNOSTICS]: Object.freeze([...telemetry, ...diagnostics]),
});

const maxTexture = 8 * 1024 * 1024;
const block = 1024 * 1024;
const tarBlock = 512;
const tarRecord = 20 * tarBlock;
const zeroBlock = Buffer.alloc(tarBlock);
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const jpeg = Buffer.from('ffd8ff', 'hex');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}(?![\s\S])/u.test(value);
}

export function archiveTables(names) {
  const present = new Set(names);
  const tables = [...PRIMARY, ...OPTIONAL].filter(table => present.has(table));
  check(tables.length === present.size && PRIMARY.every(table => present.has(table)), 'The archive has an unexpected table scope');
  check(present.has(DIMENSIONS[0]) === present.has(DIMENSIONS[1]), 'The dimension review schema is incomplete');
  return tables;
}

export function artifactCheck(revisionId, sha256) {
  if (revisionId == null && sha256 == null) return null;
  check(typeof revisionId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/iu.test(revisionId),
    'The control artifact requires a revision UUID');
  check(typeof sha256 === 'string' && /^[0-9a-f]{64}(?![\s\S])/iu.test(sha256), 'The control artifact requires a SHA-256 digest');
  return [revisionId.toLowerCase(), sha256.toLowerCase()];
}

export function utcstamp(date = new Date()) {
  return `${date.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
}

function checkPrivate(info, directory, uid) {
  check(uid !== undefined && info.uid === uid && (info.mode & 0o077) === 0 &&
    (directory ? info.isDirectory() : info.isFile()), 'Archive access permissions are unsafe');
  return info;
}

export function requirePrivate(path, { directory = false, uid = process.geteuid?.() } = {}) {
  return checkPrivate(lstatSync(path), directory, uid);
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

export async function openPrivateFile(path, { uid = process.geteuid?.() } = {}) {
  const previous = requirePrivate(path, { uid });
  const file = await open(path, readFlags);
  try {
    const actual = checkPrivate(await file.stat(), false, uid);
    check(sameFile(previous, actual), 'The archive file changed during verification');
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function privateFile(path, action, options) {
  const file = await openPrivateFile(path, options);
  try {
    return await action(file);
  } finally {
    await file.close();
  }
}

export async function digestStream(source, destination) {
  const digest = createHash('sha256');
  let bytes = 0;
  function measure(chunk) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += value.length;
    check(Number.isSafeInteger(bytes), 'The archive size is outside the supported range');
    digest.update(value);
    return value;
  }
  if (destination) {
    check(!destination.destroyed && !destination.writableEnded, 'The archive destination was closed');
    // Завершаем промежуточный Writable только после callback последней записи.
    // Само назначение закрывает владелец, например после отправки файла через SSH.
    const meter = new Writable({ write(chunk, _encoding, done) {
      try {
        destination.write(measure(chunk), done);
      } catch (error) {
        done(error);
      }
    } });
    const failed = error => meter.destroy(error);
    const closed = () => failed(new Error('The archive destination was closed'));
    destination.on('error', failed);
    destination.on('close', closed);
    try {
      await pipeline(source, meter);
    } finally {
      destination.off('error', failed);
      destination.off('close', closed);
    }
  } else {
    for await (const chunk of source) measure(chunk);
  }
  return { sha256: digest.digest('hex'), bytes };
}

function safeTextureName(name) {
  return typeof name === 'string' && name.length > 0 && !name.startsWith('.') && !/[\\/:\x00\r\n]/u.test(name) &&
    ['.png', '.jpeg', '.jpg'].includes(extname(name).toLowerCase());
}

function safeTexture(name, data) {
  if (!safeTextureName(name) || !Buffer.isBuffer(data) || data.length === 0 || data.length > maxTexture) return false;
  const signature = extname(name).toLowerCase() === '.png' ? png : jpeg;
  return data.subarray(0, signature.length).equals(signature);
}

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function readExact(file, length, offset) {
  const result = Buffer.allocUnsafe(length);
  let received = 0;
  while (received < length) {
    const { bytesRead } = await file.read(result, received, length - received, offset + received);
    check(bytesRead > 0, 'Invalid or truncated texture archive');
    received += bytesRead;
  }
  return result;
}

export async function textureFiles(directory) {
  const info = await statIfPresent(directory);
  const files = new Map();
  if (info === null) return files;
  check(info.isDirectory(), 'Texture catalogue path is unsafe');
  const names = (await readdir(directory)).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  for (const name of names) {
    if (!safeTextureName(name)) continue;
    const path = join(directory, name);
    const before = await lstat(path);
    if (!before.isFile() || before.size <= 0 || before.size > maxTexture) continue;
    const file = await open(path, readFlags);
    try {
      const actual = await file.stat();
      check(actual.isFile() && sameFile(before, actual) && actual.size === before.size,
        'Texture catalogue changed during capture');
      const data = await readExact(file, actual.size, 0);
      if (safeTexture(name, data)) files.set(name, data);
    } finally {
      await file.close();
    }
  }
  return files;
}

export function textureManifest(files) {
  return Object.fromEntries([...files].map(([name, data]) => [name, createHash('sha256').update(data).digest('hex')]));
}

function padding(size, unit = tarBlock) {
  return (unit - size % unit) % unit;
}

function headerChecksum(header) {
  return 8 * 32 + header.subarray(0, 148).reduce((sum, byte) => sum + byte, 0) +
    header.subarray(156).reduce((sum, byte) => sum + byte, 0);
}

function tarHeader(name, size, type) {
  const header = Buffer.alloc(tarBlock);
  header.write(name, 0, 100, 'ascii');
  header.write('0000600', 100, 'ascii');
  header.write('0000000', 108, 'ascii');
  header.write('0000000', 116, 'ascii');
  header.write(size.toString(8).padStart(11, '0'), 124, 'ascii');
  header.write('00000000000', 136, 'ascii');
  header.write(type, 156, 'ascii');
  header.write('ustar', 257, 'ascii');
  header.write('00', 263, 'ascii');
  header.write(`${headerChecksum(header).toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

function paxPathRecord(name) {
  const field = Buffer.from(` path=${name}\n`);
  let length = field.length + 1;
  while (length !== field.length + String(length).length) length = field.length + String(length).length;
  return Buffer.concat([Buffer.from(String(length)), field]);
}

export function textureArchive(files) {
  function* entries() {
    let size = 0;
    for (const [name, data] of files) {
      check(safeTexture(name, data), 'The texture archive has an invalid image');
      const extended = Buffer.byteLength(name) > 100 || /[^\x00-\x7f]/u.test(name);
      if (extended) {
        const path = paxPathRecord(name);
        yield tarHeader('././@PaxHeader', path.length, 'x');
        yield path;
        yield Buffer.alloc(padding(path.length));
        size += tarBlock + path.length + padding(path.length);
      }
      yield tarHeader(extended ? 'texture' : name, data.length, '0');
      yield data;
      yield Buffer.alloc(padding(data.length));
      size += tarBlock + data.length + padding(data.length);
    }
    const end = 2 * tarBlock;
    yield Buffer.alloc(end + padding(size + end, tarRecord));
  }
  return Readable.from(entries(), { objectMode: false });
}

function tarNumber(field) {
  const text = field.toString('latin1').replace(/^ +|[\x00 ]+$/g, '');
  check(/^[0-7]+(?![\s\S])/u.test(text), 'The texture archive has an invalid numeric field');
  const value = Number.parseInt(text, 8);
  check(Number.isSafeInteger(value), 'The texture archive has an invalid numeric field');
  return value;
}

function tarText(field) {
  const end = field.indexOf(0);
  return utf8.decode(end === -1 ? field : field.subarray(0, end));
}

function tarName(header) {
  const name = tarText(header.subarray(0, 100));
  const prefix = tarText(header.subarray(345, 500));
  return prefix ? `${prefix}/${name}` : name;
}

function readPaxPath(data) {
  const message = 'The texture archive has an invalid PAX path';
  // Python TarInfo сохраняет путь отдельной записью PAX. Длина задана в байтах UTF-8.
  const separator = data.indexOf(32);
  const length = data.subarray(0, separator).toString('latin1');
  check(separator > 0 && /^[1-9][0-9]*(?![\s\S])/u.test(length) && Number(length) === data.length && data.at(-1) === 10,
    message);
  const record = data.subarray(separator + 1, data.length - 1);
  check(record.subarray(0, 5).equals(Buffer.from('path=')), message);
  try {
    return utf8.decode(record.subarray(5));
  } catch {
    throw new Error(message);
  }
}

export async function readTextureArchive(file) {
  const { size } = await file.stat();
  check(Number.isSafeInteger(size) && size >= 2 * tarBlock && size % tarBlock === 0, 'Invalid or truncated texture archive');
  const files = new Map();
  let offset = 0;
  let path = null;
  while (offset + tarBlock <= size) {
    const header = await readExact(file, tarBlock, offset);
    offset += tarBlock;
    if (header.equals(zeroBlock)) {
      check(path === null && offset + tarBlock <= size, 'Invalid or truncated texture archive');
      while (offset < size) {
        const tail = await readExact(file, Math.min(block, size - offset), offset);
        check(tail.every(value => value === 0), 'The texture archive has data after the end marker');
        offset += tail.length;
      }
      return files;
    }
    check(tarNumber(header.subarray(148, 156)) === headerChecksum(header), 'Invalid tar header checksum');
    const bytes = tarNumber(header.subarray(124, 136));
    const type = header[156];
    check(bytes > 0 && bytes <= maxTexture, 'The texture archive has an unsafe member');
    const next = offset + bytes + padding(bytes);
    check(next <= size, 'Invalid or truncated texture archive');
    if (type === 0x78) {
      check(path === null, 'The texture archive has an unsafe member');
      path = readPaxPath(await readExact(file, bytes, offset));
    } else {
      check(type === 0x30 || type === 0, 'The texture archive has an unsafe member');
      const name = path ?? tarName(header);
      check(safeTextureName(name), 'The texture archive has an invalid image');
      check(!files.has(name), 'The texture archive has an unsafe member');
      const data = await readExact(file, bytes, offset);
      check(safeTexture(name, data), 'The texture archive has an invalid image');
      files.set(name, data);
      path = null;
    }
    offset = next;
  }
  throw new Error('Invalid or truncated texture archive');
}

function manifestTables(manifest) {
  check(isObject(manifest) && manifest.format === 1 && isObject(manifest.files) && Object.keys(manifest.files).length === 2 &&
    isObject(manifest.snapshot) && isObject(manifest.snapshot.tables) && isObject(manifest.textures), 'The archive format is invalid');
  for (const name of ['data.dump', 'textures.tar']) {
    const expected = manifest.files[name];
    check(isObject(expected) && Object.keys(expected).length === 2 && isSha256(expected.sha256) &&
      Number.isSafeInteger(expected.bytes) && expected.bytes >= 0, 'The archive format is invalid');
  }
  const tables = archiveTables(Object.keys(manifest.snapshot.tables));
  if (Object.hasOwn(manifest, 'receiptProjection')) {
    check(tables.includes(RECEIPTS) && typeof manifest.receiptProjection === 'string' &&
      Object.hasOwn(RECEIPT_PROJECTIONS, manifest.receiptProjection), 'The archive has an unknown receipt projection');
  }
  if (!Object.hasOwn(manifest.snapshot, 'artifact')) manifest.snapshot.artifact = null;
  const { artifact } = manifest.snapshot;
  if (artifact !== null) {
    check(isObject(artifact) && artifact.id != null && artifact.sha256 != null, 'The archive control artifact is invalid');
    artifactCheck(artifact.id, artifact.sha256);
  }
  return tables;
}

export async function* positionalChunks(file, { copy = false } = {}) {
  // Проверка SHA пользуется pread и оставляет текущую позицию FD на нуле для stdin pg_restore.
  const buffer = Buffer.allocUnsafe(block);
  let position = 0;
  while (true) {
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) return;
    const chunk = buffer.subarray(0, bytesRead);
    yield copy ? Buffer.from(chunk) : chunk;
    position += bytesRead;
  }
}

export async function loadArchive(archive, { keepDump = false } = {}) {
  requirePrivate(archive, { directory: true });
  const manifest = await privateFile(join(archive, 'manifest.json'), async file =>
    JSON.parse(utf8.decode(await file.readFile())));
  const tables = manifestTables(manifest);
  async function verify(file, name) {
    const actual = await digestStream(positionalChunks(file));
    check(isDeepStrictEqual(actual, manifest.files[name]), 'An archive checksum does not match');
  }
  const dump = await openPrivateFile(join(archive, 'data.dump'));
  let transferred = false;
  try {
    await verify(dump, 'data.dump');
    const textures = await privateFile(join(archive, 'textures.tar'), async file => {
      await verify(file, 'textures.tar');
      return readTextureArchive(file);
    });
    check(isDeepStrictEqual(textureManifest(textures), manifest.textures), 'The texture catalogue checksums do not match');
    if (keepDump) {
      transferred = true;
      return { manifest, tables, textures, dump };
    }
    return { manifest, tables, textures };
  } finally {
    // Успешный keepDump отдаёт владение FileHandle вызывающему восстановлению.
    if (!transferred) await dump.close();
  }
}

export async function restoreTextures(archive, directory) {
  const { textures } = await loadArchive(archive);
  return restoreTextureFiles(textures, directory);
}

export async function restoreTextureFiles(textures, directory, { directoryMode = 0o755, fileMode = 0o644 } = {}) {
  const existing = await textureFiles(directory);
  if (isDeepStrictEqual(existing, textures)) return textures.size;
  check(existing.size === 0, 'The target texture catalogue contains different images');
  const folder = await statIfPresent(directory);
  if (folder === null) await mkdir(directory, { mode: directoryMode });
  else check(folder.isDirectory(), 'Texture catalogue path is unsafe');

  const copied = new Map();
  try {
    for (const [name, data] of textures) {
      const temporary = join(directory, `.texture-${randomBytes(12).toString('hex')}`);
      const target = join(directory, name);
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(data);
        await file.chmod(fileMode);
        await file.sync();
        const info = await file.stat();
        await link(temporary, target);
        copied.set(target, info);
      } finally {
        await file.close();
        await unlink(temporary);
      }
    }
    check(isDeepStrictEqual(await textureFiles(directory), textures), 'Restored texture catalogue differs from the archive');
    return textures.size;
  } catch (error) {
    for (const [target, copiedFile] of copied) {
      const current = await statIfPresent(target);
      if (current && sameFile(current, copiedFile)) await unlink(target);
    }
    throw error;
  }
}
