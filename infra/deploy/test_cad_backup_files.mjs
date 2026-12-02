import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, chown, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { backupCadArchive, verifyCadArchive } from './cad-backup-files.mjs';

const unix = { skip: typeof process.geteuid !== 'function' };
const dumpBytes = Buffer.from('PGDMP synthetic CAD archive');
const textureName = `дуб-${'я'.repeat(60)}.png`;
const texture = Buffer.from('89504e470d0a1a0a66697874757265', 'hex');
const bytes = [Buffer.concat([Buffer.alloc(1024 * 1024, 17), Buffer.alloc(1024 * 1024, 31), Buffer.from('native source')]),
  Buffer.from('{"scene":true}')];
const hash = data => createHash('sha256').update(data).digest('hex');
const objectHashes = bytes.map(hash).sort();
const unrelatedHash = hash('no reference');
const now = new Date('2026-12-02T03:15:00Z');

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'pero-cad-backup-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const root = join(workspace, 'archives');
  const objectRoot = join(workspace, 'source-objects');
  const catalog = join(workspace, 'catalog');
  for (const directory of [root, objectRoot, catalog]) await mkdir(directory, { mode: 0o700 });
  for (const data of bytes) await writeFile(join(objectRoot, hash(data)), data, { mode: 0o600 });
  await writeFile(join(objectRoot, unrelatedHash), 'no reference', { mode: 0o600 });
  await writeFile(join(catalog, textureName), texture, { mode: 0o600 });
  const captureDatabase = async sink => ({ dump: await sink('data.dump', Readable.from([dumpBytes])), objectRefs: [...objectHashes, objectHashes[0]] });
  const options = { root, objectRoot, catalog, captureDatabase, date: now, objectUid: process.geteuid() };
  return { options, root, catalog, objectRoot, captureDatabase };
}

test('архив v2 копирует только объекты снимка и восстанавливает их вместе с текстурами и проверенным FD', unix, async t => {
  const f = await fixture(t);
  const backup = await backupCadArchive(f.options);
  assert.equal(backup.manifest.format, 2);
  assert.equal(backup.manifest.capturedUtc, '20261202T031500Z');
  assert.equal(backup.objects, 2);
  assert.equal(backup.textures, 1);
  assert.equal(backup.pruned, 0);
  assert.match(basename(backup.directory), /^full-20261202T031500Z-[0-9a-f]+$/u);
  assert.deepEqual((await readdir(backup.directory)).sort(), ['data.dump', 'manifest.json', 'objects', 'textures.tar']);
  assert.deepEqual((await readdir(join(backup.directory, 'objects'))).sort(), objectHashes);
  assert.deepEqual(Object.keys(backup.manifest.objects), objectHashes);
  assert.equal(backup.manifest.textures[textureName], hash(texture));

  let temporaryObjectRoot;
  let temporaryCatalog;
  let receivedFd;
  const result = await verifyCadArchive({ directory: backup.directory, verifyDatabase: async ({ dump, objectRefs, objectRoot, catalog }) => {
    receivedFd = dump;
    temporaryObjectRoot = objectRoot;
    temporaryCatalog = catalog;
    assert.ok(Number.isInteger(dump) && dump >= 0);
    assert.deepEqual(objectRefs, objectHashes);
    assert.notEqual(objectRoot, join(backup.directory, 'objects'));
    assert.equal((await lstat(objectRoot)).mode & 0o777, 0o700);
    assert.equal((await lstat(catalog)).mode & 0o777, 0o700);
    for (const data of bytes) assert.deepEqual(await readFile(join(objectRoot, hash(data))), data);
    assert.deepEqual(await readFile(join(catalog, textureName)), texture);
    const path = join(backup.directory, 'data.dump');
    await rename(path, `${path}.checked`);
    await writeFile(path, 'substituted', { mode: 0o600 });
    assert.deepEqual(readFileSync(dump), dumpBytes, 'FD остаётся на нулевой позиции и прежнем файле');
  } });
  assert.deepEqual(result, { objects: 2, textures: 1 });
  assert.throws(() => readFileSync(receivedFd), { code: 'EBADF' });
  for (const path of [temporaryObjectRoot, temporaryCatalog]) await assert.rejects(() => lstat(path), { code: 'ENOENT' });
});

test('снимок без внешних ссылок обходится без доступа к тому', unix, async t => {
  const f = await fixture(t);
  const backup = await backupCadArchive({ ...f.options,
    objectRoot: () => { throw new Error('Вызван поиск тома без ссылок'); },
    captureDatabase: async sink => ({ ...await f.captureDatabase(sink), objectRefs: [] }),
  });
  assert.deepEqual(backup.manifest.objects, {});
  assert.deepEqual(await readdir(join(backup.directory, 'objects')), []);
  assert.deepEqual(await verifyCadArchive({ directory: backup.directory, verifyDatabase: async ({ objectRefs }) => {
    assert.deepEqual(objectRefs, []);
  } }), { objects: 0, textures: 1 });
});

test('архиватор root читает закрытый том пользователя node по умолчанию', { skip: process.geteuid?.() !== 0 }, async t => {
  const f = await fixture(t);
  for (const name of await readdir(f.objectRoot)) await chown(join(f.objectRoot, name), 1000, 1000);
  await chown(f.objectRoot, 1000, 1000);
  const backup = await backupCadArchive({ ...f.options, objectUid: undefined });
  assert.equal(backup.objects, 2);
  assert.equal((await lstat(join(backup.directory, 'objects', objectHashes[0]))).uid, 0);
});

test('принимает от захвата только проверенный data.dump и SHA-256 из снимка', unix, async t => {
  const f = await fixture(t);
  const unreachable = () => { throw new Error('Вызван поиск тома до проверки ссылок'); };
  await assert.rejects(() => backupCadArchive({ ...f.options, objectRoot: unreachable, captureDatabase: async sink => {
    await sink('../data.dump', Readable.from([dumpBytes]));
  } }), /Expected one data.dump/u);
  await assert.rejects(() => backupCadArchive({ ...f.options, objectRoot: unreachable, captureDatabase: async sink => {
    const { dump } = await f.captureDatabase(sink);
    return { dump: { ...dump, bytes: 0 }, objectRefs: [] };
  } }), /database archive checksum does not match/u);
  await assert.rejects(() => backupCadArchive({ ...f.options, objectRoot: unreachable, captureDatabase: async sink => ({
    ...await f.captureDatabase(sink), objectRefs: [`${objectHashes[0]}\n`],
  }) }), /invalid CAD object reference/u);
  assert.deepEqual(await readdir(f.root), []);
});

test('закрывает дескриптор и удаляет временные копии при сбое восстановления БД', unix, async t => {
  const f = await fixture(t);
  const backup = await backupCadArchive(f.options);
  let temporaryObjectRoot;
  let receivedFd;
  await assert.rejects(() => verifyCadArchive({ directory: backup.directory, verifyDatabase: async ({ dump, objectRoot }) => {
    receivedFd = dump;
    temporaryObjectRoot = objectRoot;
    throw new Error('test restore failure');
  } }), /test restore failure/u);
  assert.throws(() => readFileSync(receivedFd), { code: 'EBADF' });
  await assert.rejects(() => lstat(temporaryObjectRoot), { code: 'ENOENT' });
  assert.ok((await lstat(backup.directory)).isDirectory());
});

test('отклоняет отсутствующий, чужой, общедоступный или изменённый объект при захвате', unix, async t => {
  for (const [label, change, error] of [
    ['missing', path => rm(path), /ENOENT/u],
    ['unsafe permissions', path => chmod(path, 0o644), /permissions are unsafe/u],
    ['symlink', async path => { await rm(path); await symlink(unrelatedHash, path); }, /permissions are unsafe/u],
    ['different bytes', path => writeFile(path, 'changed'), /checksum does not match/u],
  ]) await t.test(label, async entry => {
    const f = await fixture(entry);
    await change(join(f.objectRoot, objectHashes[0]));
    await assert.rejects(() => backupCadArchive(f.options), error);
    assert.deepEqual(await readdir(f.root), []);
  });
  const f = await fixture(t);
  await assert.rejects(() => backupCadArchive({ ...f.options, objectUid: process.geteuid() + 1 }), /permissions are unsafe/u);
  assert.deepEqual(await readdir(f.root), []);
});

test('проверяет точный состав, размер и SHA перед восстановлением PostgreSQL', unix, async t => {
  for (const [label, change, error] of [
    ['extra file', directory => writeFile(join(directory, 'manual.txt'), 'preserve'), /unexpected files/u],
    ['extra object', directory => writeFile(join(directory, 'objects', unrelatedHash), 'no reference'), /unexpected files/u],
    ['changed object', directory => writeFile(join(directory, 'objects', objectHashes[0]), 'changed'), /checksum does not match/u],
    ['extra manifest field', async directory => {
      const path = join(directory, 'manifest.json');
      const manifest = JSON.parse(await readFile(path, 'utf8'));
      manifest.untrusted = true;
      await writeFile(path, JSON.stringify(manifest));
    }, /archive format is invalid/u],
  ]) await t.test(label, async entry => {
    const f = await fixture(entry);
    const backup = await backupCadArchive(f.options);
    await change(backup.directory);
    await assert.rejects(() => verifyCadArchive({ directory: backup.directory, verifyDatabase: async () => {
      assert.fail('Восстановление PostgreSQL запущено до проверки архива');
    } }), error);
    assert.deepEqual(await readdir(f.root), [basename(backup.directory)]);
  });
});

test('удаляет только просроченные архивы v2 после успешной публикации', unix, async t => {
  const f = await fixture(t);
  const existing = await backupCadArchive({ ...f.options, date: new Date('2026-11-18T03:15:00Z') });
  const recent = await backupCadArchive({ ...f.options, date: new Date('2026-11-18T03:15:01Z') });
  const v1 = 'daily-20261118T031500Z-abcdef01';
  const migration = 'migration-20261110T100000Z-abcdef01';
  await mkdir(join(f.root, v1), { mode: 0o700 });
  await mkdir(join(f.root, migration), { mode: 0o700 });
  await assert.rejects(() => backupCadArchive({ ...f.options, captureDatabase: async sink => {
    await sink('data.dump', Readable.from([dumpBytes]));
    throw new Error('capture failed');
  } }), /capture failed/u);
  assert.equal((await lstat(existing.directory)).isDirectory(), true);
  const updated = await backupCadArchive(f.options);
  assert.equal(updated.pruned, 1);
  assert.deepEqual((await readdir(f.root)).sort(), [v1, migration, basename(recent.directory), basename(updated.directory)].sort());
});
