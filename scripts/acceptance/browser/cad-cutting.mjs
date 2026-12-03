import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { makeWorkshopB3dFixture } from '../fixtures/workshop-b3d.mjs';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' }, 'workshop-original': { type: 'string' }, 'screenshots-dir': { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
const original = values['workshop-original'];
if (original) assert.equal(new URL(base).protocol, 'http:', 'Рабочий оригинал можно проверять только локально.');
const file = original ? await readFile(original) : makeWorkshopB3dFixture({ panels: 3, references: 0, omittedCuts: 0 });
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const screenshots = values['screenshots-dir'];
if (screenshots) await mkdir(screenshots, { recursive: true });

const api = base + '/api/web/cad';
const browser = await chromium.launch({
  headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

const rectangle = (xMm, yMm, widthMm, heightMm) => ({ xMm, yMm, widthMm, heightMm });

async function json(response, status) {
  assert.equal(response.status(), status);
  return response.json();
}

async function importModel(owner) {
  const uploaded = await json(await owner.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Проверка карты раскроя.b3d', mimeType: 'application/octet-stream', buffer: file } },
  }), 202);
  const path = api + '/projects/' + uploaded.project.id;
  for (let attempt = 0; attempt < 160; attempt++) {
    const { project } = await json(await owner.request.get(path), 200);
    assert.notEqual(project.status, 'failed');
    if (project.status === 'ready') return { project, revision: project.revisions[0].id, path };
    await pause(250);
  }
  assert.fail('Изделие для раскроя не подготовлено.');
}

function prepareStock(source) {
  const stock = (id, kind, label, material, widthMm, heightMm, quantity, trimMm) => ({
    id, kind, label, materialId: material.materialId, thicknessMm: material.thicknessMm, widthMm, heightMm,
    quantity, grain: 'x', ...(trimMm === undefined ? {} : { trimMm }),
  });
  if (!original) return [
    stock('stock-panel', 'sheet', 'Контрольный лист', source.parts[0], 400, 94, 1),
    stock('stock-remnant', 'offcut', 'Контрольный остаток', source.parts[0], 144, 84, 1, 0),
  ];
  const basePart = source.parts.find(part => part.thicknessMm === 40);
  const slat = source.parts.find(part => part.thicknessMm === 12);
  assert.ok(basePart && slat);
  return [
    stock('stock-panel', 'sheet', 'Лист для основы', basePart, 1000, 2700, 1),
    stock('stock-slat', 'sheet', 'Лист для реек', slat, 500, 1300, 1),
    stock('stock-remnant', 'offcut', 'Остаток для рейки', slat, 64, 1204, 2, 0),
  ];
}

async function download(owner, endpoint, format, version, revision) {
  const reply = await owner.request.get(`${endpoint}/export?format=${format}&version=${version}`);
  assert.equal(reply.status(), 200);
  const headers = reply.headers();
  assert.equal(headers['x-pero-revision-id'], revision);
  assert.match(headers['cache-control'], /no-store/u);
  assert.match(headers['x-robots-tag'], /noindex.*nofollow/iu);
  assert.match(headers['content-disposition'], new RegExp(`\\.${format}`, 'u'));
  return reply.body();
}

try {
  const width = 320;
  const owner = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true });
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const { project, revision, path } = await importModel(owner);
  const endpoint = `${path}/revisions/${revision}/cutting`;
  const initial = await json(await owner.request.get(endpoint), 200);
  assert.equal(initial.revisionId, revision);
  assert.equal(initial.draft, null);
  const { source } = initial;
  assert.equal(source.parts.length, original ? 6 : 3);
  assert.ok(source.parts.some(part => part.blankOnly), 'Для фигурных деталей рассчитывается габаритная заготовка.');
  const settings = { kerfMm: 3, allowanceMm: 2, trimMm: 5, minOffcutMm: 50, stock: prepareStock(source),
    grainByPart: Object.fromEntries(source.parts.map(part => [part.partId, 'u'])) };
  const { draft } = await json(await owner.request.post(endpoint, { data: { expectedVersion: 0, settings } }), 200);
  const mainSheet = draft.plan.sheets.find(sheet => sheet.stockId === 'stock-panel');
  assert.equal(draft.version, 1);
  assert.deepEqual(draft.plan.unplacedPartIds, []);
  assert.equal(draft.plan.sheets.reduce((count, sheet) => count + sheet.placements.length, 0), source.parts.length);
  assert.equal(draft.plan.sheets.filter(sheet => sheet.stockId === 'stock-remnant').length, original ? 2 : 1);
  if (!original) {
    assert.deepEqual(mainSheet.placements.map(item => item.xMm).sort((a, b) => a - b), [5, 152]);
    assert.ok(mainSheet.offcutsConfirmed);
    assert.deepEqual(mainSheet.offcuts, [rectangle(299, 5, 96, 84)]);
  }

  const page = await owner.newPage();
  page.setDefaultTimeout(13_000);
  const pageErrors = [];
  page.on('pageerror', failure => pageErrors.push(failure.message));
  await page.goto(base + '/?cad=' + project.id);
  await page.locator('[data-model-phase="ready"]').waitFor({ timeout: 45_000 });
  const actions = page.getByRole('button', { name: 'Действия модели', exact: true });
  const open = async () => {
    await actions.tap();
    await page.getByRole('button', { name: 'Раскрой', exact: true }).tap();
    const dialog = page.getByRole('dialog', { name: 'Раскрой', exact: true });
    await dialog.waitFor();
    return dialog;
  };
  const dialog = await open();
  await dialog.getByText(/Редакция 01/u).waitFor();
  await dialog.getByRole('tab', { name: 'Раскладка', exact: true }).tap();
  const map = dialog.locator('svg[aria-label="Карта раскроя"]');
  await map.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  const csvButton = await dialog.getByRole('button', { name: 'Скачать CSV', exact: true }).boundingBox();
  const dxfButton = await dialog.getByRole('button', { name: 'Скачать DXF', exact: true }).boundingBox();
  assert.ok(csvButton && dxfButton && Math.abs(csvButton.y - dxfButton.y) < 1, 'Форматы выгрузки помещаются в одной строке.');
  if (screenshots) await page.screenshot({ path: join(screenshots, 'cutting-320.png'), animations: 'disabled' });
  const moving = mainSheet.placements.reduce((rightmost, item) => item.xMm > rightmost.xMm ? item : rightmost);
  await dialog.getByLabel('Лист карты', { exact: true }).selectOption(JSON.stringify([mainSheet.stockId, mainSheet.copy]));
  const manualPart = dialog.getByLabel('Деталь для размещения', { exact: true });
  await manualPart.selectOption(moving.partId);
  const moveX = moving.xMm + 7;
  await dialog.getByLabel('Сместить по X, мм', { exact: true }).fill(String(moveX));
  await dialog.getByRole('button', { name: 'Применить положение', exact: true }).tap();
  assert.equal(await dialog.getByRole('button', { name: 'Скачать DXF', exact: true }).isEnabled(), false);
  const saving = page.waitForResponse(response => response.url() === endpoint && response.request().method() === 'POST');
  await dialog.getByRole('button', { name: 'Сохранить карту', exact: true }).tap();
  const { draft: saved } = await json(await saving, 200);
  assert.equal(saved.version, 2);
  const edited = saved.plan.sheets.flatMap(sheet => sheet.placements).find(item => item.partId === moving.partId);
  assert.equal(edited.xMm, moveX);
  assert.equal(edited.yMm, moving.yMm);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await actions.and(page.locator(':focus')).waitFor();
  assert.deepEqual((await json(await owner.request.get(endpoint), 200)).draft, saved);

  const csv = await download(owner, endpoint, 'csv', saved.version, revision);
  assert.equal(csv.subarray(0, 3).toString('hex'), 'efbbbf');
  assert.equal([...csv.toString('utf8').matchAll(/^"Заготовка";/gmu)].length, source.parts.length);
  const dxf = await download(owner, endpoint, 'dxf', saved.version, revision);
  assert.match(dxf.toString('utf8'), /9\r\n\$INSUNITS\r\n70\r\n4\r\n/u);
  assert.match(dxf.toString('utf8'), /0\r\nEOF\r\n$/u);
  if (screenshots) {
    await writeFile(join(screenshots, 'cutting.csv'), csv);
    await writeFile(join(screenshots, 'cutting.dxf'), dxf);
  }
  assert.equal((await owner.request.post(endpoint, { data: { expectedVersion: 0, settings } })).status(), 409);
  assert.equal((await owner.request.get(endpoint + '/export?format=dxf&version=1')).status(), 409);
  assert.deepEqual(pageErrors, []);
  console.log(JSON.stringify({ scenario: 'cad-cutting', status: 'passed', project: project.id, revision,
    width, version: saved.version, placed: source.parts.length, stockUsed: saved.plan.sheets.length, manualMoveMm: 7 }));
} catch (failure) {
  const message = (failure instanceof Error ? failure.message : String(failure)).replaceAll(invite, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
