import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  digestStream, isSha256, openPrivateFile, positionalChunks, privateFile, readTextureArchive,
  requirePrivate, restoreTextureFiles, textureArchive, textureFiles, textureManifest, utcstamp,
} from './archive-v1.mjs';

const payloadNames = ['data.dump', 'textures.tar'];
const entries = [...payloadNames, 'manifest.json', 'objects'];
const retentionMs = 14 * 24 * 60 * 60 * 1000;
export const FULL_ARCHIVE_NAME = /^full-(\d{8}T\d{6}Z)-[0-9a-f]{12}(?![\s\S])/u;
const stampPattern = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z(?![\s\S])/u;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasKeys(record, keys) {
  return isRecord(record) && Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key));
}

function isChecksum(value) {
  return hasKeys(value, ['sha256', 'bytes']) && isSha256(value.sha256) &&
    Number.isSafeInteger(value.bytes) && value.bytes >= 0;
}

function archiveDate(stamp) {
  check(typeof stamp === 'string' && stampPattern.test(stamp), 'Invalid CAD archive date');
  const date = new Date(stamp.replace(stampPattern, '$1-$2-$3T$4:$5:$6Z'));
  check(Number.isFinite(date.getTime()) && utcstamp(date) === stamp, 'Invalid CAD archive date');
  return date;
}

function archiveManifest(value) {
  check(hasKeys(value, ['format', 'capturedUtc', 'files', 'textures', 'objects']) && value.format === 2 &&
    hasKeys(value.files, payloadNames) && payloadNames.every(name => isChecksum(value.files[name]) && value.files[name].bytes > 0) &&
    isRecord(value.textures) && Object.values(value.textures).every(isSha256) && isRecord(value.objects) &&
    Object.entries(value.objects).every(([digest, entry]) => isSha256(digest) && isChecksum(entry) && entry.sha256 === digest),
  'The CAD archive format is invalid');
  archiveDate(value.capturedUtc);
  return value;
}

async function privateDirectory(path, { uid } = {}) {
  const directory = resolve(path);
  requirePrivate(directory, { directory: true, uid });
  check(await realpath(directory) === directory, 'Archive access permissions are unsafe');
  return directory;
}

async function exactEntries(directory, expected) {
  const actual = await readdir(directory);
  check(isDeepStrictEqual(actual.sort(), [...expected].sort()), 'The CAD archive has unexpected files');
}

async function saveStream(path, source) {
  const destination = createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true });
  const persisted = finished(destination, { cleanup: true });
  try {
    const copied = (async () => {
      const digest = await digestStream(source, destination);
      destination.end();
      return digest;
    })();
    const [checksum] = await Promise.all([copied, persisted]);
    return checksum;
  } catch (error) {
    destination.destroy();
    await persisted.catch(() => {});
    throw error;
  }
}

async function syncDirectory(directory) {
  const descriptor = await open(directory, 'r');
  try {
    await descriptor.sync();
  } finally {
    await descriptor.close();
  }
}

async function captureDump(directory, captureDatabase) {
  let writing;
  let source;
  const sink = (name, stream) => {
    check(name === 'data.dump' && !writing, 'Expected one data.dump in the database archive');
    source = stream;
    writing = saveStream(join(directory, name), stream);
    // Поток может оборваться до того, как захват дойдёт до завершения pg_dump.
    writing.catch(() => {});
    return writing;
  };
  try {
    const result = await captureDatabase(sink);
    const dump = await writing;
    check(isChecksum(dump) && dump.bytes > 0 && isDeepStrictEqual(dump, result?.dump), 'The database archive checksum does not match');
    check(Array.isArray(result.objectRefs) && result.objectRefs.every(isSha256), 'The database snapshot has an invalid CAD object reference');
    return { dump, objectRefs: [...new Set(result.objectRefs)].sort() };
  } catch (error) {
    source?.destroy?.();
    await writing?.catch(() => {});
    throw error;
  }
}

async function verifyFile(file, expected) {
  const size = (await file.stat()).size;
  check(size === expected.bytes && isDeepStrictEqual(await digestStream(positionalChunks(file)), expected),
    'A CAD archive checksum does not match');
}

async function captureObjects(directory, objectRefs, objectRoot, uid) {
  const objects = {};
  if (objectRefs.length === 0) return objects;
  const location = typeof objectRoot === 'function' ? await objectRoot() : objectRoot;
  check(typeof location === 'string' && isAbsolute(location), 'A private CAD object volume is required');
  const source = await privateDirectory(location, { uid });
  for (const digest of objectRefs) {
    objects[digest] = await privateFile(join(source, digest), async file => {
      const { size } = await file.stat();
      const record = await saveStream(join(directory, digest), positionalChunks(file, { copy: true }));
      check(size === record.bytes && record.sha256 === digest, 'A CAD object checksum does not match');
      return record;
    }, { uid });
  }
  return objects;
}

async function checkObjects(objects, directory, destination) {
  for (const [digest, expected] of Object.entries(objects)) {
    await privateFile(join(directory, digest), async file => {
      if (!destination) return verifyFile(file, expected);
      check((await file.stat()).size === expected.bytes, 'A CAD archive checksum does not match');
      const target = join(destination, digest);
      const copied = await saveStream(target, positionalChunks(file, { copy: true }));
      check(isDeepStrictEqual(copied, expected), 'A CAD archive checksum does not match');
      await privateFile(target, restored => verifyFile(restored, expected));
    });
  }
}

async function inspectArchive(directory, { restoreRoot, verifyDatabase } = {}) {
  await privateDirectory(directory);
  await exactEntries(directory, entries);
  const manifest = await privateFile(join(directory, 'manifest.json'), async file =>
    archiveManifest(JSON.parse(utf8.decode(await file.readFile()))));
  const objectRefs = Object.keys(manifest.objects).sort();
  const objects = await privateDirectory(join(directory, 'objects'));
  await exactEntries(objects, objectRefs);

  const dump = await openPrivateFile(join(directory, 'data.dump'));
  try {
    await verifyFile(dump, manifest.files['data.dump']);
    const textures = await privateFile(join(directory, 'textures.tar'), async file => {
      await verifyFile(file, manifest.files['textures.tar']);
      return readTextureArchive(file);
    });
    check(isDeepStrictEqual(textureManifest(textures), manifest.textures), 'The texture catalogue checksums do not match');
    if (restoreRoot) {
      const objectRoot = join(restoreRoot, 'objects');
      const catalog = join(restoreRoot, 'textures');
      await mkdir(objectRoot, { mode: 0o700 });
      await mkdir(catalog, { mode: 0o700 });
      await checkObjects(manifest.objects, objects, objectRoot);
      await exactEntries(objectRoot, objectRefs);
      await restoreTextureFiles(textures, catalog, { fileMode: 0o600 });
      // SHA проверен позиционными чтениями. Тот же дескриптор остаётся на нулевой позиции для pg_restore.
      await verifyDatabase({ dump: dump.fd, objectRefs: [...objectRefs], objectRoot, catalog });
    } else await checkObjects(manifest.objects, objects);
    return { manifest, objectRefs, textures: textures.size };
  } finally {
    await dump.close();
  }
}

async function mayBeGone(path) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

async function pruneArchives(root, date) {
  let pruned = 0;
  for (const name of await readdir(root)) {
    const match = FULL_ARCHIVE_NAME.exec(name);
    if (!match || date - archiveDate(match[1]) < retentionMs) continue;
    const directory = join(root, name);
    let checked;
    try {
      checked = await inspectArchive(directory);
    } catch (error) {
      if (error.code === 'ENOENT' && await mayBeGone(directory)) continue;
      throw error;
    }
    check(checked.manifest.capturedUtc === match[1], 'The CAD archive date does not match its directory');
    const expired = join(root, `.${name}.${randomBytes(6).toString('hex')}.expired`);
    try {
      await rename(directory, expired);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    await syncDirectory(root);
    const objects = join(expired, 'objects');
    for (const digest of checked.objectRefs) await unlink(join(objects, digest));
    await rmdir(objects);
    for (const file of [...payloadNames, 'manifest.json']) await unlink(join(expired, file));
    await rmdir(expired);
    pruned++;
  }
  if (pruned > 0) await syncDirectory(root);
  return pruned;
}

export async function backupCadArchive({ root, catalog, objectRoot, captureDatabase, date = new Date(), objectUid = 1000 }) {
  check(date instanceof Date && Number.isFinite(date.getTime()), 'Invalid CAD backup date');
  const capturedUtc = utcstamp(date);
  archiveDate(capturedUtc);
  const backupRoot = resolve(root);
  await mkdir(backupRoot, { mode: 0o700, recursive: true });
  await privateDirectory(backupRoot);
  const name = `full-${capturedUtc}-${randomBytes(6).toString('hex')}`;
  const directory = join(backupRoot, name);
  const staging = await mkdtemp(join(backupRoot, `.${name}.staging-`));
  let manifest;
  try {
    const { dump, objectRefs } = await captureDump(staging, captureDatabase);
    const objectDirectory = join(staging, 'objects');
    await mkdir(objectDirectory, { mode: 0o700 });
    const objects = await captureObjects(objectDirectory, objectRefs, objectRoot, objectUid);
    await syncDirectory(objectDirectory);
    const textures = await textureFiles(catalog);
    const tar = await saveStream(join(staging, 'textures.tar'), textureArchive(textures));
    manifest = {
      format: 2, capturedUtc, files: { 'data.dump': dump, 'textures.tar': tar }, textures: textureManifest(textures), objects,
    };
    await saveStream(join(staging, 'manifest.json'), Readable.from([Buffer.from(JSON.stringify(manifest, null, 2))]));
    await inspectArchive(staging);
    await syncDirectory(staging);
    await rename(staging, directory);
    await syncDirectory(backupRoot);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  const pruned = await pruneArchives(backupRoot, date);
  return { directory, manifest, objects: Object.keys(manifest.objects).length, textures: Object.keys(manifest.textures).length, pruned };
}

export async function verifyCadArchive({ directory, verifyDatabase }) {
  check(typeof verifyDatabase === 'function', 'A database restore verifier is required');
  const archive = await privateDirectory(directory);
  const root = await privateDirectory(dirname(archive));
  const restoreRoot = await mkdtemp(join(root, '.cad-restore-'));
  try {
    const { objectRefs, textures } = await inspectArchive(archive, { restoreRoot, verifyDatabase });
    return { objects: objectRefs.length, textures };
  } finally {
    await rm(restoreRoot, { recursive: true, force: true });
  }
}
