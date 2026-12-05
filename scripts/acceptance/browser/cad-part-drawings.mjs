import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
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
assert.ok(values.file?.toLowerCase().endsWith('.b3d'), 'Укажите контрольную панель B3D с двумя пластями.');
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
let token;

async function json(response, expected) {
  assert.equal(response.status(), expected);
  return response.json();
}

async function svg(response, revision) {
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^image\/svg\+xml/u);
  assert.match(response.headers()['content-disposition'], /^attachment;.*\.svg/iu);
  assert.equal(response.headers()['x-pero-revision-id'], revision);
  assert.match(response.headers()['x-robots-tag'], /noindex.*nofollow/iu);
  assert.match(response.headers()['cache-control'], /no-store/u);
  const body = await response.text();
  assert.match(body, /<svg [^>]+viewBox=/u);
  return body;
}

async function ready(page) {
  await page.locator('[data-model-phase="ready"]').waitFor({ timeout: 45_000 });
}

async function preview(page) {
  const dialog = page.getByRole('dialog', { name: 'Чертежи деталей', exact: true });
  const image = dialog.getByRole('img', { name: 'Чертёж детали', exact: true });
  await image.waitFor();
  await image.evaluate(async element => { await element.decode(); });
  assert.match(await image.getAttribute('src'), /^blob:/u);
  return dialog;
}

async function checkDrawingZoom(page, dialog, width, screenshotPath) {
  const image = dialog.getByRole('img', { name: 'Чертёж детали', exact: true });
  const drawingViewport = dialog.getByRole('region', { name: 'Область чертежа', exact: true });
  const measure = () => drawingViewport.evaluate(viewport => {
    const img = viewport.querySelector('img');
    const imageBox = img.getBoundingClientRect();
    const viewLeft = viewport.getBoundingClientRect().left + viewport.clientLeft;
    return {
      imageWidth: imageBox.width, clientWidth: viewport.clientWidth,
      center: imageBox.left + imageBox.width / 2 - viewLeft,
      scrollLeft: viewport.scrollLeft, scrollTop: viewport.scrollTop, scrollWidth: viewport.scrollWidth,
      source: img.getAttribute('src'),
    };
  });
  const readSvg = () => image.evaluate(async img => (await fetch(img.src)).text());
  const fit = await measure();
  const source = await readSvg();
  const sheetWidth = Number(/<svg\b[^>]*\swidth="(\d+)"/u.exec(source)?.[1]);
  assert.ok(sheetWidth > fit.clientWidth);
  assert.match(fit.source, /^blob:/u);

  await dialog.getByRole('button', { name: 'Увеличить чертёж', exact: true }).tap();
  const fitButton = dialog.getByRole('button', { name: 'Вписать чертёж', exact: true });
  await fitButton.waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const enlarged = await measure();
  assert.ok(enlarged.imageWidth >= sheetWidth - 1,
    `На ${width} px масштаб не меньше 1:1, получено ${enlarged.imageWidth} для листа ${sheetWidth}.`);
  assert.ok(enlarged.scrollWidth > 2 * enlarged.clientWidth);
  assert.ok(enlarged.center > 0 && enlarged.center < enlarged.clientWidth,
    `На ${width} px центр листа виден сразу после увеличения.`);
  assert.equal(enlarged.source, fit.source, 'Увеличение сохраняет адрес SVG.');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);

  await drawingViewport.press('ArrowRight');
  await page.waitForFunction(([viewport, before]) => viewport.scrollLeft > before, [await drawingViewport.elementHandle(), enlarged.scrollLeft]);
  if (screenshotPath) await page.screenshot({ path: screenshotPath, animations: 'disabled' });
  await fitButton.tap();
  await dialog.getByRole('button', { name: 'Увеличить чертёж', exact: true }).waitFor();
  const restored = await measure();
  assert.deepEqual([restored.scrollLeft, restored.scrollTop], [0, 0]);
  assert.ok(Math.abs(restored.imageWidth - fit.imageWidth) <= 1, 'Подгонка возвращает исходный масштаб.');
  assert.equal(restored.source, fit.source, 'Подгонка сохраняет адрес SVG.');
  assert.equal(await readSvg(), source, 'Масштабирование сохраняет содержимое исходного SVG.');
}

try {
  owner = await browser.newContext(mobile);
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const submitted = await json(await owner.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Контроль чертежей.b3d', mimeType: 'application/octet-stream', buffer: await readFile(values.file) } },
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
  const index = projectPath + '/revisions/' + revision + '/drawings';
  const list = await json(await owner.request.get(index), 200);
  assert.equal(list.revisionId, revision);
  assert.equal(list.parts.length, 1);
  const part = list.parts[0];
  assert.deepEqual(part.sizeMm.map(Math.round), [600, 400, 18], 'Чертёж использует локальные оси повёрнутой панели');
  const partUrl = index + '/' + encodeURIComponent(part.partId);
  const [a, b, edge, machining] = await Promise.all(['face-a', 'face-b', 'edge&edge=0', 'machining']
    .map(view => owner.request.get(partUrl + '?view=' + view).then(response => svg(response, revision))));
  assert.match(a, /<path [^>]+A\s*[\d.]+\s+[\d.]+\s+0\s+0\s+0/u, 'Скругление R25 выведено векторной дугой');
  assert.match(a, /<circle[^>]+data-operation="1"/u);
  assert.doesNotMatch(a, /<circle[^>]+data-operation="2"/u, 'Глухое отверстие оборота отсутствует на пласти A');
  assert.match(b, /<circle[^>]+data-operation="2"/u);
  assert.doesNotMatch(b, /<circle[^>]+data-operation="1"/u, 'Глухое отверстие пласти A отсутствует на обороте');
  for (const drawing of [a, b]) assert.match(drawing, /<circle[^>]+data-operation="3"/u);
  assert.match(edge, /Торец 1/u);
  assert.match(edge, /18 мм/u);
  assert.match(machining, /\(-8; 0\)/u);
  assert.match(machining, /Глубина 5 мм/u);

  const page = await owner.newPage();
  page.setDefaultTimeout(13_000);
  await page.goto(base + '/?cad=' + project.id);
  await ready(page);
  const actions = page.getByRole('button', { name: 'Действия модели', exact: true });
  await actions.tap();
  await page.getByRole('button', { name: 'Чертежи деталей', exact: true }).tap();
  const ownerDialog = await preview(page);
  const ownerImage = ownerDialog.getByRole('img', { name: 'Чертёж детали', exact: true });
  const previousImage = await ownerImage.getAttribute('src');
  await ownerDialog.getByRole('combobox', { name: 'Вид чертежа', exact: true }).selectOption('face-b');
  await preview(page);
  await page.waitForFunction(previous => document.querySelector('img[alt="Чертёж детали"]')?.getAttribute('src') !== previous, previousImage);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), mobile.viewport.width);
  if (values['screenshots-dir']) {
    await mkdir(values['screenshots-dir'], { recursive: true });
    await page.screenshot({ path: join(values['screenshots-dir'], 'part-drawing-owner-320.png'), animations: 'disabled' });
  }
  await checkDrawingZoom(page, ownerDialog, mobile.viewport.width,
    values['screenshots-dir'] && join(values['screenshots-dir'], 'part-drawing-zoom-320.png'));
  await page.keyboard.press('Escape');
  await ownerDialog.waitFor({ state: 'hidden' });
  await actions.and(page.locator(':focus')).waitFor();

  const published = await json(await owner.request.post(projectPath + '/review', { data: { revisionId: revision } }), 201);
  token = published.token;
  reviewUrl = projectPath + '/review/' + published.review.id;
  const guest = await browser.newContext({ ...mobile, viewport: { width: 390, height: 844 } });
  const headers = { Authorization: 'Bearer ' + token, 'X-Pero-Review-Id': published.review.id };
  const guestIndex = api + '/review/drawings';
  assert.equal((await guest.request.get(guestIndex, { headers })).status(), 403);
  const guestPage = await guest.newPage();
  guestPage.setDefaultTimeout(15_000);
  await guestPage.goto(base + '/#review=' + token);
  await ready(guestPage);
  const guestCanvas = guestPage.locator('.viewport-host canvas');
  const initialCanvas = await guestCanvas.elementHandle();
  const sceneReads = [];
  guestPage.on('request', request => {
    if (/\/cad\/review\/(scene|glb)$/u.test(new URL(request.url()).pathname)) sceneReads.push(request.url());
  });
  const menu = guestPage.getByRole('button', { name: 'Меню инструментов 3D', exact: true });
  await menu.tap();
  const guestTools = guestPage.getByRole('dialog', { name: 'Инструменты 3D', exact: true });
  await guestTools.waitFor();
  const drawingsTab = guestTools.getByRole('tab', { name: 'Чертежи', exact: true });
  const trigger = guestPage.getByRole('button', { name: 'Чертежи деталей', exact: true });
  assert.equal(await trigger.count(), 0);
  assert.equal(await drawingsTab.count(), 0);
  const setPermission = allowDrawings => owner.request.post(reviewUrl + '/permissions', {
    data: { allowDrawings, allowOriginal: false },
  });
  assert.equal((await setPermission(true)).status(), 200);
  assert.equal((await guest.request.get(api + '/review/source', { headers })).status(), 403);
  await drawingsTab.tap();
  await trigger.tap();
  const guestDialog = await preview(guestPage);
  await guestTools.waitFor({ state: 'hidden' });
  await checkDrawingZoom(guestPage, guestDialog, 390);
  await guestPage.setViewportSize({ width: 1280, height: 800 });
  const toolsAside = guestPage.getByRole('complementary', { name: 'Инструменты модели', exact: true });
  await toolsAside.waitFor();
  await preview(guestPage);
  assert.ok(await guestCanvas.evaluate((canvas, original) => canvas === original, initialCanvas));
  assert.deepEqual(sceneReads, [], 'Перемещение инструментов сохраняет уже загруженную сцену.');
  const saving = guestPage.waitForEvent('download');
  await guestDialog.getByRole('button', { name: 'Скачать SVG', exact: true }).tap();
  const downloaded = await saving;
  assert.match(downloaded.suggestedFilename(), /\.svg$/iu);
  assert.equal(await readFile(await downloaded.path(), 'utf8'), a);
  assert.equal((await setPermission(false)).status(), 200);
  await guestDialog.waitFor({ state: 'hidden' });
  await toolsAside.getByRole('tab', { name: 'Чертежи', exact: true }).waitFor({ state: 'detached' });
  assert.equal((await guest.request.get(guestIndex, { headers })).status(), 403);
  console.log(JSON.stringify({ scenario: 'cad-part-drawings', status: 'passed', project: project.id, revision,
    facesSeparated: true, originalStayedPrivate: true, revoked: true, widths: [320, 390] }));
} catch (failure) {
  let message = failure instanceof Error ? failure.message : String(failure);
  for (const value of [invite, token].filter(Boolean)) message = message.replaceAll(value, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  if (reviewUrl) await owner.request.delete(reviewUrl).catch(() => undefined);
  await browser.close();
}
