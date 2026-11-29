import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { editToolCatalog } from '../src/edit-catalog.js';
import { getTextureAsset, listTextureAssets } from '../src/texture-library.js';

let directory: string | undefined;
const cleanupFiles = new Set<string>();
const cleanupFolders: string[] = [];

async function catalogDir() {
  directory = await mkdtemp(join(tmpdir(), 'pero-texture-test-'));
  vi.stubEnv('PERO_TEXTURE_DIR', directory);
  return directory;
}

async function put(name: string, bytes: Buffer) {
  const path = join(directory!, name);
  await writeFile(path, bytes);
  cleanupFiles.add(path);
  return path;
}

async function texture(color: string, format: 'png' | 'jpeg' = 'png', width = 6, height = 6) {
  return await sharp({ create: { width, height, channels: 3, background: color } }).toFormat(format).toBuffer();
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const path of cleanupFiles) await rm(path, { force: true });
  for (const folder of cleanupFolders.reverse()) await rm(folder, { recursive: true, force: true });
  if (directory) await rmdir(directory);
  cleanupFiles.clear();
  cleanupFolders.length = 0;
  directory = undefined;
});

describe('Каталог безопасных текстур', () => {
  it('читает встроенные фактуры без настроенного каталога', async () => {
    vi.stubEnv('PERO_TEXTURE_DIR', '');
    const list = listTextureAssets();
    expect(list.map(({ id, mimeType }) => [id, mimeType])).toEqual([
      ['oak-veneer', 'image/jpeg'], ['cast-concrete', 'image/jpeg'], ['pale-oak-grain','image/jpeg'], ['light-travertine-grain', 'image/jpeg'],
    ]);
    expect(getTextureAsset('oak-veneer')?.bytes).toEqual(await readFile(new URL('../assets/oak-veneer.jpg', import.meta.url)));
    expect(getTextureAsset('https://example.test/texture.jpg')).toBeUndefined();
    expect(getTextureAsset('../assets/oak-veneer.jpg')).toBeUndefined();
  });

  it('проверяет содержимое и размеры, исключает лишние пути и не раскрывает их в каталоге', async () => {
    const root = await catalogDir();
    const validPng = await texture('#588aac');
    const validJpeg = await texture('#796353', 'jpeg');
    const source = await put('Дуб 001.png', validPng);
    await put('Камень.jpg', validJpeg);
    await put('Подмена.jpg', validPng);
    await put('Повреждённый.png', validPng.subarray(0, 45));
    await put('.hidden.png', validPng);
    await put('Слишком широкая.png', await texture('#ff0000', 'png', 4100, 1));
    await put('Слишком большая.png', Buffer.alloc(8 * 1024 * 1024 + 1));
    const nested = join(root, 'nested');
    await mkdir(nested);
    cleanupFolders.push(nested);
    await put('nested/Текстура.png', await texture('#aabbcc'));
    const link = join(root, 'Ссылка.png');
    try {
      await symlink(source, link, 'file');
      cleanupFiles.add(link);
    } catch (error) {
      if (!['EPERM', 'ENOSYS', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }

    const catalog = listTextureAssets();
    const external = catalog.filter(({ id }) => id.startsWith('texture-'));
    expect(external.map(({ name, mimeType }) => [name, mimeType])).toEqual([
      ['Дуб 001', 'image/png'], ['Камень', 'image/jpeg'],
    ]);
    for (const entry of catalog) expect(Object.keys(entry).sort()).toEqual(['id', 'mimeType', 'name']);
    expect(getTextureAsset(external[0].id)?.bytes).toEqual(validPng);
    expect(getTextureAsset(external[1].id)?.bytes).toEqual(validJpeg);
    expect(editToolCatalog().find((rule) => rule.action === 'setAppearance')?.textureAssets).toEqual(catalog);
  });

  it('выдаёт один ID на одинаковые байты и никогда не подменяет содержимое старого ID', async () => {
    await catalogDir();
    const before = await texture('#997755');
    const after = await texture('#dda377');
    const path = await put('Шпон.png', before);
    await put('Шпон копия.png', before);
    const selected = listTextureAssets().filter(({ id }) => id.startsWith('texture-'));
    const originalId = 'texture-' + createHash('sha256').update(before).digest('hex').slice(0, 40);
    expect(selected.map(({ id }) => id)).toEqual([originalId]);
    const archived = join(directory!, 'Архив.png');
    await rename(path, archived);
    cleanupFiles.add(archived);
    expect(getTextureAsset(originalId)?.bytes).toEqual(before);

    await put('Шпон.png', after);
    expect(getTextureAsset(originalId)?.bytes).toEqual(before);
    const replacement = listTextureAssets().find(({ name }) => name === 'Шпон')!;
    expect(replacement.id).not.toBe(originalId);
    expect(getTextureAsset(replacement.id)?.bytes).toEqual(after);
    await rm(archived);
    await rm(join(directory!, 'Шпон копия.png'));
    expect(getTextureAsset(originalId)).toBeUndefined();
    expect(getTextureAsset(replacement.id)?.bytes).toEqual(after);
  });

  it('разрешает идентификаторы декоров фасадов из переопределённого каталога', async () => {
    vi.stubEnv('PERO_TEXTURE_DIR', '');
    const root = await mkdtemp(join(tmpdir(), 'pero-decor-texture-'));
    cleanupFolders.push(root);
    const jpeg = await texture('#796353', 'jpeg');
    await mkdir(join(root, 'Egger', 'thumbs'), { recursive: true });
    await writeFile(join(root, 'Egger', 'H1113.jpg'), jpeg);
    await writeFile(join(root, 'Egger', 'thumbs', 'H1113.jpg'), jpeg);
    await writeFile(join(root, 'manifest.json'), JSON.stringify({ version: 1, decors: [{
      brand: 'Egger', code: 'H1113', name: 'Дуб Канзас коричневый', category: 'wood', light: false,
      textureFile: 'Egger/H1113.jpg', thumbFile: 'Egger/thumbs/H1113.jpg',
      look: { stepX: 1000, stepY: 582.3, angleDeg: 90, bright: 0, color: '#9E825D', mirror: 0,
        shininess: 24, transparency: 0, stretch: false, offsetX: 0, offsetY: 0, useColor: false },
    }] }));
    vi.stubEnv('PERO_FACADE_DIR', root);
    const asset = getTextureAsset('facade-egger-h1113');
    expect(asset?.mimeType).toBe('image/jpeg');
    expect(asset?.name).toBe('Дуб Канзас коричневый H1113');
    expect(asset?.bytes).toEqual(jpeg);
    expect(getTextureAsset('facade-unknown-000')).toBeUndefined();
    expect(getTextureAsset('facade-')).toBeUndefined();
    // Декоры не попадают в список текстур планировщика.
    expect(listTextureAssets().some(({ id }) => id.startsWith('facade-'))).toBe(false);
  });
});
