import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

function localFile(path: string, value: string, type = '') {
  const file = new File([value], path.split('/').at(-1)!, { type });
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}

it('открывает выбор папки БАЗИС и сопоставление текстур в кабинете', async () => {
  const source = await readFile(new URL('../../apps/web/src/CadImport.tsx', import.meta.url), 'utf8');
  expect(source.includes('Модель из БАЗИС')).toBe(true);
  expect(source).toContain('Текстуры из папки');
  expect(source).toContain('<CadTextureFolder');
});

it('показывает скачивание упаковщика, команду Node.js и состав готового экспорта', async () => {
  const source = await readFile(new URL('../../apps/web/src/CadImport.tsx', import.meta.url), 'utf8');
  expect(source.includes('/api/web/cad/bazis/packager')).toBe(true);
  expect(source).toContain('Скачать упаковщик');
  expect(source).toContain('Node.js 22');
  const command = source.match(/<details>[\s\S]*?<\/details>/gu)?.find(details => details.includes('Команда упаковки'));
  expect(command).toMatch(/node cad-pack-bazis\.mjs[\s\S]*?--capture …[\s\S]*?--texture-root …[\s\S]*?--output …/u);
  expect(source).toMatch(/Готовая папка[\s\S]{0,140}model\.b3d[\s\S]{0,70}manifest\.json[\s\S]{0,70}textures/u);
});

it('предлагает упаковку сырого экспорта БАЗИС и принимает готовый набор файлов без списка материалов', async () => {
  const { readBazisFolder } = await import('../../apps/web/src/cad-texture-folder.js');
  const model = localFile('pack/model.b3d', 'fixture');
  const raw = localFile('pack/pero-open-model.json', '{}');
  const signal = new AbortController().signal;
  await expect(readBazisFolder([model, raw], signal)).rejects.toMatchObject({
    status: 400, message: expect.stringMatching(/упаковщик.*готовую папку/u),
  });
  const image = localFile('pack/Дуб.png', 'image', 'image/png');
  await expect(readBazisFolder([model, image], signal)).resolves.toMatchObject({ model, textures: { images: [{ file: image }] } });
});

it('сверяет SHA вложенной текстуры из манифеста и не предлагает её стеклу или неоднозначным материалам', async () => {
  const { readBazisFolder, eligibleTextureMaterials, suggestTextures } = await import('../../apps/web/src/cad-texture-folder.js');
  const digest = createHash('sha256').update('texture').digest('hex');
  const path = `textures/${digest}.jpg`;
  const model = localFile('pack/model.b3d', 'fixture');
  const manifest = localFile('pack/manifest.json', JSON.stringify({
    format: 'pero-bazis-open-model', version: 1, modelFile: 'model.b3d', modelSha256: 'a'.repeat(64),
    materials: [{ materialName: 'Дуб', file: path, sha256: digest }],
  }));
  const file = localFile(`pack/${path}`, 'texture', 'image/jpeg');
  const { textures } = await readBazisFolder([model, manifest, file], new AbortController().signal);
  const make = (id: string, name: string) => ({ id, name, color: '#aaa', kind: 'front' as const, unit: 'м²' as const });
  const scene = {
    materials: [make('wood', 'Дуб'), make('glass', 'Стекло бронза'), make('mirror', 'Зеркало')],
    panels: ['wood', 'glass', 'mirror'].map(id => ({
      id, materialId: id, name: id, moduleId: 'm', min: [0, 0, 0] as [number, number, number],
      max: [10, 10, 10] as [number, number, number], plane: 'xy' as const,
    })),
  };
  const materials = eligibleTextureMaterials(scene);
  expect(materials.map(item => item.id)).toEqual(['wood']);
  expect([...suggestTextures(materials, textures)]).toEqual([['wood', textures.images[0].id]]);
  expect(suggestTextures([...materials, make('duplicate', 'дуб')], textures).size).toBe(0);
  const wrong = localFile(`pack/${path}`, 'wrong', 'image/jpeg');
  const modified = await readBazisFolder([model, manifest, wrong], new AbortController().signal);
  expect(suggestTextures(materials, modified.textures).size).toBe(0);
});

it('отправляет только подтверждённое соответствие ID материалов и файлов без локальных путей', async () => {
  const { readTextureFolder, updateTextureFolder } = await import('../../apps/web/src/cad-texture-folder.js');
  const { signal } = new AbortController();
  const folder = await readTextureFolder([localFile('private/West/Дуб.png', 'image', 'image/png'),
    localFile('private/West/Unused.png', 'unused', 'image/png')], signal);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ project: { id: 'm' } }, { status: 201 }));
  vi.stubGlobal('fetch', fetch);
  const mappings = [{ materialId: 'exact-material', fileId: folder.images[0].id, scaleMm: 780, scaleMmY: 620, rotationDeg: 8 }];

  await updateTextureFolder('m', 'base', folder, mappings, 'fixture-key', signal);
  const [url, init] = fetch.mock.calls[0];
  const form = init?.body as FormData;
  expect(url).toBe('/api/web/cad/projects/m/texture-folder');
  expect(new Headers(init?.headers).get('Idempotency-Key')).toBe('fixture-key');
  expect(form.get('baseRevisionId')).toBe('base');
  expect(form.get('mappings')).toBe(JSON.stringify(mappings));
  expect([...form.keys()]).toEqual(['baseRevisionId', 'mappings', `texture:${mappings[0].fileId}`]);
  expect((form.get(`texture:${mappings[0].fileId}`) as File).name).toBe(`${mappings[0].fileId}.png`);
});

it('не предлагает одноимённые изображения и не принимает путь за пределами каталога экспорта', async () => {
  const { readTextureFolder, suggestTextures } = await import('../../apps/web/src/cad-texture-folder.js');
  const signal = new AbortController().signal;
  const digest = 'a'.repeat(64);
  const folder = await readTextureFolder([
    localFile('pack/first/Дуб.png', 'one', 'image/png'),
    localFile('pack/second/дуб.jpg', 'two', 'image/jpeg'),
    localFile('pack/manifest.json', JSON.stringify({
      format: 'pero-bazis-open-model', version: 1, modelFile: 'model.b3d', modelSha256: digest,
      materials: [{ materialName: 'Дуб', file: '../Дуб.png', sha256: digest }],
    })),
  ], signal);
  expect(folder.modelSha256).toBeUndefined();
  expect(folder.warnings).toHaveLength(1);
  expect(suggestTextures([{ id: 'oak', name: 'Дуб', color: '#aaa', kind: 'board', unit: 'м²' }], folder).size).toBe(0);
});
