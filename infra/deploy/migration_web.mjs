import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { onTarget, targetDatabase, TARGET_CONTAINER, TARGET_DATABASE } from './migration_schema.mjs';

export const BACKUP_ROOT = '/var/backups/pero-cad';
export const TARGET_CATALOG = '/opt/pero-cad/textures';
export { TARGET_DATABASE, TARGET_CONTAINER };

const sourceContainer = 'pero-cad-web-postgres-1';
const sourceDatabase = 'pero_web_local';
const archiveFileNames = new Set(['data.dump', 'textures.tar', 'manifest.json']);
const archiveModule = () => import('./archive-v1.mjs');
const databaseModule = () => import('./migration-db.mjs');
const usage = `Usage:
  node migration_web.mjs export [--catalog DIRECTORY] [--artifact-revision-id UUID --artifact-sha256 DIGEST]
  node migration_web.mjs restore ARCHIVE [--database DATABASE]
  node migration_web.mjs textures ARCHIVE`;

class UsageError extends Error {}

export async function secureRoot(root = BACKUP_ROOT, { archive } = {}) {
  const files = archive ?? await archiveModule();
  try {
    await mkdir(root, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  files.requirePrivate(root, { directory: true });
}

export async function capture({ container, database, catalog, sink, artifact = null }, { archive, databaseOps } = {}) {
  const files = archive ?? await archiveModule();
  const postgres = databaseOps ?? await databaseModule();
  const control = artifact === null ? null : files.artifactCheck(...artifact);
  const capturedUtc = files.utcstamp();
  const { snapshot, receiptProjection, dump } = await postgres.captureDatabase({ container, database, sink, artifact: control });
  const catalogFiles = await files.textureFiles(catalog);
  const textures = await sink('textures.tar', files.textureArchive(catalogFiles));
  const manifest = { format: 1, capturedUtc, snapshot, textures: files.textureManifest(catalogFiles),
    files: { 'data.dump': dump, 'textures.tar': textures } };
  if (receiptProjection != null) manifest.receiptProjection = receiptProjection;
  await sink('manifest.json', Readable.from([Buffer.from(JSON.stringify(manifest, null, 2))], { objectMode: false }));
  return manifest;
}

const createPrivate = `umask 077; test ! -L "$1" && mkdir -p -- "$1" &&
  test "$(stat -c %u:%a -- "$1")" = 0:700 && mkdir -m 700 -- "$2"`;
const writePrivate = `umask 077; set -C; test ! -L "$1" &&
  test "$(stat -c %u:%a -- "$1")" = 0:700 && cat > "$1/$2"`;

async function uploadPrivate(directory, name, source, files, start) {
  if (!archiveFileNames.has(name)) throw new Error('Invalid archive file name');
  const [binary, ...args] = onTarget('sh', '-c', writePrivate, 'pero-archive-upload', directory, name);
  const child = start(binary, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  const closed = new Promise(settle => {
    child.once('error', () => settle(false));
    child.once('close', status => settle(status === 0));
  });
  const written = finished(child.stdin, { cleanup: true }).then(() => true, () => false);
  try {
    // A disconnected receiver must also unblock an upstream dump paused on stream backpressure.
    const record = await Promise.race([files.digestStream(source, child.stdin), closed.then(() => {
      throw new Error('SSH closed before the upload finished');
    })]);
    child.stdin.end();
    const [exitOk, writeOk] = await Promise.all([closed, written]);
    if (!exitOk || !writeOk) throw new Error('The receiver did not confirm the upload');
    return record;
  } catch {
    source.destroy();
    child.stdin.destroy();
    child.kill();
    await closed;
    throw new Error('The private archive upload failed');
  }
}

export async function exportRemote(catalog, artifact = null, { archive, run = spawnSync, start = spawn, captureArchive = capture } = {}) {
  const files = archive ?? await archiveModule();
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8);
  const directory = posix.join(BACKUP_ROOT, `migration-${files.utcstamp()}-${suffix}`);
  const [binary, ...args] = onTarget('sh', '-c', createPrivate, 'pero-archive-create', BACKUP_ROOT, directory);
  const result = run(binary, args, { stdio: 'ignore', windowsHide: true });
  if (result.error || result.status !== 0) throw new Error('Could not create a private archive directory on CT115');
  const sink = (name, source) => uploadPrivate(directory, name, source, files, start);
  const manifest = await captureArchive({ container: sourceContainer, database: sourceDatabase, catalog, sink, artifact }, { archive: files });
  return { archive: directory, ...manifest };
}

async function scopedArchive(path, root, files, resolvePath) {
  files.requirePrivate(root, { directory: true });
  const directory = await resolvePath(path);
  if (dirname(directory) !== await resolvePath(root)) throw new Error('Archive directory is outside the private backup root');
  return directory;
}

function parseCommand(command, args) {
  const options = { help: { type: 'boolean', short: 'h' } };
  if (command === 'export') {
    options.catalog = { type: 'string', default: join('runtime', 'textures') };
    options['artifact-revision-id'] = { type: 'string' };
    options['artifact-sha256'] = { type: 'string' };
  } else if (command === 'restore') {
    options.database = { type: 'string', default: TARGET_DATABASE };
  }
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true });
  } catch {
    throw new UsageError('Invalid migration arguments. Use --help.');
  }
  if (!parsed.values.help && parsed.positionals.length !== (command === 'export' ? 0 : 1)) {
    throw new UsageError('Invalid migration arguments. Use --help.');
  }
  return parsed;
}

export async function main(argv = process.argv.slice(2), {
  environment = process.env, root = BACKUP_ROOT, archive, databaseOps, resolvePath = realpath, exportArchive = exportRemote,
} = {}) {
  const [command, ...args] = argv;
  if (command === '--help' || command === '-h') return usage;
  if (!['export', 'restore', 'textures'].includes(command)) throw new UsageError('Choose export, restore or textures. Use --help.');
  const { values, positionals } = parseCommand(command, args);
  if (values.help) return usage;
  if (command === 'export') {
    const files = archive ?? await archiveModule();
    let artifact;
    try {
      artifact = files.artifactCheck(values['artifact-revision-id'] ?? environment.PERO_MIGRATION_ARTIFACT_REVISION_ID,
        values['artifact-sha256'] ?? environment.PERO_MIGRATION_ARTIFACT_SHA256);
    } catch {
      throw new UsageError('The control artifact requires a valid revision UUID and SHA-256 digest.');
    }
    return exportArchive(values.catalog, artifact, { archive: files });
  }
  const database = command === 'restore' ? targetDatabase(values.database) : undefined;
  const files = archive ?? await archiveModule();
  const directory = await scopedArchive(positionals[0], root, files, resolvePath);
  if (command === 'textures') return { textures: await files.restoreTextures(directory, TARGET_CATALOG) };
  const { manifest, tables, textures, dump } = await files.loadArchive(directory, { keepDump: true });
  try {
    const postgres = databaseOps ?? await databaseModule();
    const restored = await postgres.restoreDatabase({ container: TARGET_CONTAINER, database, dump, manifest, tables });
    return restored.result === 'restored' ? { ...restored, textures: textures.size } : restored;
  } finally {
    await dump.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await main();
    console.log(typeof result === 'string' ? result : JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof UsageError ? error.message : 'Archive migration failed. Confirm the archive and target state.');
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
