import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { digestStream, loadArchive, requirePrivate, utcstamp } from './archive-v1.mjs';
import { BACKUP_ROOT, TARGET_CATALOG, TARGET_CONTAINER, TARGET_DATABASE, capture } from './migration_web.mjs';

const retentionMs = 14 * 24 * 60 * 60 * 1000;
const files = ['data.dump', 'textures.tar', 'manifest.json'];
const dailyName = /^daily-(\d{8}T\d{6}Z)-[0-9a-f]{8}(?![\s\S])/u;

async function syncDirectory(directory) {
  const descriptor = await open(directory, 'r');
  try {
    await descriptor.sync();
  } finally {
    await descriptor.close();
  }
}

function archiveDate(stamp) {
  const value = new Date(stamp.slice(0, 4) + '-' + stamp.slice(4, 6) + '-' + stamp.slice(6, 8) +
    'T' + stamp.slice(9, 11) + ':' + stamp.slice(11, 13) + ':' + stamp.slice(13, 15) + 'Z');
  if (!Number.isFinite(value.getTime()) || utcstamp(value) !== stamp) throw new Error('Invalid daily archive date');
  return value;
}

export async function pruneBackups(root, date, validateArchive = loadArchive) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw new Error('Invalid retention date');
  requirePrivate(root, { directory: true });
  let pruned = 0;
  for (const name of await readdir(root)) {
    const match = dailyName.exec(name);
    if (!match || date - archiveDate(match[1]) < retentionMs) continue;
    const archive = join(root, name);
    requirePrivate(archive, { directory: true });
    const entries = await readdir(archive);
    if (entries.length !== files.length || !files.every(file => entries.includes(file))) {
      throw new Error('An expired archive has unexpected files');
    }
    await validateArchive(archive);
    for (const file of files) await unlink(join(archive, file));
    await rmdir(archive);
    pruned++;
  }
  return pruned;
}

async function saveFile(staging, name, source) {
  if (!files.includes(name)) throw new Error('Unexpected archive file');
  const destination = createWriteStream(join(staging, name), { flags: 'wx', mode: 0o600, flush: true });
  const persisted = finished(destination, { cleanup: true });
  try {
    const copied = (async () => {
      const digest = await digestStream(source, destination);
      destination.end();
      return digest;
    })();
    const [digest] = await Promise.all([copied, persisted]);
    return digest;
  } catch (error) {
    destination.destroy();
    await persisted.catch(() => {});
    throw error;
  }
}

async function removeStaging(staging) {
  for (const file of files) {
    try {
      await unlink(join(staging, file));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  try {
    await rmdir(staging);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function backup({
  root = BACKUP_ROOT, container = TARGET_CONTAINER, database = TARGET_DATABASE, catalog = TARGET_CATALOG,
  date, captureArchive = capture, validateArchive = loadArchive,
} = {}) {
  await mkdir(root, { mode: 0o700, recursive: true });
  requirePrivate(root, { directory: true });
  const name = 'daily-' + utcstamp(date ?? new Date()) + '-' + randomUUID().slice(0, 8);
  const archive = join(root, name);
  const staging = join(root, '.' + name + '.staging');
  await mkdir(staging, { mode: 0o700 });
  let manifest;
  try {
    manifest = await captureArchive({ container, database, catalog, sink: (file, stream) => saveFile(staging, file, stream) });
    await validateArchive(staging);
    await syncDirectory(staging);
    await rename(staging, archive);
    await syncDirectory(root);
  } catch (error) {
    await removeStaging(staging);
    throw error;
  }
  const pruned = await pruneBackups(root, date ?? new Date(), validateArchive);
  return { archive, tables: manifest.snapshot.tables, textures: Object.keys(manifest.textures).length, pruned };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  try {
    console.log(JSON.stringify(await backup()));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
