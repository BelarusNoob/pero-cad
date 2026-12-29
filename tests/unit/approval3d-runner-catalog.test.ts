import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { it } from 'vitest';
import { webConfig } from '../../apps/api/src/web/config.js';
import { hash, sample, samples, manifest, items } from './approval3d-runner-assembly-fixture.js';

const root = resolve('.tmp/qa');
const config = (env: Record<string, string>) => webConfig(env, root, 'http://localhost');
const testOwner = 'employee:example';
async function fixture(run: (dir: string) => Promise<void>) {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'runners-'));
  try {
    for (const { data, record } of samples) await writeFile(join(dir, record.file), data);
    await run(dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function setup(dir: string, data = JSON.stringify(manifest), rows = items) {
  const index = JSON.stringify({ version: 1, kind: 'drawer-runner-templates', releaseAllowed: false,
    manifestSha256: hash(data), items: rows });
  await writeFile(join(dir, 'manifest.json'), data);
  await writeFile(join(dir, 'index.json'), index);
  const env = {
    BAZIS_WEB_INVITES: 'example:test', PERO_APPROVAL3D_KIT_DIR: join(root, 'test-kit'),
    PERO_APPROVAL3D_KIT_SHA256: hash('demo'), PERO_APPROVAL3D_KIT_OWNERS: 'example',
    PERO_APPROVAL3D_RUNNERS_DIR: dir, PERO_APPROVAL3D_RUNNERS_SHA256: hash(index),
  };
  const library = config(env).runners;
  assert.ok(library);
  return { env, library };
}

it('связывает артикул с его длиной независимо от порядка и проверяет живой допуск', () => fixture(async dir => {
  const { library, env } = await setup(dir, JSON.stringify(manifest).replace('[0,0,0]', '[0.0,0,0]'), items.slice().reverse());
  const result = await library.read(testOwner);
  assert.deepEqual(result.templates.map(row => [row.article, row.box.depthMm, row.box.travelMm, row.physicalDepthMm]),
    [['Demo/380', 360, 330, 394], ['Demo/460', 440, 410, 474]]);
  await result.recheck();
  await assert.rejects(library.read('guest:example'));
  const site = config(env);
  site.invites.clear();
  await assert.rejects(site.runners!.read(testOwner));
  assert.equal(config({}).runners, undefined);
}));

it('не доверяет даже закреплённому индексу с дубликатами, путями и несогласованными размерами', () => fixture(async dir => {
  for (const rows of [[items[0], items[0]], [items[0], { ...items[1], article: items[0].article }],
    [items[0], { ...items[1], maker: '../demo' }], [items[1]]]) {
    const { library } = await setup(dir, JSON.stringify(manifest), rows);
    await assert.rejects(library.read(testOwner));
  }
  const json = JSON.stringify(manifest);
  for (const data of [
    json.replace('"version":1', '"version":0,"version":1'),
    json.replace('"version":1', '"version":1.0000000000000000001'),
    json.replace('"releaseAllowed":false', '"releaseAllowed":true'),
    json.replace('"profile":"23.15"', '"profile":"25.17"'),
    json.replace('"travelMm":330', '"travelMm":332'),
    json.replace('"meshMaxY":40', '"meshMaxY":39'),
    json.replace('"physicalDepthMm":394', '"physicalDepthMm":350'),
    json.replace('"minWidthExclusiveMm":210', '"minWidthExclusiveMm":200'),
    json.replace('"clipAdjustmentZMm":2', '"clipAdjustmentZMm":3'),
    json.replace('"id":21', '"id":22'),
    json.replace('"file":"runner-', '"file":"../runner-'),
    json.replace('"triSha256":', '"extra":1,"triSha256":'),
    json.replace(samples[0].record.sha256, hash('замена')),
  ]) {
    assert.notEqual(data, json);
    const { library } = await setup(dir, data);
    await assert.rejects(library.read(testOwner));
  }
}));

it('проверяет все файлы при чтении и заново перед выдачей', () => fixture(async dir => {
  for (const file of ['index.json', 'manifest.json', ...samples.map(s => s.record.file)]) {
    const { library } = await setup(dir);
    const result = await library.read(testOwner);
    await writeFile(join(dir, file), 'изменено');
    await assert.rejects(result.recheck());
    await assert.rejects(library.read(testOwner));
    for (const { record, data } of samples) await writeFile(join(dir, record.file), data);
  }
}));

it('проверяет связи дерева и не пропускает посторонние двоичные поля даже с новой подписью', () => fixture(async dir => {
  const altered = sample(380, 'ExtraData');
  await writeFile(join(dir, altered.record.file), altered.data);
  const { library } = await setup(dir, JSON.stringify({ ...manifest, references: [altered.record, samples[1].record] }));
  await assert.rejects(library.read(testOwner));
}));

it('не открывает файлы из статики, хранилища, вложенных каталогов или по ссылке', () => fixture(async dir => {
  const { env, library } = await setup(dir);
  for (const paths of [{ BAZIS_WEB_DIST: dir }, { BAZIS_WEB_BRAND_FONTS_ROOT: join(dir, 'fonts') },
    { BAZIS_CAD_OBJECT_ROOT: dir }, { PERO_APPROVAL3D_RUNNERS_DIR: dir + '/a/..' }]) {
    await assert.rejects(config({ ...env, ...paths }).runners!.read(testOwner));
  }
  const other = join(dir, 'extra');
  await mkdir(other);
  await assert.rejects(library.read(testOwner));
  await rm(other, { recursive: true });
  const file = join(dir, samples[0].record.file);
  const alias = dir + '-alias';
  try {
    await link(file, alias);
    await assert.rejects(library.read(testOwner));
    if (process.platform !== 'win32') {
      await unlink(file);
      await symlink(alias, file);
      await assert.rejects(library.read(testOwner));
    }
  } finally { await unlink(alias); }
}));
