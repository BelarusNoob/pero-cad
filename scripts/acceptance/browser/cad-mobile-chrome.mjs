import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const projectId = 'c0bf0779-3e2e-4323-bf98-a619f31d634f';
const revisionId = '15bc3d01-f0a4-4d27-988e-522de7ebb0b9';
const projectPath = `/api/web/cad/projects/${projectId}`;
const revisionPath = `${projectPath}/revisions/${revisionId}`;
const parts = ['left', 'right'].map((partId, index) => ({ partId, number: `${index + 1}`,
  name: index ? 'Правая панель' : 'Левая панель', materialName: 'Фанера', sizeMm: [620, 400, 18], bent: false,
  edges: [{ index: 0, lengthMm: 620 }] }));
const failedRevisionError = 'Не удалось прочитать B3D. Проверка B3D — неверный заголовок BZ85.';

// Контейнер содержит две реальные сетки одной синтетической панели с разными ID.
function fixtureGlb() {
  const positions = new Float32Array([0, 0, 0, .62, 0, 0, .62, .4, 0, 0, .4, 0,
    0, 0, .018, .62, 0, .018, .62, .4, .018, 0, .4, .018]);
  const indices = new Uint16Array([0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4,
    3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5]);
  const mesh = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(indices.buffer)]);
  const document = JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: parts.map((part, index) => ({ mesh: 0, translation: [index * .65, 0, 0], extras: { partId: part.partId } })),
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: mesh.length }], bufferViews: [
      { buffer: 0, byteLength: positions.byteLength }, { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
    ],
    accessors: [{ bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min: [0, 0, 0], max: [.62, .4, .018] },
      { bufferView: 1, componentType: 5123, count: indices.length, type: 'SCALAR' }],
  });
  const json = Buffer.from(document.padEnd(Math.ceil(document.length / 4) * 4));
  const header = Buffer.alloc(20);
  header.write('glTF');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + json.length + 8 + mesh.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.write('JSON', 16);
  const bin = Buffer.alloc(8);
  bin.writeUInt32LE(mesh.length);
  bin.write('BIN\0', 4);
  return Buffer.concat([header, json, bin, mesh]);
}

async function installReadOnlyFixture(context, base, failedRevision = false) {
  const updatedAt = '2026-12-03T08:30:00Z';
  const board = 'board';
  const name = failedRevision ? 'Контрольная копия' : 'Проверка мобильного просмотра';
  const scene = { units: 'mm', name, modules: [{ id: 'm', name: 'Корпус' }],
    bounds: { min: [0, 0, 0], max: [1270, 400, 18] },
    materials: [{ id: board, name: 'Фанера', color: '#b59f76', kind: 'board', thickness: 18, unit: 'м²' }],
    importWarnings: [{ code: 'UNSUPPORTED_B3D_MACHINING', partId: 'left', count: 1 }],
    panels: parts.map((part, index) => ({ id: part.partId, name: part.name, role: 'loose', moduleId: 'm', materialId: board,
      plane: 'xy', min: [index * 650, 0, 0], max: [index * 650 + 620, 400, 18], holes: [], edges: [] })) };
  const project = { id: projectId, name: scene.name, kind: 'import', status: failedRevision ? 'failed' : 'ready', updatedAt,
    error: failedRevision ? failedRevisionError : null,
    revisions: [{ id: revisionId, number: 1, createdAt: updatedAt, sourceName: 'Контрольные панели.b3d', sourceFormat: 'b3d' }] };
  if (failedRevision) {
    scene.motions = [{ id: 'left-drawer', label: 'Ящик', kind: 'drawer', base: 0,
      tracks: [{ type: 'slide', partIds: ['left'], offset: [0, 0, 120] }] }];
  }
  const responses = new Map([
    ['/api/web/session', { authenticated: true, role: 'master', demoAvailable: false,
      organization: { id: 'responsive-fixture', name: 'Проверочная мастерская' } }],
    [projectPath, { project }], [revisionPath + '/scene', scene], [revisionPath + '/appearance', { overrides: [] }],
    [projectPath + '/review', { review: null }], [revisionPath + '/comments', { comments: [] }],
    [revisionPath + '/drawings', { revisionId, parts }],
  ]);
  const glb = fixtureGlb(), writes = [], drawingReads = [], unexpectedReads = [];
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base) return route.abort();
    if (request.method() !== 'GET' && request.method() !== 'HEAD') {
      writes.push(`${request.method()} ${url.pathname}`);
      return route.abort();
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (responses.has(url.pathname)) return route.fulfill({ json: responses.get(url.pathname) });
    if (url.pathname === revisionPath + '/glb') return route.fulfill({ contentType: 'model/gltf-binary', body: glb });
    if (url.pathname.startsWith(revisionPath + '/drawings/')) {
      drawingReads.push([url.pathname.split('/').at(-1), url.searchParams.get('view')]);
      return route.fulfill({ contentType: 'image/svg+xml', headers: { 'X-Pero-Revision-Id': revisionId },
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="440" height="600" viewBox="0 0 440 600">' +
          '<rect width="440" height="600" fill="white"/><path d="M45 45H395V555H45Z" fill="#d5c09b" stroke="#34332c"/></svg>' });
    }
    unexpectedReads.push(url.pathname);
    return route.fulfill({ status: 404, json: { error: 'Данные отсутствуют в проверочном наборе.' } });
  });
  return { writes, drawingReads, unexpectedReads };
}

async function fitPage(page, width) {
  const measure = await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]);
  assert.deepEqual(measure, [width, width], `Нет горизонтального переполнения при ширине ${width} px.`);
}

async function trapFocus(page, first, last) {
  await first.focus();
  await page.keyboard.press('Shift+Tab');
  await last.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Tab');
  await first.and(page.locator(':focus')).waitFor();
}

async function readyModel(page) {
  const model = page.locator(`[data-model-phase="ready"][data-model-revision="${revisionId}"][data-rendered-parts="2"]`);
  await model.waitFor({ timeout: 45_000 });
  const canvas = await model.locator('canvas').boundingBox();
  assert.ok(canvas && canvas.width > 0 && canvas.height > 0, 'У подготовленной модели есть холст 3D с ненулевой площадью.');
  return model;
}

async function expectVisibleCanvas(canvas, minimumHeight) {
  const measured = await canvas.evaluate(element => {
    const box = element.getBoundingClientRect();
    const workspace = element.closest('.cad-workspace')?.getBoundingClientRect();
    const bottom = Math.min(innerHeight, box.bottom, workspace?.bottom ?? innerHeight);
    const top = Math.max(0, box.top, workspace?.top ?? 0);
    return { height: box.height, visibleHeight: Math.max(0, bottom - top),
      centerClear: document.elementFromPoint(box.x + box.width / 2, (top + bottom) / 2) === element };
  });
  assert.ok(measured.visibleHeight >= minimumHeight && measured.centerClear,
    'Видимая высота холста 3D должна быть не менее ' + minimumHeight + ' px, центр должен оставаться доступен. ' + JSON.stringify(measured));
  return measured;
}

async function expectViewportHelpClear(canvas, withSelection = false) {
  const measured = await canvas.evaluate(element => {
    const viewport = element.closest('.viewport');
    const bounds = viewport.querySelector('.dimension-canvas').getBoundingClientRect();
    const text = viewport.querySelector('.viewport-help .touch-help');
    const range = document.createRange();
    range.selectNodeContents(text);
    const lines = [...range.getClientRects()];
    const start = Math.min(...lines.map(line => line.left - bounds.left));
    const inside = lines.every(line => line.top >= bounds.top && line.right <= bounds.right && line.bottom <= bounds.bottom);
    const card = viewport.querySelector('.selected-part')?.getBoundingClientRect();
    const overlap = !card ? 0 : Math.max(0, ...lines.filter(line => line.left < card.right && line.right > card.left)
      .map(line => Math.min(line.bottom, card.bottom) - Math.max(line.top, card.top)));
    const helpPassesPointer = lines.every(line =>
      document.elementFromPoint((line.left + line.right) / 2, (line.top + line.bottom) / 2) === element);
    return { start, lines: lines.length, inside, card: !!card, overlap, helpPassesPointer };
  });
  assert.ok(measured.lines > 0 && measured.start >= 70 && measured.inside,
    `Текст подсказки полностью помещается справа от области осей (${JSON.stringify(measured)}).`);
  if (withSelection) {
    assert.ok(measured.card && measured.overlap === 0,
      `Карточка выбранной детали не перекрывает текст подсказки (${JSON.stringify(measured)}).`);
    assert.ok(measured.helpPassesPointer, 'Текст подсказки пропускает указатель к холсту.');
  }
  return measured;
}

async function scrollLandscapeDialog(page, dialog) {
  const before = await dialog.evaluate(element => ({ top: element.scrollTop, total: element.scrollHeight - element.clientHeight }));
  assert.ok(before.total > 20, 'В ландшафте чертёж и инструменты можно прокрутить внутри диалога.');
  const pageBefore = await page.locator('.cad-workspace').evaluate(element => element.scrollTop);
  const select = await dialog.getByLabel('Деталь', { exact: true }).boundingBox();
  assert.ok(select && select.y < 390, 'У прокручиваемого диалога доступен верхний элемент.');
  await page.mouse.move(select.x + select.width / 2, select.y + select.height / 2);
  await page.mouse.wheel(0, 500);
  await page.waitForFunction(top => document.querySelector('.production-sheet-modal[role="dialog"]')?.scrollTop > top + 5, before.top);
  const end = await dialog.getByRole('button', { name: 'Скачать PDF', exact: true }).boundingBox();
  assert.ok(end && end.y >= 0 && end.y + end.height <= 390, 'При прокрутке доступны нижние инструменты чертежа.');
  assert.equal(await page.locator('.cad-workspace').evaluate(element => element.scrollTop), pageBefore,
    'Прокрутка диалога не сдвигает просмотр модели за ним.');
  return dialog.evaluate((element, top) => element.scrollTop - top, before.top);
}

async function checkFailedRevision(browser, base, screenshotDir) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    serviceWorkers: 'block', reducedMotion: 'reduce' });
  try {
    const { writes, unexpectedReads } = await installReadOnlyFixture(context, base, true);
    const page = await context.newPage();
    page.setDefaultTimeout(13_000);
    const errors = [];
    page.on('pageerror', failure => errors.push(failure.message));
    await page.goto(base + '/?cad=' + projectId + '&revision=' + revisionId);
    const model = await readyModel(page);
    const canvas = model.locator('canvas');
    const alert = page.getByRole('alert').filter({ hasText: failedRevisionError });
    const warning = page.getByRole('button', { name: 'Предупреждения модели', exact: true });
    const motion = page.getByRole('button', { name: 'Открыть всё', exact: true });
    for (const control of [alert, warning, motion]) {
      await control.waitFor();
      const box = await control.boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= 844, 'Сообщение и кнопки доступны при открытии редакции.');
    }
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'failed-revision-390.png'), animations: 'disabled' });
    const measured = await expectVisibleCanvas(canvas, 400);
    await fitPage(page, 390);

    const workspace = page.locator('.cad-workspace');
    const before = await workspace.evaluate(element => ({
      top: element.scrollTop, total: element.scrollHeight - element.clientHeight, horizontal: element.scrollWidth - element.clientWidth,
    }));
    assert.equal(before.horizontal, 0, 'У области модели нет горизонтального переполнения.');
    assert.ok(before.total > 0, 'Нижние элементы доступны через прокрутку области модели.');
    const alertBox = await alert.boundingBox();
    assert.ok(alertBox);
    await page.mouse.move(alertBox.x + alertBox.width / 2, alertBox.y + alertBox.height / 2);
    await page.mouse.wheel(0, 200);
    await page.waitForFunction(top => document.querySelector('.cad-workspace').scrollTop > top, before.top);
    const scrolled = await workspace.evaluate((element, top) => element.scrollTop - top, before.top);
    const details = await page.locator('.details-button').boundingBox();
    assert.ok(details && details.y >= 0 && details.y + details.height <= 844, 'После прокрутки доступны детали редакции.');

    await warning.focus();
    await warning.tap();
    const dialog = page.getByRole('dialog', { name: 'Предупреждения модели', exact: true });
    await dialog.getByText('Пропущенные обработки в 3D', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await warning.and(page.locator(':focus')).waitFor();
    await motion.tap();
    await page.getByRole('button', { name: 'Закрыть всё', exact: true }).waitFor();

    await page.setViewportSize({ width: 844, height: 390 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await workspace.evaluate(element => { element.scrollTop = 0; });
    assert.ok(await warning.isVisible(), 'После поворота предупреждения остаются в компактной панели.');
    await canvas.scrollIntoViewIfNeeded();
    const landscape = await expectVisibleCanvas(canvas, 120);
    await fitPage(page, 844);
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'failed-revision-844x390.png'), animations: 'disabled' });

    assert.deepEqual(writes, [], 'Синтетическая проверка не отправляет изменяющих запросов.');
    assert.deepEqual(unexpectedReads, [], 'Запросы ошибочной редакции обслуживает синтетический набор.');
    assert.deepEqual(errors, [], 'Нет исключений браузера после ошибки редакции.');
    return { ...measured, scrolled, warningFocusRestored: true, motionWorks: true, landscape };
  } finally {
    await context.close();
  }
}

const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, 'screenshots-dir': { type: 'string' } } });
const base = cadAcceptanceOrigin(values['base-url']);
const screenshotDir = values['screenshots-dir'];
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({
  headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

try {
  const context = await browser.newContext({ viewport: { width: 320, height: 780 }, isMobile: true, hasTouch: true,
    serviceWorkers: 'block', reducedMotion: 'reduce' });
  const { writes, drawingReads, unexpectedReads } = await installReadOnlyFixture(context, base);
  const page = await context.newPage();
  page.setDefaultTimeout(13_000);
  const errors = [];
  page.on('pageerror', failure => errors.push(failure.message));
  const capture = name => screenshotDir && page.screenshot({ path: join(screenshotDir, `${name}.png`), animations: 'disabled' });

  await page.goto(`${base}/?cad=${projectId}&revision=${revisionId}`);
  const model = await readyModel(page);
  const canvas = model.locator('canvas');
  await expectVisibleCanvas(canvas, 200);
  await fitPage(page, 320);
  const help = await expectViewportHelpClear(canvas);
  await capture('viewport-320');

  await page.locator('.details-button').tap();
  const details = page.getByRole('dialog', { name: 'Детали редакции', exact: true });
  await details.getByRole('button', { name: parts[0].name, exact: true }).tap();
  await details.waitFor({ state: 'hidden' });
  const selectedModel = model.and(page.locator('[data-selected-part="left"]'));
  await selectedModel.waitFor();
  const partMenu = page.locator('.part-context');
  await partMenu.waitFor();
  await page.keyboard.press('Escape');
  await partMenu.waitFor({ state: 'hidden' });
  const card = page.locator('.selected-part');
  const hidePart = card.getByRole('button', { name: 'Скрыть деталь', exact: true });
  const selectedLight = await expectViewportHelpClear(canvas, true);
  await hidePart.tap({ trial: true });
  await capture('selection-320-light');

  await page.getByRole('button', { name: 'Тема оформления', exact: true }).tap();
  await page.getByRole('menuitemradio', { name: 'Тёмная', exact: true }).tap();
  await page.locator('html[data-theme="dark"]').waitFor({ state: 'attached' });
  const selectedDark = await expectViewportHelpClear(canvas, true);
  await hidePart.tap({ trial: true });
  await capture('selection-320-dark');

  await page.getByRole('button', { name: 'Действия модели', exact: true }).tap();
  const actions = page.getByRole('dialog', { name: 'Действия модели', exact: true });
  await trapFocus(page, actions.getByRole('button', { name: 'Закрыть', exact: true }),
    actions.getByRole('button', { name: 'Загруженные модели', exact: true }));
  await actions.getByRole('button', { name: 'Чертежи деталей', exact: true }).tap();
  await actions.waitFor({ state: 'hidden' });
  const dialog = page.getByRole('dialog', { name: 'Чертежи деталей', exact: true });
  const selection = dialog.getByLabel('Деталь', { exact: true });
  const view = dialog.getByLabel('Вид чертежа', { exact: true });
  const image = dialog.getByRole('img', { name: 'Чертёж детали', exact: true });
  await selection.selectOption('right');
  await view.selectOption('face-b');
  await image.waitFor();
  await image.evaluate(element => element.decode());

  await page.setViewportSize({ width: 390, height: 844 });
  await fitPage(page, 390);
  assert.equal(await page.getByRole('dialog').count(), 1);
  assert.ok(await dialog.evaluate(element => element.classList.contains('production-sheet-drawer')));
  assert.equal(await selection.inputValue(), 'right');
  await capture('drawing-390');

  await page.setViewportSize({ width: 844, height: 390 });
  await page.locator('.production-sheet-modal[role="dialog"]').waitFor();
  assert.equal(await page.getByRole('dialog').count(), 1, 'После поворота остался один открытый диалог.');
  await fitPage(page, 844);
  assert.equal(await selection.inputValue(), 'right');
  assert.equal(await view.inputValue(), 'face-b');
  await image.evaluate(element => element.decode());
  const scrolled = await scrollLandscapeDialog(page, dialog);
  await capture('drawing-844x390');
  await trapFocus(page, dialog.getByRole('button', { name: 'Закрыть чертежи', exact: true }),
    dialog.getByRole('button', { name: 'Скачать PDF', exact: true }));
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  const actionsTrigger = page.getByRole('button', { name: 'Действия модели', exact: true });
  assert.ok(await actionsTrigger.isVisible(), 'После поворота действия модели доступны через компактную кнопку.');
  await actionsTrigger.and(page.locator(':focus')).waitFor();
  await readyModel(page);
  await page.locator('.cad-workspace').evaluate(element => { element.scrollTop = 0; });
  assert.ok(await page.getByRole('button', { name: 'Предупреждения модели', exact: true }).isVisible(),
    'Предупреждения готовой модели доступны в компактной панели на первом ландшафтном экране.');
  const firstLandscapeCanvas = await expectVisibleCanvas(canvas, 120);
  await capture('viewport-start-844x390');
  await canvas.scrollIntoViewIfNeeded();
  await expectVisibleCanvas(canvas, 120);
  await fitPage(page, 844);
  await selectedModel.waitFor();
  const selectedLandscape = await expectViewportHelpClear(canvas, true);
  await capture('selection-844x390');
  await hidePart.tap();
  await model.and(page.locator('[data-filter-visible-parts="1"]')).waitFor();
  await card.waitFor({ state: 'hidden' });
  await capture('viewport-844x390');
  assert.ok(drawingReads.some(([part, face]) => part === 'right' && face === 'face-b'));
  assert.deepEqual(writes, [], 'Синтетическая проверка не отправляет изменяющих запросов.');
  assert.deepEqual(unexpectedReads, [], 'Все запросы сценария обслуживает синтетический набор.');
  assert.deepEqual(errors, [], 'Нет исключений браузера.');
  await context.close();
  const failedRevision = await checkFailedRevision(browser, base, screenshotDir);
  console.log(JSON.stringify({ scenario: 'cad-mobile-chrome', status: 'passed', data: 'synthetic', widths: [320, 390, 844],
    landscapeHeight: 390, scrolled, help, readyModel: true, landscapeCanvasVisible: true, focusTrapped: true, focusRestored: true, rotatedDrawing: true,
    selection: { light: selectedLight, dark: selectedDark, landscape: selectedLandscape, hideWorks: true }, firstLandscapeCanvas,
    failedRevision }));
} finally {
  await browser.close();
}
