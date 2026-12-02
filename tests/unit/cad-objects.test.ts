import { createHash } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CadObjects, loadCadBytes, loadCadScene } from '../../apps/api/src/web/cad-objects.js';
import type { Scene } from '../../apps/api/src/web/types.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, link: vi.fn(fs.link) };
});

const unavailable = { statusCode: 503 };
const original = Buffer.from([0x42, 0x5a, 0x38, 0x35, 0, 0xfd]);
const digest = createHash('sha256').update(original).digest('hex');
const scene: Scene = {
  units: 'mm', name: 'Шкаф', modules: [], materials: [], panels: [],
  bounds: { min: [0, 0, 0], max: [600, 720, 16] },
};

let temporaryRoot: string;
let directory: string;
let root: string;
let objects: CadObjects;

beforeEach(async () => {
  temporaryRoot = await realpath(tmpdir());
  directory = await mkdtemp(join(temporaryRoot, 'pero-cad-objects-'));
  root = join(directory, 'files');
  objects = new CadObjects(root);
});

afterEach(async () => {
  if (directory && dirname(directory) === temporaryRoot) await rm(directory, { recursive: true, force: true });
});

it('создаёт каталог и отклоняет относительный путь или файл вместо каталога', async () => {
  await Promise.all([objects.prepare(), objects.prepare()]);
  expect((await stat(root)).isDirectory()).toBe(true);
  const nested = join(directory, 'nested', 'files');
  await new CadObjects(nested).prepare();
  expect((await stat(nested)).isDirectory()).toBe(true);
  const file = join(directory, 'not-a-directory');
  await writeFile(file, original);
  await expect(new CadObjects('relative/cad').prepare()).rejects.toMatchObject(unavailable);
  await expect(new CadObjects(file).prepare()).rejects.toMatchObject(unavailable);
});

it.skipIf(process.platform === 'win32')('хранит каталог и объекты без доступа группы и остальных пользователей', async () => {
  await expect(objects.put(original)).resolves.toBe(digest);
  expect((await stat(root)).mode & 0o777).toBe(0o700);
  expect((await stat(join(root, digest))).mode & 0o777).toBe(0o600);
  const shared = join(directory, 'shared');
  await mkdir(shared);
  await chmod(shared, 0o755);
  await expect(new CadObjects(shared).prepare()).rejects.toMatchObject(unavailable);
});

it('одновременно и повторно сохраняет один объект без временных файлов', async () => {
  const other = new CadObjects(root);
  const writes = Array.from({ length: 10 }, (_, index) => (index % 2 ? objects : other).put(original));
  expect(await Promise.all(writes)).toEqual(Array(10).fill(digest));
  await expect(other.put(original)).resolves.toBe(digest);
  expect(await readdir(root)).toEqual([digest]);
  await expect(other.read(digest)).resolves.toEqual(original);
});

it('отклоняет отсутствующий или повреждённый объект и сохраняет конфликтующий файл для проверки', async () => {
  await objects.prepare();
  await expect(objects.read(digest)).rejects.toMatchObject(unavailable);
  await expect(objects.put(original)).resolves.toBe(digest);
  const path = join(root, digest);
  const damaged = Buffer.from(original);
  damaged[0] = 0xff;
  await writeFile(path, damaged);
  await expect(objects.read(digest)).rejects.toMatchObject(unavailable);
  await expect(objects.put(original)).rejects.toMatchObject(unavailable);
  expect(await readFile(path)).toEqual(damaged);
  expect(await readdir(root)).toEqual([digest]);
});

it('удаляет временный объект, если победившая конкурентная запись повреждена', async () => {
  const damaged = Buffer.from('повреждённая копия');
  vi.mocked(link).mockImplementationOnce(async (_source, target) => {
    await writeFile(target, damaged, { flag: 'wx' });
    throw Object.assign(new Error('Объект уже существует.'), { code: 'EEXIST' });
  });
  await expect(objects.put(original)).rejects.toMatchObject(unavailable);
  expect(await readFile(join(root, digest))).toEqual(damaged);
  expect(await readdir(root)).toEqual([digest]);
});

it('принимает только канонический SHA-256 в качестве имени объекта', async () => {
  const outside = join(directory, 'outside');
  await writeFile(outside, original);
  for (const invalid of ['../outside', `..\\${digest}`, digest.toUpperCase(), `${digest}\n`, outside]) {
    await expect(objects.read(invalid)).rejects.toMatchObject(unavailable);
  }
  expect(await readFile(outside)).toEqual(original);
});

it.skipIf(process.platform === 'win32')('отклоняет символьную ссылку вместо каталога или объекта', async () => {
  await objects.prepare();
  const alias = join(directory, 'alias');
  await symlink(root, alias);
  await expect(new CadObjects(alias).prepare()).rejects.toMatchObject(unavailable);
  await expect(new CadObjects(join(alias, 'child')).prepare()).rejects.toMatchObject(unavailable);
  expect(await readdir(root)).toEqual([]);
  const outside = join(directory, 'outside');
  await writeFile(outside, original);
  await symlink(outside, join(root, digest));
  await expect(objects.read(digest)).rejects.toMatchObject(unavailable);
  await expect(objects.put(original)).rejects.toMatchObject(unavailable);
});

it('читает прежние данные и требует доступный объект при наличии ссылки', async () => {
  await expect(loadCadBytes(undefined, original, null)).resolves.toBe(original);
  await expect(loadCadScene(undefined, scene, null)).resolves.toBe(scene);
  await expect(loadCadBytes(undefined, null, null)).rejects.toMatchObject(unavailable);
  await expect(loadCadScene(undefined, null, null)).rejects.toMatchObject(unavailable);
  await expect(loadCadBytes(undefined, original, digest)).rejects.toMatchObject(unavailable);
  await expect(loadCadBytes(objects, original, digest)).rejects.toMatchObject(unavailable);
  await expect(loadCadScene(objects, scene, digest)).rejects.toMatchObject(unavailable);
});

it('читает проверенную JSON-сцену и отклоняет объекты неверного формата', async () => {
  const stored = await objects.put(Buffer.from(JSON.stringify(scene)));
  await expect(loadCadBytes(objects, null, stored)).resolves.toEqual(Buffer.from(JSON.stringify(scene)));
  await expect(loadCadScene(objects, null, stored)).resolves.toEqual(scene);
  for (const text of ['{"name":', '[]', '{}', JSON.stringify({ ...scene, bounds: { min: [], max: [] } })]) {
    const invalid = await objects.put(Buffer.from(text));
    await expect(loadCadScene(objects, null, invalid)).rejects.toMatchObject(unavailable);
  }
  const invalidEncoding = Buffer.from(JSON.stringify({ ...scene, name: 'X' }));
  invalidEncoding[invalidEncoding.indexOf('X')] = 0xff;
  const invalid = await objects.put(invalidEncoding);
  await expect(loadCadScene(objects, null, invalid)).rejects.toMatchObject(unavailable);
});
