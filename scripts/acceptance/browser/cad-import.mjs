import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
  parts: { type: 'string' },
  width: { type: 'string' },
  height: { type: 'string' },
  depth: { type: 'string' },
  'native-details': { type: 'boolean' },
  'embedded-png': { type: 'boolean' },
} });
const { file } = values;
const partCount = Number(values.parts);
const dimensions = [Number(values.width), Number(values.height), ...(values.depth ? [Number(values.depth)] : [])];
if (!values['base-url'] || !file || !Number.isSafeInteger(partCount) || partCount < 1 ||
    dimensions.some(value => !Number.isFinite(value) || value <= 0))
  throw new Error('Укажите --base-url, --file, --parts, --width и --height.');

const target = new URL(values['base-url']);
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) && target.protocol === 'http:';
const staging = target.hostname === 'cad-staging.peromebel.by' && target.protocol === 'https:' && !target.port;
assert.ok((local || staging) && !target.username && !target.password, 'Используйте HTTPS staging или локальный стенд.');
const base = target.origin;
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8')
  : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда через PERO_ACCEPTANCE_INVITE_FILE или PERO_ACCEPTANCE_INVITE.');
const bytes = await readFile(file);
const sourceFormat = /\.skp$/iu.test(file) ? 'skp' : 'b3d';
const displayFormat = sourceFormat.toUpperCase();

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const session = await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 });
  assert.equal(session.status(), 200, 'Вход сотрудника');
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await page.getByRole('button', { name: 'Загрузить модель', exact: true }).click();
  await page.getByRole('button', { name: 'На главную', exact: true }).waitFor();
  await page.getByLabel('Файл B3D').setInputFiles(file);
  await page.getByRole('button', { name: `Загрузить ${displayFormat}`, exact: true }).click();
  const model = page.locator('[data-model-phase="ready"]');
  await model.waitFor({ timeout: 90_000 });
  assert.equal(Number(await model.getAttribute('data-rendered-parts')), partCount, 'Детали в 3D');
  const revision = await model.getAttribute('data-model-revision');
  const project = new URL(page.url()).searchParams.get('cad');
  assert.ok(project && revision, 'Кабинет открыл сохранённую редакцию');
  const sceneReply = await context.request.get(base + `/api/web/cad/projects/${project}/revisions/${revision}/scene`);
  assert.equal(sceneReply.status(), 200);
  const scene = await sceneReply.json();
  if (scene.materials.some(material => material.appearanceEstimate)) {
    await page.getByText('Материалы без исходных данных о цвете или текстуре показаны в приблизительных цветах.').waitFor();
  }
  const actual = scene.bounds.max.map((value, i) => value - scene.bounds.min[i]);
  for (const [i, expected] of dimensions.entries()) assert.ok(Math.abs(actual[i] - expected) < .02, 'Размеры по данным модели');
  if (values['native-details']) {
    assert.ok(scene.groups.some(group => group.parentId), 'Сохранились вложенные группы');
    assert.ok(scene.panels.some(panel => panel.bend?.arcDegrees > 0), 'Сохранилась гнутая панель');
    assert.ok(scene.panels.some(panel => panel.holes?.length), 'Сохранились отверстия');
  }
  if (values['embedded-png']) {
    const glb = await context.request.get(base + `/api/web/cad/projects/${project}/revisions/${revision}/glb`);
    assert.equal(glb.status(), 200);
    const bytes = await glb.body();
    assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
    const jsonLength = bytes.readUInt32LE(12);
    const stored = JSON.parse(bytes.toString('utf8', 20, 20 + jsonLength));
    const png = stored.images?.findIndex(image => image.mimeType === 'image/png' && Number.isInteger(image.bufferView));
    assert.ok(png >= 0, 'GLB содержит PNG исходной модели');
    const view = stored.bufferViews[stored.images[png].bufferView];
    const start = 28 + jsonLength + (view.byteOffset ?? 0);
    assert.equal(bytes.subarray(start, start + 8).toString('hex'), '89504e470d0a1a0a', 'Сохранены данные PNG');
    const texture = stored.textures?.findIndex(texture => texture.source === png);
    assert.ok(texture >= 0, 'PNG используется текстурой модели');
    assert.ok(stored.materials?.some(material => material.pbrMetallicRoughness?.baseColorTexture?.index === texture),
      'PNG назначен материалу модели');
  }

  await page.locator('.details-button').click();
  await page.locator('.part-options button').first().click();
  await page.locator('.selected-part').waitFor();
  const downloading = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Скачать исходник' }).click();
  const saved = await downloading;
  assert.ok(bytes.equals(await readFile(await saved.path())), 'Скачивание исходного файла побайтно');

  await page.getByRole('button', { name: 'Загрузить редакцию' }).click();
  await page.getByLabel('Файл B3D').setInputFiles({
    name: `corrupted-fixture.${sourceFormat}`,
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(sourceFormat === 'skp' ? 'invalid SketchUp fixture' : 'BZ85\0\0\0\0\0'),
  });
  await page.getByRole('button', { name: `Загрузить ${displayFormat}`, exact: true }).click();
  await page.getByRole('alert').filter({ hasText: /B3D|BZ85|SKP|SketchUp/u }).waitFor({ timeout: 90_000 });
  assert.equal(await model.getAttribute('data-model-revision'), revision, 'Последняя удачная редакция после ошибки');

  await page.reload();
  await model.waitFor({ timeout: 30_000 });
  assert.equal(await model.getAttribute('data-model-revision'), revision, '3D открывается после перезагрузки');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await model.isVisible(), 'Просмотр доступен на мобильном экране');
  assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
  console.log(JSON.stringify({
    scenario: `owner-${sourceFormat}-import`, base, fixture: basename(file), project, revision, partCount, dimensions: actual,
    sourceSha256: createHash('sha256').update(bytes).digest('hex'),
    status: 'passed',
  }));
} finally {
  await browser.close();
}
