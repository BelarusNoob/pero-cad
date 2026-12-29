import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, rm, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { it } from 'vitest';
import { webConfig } from '../../apps/api/src/web/config.js';

const root = resolve('.tmp/qa');
const owner = 'employee:test-one';
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const reference = Buffer.from('данные для проверки чтения');
const item = {
  id: 'check-16', label: 'Конфирмат для плиты 16 мм', thicknessMm: 16, referenceSha256: digest(reference),
  sample: { ownerUid: 5, faceUid: 1, edgeUid: 2 }, offsets: { startMm: 40, endMm: 51.5 },
};
const other = {
  ...item, id: 'check-18', label: 'Стяжка', thicknessMm: 18, referenceSha256: digest('второй'),
  envelope: { diameterMm: 10, insertionMm: 50, projectionMm: 0, confirmed: true },
};
const json = JSON.stringify({ version: 1, items: [item, other] });
const invites = { BAZIS_WEB_INVITES: 'test-one:fake-one,test-two:fake-two' };
const settings = (dir: string, index: string | Buffer = json) => ({
  ...invites, PERO_APPROVAL3D_KIT_DIR: dir, PERO_APPROVAL3D_KIT_SHA256: digest(index),
  PERO_APPROVAL3D_KIT_OWNERS: 'test-one',
});
const config = (env: Record<string, string>) => webConfig(env, root, 'http://127.0.0.1');
const kit = (dir: string, index: string | Buffer = json) => {
  const { productionKit } = config(settings(dir, index));
  assert.ok(productionKit);
  return productionKit;
};

async function fixture(run: (dir: string, index: string, file: string) => Promise<void>) {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'catalog-'));
  try {
    await run(dir, join(dir, 'kit.json'), join(dir, item.referenceSha256 + '.b3d'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('сохраняет сайт без библиотеки и отклоняет частичную конфигурацию, маски и посторонние приглашения', () => {
  assert.equal(config(invites).productionKit, undefined);
  const env = settings(join(root, 'closed'));
  assert.throws(() => config({ ...invites, PERO_APPROVAL3D_KIT_DIR: env.PERO_APPROVAL3D_KIT_DIR }), /PERO_APPROVAL3D_KIT/);
  for (const change of [
    ...['', ' ', '*', 'test-one,', 'employee:test-one', 'test-one,test-one', 'test-absent']
      .map(PERO_APPROVAL3D_KIT_OWNERS => ({ PERO_APPROVAL3D_KIT_OWNERS })),
    ...['', 'a', 'G'.repeat(64), 'A'.repeat(64), digest(json) + '\n']
      .map(PERO_APPROVAL3D_KIT_SHA256 => ({ PERO_APPROVAL3D_KIT_SHA256 })),
  ]) assert.throws(() => config({ ...env, ...change }), /PERO_APPROVAL3D_KIT/);
});

it('не читает файлы до обращения владельца и запоминает доступ по точным идентификаторам', async () => {
  const env = settings(join(root, 'missing'));
  const site = config(env);
  const library = site.productionKit;
  assert.ok(library);
  env.PERO_APPROVAL3D_KIT_OWNERS = 'test-two';
  site.invites.set('employee:test-third', 'fake-third');
  assert.equal(library.allowed(owner), true);
  assert.equal(JSON.stringify(library), '{}');
  for (const name of ['test-one', 'employee:test-two', 'employee:test-third', 'guest:test-one']) {
    assert.equal(library.allowed(name), false);
    assert.equal(await library.read(name, 16), undefined);
  }
  await assert.rejects(library.read(owner, 16), error =>
    error instanceof Error && !/missing|kit\.json|ENOENT|test-one/u.test(error.message));
});

it('выбирает точную толщину без чтения соседнего образца и сверяет оба файла заново', () =>
  fixture(async (dir, index, file) => {
    const library = kit(dir);
    await writeFile(index, json);
    assert.equal(await library.read(owner, 16.001), undefined);
    await writeFile(file, reference);
    const result = await library.read(owner, 16);
    assert.deepEqual(result, { ...item, reference, indexSha256: digest(json) });
    result.reference.fill(0);
    result.offsets.endMm = 1;
    assert.deepEqual(await library.read(owner, 16), { ...item, reference, indexSha256: digest(json) });
    await writeFile(file, 'подмена');
    await assert.rejects(library.read(owner, 16));
    await writeFile(join(dir, other.referenceSha256 + '.b3d'), 'второй');
    assert.deepEqual(await library.read(owner, 18), { ...other, reference: Buffer.from('второй'), indexSha256: digest(json) });
    await writeFile(index, json + ' ');
    await assert.rejects(library.read(owner, 18));
  }));

it('отделяет каталог от статики, шрифтов и хранилища CAD в обе стороны', () => {
  const dist = join(root, 'site'), fonts = join(root, 'fonts'), objects = join(root, 'objects');
  for (const dir of ['', '.', 'relative', dirname(resolve('/')), '//remote/kit', root + '/other/../kit',
    ...[dist, fonts, objects].flatMap(path => [path, dirname(path), join(path, 'kit')])]) {
    assert.throws(() => config({ ...settings(dir), BAZIS_WEB_DIST: dist, BAZIS_WEB_BRAND_FONTS_ROOT: fonts,
      BAZIS_CAD_OBJECT_ROOT: objects }), /PERO_APPROVAL3D_KIT/);
  }
});

it('отклоняет весь индекс при неточных числах, повторе, лишнем ключе или опасном тексте', () =>
  fixture(async (dir, index, file) => {
    await writeFile(file, reference);
    const broken = [
      { ...other, thicknessMm: 16 }, { ...other, thicknessMm: 0 }, { ...other, id: item.id },
      { ...other, referenceSha256: '../sample.b3d' }, { ...other, file: 'sample.b3d' },
      { ...other, sample: { ...item.sample, ownerUid: 2 } }, { ...other, sample: { ...item.sample, faceUid: 0 } },
      { ...other, sample: { ...item.sample, edgeUid: 2 ** 31 } },
      { ...other, offsets: { startMm: 10 } }, { ...other, offsets: { ...item.offsets, endMm: 0 } },
      { ...other, offsets: { ...item.offsets, startMm: -1 } },
      { ...other, envelope: { ...other.envelope, confirmed: false } },
      { ...other, envelope: { ...other.envelope, extra: true } },
      ...['../key', 'constructor', 'prototype', 'z'.repeat(33)].map(id => ({ ...other, id })),
      ...['\tКрепёж', 'Крепёж\n', 'Крепёж\u202e', 'Крепёж 123 456 78', 'Крепёж@почта', 'пример.рф',
        '<script>', 'К'.repeat(65)].map(label => ({ ...other, label })),
    ];
    for (const value of [
      ...broken.map(entry => JSON.stringify({ version: 1, items: [item, entry] })),
      JSON.stringify({ version: 1, items: Array.from({ length: 17 }, (_, i) => ({ ...item, id: 'key-' + i, thicknessMm: i + 1 })) }),
      json.replace('"items":', '"extra":null,"items":'),
      json.replace('"version":', '"version":0,"version":'),
      json.replace('"id":', '"\\u0069d":"extra","id":'),
      json.replace('"ownerUid":5', '"ownerUid":5.0'),
      json.replace('"version":1', '"version":1e0'),
      json.replace('51.5', '51.500000000000000001'),
      json.replace('51.5', '51.5' + '0'.repeat(65)),
      json.replace('51.5', '"51.5"'),
      json.replace('"projectionMm":0', '"projectionMm":-0'),
      json.replace('"thicknessMm":18', '"thicknessMm":18.0000000000000001'),
      '\ufeff' + json, Buffer.from([255]), json.padEnd(65537),
    ]) {
      await writeFile(index, value);
      await assert.rejects(kit(dir, value).read(owner, 16));
    }
  }));

it('отказывает при жёстких ссылках, каталогах и превышении предела образца', () =>
  fixture(async (dir, index, file) => {
    await writeFile(index, json);
    await writeFile(file, reference);
    const library = kit(dir);
    for (const path of [index, file]) {
      const alias = join(dir, 'alias');
      await link(path, alias);
      await assert.rejects(library.read(owner, 16));
      await unlink(alias);
      if (process.platform !== 'win32') {
        await writeFile(alias, path === index ? json : reference);
        await unlink(path);
        await symlink(alias, path);
        await assert.rejects(library.read(owner, 16));
        await unlink(path);
        await unlink(alias);
        await writeFile(path, path === index ? json : reference);
      }
    }
    await truncate(file, 32 * 1024 * 1024 + 1);
    await assert.rejects(library.read(owner, 16));
    await unlink(file);
    await mkdir(file);
    await assert.rejects(library.read(owner, 16));
  }));

it('не меняет путь и отпечаток действующего набора при правке исходных параметров', () =>
  fixture(async (dir, index, file) => {
    const env = { ...settings(dir), PERO_APPROVAL3D_KIT_OWNERS: 'test-one, test-two' };
    const library = config(env).productionKit;
    assert.ok(library);
    env.PERO_APPROVAL3D_KIT_DIR = join(dir, 'missing');
    env.PERO_APPROVAL3D_KIT_SHA256 = digest('подмена');
    await writeFile(index, json);
    await writeFile(file, reference);
    assert.deepEqual(await library.read('employee:test-two', 16), { ...item, reference, indexSha256: digest(json) });
  }));

it('не читает через ссылку на родительский каталог или из общедоступного каталога через ссылку assets', () =>
  fixture(async dir => {
    const target = join(dir, 'target'), alias = join(dir, 'alias'), dist = join(dir, 'dist');
    const privateDir = join(target, 'private');
    await mkdir(privateDir, { recursive: true });
    await mkdir(dist);
    await writeFile(join(privateDir, 'kit.json'), json);
    await writeFile(join(privateDir, item.referenceSha256 + '.b3d'), reference);
    await symlink(target, alias, 'junction');
    await assert.rejects(kit(join(alias, 'private')).read(owner, 16));
    const library = config({ ...settings(privateDir), BAZIS_WEB_DIST: dist }).productionKit;
    assert.ok(library);
    await symlink(target, join(dist, 'assets'), 'junction');
    await assert.rejects(library.read(owner, 16));
  }));
