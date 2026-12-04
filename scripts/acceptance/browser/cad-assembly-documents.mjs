import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  check: { type: 'string' },
  file: { type: 'string' },
  'large-file': { type: 'string' },
  'screenshots-dir': { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
const check = values.check;
assert.ok(check === undefined || check === 'core' || check === 'volumes', 'Укажите core или volumes в параметре --check.');
if (check === 'volumes') {
  assert.ok(values['large-file']?.toLowerCase().endsWith('.b3d'), 'Укажите большой образец B3D через --large-file.');
  assert.ok(values.file === undefined, 'Для проверки volumes укажите только --large-file.');
} else {
  assert.ok(values.file?.toLowerCase().endsWith('.b3d'), 'Укажите контрольное изделие B3D с несколькими узлами.');
  if (check === 'core') assert.ok(values['large-file'] === undefined, 'Для проверки core укажите только --file.');
}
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

async function openOwnerAssembly(page, projectId) {
  await page.goto(base + '/?cad=' + projectId);
  await page.locator('[data-model-phase="ready"]').waitFor({ timeout: 45_000 });
  const actions = page.getByRole('button', { name: 'Действия модели', exact: true });
  await actions.tap();
  await openAssembly(page);
  return { actions, dialog: await preview(page) };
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
    const entries = tail.readUInt16LE(10);
    const directorySize = tail.readUInt32LE(12);
    const directoryOffset = tail.readUInt32LE(16);
    assert.equal(directoryOffset + directorySize, size - tail.length);
    const directory = Buffer.alloc(directorySize);
    assert.equal((await handle.read(directory, 0, directory.length, directoryOffset)).bytesRead, directory.length);
    let offset = 0;
    const pdfVolumes = new Set();
    for (let entry = 0; entry < entries; entry++) {
      assert.equal(directory.readUInt32LE(offset), 0x02014b50);
      const nameStart = offset + 46;
      const nameEnd = nameStart + directory.readUInt16LE(offset + 28);
      const name = directory.toString('utf8', nameStart, nameEnd);
      if (/^pdf\/volume-\d{3}\.pdf$/u.test(name)) {
        const memberOffset = directory.readUInt32LE(offset + 42);
        const member = Buffer.alloc(30);
        assert.equal((await handle.read(member, 0, member.length, memberOffset)).bytesRead, member.length);
        assert.equal(member.readUInt32LE(0), 0x04034b50);
        const dataOffset = memberOffset + member.length + member.readUInt16LE(26) + member.readUInt16LE(28);
        const compressed = directory.readUInt16LE(offset + 10) !== 0;
        const data = Buffer.alloc(compressed ? directory.readUInt32LE(offset + 20) : 5);
        assert.equal((await handle.read(data, 0, data.length, dataOffset)).bytesRead, data.length);
        const pdf = compressed ? inflateRawSync(data) : data;
        assert.equal(pdf.toString('ascii', 0, 5), '%PDF-', 'Том в комплекте содержит PDF.');
        pdfVolumes.add(name);
      }
      offset = nameEnd + directory.readUInt16LE(offset + 30) + directory.readUInt16LE(offset + 32);
    }
    assert.equal(offset, directory.length);
    return { bytes: size, entries, pdfVolumes: pdfVolumes.size };
  } finally { await handle.close(); }
}

async function checkCore(page) {
  const { project, url: projectPath } = await importProject(values.file, 'Контроль сборочных видов.b3d');
  const revision = project.revisions[0].id;
  const documents = projectPath + '/revisions/' + revision + '/assembly-documents';
  const index = await json(await owner.request.get(documents), 200);
  assert.equal(index.revisionId, revision);
  assert.match(index.plan.orderNote, /Порядок монтажа не подтверждён/u);
  const product = index.plan.scopes.find(scope => scope.kind === 'product');
  assert.equal(product.views[0].key, 'overview');
  assert.ok(product.views.length > 1, 'У общего вида есть отличный по составу вид узла.');
  const units = index.plan.scopes.filter(scope => scope.kind === 'group' && scope.partIds.length > 3 && scope.partIds.length < product.partIds.length);
  const unit = units[0];
  assert.ok(unit, 'Для комплекта доступен собственный состав узла.');

  const overview = await readFileReply(await owner.request.get(documents + '/view?' +
    query({ scope: product.key, view: 'overview', format: 'svg' })), revision, 'image/svg+xml');
  assert.ok(overview.toString('utf8', 0, 2048).includes('Редакция 01'), 'На общем листе указан номер редакции');
  const unitPng = await readFileReply(await owner.request.get(documents + '/view?' +
    query({ scope: unit.key, view: 'overview', format: 'png' })), revision, 'image/png');
  assert.equal(unitPng.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  // В CI большой комплект проверяется отдельно. Ручной запуск с одним файлом выгружает всё изделие.
  const archiveScope = check === 'core' || values['large-file']
    ? units.reduce((smallest, scope) => scope.partIds.length < smallest.partIds.length ? scope : smallest)
    : product;
  const archiveStarted = performance.now();
  const packet = await readFileReply(await owner.request.get(documents + '/package?' +
    query({ scope: archiveScope.key, format: 'zip' }), { timeout: 120_000 }), revision, 'application/zip');
  assert.equal(packet.subarray(0, 4).toString('hex'), '504b0304');
  const archive = { scope: archiveScope.kind, parts: archiveScope.partIds.length, bytes: packet.length,
    elapsedMs: Math.round(performance.now() - archiveStarted) };
  if (values['screenshots-dir']) {
    const filename = archiveScope.kind === 'group' ? 'assembly-unit.zip' : 'assembly-product.zip';
    await writeFile(join(values['screenshots-dir'], filename), packet);
  }

  const { actions, dialog } = await openOwnerAssembly(page, project.id);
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
  const menu = guestPage.getByRole('button', { name: 'Меню инструментов 3D', exact: true });
  await menu.tap();
  const guestTools = guestPage.getByRole('dialog', { name: 'Инструменты 3D', exact: true });
  await guestTools.waitFor();
  const drawingsTab = guestTools.getByRole('tab', { name: 'Чертежи', exact: true });
  assert.equal(await trigger.count(), 0);
  assert.equal(await drawingsTab.count(), 0);
  assert.equal((await allow(true)).status(), 200);
  await drawingsTab.tap();
  await openAssembly(guestPage);
  const guestDialog = await preview(guestPage);
  assert.equal((await guest.request.get(api + '/review/source', { headers })).status(), 403);
  assert.equal((await allow(false)).status(), 200);
  await guestDialog.waitFor({ state: 'hidden' });
  await menu.tap();
  await guestTools.waitFor();
  await drawingsTab.waitFor({ state: 'hidden' });
  assert.equal(await trigger.count(), 0);
  assert.equal((await allow(true)).status(), 200);
  await drawingsTab.tap();
  await trigger.focus();
  assert.equal((await allow(false)).status(), 200);
  await drawingsTab.waitFor({ state: 'hidden' });
  await guestTools.getByRole('tab', { name: 'Вид', exact: true, selected: true }).and(guestPage.locator(':focus')).waitFor();
  await guestPage.keyboard.press('Escape');
  await guestTools.waitFor({ state: 'hidden' });
  await menu.and(guestPage.locator(':focus')).waitFor();
  return { project: project.id, revision, productParts: product.partIds.length, unitParts: unit.partIds.length,
    productViews: product.views.length, svgPngPdfZip: true, originalStayedPrivate: true, revoked: true, archive,
    widths: [320, 390] };
}

async function checkVolumes(page) {
  const { project, url } = await importProject(values['large-file'], 'Крупный сборочный комплект.b3d');
  const revision = project.revisions[0].id;
  const path = url + '/revisions/' + revision + '/assembly-documents';
  const { plan } = await json(await owner.request.get(path), 200);
  const product = plan.scopes.find(scope => scope.kind === 'product');
  assert.equal(product?.pdfVolumesInZip, true);
  const { dialog } = await openOwnerAssembly(page, project.id);
  const downloadLink = dialog.getByRole('link', { name: 'Скачать ZIP с томами PDF', exact: true });
  const packageUrl = new URL(await downloadLink.getAttribute('href'), base);
  assert.equal(packageUrl.origin + packageUrl.pathname, path + '/package');
  assert.equal(packageUrl.searchParams.get('scope'), product.key);
  assert.equal(packageUrl.searchParams.get('format'), 'zip');
  assert.notEqual(await downloadLink.getAttribute('download'), null);
  assert.equal(await dialog.getByRole('button', { name: 'Скачать комплект PDF', exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), mobile.viewport.width);
  if (values['screenshots-dir']) {
    await downloadLink.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(values['screenshots-dir'], 'assembly-volumes-320.png'), animations: 'disabled' });
  }
  const downloadStarted = performance.now();
  const receiving = page.waitForEvent('download', { predicate: download => download.url() === packageUrl.href, timeout: 120_000 });
  await downloadLink.tap();
  const download = await receiving;
  assert.match(download.suggestedFilename(), /\.zip$/iu);
  const result = await inspectArchive(download);
  assert.ok(result.entries > 300);
  assert.ok(result.pdfVolumes > 1, 'В продуктовом ZIP сохранены PDF-тома.');
  const largeArchive = { ...result, elapsedMs: Math.round(performance.now() - downloadStarted) };
  if (values['screenshots-dir']) await download.saveAs(join(values['screenshots-dir'], 'assembly-volumes.zip'));
  return { project: project.id, revision, largeArchive, widths: [320] };
}

try {
  owner = await browser.newContext(mobile);
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  if (values['screenshots-dir']) await mkdir(values['screenshots-dir'], { recursive: true });
  const page = await owner.newPage();
  page.setDefaultTimeout(20_000);
  const core = check === 'volumes' ? undefined : await checkCore(page);
  const volumes = values['large-file'] ? await checkVolumes(page) : undefined;
  const report = check === 'volumes'
    ? { scenario: 'cad-assembly-document-volumes', status: 'passed', ...volumes }
    : { scenario: 'cad-assembly-documents', status: 'passed', ...core, largeArchive: volumes?.largeArchive };
  console.log(JSON.stringify(report));
} catch (failure) {
  let message = failure instanceof Error ? failure.message : String(failure);
  for (const value of [invite, guestToken].filter(Boolean)) message = message.replaceAll(value, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  if (reviewUrl) await owner.request.delete(reviewUrl).catch(() => undefined);
  await browser.close();
}
