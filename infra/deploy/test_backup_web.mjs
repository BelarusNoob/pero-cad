import assert from 'node:assert/strict';
import { readdir, readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

const names = ['data.dump', 'textures.tar', 'manifest.json'];
const now = new Date('2026-12-02T03:15:00Z');

async function fixture(t) {
  const { backup, pruneBackups } = await import('./backup_web.mjs');
  const root = await mkdtemp(join(tmpdir(), 'pero-backup-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filesSeen = [];
  const allowed = async path => {
    filesSeen.push(path);
    const files = await readdir(path);
    assert.deepEqual(files.sort(), [...names].sort());
  };
  async function add(name, extra = false) {
    const path = join(root, name);
    await mkdir(path, { mode: 0o700 });
    for (const file of names) await writeFile(join(path, file), 'fixture', { mode: 0o600 });
    if (extra) await writeFile(join(path, 'manual.txt'), 'preserve');
    return path;
  }
  return { backup, pruneBackups, root, filesSeen, allowed, add };
}

test('Служба запускает полный архив через закреплённый Node и устанавливает прежние инструменты', async () => {
  const unit = await readFile(new URL('./backup-pero-cad.service', import.meta.url), 'utf8');
  assert.match(unit, /ExecStart=\/opt\/pero-cad\/runtime\/node-v22\.23\.5\/bin\/node \/opt\/pero-cad\/migration-tools\/cad-backup\.mjs backup/u);
  const installer = await readFile(new URL('./install-watcher.sh', import.meta.url), 'utf8');
  for (const name of ['cad-backup.mjs', 'cad-backup-files.mjs', 'backup_web.mjs', 'migration_schema.mjs', 'migration_web.mjs', 'migration-db.mjs', 'archive-v1.mjs', 'backup-pero-cad.service', 'backup-pero-cad.timer']) {
    assert.ok(installer.includes(name), 'Отсутствует ' + name);
  }
  assert.doesNotMatch(installer, /\b(?:backup_web|migration_schema|migration_web)\.py\b/u);
});

test('Публикует только проверенный новый архив и возвращает точные счётчики', async t => {
  const f = await fixture(t);
  const old = await f.add('daily-20261118T031500Z-abcdef01');
  const recent = 'daily-20261118T031501Z-abcdef01';
  await f.add(recent);
  const capture = async ({ sink }) => {
    const dump = await sink('data.dump', Readable.from([Buffer.from('abc'), Buffer.from('def')]));
    assert.equal(dump.bytes, 6);
    await sink('textures.tar', Readable.from([Buffer.from('fake textures')]));
    await sink('manifest.json', Readable.from([Buffer.from('fake marker')]));
    return { snapshot: { tables: { web_projects: { count: 1 } } }, textures: { 'image.png': 'fixture-hash' } };
  };
  const result = await f.backup({ root: f.root, date: now, captureArchive: capture, validateArchive: f.allowed });
  assert.equal(result.pruned, 1);
  assert.equal(result.textures, 1);
  assert.equal(result.tables.web_projects.count, 1);
  assert.match(result.archive, /daily-20261202T031500Z-[0-9a-f]{8}$/u);
  assert.ok(f.filesSeen[0].endsWith('.staging'));
  assert.equal(f.filesSeen[1], old);
  assert.equal(await readFile(join(result.archive, 'data.dump'), 'utf8'), 'abcdef');
  assert.deepEqual((await readdir(f.root)).sort(), [recent, result.archive.split(/[\\/]/u).at(-1)].sort());
});

test('Ошибка захвата удаляет свой временный архив и сохраняет старый', async t => {
  const f = await fixture(t);
  const old = 'daily-20261115T031500Z-abcdef01';
  await f.add(old);
  const capture = async ({ sink }) => {
    await sink('data.dump', Readable.from([Buffer.from('unfinished')]));
    throw new Error('test capture failure');
  };
  await assert.rejects(() => f.backup({
    root: f.root, date: now, captureArchive: capture, validateArchive: f.allowed,
  }), /test capture failure/u);
  assert.deepEqual(await readdir(f.root), [old]);
  assert.deepEqual(f.filesSeen, []);
});

test('Отклоняет лишний файл внутри просроченного архива до удаления', async t => {
  const f = await fixture(t);
  const old = await f.add('daily-20261117T031500Z-abcdef01', true);
  await assert.rejects(() => f.pruneBackups(f.root, now, f.allowed), /unexpected files/u);
  assert.equal(await readFile(join(old, 'manual.txt'), 'utf8'), 'preserve');
  assert.deepEqual(f.filesSeen, []);
});

test('Не удаляет ошибочный архив и архивы других типов', async t => {
  const f = await fixture(t);
  const migration = 'migration-20261117T031500Z-abcdef01';
  const impossible = 'daily-20261131T031500Z-abcdef01';
  await f.add(migration);
  await f.add(impossible);
  await assert.rejects(() => f.pruneBackups(f.root, now, f.allowed), /archive date/u);
  assert.deepEqual(await readdir(f.root), [impossible, migration].sort());
});

test('Невалидная дата не допускает удаления свежей копии', async t => {
  const f = await fixture(t);
  const recent = 'daily-20261202T031400Z-abcdef01';
  await f.add(recent);
  for (const date of [undefined, new Date(NaN)]) {
    await assert.rejects(() => f.pruneBackups(f.root, date, f.allowed), /retention date/u);
  }
  assert.deepEqual(await readdir(f.root), [recent]);
  assert.deepEqual(f.filesSeen, []);
});
