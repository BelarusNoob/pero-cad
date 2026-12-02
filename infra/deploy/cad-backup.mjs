import { spawnSync } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { pruneBackups } from './backup_web.mjs';
import { backupCadArchive, FULL_ARCHIVE_NAME, verifyCadArchive } from './cad-backup-files.mjs';
import { captureCadDatabase, verifyCadDatabase } from './migration-db.mjs';
import { BACKUP_ROOT, TARGET_CATALOG, TARGET_CONTAINER, TARGET_DATABASE } from './migration_web.mjs';

const production = Object.freeze({
  root: BACKUP_ROOT, catalog: TARGET_CATALOG, container: TARGET_CONTAINER, database: TARGET_DATABASE,
  volume: 'pero-cad_cadobjects',
});
const staging = Object.freeze({
  root: '/opt/pero-cad-staging/state/backups', catalog: '/opt/pero-cad-staging/textures',
  container: 'pero-cad-staging-postgres-1', database: 'pero_cad_staging', volume: 'pero-cad-staging_cadobjects',
});
const usage = 'node cad-backup.mjs [--staging] backup\nnode cad-backup.mjs [--staging] verify ARCHIVE';

export function parseCadBackupArgs(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { staging: { type: 'boolean' }, help: { type: 'boolean' } },
  });
  if (values.help) return { action: 'help' };
  const [action, archive] = positionals;
  if (!(action === 'backup' && positionals.length === 1 ||
        action === 'verify' && positionals.length === 2)) throw new Error(usage);
  return { action, archive, profile: values.staging ? staging : production };
}

export function localVolumeRoot(volume, run = spawnSync) {
  const format = '{{.Driver}}|{{.Mountpoint}}';
  const result = run('docker', ['volume', 'inspect', '--format', format, volume], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, killSignal: 'SIGKILL',
  });
  const match = result.status === 0 && typeof result.stdout === 'string'
    && /^local\|([^\r\n\x00|]+)$/u.exec(result.stdout.trimEnd());
  const mount = match?.[1];
  if (!mount || !posix.isAbsolute(mount) || mount !== posix.normalize(mount) ||
      posix.basename(mount) !== '_data' || posix.basename(posix.dirname(mount)) !== volume) {
    throw new Error('Не удалось определить локальный том CAD.');
  }
  return mount;
}

export async function resolveCadArchive(root, archive) {
  const selected = resolve(archive);
  const name = basename(selected);
  if (dirname(selected) !== resolve(root) || !FULL_ARCHIVE_NAME.test(name)) {
    throw new Error('Выберите полный архив из каталога резервных копий.');
  }
  const [rootPath, diskPath, info] = await Promise.all([realpath(root), realpath(selected), lstat(selected)]);
  if (dirname(diskPath) !== rootPath || basename(diskPath) !== name || !info.isDirectory()) {
    throw new Error('Выберите прямой каталог архива.');
  }
  return selected;
}

export async function main(args = process.argv.slice(2)) {
  const { action, archive, profile } = parseCadBackupArgs(args);
  if (action === 'help') return usage;
  const { root, catalog, container, database, volume } = profile;
  if (action === 'backup') {
    const result = await backupCadArchive({
      root, catalog, objectRoot: () => localVolumeRoot(volume),
      captureDatabase: sink => captureCadDatabase({ container, database, sink }),
    });
    const prunedLegacy = await pruneBackups(root, new Date());
    return { archive: result.directory, objects: result.objects, textures: result.textures, pruned: result.pruned, prunedLegacy };
  }
  const directory = await resolveCadArchive(root, archive);
  const result = await verifyCadArchive({
    directory, verifyDatabase: packet => verifyCadDatabase({ container, database, ...packet }),
  });
  return { archive: directory, ...result, status: 'restored-and-verified' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  try {
    const result = await main();
    console.log(typeof result === 'string' ? result : JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
