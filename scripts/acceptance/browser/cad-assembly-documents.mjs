import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
  'screenshots-dir': { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
assert.ok(values.file?.toLowerCase().endsWith('.b3d'), 'Укажите контрольное изделие B3D с несколькими узлами.');
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const api = base + '/api/web/cad';
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const mobile = { viewport: { width: 320, height: 780 }, isMobile: true, hasTouch: true, acceptDownloads: true };
let owner;
let reviewUrl;
let guestToken;

async function json(response, expected) {
  assert.equal(response.status(), expected);
  return response.json();
}

async function readFileReply(response, revision, mime) {
  assert.equal(response.status(), 200);
  assert.equal(response.headers()['x-pero-revision-id'], revision);
  assert.match(response.headers()['cache-control'], /no-store/u);
  assert.match(response.headers()['x-robots-tag'], /noindex.*nofollow/iu);
  assert.equal(response.headers()['content-type'].split(';')[0], mime);
  return response.body();
}

const query = values => new URLSearchParams(values).toString();
const openAssembly = page => page.getByRole('button', { name: 'Сборочные виды', exact: true }).tap();
const asset = dialog => dialog.getByRole('img', { name: 'Сборочный вид', exact: true });

async function preview(page) {
  const dialog = page.getByRole('dialog', { name: 'Сборочные виды', exact: true });
  const image = asset(dialog);
  await image.waitFor();
  await image.evaluate(async element => { await element.decode(); });
  assert.match(await image.getAttribute('src'), /^blob:/u);
  return dialog;
}

try {
  owner = await browser.newContext(mobile);
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const submitted = await json(await owner.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Контроль сборочных видов.b3d', mimeType: 'application/octet-stream', buffer: await readFile(values.file) } },
  }), 202);
  const projectPath = api + '/projects/' + submitted.project.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await owner.request.get(projectPath), 200));
    if (project.status === 'ready' || project.status === 'failed') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready');
  const revision = project.revisions[0].id;
  const documents = projectPath + '/revisions/' + revision + '/assembly-documents';
  const index = await json(await owner.request.get(documents), 200);
  assert.equal(index.revisionId, revision);
  assert.match(index.plan.orderNote, /Порядок монтажа не подтверждён/u);
  const product = index.plan.scopes.find(scope => scope.kind === 'product');
  assert.equal(product.views[0].key, 'overview');
  assert.ok(product.views.length > 1, 'У общего вида есть отличный по составу вид узла.');
  const unit = index.plan.scopes.find(scope => scope.kind === 'group' && scope.partIds.length > 3 && scope.partIds.length < product.partIds.length);
  assert.ok(unit, 'Для комплекта доступен собственный состав узла.');

  const overview = await readFileReply(await owner.request.get(documents + '/view?' +
    query({ scope: product.key, view: 'overview', format: 'svg' })), revision, 'image/svg+xml');
  assert.ok(overview.toString('utf8', 0, 2048).includes('Редакция 01'), 'На общем листе указан номер редакции');
  const unitPng = await readFileReply(await owner.request.get(documents + '/view?' +
    query({ scope: unit.key, view: 'overview', format: 'png' })), revision, 'image/png');
  assert.equal(unitPng.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const packet = await readFileReply(await owner.request.get(documents + '/package?' +
    query({ scope: product.key, format: 'zip' }), { timeout: 120_000 }), revision, 'application/zip');
  assert.equal(packet.subarray(0, 4).toString('hex'), '504b0304');
  if (values['screenshots-dir']) {
    await mkdir(values['screenshots-dir'], { recursive: true });
    await writeFile(join(values['screenshots-dir'], 'assembly-product.zip'), packet);
  }

  const page = await owner.newPage();
  page.setDefaultTimeout(20_000);
  await page.goto(base + '/?cad=' + project.id);
  await page.locator('[data-model-phase="ready"]').waitFor({ timeout: 45_000 });
  const actions = page.getByRole('button', { name: 'Действия модели', exact: true });
  await actions.tap();
  await openAssembly(page);
  const dialog = await preview(page);
  const before = await asset(dialog).getAttribute('src');
  const nextView = dialog.getByRole('button', { name: 'Следующий вид', exact: true });
  await nextView.tap();
  await page.waitForFunction(previous => {
    const current = document.querySelector('img[alt="Сборочный вид"]')?.getAttribute('src');
    return !!current && current !== previous;
  }, before);
  await preview(page);
  assert.notEqual(await asset(dialog).getAttribute('src'), before);
  await dialog.getByRole('combobox', { name: 'Узел сборки', exact: true }).selectOption(unit.key);
  await preview(page);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), mobile.viewport.width);
  const saving = page.waitForEvent('download', { timeout: 120_000 });
  await dialog.getByRole('button', { name: 'Скачать комплект PDF', exact: true }).tap();
  const pdf = await saving;
  assert.match(pdf.suggestedFilename(), /\.pdf$/iu);
  assert.match((await readFile(await pdf.path())).subarray(0, 12).toString('ascii'), /^%PDF-/u);
  if (values['screenshots-dir']) {
    await pdf.saveAs(join(values['screenshots-dir'], 'assembly-unit.pdf'));
    await page.screenshot({ path: join(values['screenshots-dir'], 'assembly-documents-320.png'), animations: 'disabled' });
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await actions.and(page.locator(':focus')).waitFor();

  const published = await json(await owner.request.post(projectPath + '/review', { data: { revisionId: revision } }), 201);
  guestToken = published.token;
  reviewUrl = projectPath + '/review/' + published.review.id;
  const guest = await browser.newContext({ ...mobile, viewport: { width: 390, height: 844 } });
  const headers = { Authorization: 'Bearer ' + guestToken, 'X-Pero-Review-Id': published.review.id };
  const guestIndex = api + '/review/assembly-documents';
  const allow = allowDrawings => owner.request.post(reviewUrl + '/permissions', {
    data: { allowDrawings, allowOriginal: false },
  });
  assert.equal((await guest.request.get(guestIndex, { headers })).status(), 403);
  const guestPage = await guest.newPage();
  guestPage.setDefaultTimeout(18_000);
  await guestPage.goto(base + '/#review=' + guestToken);
  await guestPage.locator('[data-model-phase="ready"]').waitFor({ timeout: 45_000 });
  const trigger = guestPage.getByRole('button', { name: 'Сборочные виды', exact: true });
  assert.equal(await trigger.count(), 0);
  assert.equal((await allow(true)).status(), 200);
  await openAssembly(guestPage);
  const guestDialog = await preview(guestPage);
  assert.equal((await guest.request.get(api + '/review/source', { headers })).status(), 403);
  assert.equal((await allow(false)).status(), 200);
  await guestDialog.waitFor({ state: 'hidden' });
  await trigger.waitFor({ state: 'hidden' });
  console.log(JSON.stringify({ scenario: 'cad-assembly-documents', status: 'passed', project: project.id, revision,
    productParts: product.partIds.length, unitParts: unit.partIds.length, productViews: product.views.length,
    svgPngPdfZip: true, originalStayedPrivate: true, revoked: true, widths: [320, 390] }));
} catch (failure) {
  let message = failure instanceof Error ? failure.message : String(failure);
  for (const value of [invite, guestToken].filter(Boolean)) message = message.replaceAll(value, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  if (reviewUrl) await owner.request.delete(reviewUrl).catch(() => undefined);
  await browser.close();
}
