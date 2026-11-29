import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDecorCatalog, decorSlug, decorTextureParams, defaultDecorCatalog } from '../src/decor-catalog.js';

const fileBytes = (tag: string) => Buffer.from(`decor-image-${tag}`, 'utf8');
const look = (over: Record<string, unknown> = {}) => ({
  stepX: 1000, stepY: 582.3, angleDeg: 90, bright: 0, color: '#9E825D', mirror: 0,
  shininess: 24, transparency: 0, stretch: false, offsetX: 0, offsetY: 0, useColor: false, ...over,
});
const egger = {
  brand: 'Egger', code: 'H1113', name: 'Дуб Канзас коричневый', category: 'wood', light: false,
  textureFile: 'Egger/H1113.jpg', thumbFile: 'Egger/thumbs/H1113.jpg', look: look(),
};

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

async function fixture(decors: unknown[]) {
  const root = await mkdtemp(join(tmpdir(), 'pero-decor-test-'));
  folders.push(root);
  for (const decor of decors as { textureFile: string; thumbFile: string }[]) {
    for (const file of [decor.textureFile, decor.thumbFile]) {
      const path = join(root, ...file.split('/'));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, fileBytes(file));
    }
  }
  await writeFile(join(root, 'manifest.json'), JSON.stringify({ version: 1, decors }));
  return root;
}

describe('Каталог декоров фасадов', () => {
  it('читает манифест, строит стабильные идентификаторы и пути файлов', async () => {
    const root = await fixture([
      egger,
      { brand: 'Евростандарт', code: '2230-Н', name: 'Белая ночь', category: 'plain', light: true,
        textureFile: 'Евростандарт/2230-Н.jpg', thumbFile: 'Евростандарт/thumbs/2230-Н.jpg', look: look() },
    ]);
    const catalog = createDecorCatalog(root);
    expect(catalog.entries().map(({ id }) => id)).toEqual(['facade-egger-h1113', 'facade-evrostandart-2230-n']);
    for (const id of catalog.entries().map(({ id }) => id)) expect(id).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
    expect(catalog.find('facade-egger-h1113')?.name).toBe('Дуб Канзас коричневый');
    expect(catalog.texturePath('facade-egger-h1113')).toBe(join(root, 'Egger', 'H1113.jpg'));
    expect(catalog.texture('facade-egger-h1113')?.bytes).toEqual(fileBytes('Egger/H1113.jpg'));
    expect(catalog.thumb('facade-egger-h1113')?.bytes).toEqual(fileBytes('Egger/thumbs/H1113.jpg'));
    expect(catalog.texture('facade-egger-h1113')?.etag).toMatch(/^[a-f0-9]{20}$/);
  });

  it('нормализует шаг и поворот текстуры под параметры материала', () => {
    const params = decorTextureParams({ ...egger, id: 'facade-egger-h1113' } as never);
    expect(params).toEqual({
      image: 'facade-egger-h1113', rotationDeg: 90, scaleMm: 1000, scaleMmY: 582.3,
      color: '#9E825D', roughness: 0.76, metallic: 0,
    });
    const turned = decorTextureParams({ ...egger, look: look({ angleDeg: 450, shininess: 90, mirror: 0.4 }) } as never);
    expect(turned.rotationDeg).toBe(90);
    expect(turned.roughness).toBeCloseTo(0.1);
    expect(turned.metallic).toBe(1);
  });

  it('фильтрует по категории, бренду и поиску с нормализацией ё', async () => {
    const root = await fixture([
      egger,
      { ...egger, code: 'H3157', name: 'Дуб Виченца', category: 'plain', textureFile: 'Egger/H3157.jpg', thumbFile: 'Egger/thumbs/H3157.jpg' },
      { brand: 'Kronospan', code: 'U072', name: 'Ёлка серая', category: 'stone', light: true,
        textureFile: 'Kronospan/U072.jpg', thumbFile: 'Kronospan/thumbs/U072.jpg', look: look() },
      { brand: 'Kronospan', code: 'F275', name: 'Бетон белый', category: 'concrete_metal', light: true,
        textureFile: 'Kronospan/F275.jpg', thumbFile: 'Kronospan/thumbs/F275.jpg', look: look() },
    ]);
    const catalog = createDecorCatalog(root);
    expect(catalog.page({}).brands).toEqual(['Egger', 'Kronospan']);
    expect(catalog.page({ category: 'stone,concrete_metal' }).items.map(({ code }) => code)).toEqual(['F275', 'U072']);
    expect(catalog.page({ brand: 'Egger' }).total).toBe(2);
    expect(catalog.page({ q: 'ЁЛКА' }).items.map(({ code }) => code)).toEqual(['U072']);
    expect(catalog.page({ q: 'h1113' }).items.map(({ id }) => id)).toEqual(['facade-egger-h1113']);
    const full = catalog.page({});
    expect(full.total).toBe(4);
    expect(full.items.every(({ id }) => id.startsWith('facade-'))).toBe(true);
    const sliced = catalog.page({ offset: 1, limit: 2 });
    expect(sliced.items).toHaveLength(2);
    expect(sliced.total).toBe(4);
    expect(catalog.page({ limit: 500 }).items).toHaveLength(4);
  });

  it('даёт разные идентификаторы разным декорам с одинаковым слагом', async () => {
    const root = await fixture([
      { ...egger, code: 'A/B', textureFile: 'Egger/A-B.jpg', thumbFile: 'Egger/thumbs/A-B.jpg' },
      { ...egger, code: 'A B', name: 'Дуб Канзас светлый', textureFile: 'Egger/A-B2.jpg', thumbFile: 'Egger/thumbs/A-B2.jpg' },
    ]);
    const catalog = createDecorCatalog(root);
    const ids = catalog.entries().map(({ id }) => id);
    expect(new Set(ids).size).toBe(2);
    expect(ids[0]).toMatch(/^facade-egger-a-b/);
    expect(ids[1]).toMatch(/^facade-egger-a-b-[a-f0-9]{6}$/);
  });

  it('отсутствующий манифест даёт пустой каталог, а повреждённый — понятную ошибку', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'pero-decor-empty-'));
    folders.push(empty);
    const missing = createDecorCatalog(empty);
    expect(missing.entries()).toEqual([]);
    expect(missing.page({}).total).toBe(0);
    expect(missing.texture('facade-egger-h1113')).toBeUndefined();

    const broken = await mkdtemp(join(tmpdir(), 'pero-decor-broken-'));
    folders.push(broken);
    await writeFile(join(broken, 'manifest.json'), '{ битый json');
    expect(() => createDecorCatalog(broken)).toThrow(/манифест/i);
    await writeFile(join(broken, 'manifest.json'), JSON.stringify({ version: 1, decors: [{ ...egger, category: 'metal' }] }));
    expect(() => createDecorCatalog(broken)).toThrow(/категория/i);
    await writeFile(join(broken, 'manifest.json'), JSON.stringify({ version: 1, decors: [{ ...egger, textureFile: '../побег.jpg' }] }));
    expect(() => createDecorCatalog(broken)).toThrow(/вне каталога/i);
  });

  it('defaultDecorCatalog читает переопределение окружения', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'pero-decor-noassets-'));
    folders.push(empty);
    vi.stubEnv('PERO_FACADE_DIR', empty);
    expect(defaultDecorCatalog().entries()).toEqual([]);
    const root = await fixture([egger]);
    vi.stubEnv('PERO_FACADE_DIR', root);
    expect(defaultDecorCatalog().entries().map(({ id }) => id)).toEqual(['facade-egger-h1113']);
  });
});

describe('Слаг идентификатора', () => {
  it('транслитерирует кириллицу и оставляет только латиницу, цифры и дефис', () => {
    expect(decorSlug('Евростандарт')).toBe('evrostandart');
    expect(decorSlug('ШКДП')).toBe('shkdp');
    expect(decorSlug('H1113, дуб')).toBe('h1113-dub');
    expect(decorSlug('  Nested//Путь  ')).toBe('nested-put');
    expect(decorSlug('***')).toBe('n');
  });
});
