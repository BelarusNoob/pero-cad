import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const load = () => import('./cad-backup.mjs');
const archiveName = 'full-20261202T101500Z-f0123abc1234';

test('выбирает точные БД и том для рабочего сервиса и CT116', async () => {
  const { parseCadBackupArgs } = await load();
  const production = parseCadBackupArgs(['backup']);
  const staging = parseCadBackupArgs(['--staging', 'verify', '/private/' + archiveName]);
  assert.equal(production.action, 'backup');
  assert.equal(production.profile.container, 'pero-cad-postgres-1');
  assert.equal(production.profile.database, 'pero_cad');
  assert.equal(production.profile.volume, 'pero-cad_cadobjects');
  assert.equal(staging.action, 'verify');
  assert.equal(staging.profile.container, 'pero-cad-staging-postgres-1');
  assert.equal(staging.profile.database, 'pero_cad_staging');
  assert.equal(staging.profile.volume, 'pero-cad-staging_cadobjects');
  assert.equal(staging.archive, '/private/' + archiveName);
  for (const bad of [[], ['restore', archiveName], ['verify'], ['backup', archiveName], ['--database', 'other', 'backup']]) {
    assert.throws(() => parseCadBackupArgs(bad));
  }
});

test('принимает только локальный том Docker с выделенной точкой монтирования', async () => {
  const { localVolumeRoot } = await load();
  const volume = 'pero-cad-staging_cadobjects';
  const path = '/var/lib/docker/volumes/' + volume + '/_data';
  const run = (binary, args) => {
    assert.equal(binary, 'docker');
    assert.deepEqual(args.slice(0, 3), ['volume', 'inspect', '--format']);
    assert.equal(args.at(-1), volume);
    return { status: 0, stdout: 'local|' + path + '\n' };
  };
  assert.equal(localVolumeRoot(volume, run), path);
  for (const stdout of ['foreign|' + path, 'local|../data', 'local|/', 'local|/var/../', 'local|/a\n/b']) {
    assert.throws(() => localVolumeRoot(volume, () => ({ status: 0, stdout })));
  }
  assert.throws(() => localVolumeRoot(volume, () => ({ status: 1, stderr: 'private value' })), error =>
    error instanceof Error && !error.message.includes('private value'));
});

test('проверяет только прямой каталог нового архива в резервном корне', async t => {
  const { resolveCadArchive } = await load();
  const folder = await mkdtemp(join(tmpdir(), 'pero-backup-cli-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const root = join(folder, 'backup');
  const selected = join(root, archiveName);
  const foreign = join(folder, archiveName);
  await Promise.all([mkdir(selected, { recursive: true }), mkdir(foreign)]);
  assert.equal(await resolveCadArchive(root, selected), selected);
  await assert.rejects(() => resolveCadArchive(root, foreign));
  await assert.rejects(() => resolveCadArchive(root, join(selected, archiveName)));
  await assert.rejects(() => resolveCadArchive(root, join(root, 'daily-20261202T101500Z-f0123abc')));
  const shortcut = join(root, 'full-20261202T101501Z-0123456789ab');
  await symlink(foreign, shortcut, 'junction');
  await assert.rejects(() => resolveCadArchive(root, shortcut));
});
