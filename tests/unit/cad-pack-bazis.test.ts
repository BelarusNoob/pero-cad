import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { afterEach, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/cad-pack-bazis.mjs', import.meta.url));
const jpeg = await readFile(new URL('../../packages/web-model/assets/oak-veneer.jpg', import.meta.url));
const png = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#fe903c' } }).png().toBuffer();
const model = Buffer.concat([
  Buffer.from([0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0]), Buffer.alloc(689_123, 'контрольные байты'),
]);
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const created: string[] = [];

afterEach(async () => {
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
});

type Material = { materialName: string; texturePath: string };

async function fixture() {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'pero-cad-pack-bazis-'));
  created.push(scratch);
  const work = join(scratch, 'Снимок');
  const root = join(scratch, 'Исходные текстуры');
  const nested = join(root, 'Вложенные');
  const output = join(scratch, 'Новый каталог');
  const capture = join(work, 'pero-open-model.json');
  await Promise.all([mkdir(work), mkdir(nested, { recursive: true })]);
  await Promise.all([
    writeFile(join(work, 'model.b3d'), model),
    writeFile(join(nested, 'Дуб.jpg'), jpeg),
    writeFile(join(root, 'Рельеф.png'), png),
  ]);
  function run(assets = root) {
    return spawnSync(process.execPath, [script, '--capture', capture, '--texture-root', assets, '--output', output],
      { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  }
  async function declare(materials: Material[], extra: Record<string, unknown> = {}) {
    await writeFile(capture, '\uFEFF' + JSON.stringify({ format: 'pero-bazis-open-model', version: 1,
      modelFile: 'model.b3d', materials, ...extra }), 'utf8');
  }
  return { scratch, work, root, nested, output, capture, run, declare };
}

it('собирает новый каталог с исходными байтами и хешами без локальных путей', async () => {
  const f = await fixture();
  await f.declare([
    { materialName: 'Дуб', texturePath: 'Вложенные\\Дуб.jpg' },
    { materialName: 'Рельеф', texturePath: join(f.root, 'Рельеф.png') },
    { materialName: ' дуб ', texturePath: join(f.nested, 'Дуб.jpg') },
    { materialName: 'Светлый дуб', texturePath: join(f.nested, 'Дуб.jpg') },
  ], { unavailable: [{ objectPath: '4', materialName: 'Образец', reason: 'texture-path-unavailable' }] });
  const result = f.run();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toMatch(/недоступн/iu);
  expect((await readdir(f.output)).sort()).toEqual(['manifest.json', 'model.b3d', 'textures']);
  const pngFile = `textures/${hash(png)}.png`;
  const jpegFile = `textures/${hash(jpeg)}.jpg`;
  const contents = await readFile(join(f.output, 'manifest.json'), 'utf8');
  expect(JSON.parse(contents)).toEqual({ format: 'pero-bazis-open-model', version: 1, modelFile: 'model.b3d',
    modelSha256: hash(model), materials: [
      { materialName: 'Дуб', file: jpegFile, sha256: hash(jpeg) },
      { materialName: 'Рельеф', file: pngFile, sha256: hash(png) },
      { materialName: 'Светлый дуб', file: jpegFile, sha256: hash(jpeg) },
    ] });
  expect(contents).not.toContain('texturePath');
  expect(contents).not.toContain('Исходные текстуры');
  expect((await readFile(join(f.output, 'model.b3d'))).equals(model)).toBe(true);
  expect(await readFile(join(f.output, pngFile))).toEqual(png);
  expect(await readFile(join(f.output, jpegFile))).toEqual(jpeg);
  expect(await readdir(join(f.output, 'textures'))).toHaveLength(2);
});

it('отклоняет отсутствующую, неоднозначную, подменённую и внешнюю фактуру', async () => {
  const f = await fixture();
  const outside = join(f.scratch, 'Внешняя.png');
  await writeFile(outside, png);
  const invalid: { materials: Material[]; error: RegExp }[] = [
    { materials: [{ materialName: 'Дуб', texturePath: 'Дуб.jpg' }], error: /недоступ/u },
    { materials: [
      { materialName: 'Одинаковое имя', texturePath: 'Вложенные/Дуб.jpg' },
      { materialName: 'Одинаковое имя', texturePath: 'Рельеф.png' },
    ], error: /неоднозначн/u },
    { materials: [
      { materialName: 'Тёмный дуб', texturePath: 'Вложенные/Дуб.jpg' },
      { materialName: ' те\u0308мный ДУБ ', texturePath: 'Рельеф.png' },
    ], error: /неоднозначн/u },
    { materials: [{ materialName: 'Подмена', texturePath: 'Ложный PNG.png' }], error: /PNG|JPEG/u },
    { materials: [{ materialName: 'Переход', texturePath: '..\\Внешняя.png' }], error: /за предел|корн/u },
    { materials: [{ materialName: 'Абсолютный', texturePath: outside }], error: /за предел|корн/u },
  ];
  await writeFile(join(f.root, 'Ложный PNG.png'), jpeg);
  for (const item of invalid) {
    await f.declare(item.materials);
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(item.error);
    expect(existsSync(f.output)).toBe(false);
  }
});

it('блокирует ссылки и существующий выходной каталог', async () => {
  const f = await fixture();
  const outsideDir = join(f.scratch, 'Отдельный каталог');
  await mkdir(outsideDir);
  await writeFile(join(outsideDir, 'Чужой.png'), png);
  const alias = join(f.root, 'Ссылка');
  await symlink(outsideDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await f.declare([{ materialName: 'По ссылке', texturePath: 'Ссылка/Чужой.png' }]);
  const nestedLink = f.run();
  expect(nestedLink.status).toBe(1);
  expect(nestedLink.stderr).toMatch(/ссылк/u);
  expect(existsSync(f.output)).toBe(false);
  await f.declare([{ materialName: 'Корень через ссылку', texturePath: 'Чужой.png' }]);
  const linkedRoot = f.run(alias);
  expect(linkedRoot.status).toBe(1);
  expect(linkedRoot.stderr).toMatch(/ссылк/u);

  await f.declare([]);
  await mkdir(f.output);
  await writeFile(join(f.output, 'Существующий.txt'), 'Не менять');
  const existing = f.run();
  expect(existing.status).toBe(1);
  expect(existing.stderr).toMatch(/уже существует/u);
  expect(await readdir(f.output)).toEqual(['Существующий.txt']);
  expect(await readFile(join(f.output, 'Существующий.txt'), 'utf8')).toBe('Не менять');
});

it('удаляет только созданные им файлы при сбое сборки, после чего путь можно использовать повторно', async () => {
  const f = await fixture();
  await f.declare([]);
  const source = join(f.work, 'model.b3d');
  await writeFile(source, 'Повреждённая модель');
  const bad = f.run();
  expect(bad.status).toBe(1);
  expect(bad.stderr).toMatch(/заголовок B3D/u);
  expect(existsSync(f.output)).toBe(false);

  await writeFile(source, model);
  const retry = f.run();
  expect(retry.status, retry.stderr).toBe(0);
  expect((await readFile(join(f.output, 'model.b3d'))).equals(model)).toBe(true);
  expect(await readdir(join(f.output, 'textures'))).toEqual([]);
});
