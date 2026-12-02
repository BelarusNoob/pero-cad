import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { assertCadObjectRoot, webConfig } from '../../apps/api/src/web/config.js';

const root = resolve(tmpdir(), 'pero-cad-config-example');
const origin = 'http://127.0.0.1:8787';
const outside = resolve(root, 'private', 'objects');

it('принимает абсолютный путь хранилища вне статики', () => {
  expect(webConfig({ BAZIS_CAD_OBJECT_ROOT: outside }, root, origin).cadObjectRoot).toBe(outside);
});

it('оставляет хранение в PostgreSQL, если хранилище не задано', () => {
  expect(webConfig({}, root, origin).cadObjectRoot).toBeUndefined();
});

it.each(['private/objects', '  '])('отклоняет неабсолютный путь хранилища %s', directory => {
  expect(() => webConfig({ BAZIS_CAD_OBJECT_ROOT: directory }, root, origin)).toThrow('BAZIS_CAD_OBJECT_ROOT');
});

it.each([resolve(root, 'public'), resolve(root, 'public', 'assets', 'objects'), root])(
  'отклоняет пересечение каталога хранилища со статикой %s', directory => {
    expect(() => webConfig({ BAZIS_WEB_DIST: 'public', BAZIS_CAD_OBJECT_ROOT: directory }, root, origin)).toThrow('BAZIS_CAD_OBJECT_ROOT');
  },
);

it('проверяет реальные каталоги до создания хранилища через псевдоним статики', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pero-cad-config-'));
  try {
    const publicRoot = join(directory, 'public');
    const privateRoot = join(directory, 'private', 'objects');
    const alias = join(directory, 'alias');
    await mkdir(publicRoot);
    await symlink(publicRoot, alias, 'junction');
    await expect(assertCadObjectRoot(join(alias, 'objects'), publicRoot)).rejects.toThrow('BAZIS_CAD_OBJECT_ROOT');
    await expect(assertCadObjectRoot(privateRoot, publicRoot)).resolves.toBeUndefined();
    await mkdir(privateRoot, { recursive: true });
    await symlink(privateRoot, join(publicRoot, 'assets'), 'junction');
    await expect(assertCadObjectRoot(privateRoot, publicRoot)).rejects.toThrow('BAZIS_CAD_OBJECT_ROOT');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
