import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
  'large-file': { type: 'string' },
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

async function importProject(file, name) {
  const submitted = await json(await owner.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name, mimeType: 'application/octet-stream', buffer: await readFile(file) } },
  }), 202);
  const url = api + '/projects/' + submitted.project.id;
  for (let attempt = 0; attempt < 160; attempt++) {
    const { project } = await json(await owner.request.get(url), 200);
    assert.notEqual(project.status, 'failed', project.error || 'Модель должна подготовиться.');
    if (project.status === 'ready') return { project, url };
    await pause(250);
  }
  assert.fail('Не удалось получить подготовленную редакцию.');
}

async function inspectArchive(download) {
  assert.equal(await download.failure(), null);
  const handle = await open(await download.path(), 'r');
  try {
    const { size } = await handle.stat();
    assert.ok(size > 22);
    const tail = Buffer.alloc(22);
    assert.equal((await handle.read(tail, 0, tail.length, size - tail.length)).bytesRead, tail.length);
    assert.equal(tail.readUInt32LE(0), 0x06054b50, 'Выгрузка завершилась центральным каталогом ZIP.');
    return { bytes: size, entries: tail.readUInt16LE(10) };
  } finally { await handle.close(); }
}

try {
  owner = await browser.newContext(mobile);
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const { project, url: projectPath } = await importProject(values.file, 'Контроль сборочных видов.b3d');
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
  let largeArchive;
  if (values['large-file']) {
    const large = await importProject(values['large-file'], 'Крупный сборочный комплект.b3d');
    const largeRevision = large.project.revisions[0].id;
    const path = large.url + '/revisions/' + largeRevision + '/assembly-documents';
    const { plan } = await json(await owner.request.get(path), 200);
    assert.equal(plan.scopes[0].pdfVolumesInZip, true);
    await page.goto(base + '/?cad=' + large.project.id);
    await page.locator('[data-model-phase="ready"]').waitFor({ timeout: 45_000 });
    await actions.tap();
    await openAssembly(page);
    const largeDialog = await preview(page);
    const downloadLink = largeDialog.getByRole('link', { name: 'Скачать ZIP с томами PDF', exact: true });
    assert.match(await downloadLink.getAttribute('href'), new RegExp(`/revisions/${largeRevision}/assembly-documents/package`));
    assert.equal(await largeDialog.getByRole('button', { name: 'Скачать комплект PDF', exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), mobile.viewport.width);
    if (values['screenshots-dir']) {
      await downloadLink.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(values['screenshots-dir'], 'assembly-volumes-320.png'), animations: 'disabled' });
    }
    const receiving = page.waitForEvent('download', { timeout: 120_000 });
    await downloadLink.tap();
    const download = await receiving;
    assert.match(download.suggestedFilename(), /\.zip$/iu);
    largeArchive = await inspectArchive(download);
    assert.ok(largeArchive.entries > 300);
    if (values['screenshots-dir']) await download.saveAs(join(values['screenshots-dir'], 'assembly-volumes.zip'));
  }
  console.log(JSON.stringify({ scenario: 'cad-assembly-documents', status: 'passed', project: project.id, revision,
    productParts: product.partIds.length, unitParts: unit.partIds.length, productViews: product.views.length,
    svgPngPdfZip: true, originalStayedPrivate: true, revoked: true, largeArchive, widths: [320, 390] }));
} catch (failure) {
  let message = failure instanceof Error ? failure.message : String(failure);
  for (const value of [invite, guestToken].filter(Boolean)) message = message.replaceAll(value, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  if (reviewUrl) await owner.request.delete(reviewUrl).catch(() => undefined);
  await browser.close();
}
