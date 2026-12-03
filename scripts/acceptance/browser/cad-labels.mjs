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
const mobile = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true };
let owner;
let guestToken;
let reviewUrl;

async function json(response, status) {
  assert.equal(response.status(), status);
  return response.json();
}

async function ready(page, revision, part) {
  const model = page.locator(`[data-model-phase="ready"][data-model-revision="${revision}"]`);
  await model.waitFor({ timeout: 45_000 });
  if (part !== undefined) {
    await page.waitForFunction(([expectedRevision, expectedPart]) =>
      [...document.querySelectorAll('[data-model-phase="ready"]')].some(element =>
        element.getAttribute('data-model-revision') === expectedRevision && element.getAttribute('data-selected-part') === expectedPart),
    [revision, part]);
  }
  return model;
}

async function createCutting(endpoint, context) {
  const { source } = await json(await context.request.get(endpoint), 200);
  assert.equal(source.parts.length, original ? 6 : 3);
  const lots = new Map();
  for (const part of source.parts) {
    const key = JSON.stringify([part.materialId, part.thicknessMm]);
    const previous = lots.get(key);
    lots.set(key, { materialId: part.materialId, thicknessMm: part.thicknessMm,
      widthMm: Math.max(previous?.widthMm ?? 0, part.widthMm), heightMm: Math.max(previous?.heightMm ?? 0, part.heightMm),
      quantity: (previous?.quantity ?? 0) + 1 });
  }
  const stock = [...lots.values()].map((item, index) => ({ ...item, id: `test-stock-${index}`, kind: 'sheet', grain: 'x',
    label: `Контрольный лист ${index + 1}`, widthMm: Math.ceil(item.widthMm) + 90, heightMm: Math.ceil(item.heightMm) + 90 }));
  const settings = { kerfMm: 3, allowanceMm: 2, trimMm: 5, minOffcutMm: 50, stock,
    grainByPart: Object.fromEntries(source.parts.map(part => [part.partId, 'u'])) };
  const { draft } = await json(await context.request.post(endpoint, { data: { expectedVersion: 0, settings } }), 200);
  assert.ok(draft.plan.sheets.some(sheet => sheet.offcutsConfirmed && sheet.offcuts.length > 0));
  return settings;
}

try {
  owner = await browser.newContext(mobile);
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const submitted = await json(await owner.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Проверка бирок B3D.b3d', mimeType: 'application/octet-stream', buffer: file } },
  }), 202);
  const projectPath = api + '/projects/' + submitted.project.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await owner.request.get(projectPath), 200));
    assert.notEqual(project.status, 'failed');
    if (project.status === 'ready') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready');
  const revision = project.revisions[0].id;
  const revisionPath = `${projectPath}/revisions/${revision}`;
  const labelsUrl = revisionPath + '/labels';
  const settings = await createCutting(revisionPath + '/cutting', owner);
  const available = await json(await owner.request.get(labelsUrl), 200);
  assert.equal(available.parts.length, original ? 6 : 3);
  assert.equal(available.offcuts.length, 0);
  assert.equal(available.currentOffcuts.cuttingVersion, 1);
  const part = available.parts[0];

  const page = await owner.newPage();
  await page.addInitScript(() => {
    window.peroTestPrintCalls = 0;
    window.print = () => { window.peroTestPrintCalls++; };
  });
  page.setDefaultTimeout(13_000);
  await page.goto(base + '/?cad=' + project.id);
  await ready(page, revision);
  const actions = page.getByRole('button', { name: 'Действия модели', exact: true });
  await actions.tap();
  await page.getByRole('button', { name: 'Бирки', exact: true }).tap();
  const labels = page.getByRole('dialog', { name: 'Бирки проекта', exact: true });
  await labels.getByRole('tab', { name: 'Остатки', exact: true }).tap();
  const issuing = page.waitForResponse(response => response.url() === labelsUrl + '/offcuts' && response.request().method() === 'POST');
  await labels.getByRole('button', { name: 'Выпустить бирки остатков', exact: true }).tap();
  const issued = await json(await issuing, 200);
  assert.ok(issued.offcuts.length > 0);
  const offcut = issued.offcuts[0];
  assert.equal(offcut.cuttingVersion, 1);
  await labels.getByText(/карта 1/iu).first().waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), mobile.viewport.width);
  if (screenshots) await page.screenshot({ path: join(screenshots, 'offcut-labels-390.png'), animations: 'disabled' });
  const offcutChoices = labels.getByRole('group', { name: 'Бирки остатков', exact: true });
  await offcutChoices.getByRole('checkbox').first().check();
  await labels.getByRole('button', { name: 'Печать выбранных бирок', exact: true }).tap();
  await page.waitForFunction(() => window.peroTestPrintCalls === 1);
  assert.equal(await page.locator('.cad-label-print-root .cad-printed-label').count(), 1);
  await page.emulateMedia({ media: 'print' });
  const printed = await page.pdf({ preferCSSPageSize: true, printBackground: true });
  assert.match(printed.subarray(0, 10).toString('ascii'), /^%PDF-/u);
  if (screenshots) await writeFile(join(screenshots, 'offcut-label.pdf'), printed);
  await page.emulateMedia({ media: 'screen' });
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await page.keyboard.press('Escape');
  await labels.waitFor({ state: 'hidden' });
  await actions.and(page.locator(':focus')).waitFor();

  await actions.tap();
  const publishing = page.waitForResponse(response => response.url() === projectPath + '/review' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Опубликовать обзор', exact: true }).tap();
  const published = await json(await publishing, 201);
  guestToken = published.token;
  reviewUrl = projectPath + '/review/' + published.review.id;
  await page.getByRole('button', { name: 'QR обзора', exact: true }).tap();
  const review = page.getByRole('region', { name: 'Обзор по ссылке', exact: true });
  const qrImage = review.getByRole('img', { name: 'QR обзора', exact: true });
  await qrImage.waitFor();
  const saving = page.waitForEvent('download');
  await review.getByRole('button', { name: 'Скачать SVG', exact: true }).tap();
  const svg = await readFile(await (await saving).path(), 'utf8');
  assert.match(svg, /<svg.*viewBox/u);
  assert.match(svg, /<path[^>]+d="M4 4h7v1h-7z/u);
  assert.ok(!svg.includes(guestToken));
  if (screenshots) {
    await page.screenshot({ path: join(screenshots, 'review-qr-390.png'), animations: 'disabled' });
    await writeFile(join(screenshots, 'review-qr.svg'), svg);
  }

  const guest = await browser.newContext(mobile);
  const guestPage = await guest.newPage();
  await guestPage.goto(base + '/#review=' + guestToken);
  await ready(guestPage, revision);
  const partUrl = api + '/labels/' + part.key;
  assert.equal((await guest.request.get(partUrl)).status(), 401);
  const partReply = await owner.request.get(partUrl);
  assert.match(partReply.headers()['x-robots-tag'], /noindex.*nofollow/iu);
  assert.match(partReply.headers()['cache-control'], /no-store/u);
  assert.equal((await json(partReply, 200)).label.partId, part.partId);
  const offcutUrl = api + '/labels/' + offcut.key;
  const firstOffcut = await json(await owner.request.get(offcutUrl), 200);
  await json(await owner.request.post(revisionPath + '/cutting', { data: { expectedVersion: 1, settings: { ...settings, kerfMm: 4 } } }), 200);
  assert.deepEqual(await json(await owner.request.get(offcutUrl), 200), firstOffcut);

  await page.goto(base + '/?label=' + encodeURIComponent(part.key));
  await page.getByRole('heading', { name: 'Деталь № ' + part.number, exact: true }).waitFor();
  let documentRequests = 0;
  page.on('request', request => { if (request.resourceType() === 'document') documentRequests++; });
  await page.getByRole('button', { name: 'Открыть деталь в 3D', exact: true }).tap();
  await ready(page, revision, part.partId);
  assert.equal(documentRequests, 0, 'Переход из бирки в модель выполняется без перезагрузки.');
  if (screenshots) await page.screenshot({ path: join(screenshots, 'label-selected-part-390.png'), animations: 'disabled' });
  await page.goto(base + '/?cad=' + project.id + '&revision=' + randomUUID() + '&part=' + encodeURIComponent(part.partId));
  await page.getByText('Эта редакция недоступна.', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-model-phase]').count(), 0);

  const revoke = await owner.request.delete(reviewUrl);
  assert.ok([200, 204].includes(revoke.status()));
  reviewUrl = undefined;
  await guestPage.locator('[data-model-phase="ready"]').waitFor({ state: 'detached', timeout: 35_000 });
  if (screenshots) await writeFile(join(screenshots, 'offcut-label.json'), JSON.stringify(firstOffcut));
  console.log(JSON.stringify({ scenario: 'cad-labels', status: 'passed', project: project.id, revision,
    parts: available.parts.length, issuedOffcuts: issued.offcuts.length, nativeOriginal: Boolean(original), width: mobile.viewport.width,
    immutableOffcut: true, selectedPart: true, printPdf: true, guestIsolated: true, revoked: true }));
} catch (failure) {
  let message = failure instanceof Error ? failure.message : String(failure);
  for (const value of [invite, guestToken].filter(Boolean)) message = message.replaceAll(value, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  if (reviewUrl) await owner.request.delete(reviewUrl).catch(() => undefined);
  await browser.close();
}
