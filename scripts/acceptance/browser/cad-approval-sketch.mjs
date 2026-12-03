import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { makeWorkshopB3dFixture } from '../fixtures/workshop-b3d.mjs';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' }, 'workshop-original': { type: 'string' }, 'file-import': { type: 'string' },
  'screenshots-dir': { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
const original = values['workshop-original'];
if (original) assert.equal(new URL(base).protocol, 'http:', 'Рабочий оригинал можно проверять только локально.');
const control = makeWorkshopB3dFixture({ panels: 2, references: 0, omittedCuts: 0 });
const modelFile = original ? await readFile(original) : control;
const fileUpload = values['file-import'] ? await readFile(values['file-import']) : control;
const extension = values['file-import'] ? extname(values['file-import']).toLowerCase() : '.b3d';
assert.ok(['.b3d', '.skp'].includes(extension));
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const screenshots = values['screenshots-dir'];
if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({
  headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const api = base + '/api/web/cad';
const endpoint = api + '/sketches';
let step = 'вход';

async function json(response, status) {
  assert.equal(response.status(), status);
  return response.json();
}

async function readyModel(owner) {
  const uploaded = await json(await owner.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Проект для эскиза.b3d', mimeType: 'application/octet-stream', buffer: modelFile } },
  }), 202);
  for (let attempt = 0; attempt < 160; attempt++) {
    const { project } = await json(await owner.request.get(api + '/projects/' + uploaded.project.id), 200);
    assert.notEqual(project.status, 'failed');
    if (project.status === 'ready') return project;
    await pause(250);
  }
  assert.fail('Изделие для эскиза не подготовлено.');
}

const pageUrl = (page, id) => new URL(page.url()).searchParams.get('sketch') === id;

async function editorWithCreated(page, trigger) {
  const creating = page.waitForResponse(response => response.url() === endpoint && response.request().method() === 'POST');
  await trigger();
  const { sketch } = await json(await creating, 201);
  await page.waitForURL(url => url.searchParams.get('sketch') === sketch.id);
  await page.locator('svg[aria-label="Лист эскиза"]').waitFor();
  return sketch;
}

async function readPdf(owner, sketch, sheets) {
  const url = new URL(`${endpoint}/${sketch.id}/pdf`);
  url.searchParams.set('version', String(sketch.version));
  if (sheets?.length) url.searchParams.set('sheets', sheets.join(','));
  const reply = await owner.request.get(url.href);
  assert.equal(reply.status(), 200);
  assert.equal(reply.headers()['x-pero-sketch-version'], String(sketch.version));
  assert.equal(reply.headers()['x-pero-sketch-id'], sketch.id);
  assert.match(reply.headers()['x-robots-tag'], /noindex.*nofollow/iu);
  assert.match(reply.headers()['cache-control'], /no-store/u);
  const bytes = await reply.body();
  assert.match(bytes.subarray(0, 10).toString('ascii'), /^%PDF-/u);
  return bytes;
}

try {
  const owner = await browser.newContext({ viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true });
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const page = await owner.newPage();
  page.setDefaultTimeout(18_000);

  step = 'пустой лист';
  await page.goto(base + '/?cad=list');
  await page.getByRole('button', { name: 'Эскизы согласования', exact: true }).tap();
  assert.ok(pageUrl(page, 'list'));
  await page.getByRole('tab', { name: 'Пустой лист', exact: true }).tap();
  const blank = await editorWithCreated(page, () => page.getByRole('button', { name: 'Создать эскиз', exact: true }).tap());
  assert.equal(blank.source.kind, 'blank');
  assert.equal(blank.projection.views[0].paths.length, 0);
  assert.equal(blank.draft.sheets.length, 1);
  const firstView = await page.locator('svg[aria-label="Лист эскиза"]').boundingBox();
  assert.ok(firstView && firstView.y < 600, 'Полотно видно до подробных настроек на узком экране.');
  await page.getByLabel('Название эскиза', { exact: true }).fill('Размеры для согласования');
  await page.getByLabel('Номер заказа', { exact: true }).fill('П-42');
  await page.getByRole('button', { name: 'Горизонтальный размер', exact: true }).tap();
  await page.getByLabel('X первой точки, мм', { exact: true }).fill('70');
  await page.getByLabel('Y первой точки, мм', { exact: true }).fill('100');
  await page.getByLabel('X второй точки, мм', { exact: true }).fill('320');
  await page.getByLabel('Y второй точки, мм', { exact: true }).fill('125');
  await page.getByRole('button', { name: 'Добавить отметку', exact: true }).tap();
  await page.getByRole('button', { name: 'Выноска', exact: true }).tap();
  await page.getByLabel('X первой точки, мм', { exact: true }).fill('320');
  await page.getByLabel('Y первой точки, мм', { exact: true }).fill('125');
  await page.getByLabel('X второй точки, мм', { exact: true }).fill('446');
  await page.getByLabel('Y второй точки, мм', { exact: true }).fill('172');
  const callout = 'Согласовать ручку\nПроверить глубину';
  await page.getByLabel('Текст выноски', { exact: true }).fill(callout);
  await page.getByRole('button', { name: 'Добавить отметку', exact: true }).tap();
  if (screenshots) await page.screenshot({ path: join(screenshots, 'blank-dimension-320.png'), animations: 'disabled' });
  await page.getByRole('button', { name: 'Добавить лист', exact: true }).tap();
  await page.getByLabel('Название листа', { exact: true }).fill('Согласование фасада');
  await page.getByRole('button', { name: 'Переместить лист выше', exact: true }).tap();
  const save = page.waitForResponse(response => response.url() === `${endpoint}/${blank.id}` && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Сохранить эскиз', exact: true }).tap();
  const { sketch: saved } = await json(await save, 200);
  assert.equal(saved.version, 2);
  assert.equal(saved.draft.sheets[0].title, 'Согласование фасада');
  const mark = saved.draft.sheets[1].marks[0];
  assert.equal(mark.kind, 'dimension');
  assert.deepEqual(mark.from, [70, 100]);
  assert.deepEqual(mark.to, [320, 125]);
  assert.equal(mark.axis, 'horizontal');
  assert.equal(saved.draft.sheets[1].marks[1].text, callout);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  assert.deepEqual((await json(await owner.request.get(`${endpoint}/${blank.id}`), 200)).sketch.draft, saved.draft);
  const blankPdf = await readPdf(owner, saved, [saved.draft.sheets[1].id]);
  assert.equal((await owner.request.get(`${endpoint}/${blank.id}/pdf?version=1`)).status(), 409);
  if (screenshots) await writeFile(join(screenshots, 'blank-selected-a3.pdf'), blankPdf);

  step = 'из выбранной редакции модели';
  const project = await readyModel(owner);
  const revision = project.revisions[0].id;
  await page.goto(base + '/?cad=' + project.id + '&revision=' + revision);
  await page.locator(`[data-model-phase="ready"][data-model-revision="${revision}"]`).waitFor({ timeout: 45_000 });
  await page.getByRole('button', { name: 'Действия модели', exact: true }).tap();
  await page.getByRole('button', { name: 'Создать эскиз', exact: true }).tap();
  const existingModel = await editorWithCreated(page, () => page.getByRole('button', { name: 'Создать эскиз', exact: true }).tap());
  assert.equal(existingModel.source.kind, 'model');
  assert.equal(existingModel.source.revisionId, revision);
  assert.deepEqual(existingModel.projection.views.map(view => view.id), ['front', 'top', 'interior']);
  assert.ok(existingModel.projection.views.every(view => view.paths.length && view.anchors.length));
  const modelPdf = await readPdf(owner, existingModel);
  if (screenshots) {
    await writeFile(join(screenshots, 'model-a3.pdf'), modelPdf);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.screenshot({ path: join(screenshots, 'model-390.png'), animations: 'disabled' });
  }

  step = 'из файла модели';
  await page.goto(base + '/?sketch=list');
  await page.getByRole('tab', { name: 'Из файла', exact: true }).tap();
  await page.getByLabel('Файл B3D или SKP', { exact: true }).setInputFiles({
    name: 'Файл для эскиза' + extension, mimeType: 'application/octet-stream', buffer: fileUpload,
  });
  const fromFile = await editorWithCreated(page, () => page.getByRole('button', { name: 'Загрузить ' + extension.slice(1).toUpperCase(), exact: true }).tap());
  assert.equal(fromFile.source.kind, 'model');
  assert.notEqual(fromFile.source.projectId, project.id);
  assert.equal(fromFile.source.revisionNumber, 1);
  assert.ok(fromFile.projection.views[0].paths.length > 0);
  console.log(JSON.stringify({ scenario: 'cad-approval-sketch', status: 'passed', blank: blank.id, model: existingModel.id, file: fromFile.id,
    selectedRevision: revision, nativeOriginal: Boolean(original), fileFormat: extension.slice(1), exactDimensionMm: 250,
    savedVersion: saved.version, views: ['front', 'top', 'interior'], a3: true }));
} catch (failure) {
  const message = (failure instanceof Error ? failure.message : String(failure)).replaceAll(invite, '[скрыто]');
  console.error(JSON.stringify({ step }));
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
