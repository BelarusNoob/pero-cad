import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import * as archive from './archive-v1.mjs';

const png = Buffer.from('89504e470d0a1a0a66697874757265', 'hex');
const jpeg = Buffer.from('ffd8ff66697874757265', 'hex');
const unicodeName = `texture-я${'щ'.repeat(50)}.png`;
const images = new Map([['birch.jpg', jpeg], [unicodeName, png]]);
const primary = ['web_projects', 'web_turns', 'web_attachments', 'web_revisions'];
const platformSupportsOwnership = typeof process.geteuid === 'function';

// Получен из Python tarfile с двумя синтетическими изображениями. Сжатие в тесте
// сокращает литерал, а на вход загрузчику поступает исходный несжатый tar.
const pythonTar = gunzipSync(Buffer.from(
  'H4sIAAAAAAACCu3WQQqCQBTG8VkLXaCVF0jfmOUqaler8ApWVrYIMQWv4Kqzues2VkJEBUGQRfT/zeINs5nF45s3syiZr61NvFLNkZO+SF3lsYpo57qvz72e9pQp6gOyXRokpyvVf6oO1TLK0ywJFf6QZVv2yA/ySRgswqS5/MuT/GvPvc2/Fuec/5z8N047rhkH6XqQhvUr0Cn3ZdH8suLtyiB933dp+/B15x6+af57d/nvu90u8/8TCn86bhltg08AAAAAAAAAAAAAAPy2I7RREZYAKAAA',
  'base64',
));

function checksum(bytes) {
  return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pero-archive-v1-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function makeArchive(t, tar = pythonTar, customize = value => value) {
  const root = await fixture(t);
  const path = join(root, 'daily-20261104T102030Z-abcdef01');
  await mkdir(path, { mode: 0o700 });
  const dump = Buffer.from('PGDMP synthetic, never restored');
  const manifest = customize({
    format: 1, capturedUtc: '20261104T102030Z',
    snapshot: { tables: Object.fromEntries(primary.map(table => [table, { count: 0, sha256: checksum(Buffer.alloc(0)).sha256 }])), unfinished: 0 },
    textures: Object.fromEntries([...images].map(([name, data]) => [name, checksum(data).sha256])),
    files: { 'data.dump': checksum(dump), 'textures.tar': checksum(tar) },
  });
  await Promise.all([
    writeFile(join(path, 'data.dump'), dump, { mode: 0o600 }),
    writeFile(join(path, 'textures.tar'), tar, { mode: 0o600 }),
    writeFile(join(path, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 }),
  ]);
  return { path, root, manifest, dump };
}

test('потоково проверяет и передаёт все байты без завершения чужого writable', async () => {
  const chunks = [Buffer.from('first'), Buffer.alloc(1024 * 1024, 17), Buffer.from('end')];
  const received = [];
  const destination = new Writable({ highWaterMark: 1, write(data, _encoding, done) {
    setImmediate(() => { received.push(Buffer.from(data)); done(); });
  } });
  const result = await archive.digestStream(Readable.from(chunks), destination);
  assert.equal(destination.writableEnded, false);
  assert.deepEqual(Buffer.concat(received), Buffer.concat(chunks));
  destination.end();
  await finished(destination);
  assert.deepEqual(result, checksum(Buffer.concat(chunks)));
  assert.deepEqual(await archive.digestStream(Readable.from(chunks)), result);
});

test('передаёт сбои источника и назначения вызывающей операции', async () => {
  async function* badSource() {
    yield Buffer.from('partial');
    throw new Error('source failed');
  }
  await assert.rejects(() => archive.digestStream(Readable.from(badSource())), /source failed/u);
  const failed = new Writable({ write(_part, _encoding, done) { setImmediate(() => done(new Error('sink failed'))); } });
  await assert.rejects(() => archive.digestStream(Readable.from([Buffer.from('partial')]), failed), /sink failed/u);
});

test('сохраняет область таблиц, ревизию контрольного B3D и штамп UTC', () => {
  assert.deepEqual(archive.PRIMARY, primary);
  assert.deepEqual(archive.archiveTables([...archive.PRIMARY, ...archive.OPTIONAL].reverse()), [...archive.PRIMARY, ...archive.OPTIONAL]);
  assert.throws(() => archive.archiveTables(['web_projects']), /unexpected table scope/u);
  assert.throws(() => archive.archiveTables([...primary, 'cad_projects']), /unexpected table scope/u);
  assert.throws(() => archive.archiveTables([...primary, archive.DIMENSIONS[0]]), /dimension review schema is incomplete/u);
  assert.deepEqual(Object.keys(archive.RECEIPT_PROJECTIONS).sort(), ['009', '012', 'pre-009']);
  const id = 'F00DF00D-F00D-F00D-F00D-F00DF00DF00D';
  assert.deepEqual(archive.artifactCheck(id, 'A'.repeat(64)), [id.toLowerCase(), 'a'.repeat(64)]);
  assert.equal(archive.artifactCheck(), null);
  assert.throws(() => archive.artifactCheck(`${id}\n`, 'A'.repeat(64)), /revision UUID/u);
  assert.throws(() => archive.artifactCheck(id, 'broken'), /SHA-256 digest/u);
  assert.equal(archive.utcstamp(new Date('2026-11-04T10:20:30.111Z')), '20261104T102030Z');
});

test('читает прежний Python v1 с байтовым PAX path и без поля artifact', { skip: !platformSupportsOwnership }, async t => {
  const f = await makeArchive(t);
  const opened = await archive.loadArchive(f.path);
  assert.deepEqual(opened.tables, primary);
  assert.equal(opened.manifest.snapshot.artifact, null);
  assert.deepEqual(opened.textures, images);
});

test('передаёт в stdin проверенный дескриптор dump с начала файла после замены имени', { skip: process.platform !== 'linux' }, async t => {
  const f = await makeArchive(t);
  const { dump } = await archive.loadArchive(f.path, { keepDump: true });
  assert(dump && dump.fd >= 0, 'Проверенный дескриптор должен остаться открыт.');
  try {
    const path = join(f.path, 'data.dump');
    await rename(path, join(f.path, 'checked.dump'));
    await writeFile(path, 'substituted bytes', { mode: 0o600 });
    const child = spawnSync(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
      stdio: [dump.fd, 'pipe', 'pipe'], timeout: 5000,
    });
    assert.equal(child.status, 0, child.stderr?.toString() || child.error?.message);
    assert.deepEqual(child.stdout, f.dump);
  } finally {
    await dump.close();
  }
});

test('закрывает dump в обычном режиме и при ошибке проверки остального архива', { skip: process.platform !== 'linux' }, async t => {
  async function checkClosed(path) {
    const fdDirectory = '/proc/self/fd';
    const links = await Promise.all((await readdir(fdDirectory)).map(async name => {
      try {
        return await readlink(join(fdDirectory, name));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
      }
    }));
    assert(!links.includes(join(path, 'data.dump')), 'Дескриптор dump оставлен открытым.');
  }
  const valid = await makeArchive(t);
  const loaded = await archive.loadArchive(valid.path);
  assert.equal(Object.hasOwn(loaded, 'dump'), false);
  await checkClosed(valid.path);
  const invalid = await makeArchive(t);
  await writeFile(join(invalid.path, 'textures.tar'), 'invalid');
  await assert.rejects(() => archive.loadArchive(invalid.path, { keepDump: true }), /archive checksum does not match/u);
  await checkClosed(invalid.path);
});

test('формирует читаемый tar с длинным именем, включая Unicode и знак равенства', { skip: !platformSupportsOwnership }, async t => {
  const name = unicodeName.replace('texture-', 'material=a-');
  const expected = new Map([['birch.jpg', jpeg], [name, png]]);
  const stream = archive.textureArchive(expected);
  assert(stream instanceof Readable);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const f = await makeArchive(t, Buffer.concat(chunks), manifest => ({ ...manifest, textures: archive.textureManifest(expected) }));
  assert.deepEqual((await archive.loadArchive(f.path)).textures, expected);
});

test('останавливается на неверных правах доступа, символической ссылке или SHA', { skip: !platformSupportsOwnership }, async t => {
  await t.test('открытый каталог', async entry => {
    const f = await makeArchive(entry);
    await chmod(f.path, 0o750);
    await assert.rejects(() => archive.loadArchive(f.path), /access permissions are unsafe/u);
  });
  await t.test('ссылка на обычный файл', async entry => {
    const f = await makeArchive(entry);
    await rename(join(f.path, 'data.dump'), join(f.path, 'actual'));
    await symlink('actual', join(f.path, 'data.dump'));
    await assert.rejects(() => archive.loadArchive(f.path), /access permissions are unsafe/u);
  });
  await t.test('изменённые байты dump', async entry => {
    const f = await makeArchive(entry);
    const changed = Buffer.from(f.dump);
    changed[0] ^= 0x20;
    await writeFile(join(f.path, 'data.dump'), changed);
    await assert.rejects(() => archive.loadArchive(f.path), /archive checksum does not match/u);
  });
  await t.test('изменённый SHA отдельной текстуры', async entry => {
    const f = await makeArchive(entry, pythonTar, value => ({ ...value, textures: { ...value.textures, 'birch.jpg': '1'.repeat(64) } }));
    await assert.rejects(() => archive.loadArchive(f.path), /catalogue checksums do not match/u);
  });
});

test('не принимает tar с повреждённым заголовком или выходом из каталога в PAX', { skip: !platformSupportsOwnership }, async t => {
  const brokenHeader = Buffer.from(pythonTar);
  brokenHeader[0] = 0x78;
  const traversal = Buffer.from(pythonTar);
  const pathOffset = traversal.indexOf(Buffer.from('path=texture-'));
  assert(pathOffset > 0);
  traversal.write('../bad--', pathOffset + 'path='.length, 'ascii');
  for (const [label, raw, expected] of [
    ['checksum', brokenHeader, /tar header checksum/u], ['PAX path', traversal, /invalid image/u],
    ['truncated', pythonTar.subarray(0, 1100), /truncated texture archive/u],
  ]) {
    await t.test(label, async entry => {
      const f = await makeArchive(entry, raw);
      await assert.rejects(() => archive.loadArchive(f.path), expected);
    });
  }
});

test('восстанавливает каталог без перезаписи отличающихся данных', { skip: !platformSupportsOwnership }, async t => {
  const f = await makeArchive(t);
  const destination = join(f.root, 'restored-textures');
  assert.equal(await archive.restoreTextures(f.path, destination), images.size);
  assert.equal(await archive.restoreTextures(f.path, destination), images.size);
  assert.deepEqual(await archive.textureFiles(destination), images);
  assert.equal((await stat(join(destination, unicodeName))).mode & 0o777, 0o644);
  const changed = Buffer.concat([jpeg, Buffer.from('other')]);
  await writeFile(join(destination, 'birch.jpg'), changed);
  await assert.rejects(() => archive.restoreTextures(f.path, destination), /contains different images/u);
  assert.deepEqual(await readFile(join(destination, 'birch.jpg')), changed);
  assert.deepEqual((await readdir(destination)).sort(), [...images.keys()].sort());
});
