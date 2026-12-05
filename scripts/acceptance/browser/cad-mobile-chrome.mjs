import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin, revealViewButton, selectViewerTab } from './cad-import.mjs';
import { renderedTextContrast } from './viewer-pixels.mjs';

const projectId = 'c0bf0779-3e2e-4323-bf98-a619f31d634f';
const revisionId = '15bc3d01-f0a4-4d27-988e-522de7ebb0b9';
const projectPath = `/api/web/cad/projects/${projectId}`;
const revisionPath = `${projectPath}/revisions/${revisionId}`;
const parts = ['left', 'right'].map((partId, index) => ({ partId, number: index ? '2' : '17',
  name: index ? 'Правая панель' : 'З.с.', materialName: 'Фанера', sizeMm: [620, 400, index ? 3 : 18], bent: false,
  edges: [{ index: 0, lengthMm: 620 }] }));
const failedRevisionError = 'Не удалось прочитать B3D. Проверка B3D — неверный заголовок BZ85.';
const modelToolLabels = ['Линейка', 'Вид', 'Анимации', 'Чертежи', 'Проект', 'Проверка модели'];

async function checkToolTabs(surface, labels = modelToolLabels) {
  await surface.waitFor();
  const list = surface.getByRole('tablist', { name: 'Разделы инструментов 3D', exact: true });
  assert.equal(await list.count(), 1, 'Инструменты просмотра используют единую навигацию по вкладкам.');
  const tabs = list.getByRole('tab');
  await tabs.first().waitFor();
  assert.deepEqual((await tabs.allTextContents()).map(label => label.trim()), labels);
  const appearance = await tabs.evaluateAll(items => items.map(button => {
    const label = button.querySelector('.mantine-Tabs-tabLabel');
    const icon = button.querySelector('svg[aria-hidden="true"]')?.getBoundingClientRect();
    return { variant: button.closest('.mantine-Tabs-root')?.getAttribute('data-variant'),
      icon: !!icon && icon.width > 0 && icon.height > 0, target: Math.min(button.offsetWidth, button.offsetHeight),
      fits: label && label.scrollWidth <= label.clientWidth + 1 && label.scrollHeight <= label.clientHeight + 1 };
  }));
  assert.ok(appearance.every(tab => tab.variant === 'pills' && tab.icon && tab.target >= 44 && tab.fits),
    'Вкладки Mantine имеют вид pills, видимые иконки и полные подписи. ' + JSON.stringify(appearance));
  const activeLabel = tabs.and(list.getByRole('tab', { selected: true })).locator('.mantine-Tabs-tabLabel');
  const contrast = await renderedTextContrast(activeLabel);
  assert.ok(contrast >= 4.5, 'Подпись активной вкладки читаема на заливке. Контраст ' + contrast.toFixed(2));
  return Number(contrast.toFixed(2));
}

// Контейнер содержит две реальные сетки одной синтетической панели с разными ID.
function fixtureGlb() {
  const positions = new Float32Array([0, 0, 0, .62, 0, 0, .62, .4, 0, 0, .4, 0,
    0, 0, .018, .62, 0, .018, .62, .4, .018, 0, .4, .018]);
  const indices = new Uint16Array([0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4,
    3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5]);
  const mesh = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(indices.buffer)]);
  const document = JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: parts.map((part, index) => ({ mesh: 0, translation: [index * .65, 0, 0],
      scale: [1, 1, part.sizeMm[2] / 18], extras: { partId: part.partId } })),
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
    groups: [
      { id: 'cabinet', name: 'Корпус', moduleId: 'm' },
      { id: 'left-block', name: 'Левый блок', moduleId: 'm', parentId: 'cabinet' },
      { id: 'right-block', name: 'Правый блок', moduleId: 'm', parentId: 'cabinet' },
    ],
    materials: [
      { id: board, name: 'Фанера', color: '#b59f76', kind: 'board', thickness: 18, unit: 'м²' },
      { id: 'back', name: 'Фанера', color: '#b59f76', kind: 'back', thickness: 3, unit: 'м²' },
    ],
    importWarnings: [{ code: 'UNSUPPORTED_B3D_MACHINING', partId: 'left', count: 1 }],
    motions: [{ id: 'left-drawer', label: 'Ящик', kind: 'drawer', base: 0,
      tracks: [{ type: 'slide', partIds: ['left'], offset: [0, 0, 120] }] }],
    panels: parts.map((part, index) => ({ id: part.partId, name: part.name, sourcePartNumber: part.number,
      role: index ? 'back_panel' : 'facade', moduleId: 'm',
      groupId: `${part.partId}-block`, materialId: index ? 'back' : board,
      plane: 'xy', min: [index * 650, 0, 0], max: [index * 650 + part.sizeMm[0], part.sizeMm[1], part.sizeMm[2]], holes: [], edges: [] })) };
  const project = { id: projectId, name: scene.name, kind: 'import', status: failedRevision ? 'failed' : 'ready', updatedAt,
    error: failedRevision ? failedRevisionError : null,
    revisions: [{ id: revisionId, number: 1, createdAt: updatedAt, sourceName: 'Контрольные панели.b3d', sourceFormat: 'b3d' }] };
  const responses = new Map([
    ['/api/web/session', { authenticated: true, role: 'master', demoAvailable: false,
      organization: { id: 'responsive-fixture', name: 'Проверочная мастерская' } }],
    ['/api/web/decors', { items: [], brands: [], total: 0 }],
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
  function showPublishedReview() {
    const review = { id: 'preview-review', number: 1, revisionId, publishedAt: updatedAt,
      allowAppearance: false, allowComments: true, allowOriginal: false, allowDrawings: false };
    const reviewPath = projectPath + '/review';
    responses.set(reviewPath, { review });
    responses.set(reviewPath + '/' + review.id + '/embed', { embed: null });
    responses.set(reviewPath + '/' + review.id + '/stages', { stages: [], version: 0 });
    responses.set('/api/web/cad/library/projects/' + projectId, { project: { ...project, priceByn: '125.00' } });
  }
  return { writes, drawingReads, unexpectedReads, showPublishedReview };
}

async function fitPage(page, width) {
  const measure = await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]);
  assert.deepEqual(measure, [width, width], `Нет горизонтального переполнения при ширине ${width} px.`);
}

async function checkPartMenu(page, partName) {
  const menu = page.getByRole('menu', { name: 'Действия с деталью ' + partName, exact: true });
  await menu.waitFor();
  assert.notEqual(await menu.getAttribute('data-menu-dropdown'), null, 'Контекстное меню детали открывается на Mantine.');
  assert.equal(await menu.getByRole('menuitem', { name: /^Настроить движение/u }).count(), 0);
  await menu.getByRole('menuitem', { name: 'Открыть', exact: true }).waitFor();
  const clipped = await menu.evaluate(element => [...element.querySelectorAll('[role="menuitem"]')].filter(item => {
    const box = item.getBoundingClientRect();
    return !item.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }).map(item => item.textContent));
  assert.deepEqual(clipped, [], 'Команды меню видны и доступны сразу после выбора детали.');
  return menu;
}

async function snapshotBesideFit(scope) {
  const views = scope.getByRole('group', { name: 'Ракурсы модели', exact: true });
  const fit = views.getByRole('button', { name: 'Вписать модель', exact: true });
  const snapshot = views.getByRole('button', { name: 'Сохранить снимок PNG', exact: true });
  await fit.waitFor();
  assert.equal(await snapshot.count(), 1, 'В ракурсах доступна одна команда «Сохранить снимок PNG».');
  const [fitBox, snapshotBox, snapshotNode] = await Promise.all([fit.boundingBox(), snapshot.boundingBox(), snapshot.elementHandle()]);
  assert.ok(await fit.evaluate((button, next) => {
    const buttons = Array.from(button.closest('[role="group"]').querySelectorAll('button'));
    return buttons[buttons.indexOf(button) + 1] === next;
  }, snapshotNode), 'В порядке кнопок снимок следует сразу после подгонки.');
  assert.ok(fitBox && snapshotBox && snapshotBox.x >= fitBox.x + fitBox.width - 1 &&
    Math.abs(fitBox.y + fitBox.height / 2 - snapshotBox.y - snapshotBox.height / 2) <= 2,
  'Снимок расположен на одной высоте с подгонкой.');
  return { fit, snapshot };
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

async function checkAutomaticDimensions(page, scope) {
  const control = scope.getByRole('switch', { name: 'Авторазмеры', exact: true });
  assert.equal(await control.count(), 1, 'Габаритные линии включаются переключателем в разделе «Вид».');
  assert.equal(await control.isChecked(), false, 'При открытии модели габаритные линии выключены.');
  const overlay = page.locator('.dimension-canvas');
  const cleanFrame = await overlay.evaluate(canvas => canvas.toDataURL());
  const canvas = await overlay.elementHandle();
  await control.press('Space');
  assert.equal(await control.isChecked(), true);
  await page.waitForFunction(([element, clean]) => element.toDataURL() !== clean, [canvas, cleanFrame]);
  await control.press('Space');
  assert.equal(await control.isChecked(), false);
  await page.waitForFunction(([element, clean]) => element.toDataURL() === clean, [canvas, cleanFrame]);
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
    const footer = card ? [...lines, card] : lines;
    const quickActionsClear = [...viewport.querySelectorAll('.viewer-quick-actions button')].every(button => {
      const box = button.getBoundingClientRect();
      return footer.every(rect => rect.right <= box.left || rect.left >= box.right || rect.bottom <= box.top || rect.top >= box.bottom);
    });
    return { start, lines: lines.length, inside, card: !!card, overlap, helpPassesPointer, quickActionsClear };
  });
  assert.ok(measured.lines > 0 && measured.start >= 70 && measured.inside,
    `Текст подсказки полностью помещается справа от области осей (${JSON.stringify(measured)}).`);
  if (withSelection) {
    assert.ok(measured.card && measured.overlap === 0,
      `Карточка выбранной детали не перекрывает текст подсказки (${JSON.stringify(measured)}).`);
  }
  assert.ok(measured.helpPassesPointer, 'Указатель над подсказкой достигает холста.');
  assert.ok(measured.quickActionsClear, 'Быстрые действия не перекрывают выбранную деталь и подсказку.');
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
    const tools = page.getByRole('button', { name: /^(Инструменты 3D|Меню инструментов 3D)$/u });
    for (const control of [alert, warning, tools]) {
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
    if (before.total > 0) {
      const alertBox = await alert.boundingBox();
      assert.ok(alertBox);
      await page.mouse.move(alertBox.x + alertBox.width / 2, alertBox.y + alertBox.height / 2);
      await page.mouse.wheel(0, 200);
      await page.waitForFunction(top => document.querySelector('.cad-workspace').scrollTop > top, before.top);
    }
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
    await (await revealViewButton(page, 'Открыть всё', 'Анимации')).tap();
    await (await revealViewButton(page, 'Закрыть всё', 'Анимации')).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'Инструменты 3D', exact: true }).waitFor({ state: 'hidden' });

    await page.setViewportSize({ width: 844, height: 390 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await workspace.evaluate(element => { element.scrollTop = 0; });
    assert.ok(await warning.isVisible(), 'После поворота предупреждения остаются в компактной панели.');
    await canvas.scrollIntoViewIfNeeded();
    const landscape = await expectVisibleCanvas(canvas, 120);
    await fitPage(page, 844);
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'failed-revision-844x390.png'), animations: 'disabled' });

    await page.addInitScript(() => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function(type, ...parameters) {
        return type.startsWith('webgl') ? null : getContext.call(this, type, ...parameters);
      };
    });
    await page.setViewportSize({ width: 320, height: 780 });
    await page.reload();
    await page.getByRole('heading', { name: '3D недоступно в браузере', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Комментарии', exact: true }).waitFor();
    await warning.tap();
    await dialog.getByText('Пропущенные обработки в 3D', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Действия модели', exact: true }).waitFor();

    assert.deepEqual(writes, [], 'Синтетическая проверка не отправляет изменяющих запросов.');
    assert.deepEqual(unexpectedReads, [], 'Запросы ошибочной редакции обслуживает синтетический набор.');
    assert.deepEqual(errors, [], 'Нет исключений браузера после ошибки редакции.');
    return { ...measured, scrolled, warningFocusRestored: true, motionWorks: true, landscape, actionsWithoutWebGl: true };
  } finally {
    await context.close();
  }
}

async function checkDesktopWorkspace(browser, base, screenshotDir) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block',
    reducedMotion: 'reduce', acceptDownloads: false });
  try {
    const { writes, drawingReads, unexpectedReads, showPublishedReview } = await installReadOnlyFixture(context, base);
    const page = await context.newPage();
    page.setDefaultTimeout(13_000);
    const errors = [];
    let modelReads = 0;
    page.on('pageerror', failure => errors.push(failure.message));
    page.on('request', request => {
      if (new URL(request.url()).pathname === revisionPath + '/glb') modelReads++;
    });
    await page.goto(`${base}/?cad=${projectId}&revision=${revisionId}`);
    const model = await readyModel(page);
    const canvas = model.locator('canvas');
    const originalCanvas = await canvas.elementHandle();
    const measured = await expectVisibleCanvas(canvas, 650);
    await fitPage(page, 1440);
    await checkAutomaticDimensions(page, page.getByRole('region', { name: 'Отображение', exact: true }));
    const tree = page.getByRole('button', { name: 'Структура модели', exact: true });
    const partTree = page.getByRole('group', { name: 'Детали редакции', exact: true });
    assert.equal(await tree.getAttribute('aria-expanded'), 'true', 'На широком экране дерево открыто при входе в модель.');
    assert.ok(await partTree.getByRole('tree', { name: 'Дерево деталей', exact: true }).isVisible());
    const leftBranch = partTree.getByRole('treeitem').and(page.locator('[data-value="group:left-block"]'));
    const collapseBlock = leftBranch.getByRole('button', { name: 'Свернуть Левый блок', exact: true });
    const expandBlock = leftBranch.getByRole('button', { name: 'Раскрыть Левый блок', exact: true });
    const leftPart = leftBranch.getByRole('button', { name: parts[0].name, exact: true });
    const leftLeaf = partTree.getByRole('treeitem').and(page.locator('[data-value="part:left"]'));
    assert.equal(await collapseBlock.count(), 1, 'У группы есть отдельный элемент раскрытия.');
    assert.equal(await collapseBlock.getAttribute('aria-expanded'), 'true');
    await leftBranch.getByText('Левый блок', { exact: true }).click();
    assert.equal(await collapseBlock.getAttribute('aria-expanded'), 'true', 'Название группы не служит кнопкой раскрытия.');
    assert.equal(await leftPart.getAttribute('aria-pressed'), 'false');
    await collapseBlock.press('Space');
    assert.equal(await expandBlock.getAttribute('aria-expanded'), 'false');
    await leftPart.waitFor({ state: 'hidden' });
    const treeSearch = partTree.getByLabel('Поиск деталей', { exact: true });
    await treeSearch.fill('№17');
    await leftPart.waitFor();
    assert.equal(await collapseBlock.isDisabled(), true, 'Поиск раскрывает пути к результатам.');
    assert.equal(await partTree.getByRole('button', { name: parts[1].name, exact: true }).count(), 0);
    await treeSearch.clear();
    await leftPart.waitFor({ state: 'hidden' });
    await expandBlock.press('Enter');
    await leftPart.waitFor();
    const visibleBranch = leftBranch.getByRole('checkbox', { name: 'Показывать группу Левый блок', exact: true });
    await visibleBranch.uncheck();
    await model.and(page.locator('[data-filter-visible-parts="1"]')).waitFor();
    assert.equal(await collapseBlock.getAttribute('aria-expanded'), 'true');
    assert.equal(await leftPart.isDisabled(), true);
    await visibleBranch.check();
    await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();
    await leftBranch.press('ArrowRight');
    await leftLeaf.and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Enter');
    const keyboardMenu = await checkPartMenu(page, parts[0].name);
    await page.keyboard.press('Escape');
    await keyboardMenu.waitFor({ state: 'hidden' });
    await leftPart.and(page.locator(':focus')).waitFor();
    await leftPart.press('Enter');
    await keyboardMenu.getByRole('menuitem', { name: 'Материал…', exact: true }).click();
    const decor = page.getByRole('dialog', { name: 'Декор детали', exact: true });
    const decorClose = decor.getByRole('button', { name: 'Закрыть панель', exact: true });
    const decorSearch = decor.getByLabel('Поиск по коду или названию', { exact: true });
    assert.ok(await decorSearch.evaluate(element => element.classList.contains('mantine-TextInput-input')),
      'Поиск в каталоге использует TextInput Mantine.');
    await decor.getByText('Декоры не найдены.', { exact: true }).waitFor();
    await decorClose.and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Escape');
    await decor.waitFor({ state: 'hidden' });
    await leftPart.and(page.locator(':focus')).waitFor();
    await model.focus();
    await page.setViewportSize({ width: 1023, height: 900 });
    await tree.and(page.locator('[aria-expanded="false"]')).waitFor();
    await partTree.waitFor({ state: 'hidden' });
    assert.ok(await model.and(page.locator(':focus')).count(), 'Сужение не забирает фокус с холста.');
    await page.setViewportSize({ width: 1024, height: 900 });
    await tree.and(page.locator('[aria-expanded="true"]')).waitFor();
    await partTree.waitFor();
    await partTree.getByLabel('Поиск деталей', { exact: true }).focus();
    await page.setViewportSize({ width: 1023, height: 900 });
    await partTree.waitFor({ state: 'hidden' });
    await tree.and(page.locator(':focus')).waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
    const orbitBox = await canvas.boundingBox();
    const orbitX = orbitBox.x + orbitBox.width * .58, orbitY = orbitBox.y + orbitBox.height * .44;
    await page.mouse.move(orbitX, orbitY);
    await page.mouse.down();
    await page.mouse.move(orbitX + 80, orbitY + 28, { steps: 4 });
    await page.mouse.up();
    assert.ok(await partTree.isVisible(), 'Вращение не закрывает дерево.');
    const newViews = [['Перспектива', 'perspective'], ['Сзади', 'back'], ['Снизу', 'bottom']];
    for (const [label, view] of newViews) {
      const preset = page.getByRole('button', { name: label, exact: true });
      assert.ok(await preset.isVisible(), `Доступен ракурс «${label}».`);
      await preset.click();
      await model.and(page.locator(`[data-camera-view="${view}"]`)).waitFor();
    }
    const snapshotControls = await snapshotBesideFit(page);
    await snapshotControls.fit.focus();
    await page.keyboard.press('Tab');
    await snapshotControls.snapshot.and(page.locator(':focus')).waitFor();
    await snapshotControls.fit.click();
    await model.and(page.locator('[data-camera-view="bottom"]')).waitFor();
    await page.getByRole('button', { name: 'Изометрия', exact: true }).click();
    const quickActions = page.getByRole('group', { name: 'Быстрые действия 3D', exact: true });
    const quickHide = quickActions.getByRole('button', { name: 'Скрыть', exact: true });
    const fullscreen = page.getByRole('button', { name: 'На весь экран', exact: true });
    assert.ok(await fullscreen.isVisible(), 'Модель можно развернуть на весь экран.');
    const fullscreenButton = await fullscreen.elementHandle();
    await fullscreen.press('Enter');
    const exitFullscreen = page.getByRole('button', { name: 'Выйти из полноэкранного режима', exact: true });
    await exitFullscreen.waitFor();
    assert.ok(await exitFullscreen.evaluate((current, original) => current === original, fullscreenButton));
    await exitFullscreen.and(page.locator(':focus')).waitFor();
    await page.waitForFunction(element => element.getBoundingClientRect().width >= innerWidth - 35, originalCanvas);
    await expectVisibleCanvas(canvas, 775);
    const fullscreenHide = page.locator('.viewport').getByRole('group', { name: 'Скрыть', exact: true });
    await quickHide.press('Enter');
    await fullscreenHide.getByRole('button', { name: 'Несколько деталей', exact: true }).press('Escape');
    await fullscreenHide.waitFor({ state: 'hidden' });
    await quickHide.and(page.locator(':focus')).waitFor();
    const fullscreenToolsTrigger = quickActions.getByRole('button', { name: 'Инструменты 3D', exact: true });
    await fullscreenToolsTrigger.press('Enter');
    const fullscreenTools = page.locator('.viewport').getByRole('group', { name: 'Инструменты 3D', exact: true });
    await checkToolTabs(fullscreenTools, modelToolLabels.slice(0, 3));
    await fullscreenTools.getByRole('tab', { name: 'Вид', exact: true }).and(page.locator(':focus[aria-selected="true"]')).waitFor();
    const scanBox = await page.getByRole('button', { name: 'Считать бирку', exact: true }).boundingBox();
    const fullscreenToolsBox = await fullscreenTools.boundingBox();
    assert.ok(scanBox && fullscreenToolsBox && fullscreenToolsBox.y >= scanBox.y + scanBox.height,
      'Полноэкранные инструменты оставляют кнопку считывания бирки открытой.');
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'fullscreen-tools-1440x900.png'), animations: 'disabled' });
    await page.keyboard.press('ArrowLeft');
    await fullscreenTools.getByRole('tab', { name: 'Линейка', exact: true }).and(page.locator(':focus[aria-selected="true"]')).waitFor();
    await fullscreenTools.getByRole('tabpanel', { name: 'Линейка', exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await fullscreenTools.waitFor({ state: 'hidden' });
    await fullscreenToolsTrigger.and(page.locator(':focus')).waitFor();
    await exitFullscreen.waitFor();
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'fullscreen-1440x900.png'), animations: 'disabled' });
    await exitFullscreen.press('Enter');
    await fullscreen.and(page.locator(':focus')).waitFor();
    assert.ok(await canvas.evaluate((current, original) => current === original, originalCanvas));
    await page.getByRole('button', { name: 'Спереди', exact: true }).click();
    await model.focus();
    const xray = quickActions.getByRole('button', { name: 'Рентген', exact: true });
    await page.keyboard.press('x');
    assert.equal(await xray.getAttribute('aria-pressed'), 'true');
    await page.keyboard.press('x');
    assert.equal(await xray.getAttribute('aria-pressed'), 'false');
    await page.keyboard.press('h');
    const hide = page.getByRole('button', { name: 'Скрыть', exact: true }).filter({ hasText: /^Скрыть$/u });
    assert.ok(await hide.isDisabled());
    const frontal = await canvas.boundingBox();
    await page.mouse.click(frontal.x + frontal.width * .32, frontal.y + frontal.height * .5);
    await hide.waitFor();
    assert.ok(await hide.isEnabled());
    await page.keyboard.press('h');
    await model.and(page.locator('[data-filter-visible-parts="1"]')).waitFor();
    await page.keyboard.press('Shift+h');
    await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();

    const tools = page.getByRole('complementary', { name: 'Инструменты модели', exact: true });
    const animationTab = tools.getByRole('tab', { name: 'Анимации', exact: true });
    const viewTab = tools.getByRole('tab', { name: 'Вид', exact: true });
    const hideSettings = tools.getByRole('tabpanel', { name: 'Вид', exact: true }).getByRole('region', { name: 'Скрыть', exact: true });
    const chooseParts = hideSettings.getByRole('button', { name: 'Несколько деталей', exact: true });
    await animationTab.press('Enter');
    await animationTab.and(page.locator('[aria-selected="true"]')).waitFor();
    await quickHide.press('Enter');
    assert.equal(await viewTab.getAttribute('aria-selected'), 'true', 'Быстрая команда «Скрыть» открывает правую вкладку «Вид».');
    await chooseParts.and(page.locator(':focus')).waitFor();
    assert.equal(await fullscreenHide.count(), 0, 'Обычный широкий просмотр не перекрывает холст настройками скрытия.');
    assert.deepEqual(await canvas.boundingBox(), frontal);
    await page.keyboard.press('Escape');
    await hideSettings.waitFor({ state: 'hidden' });
    await quickHide.and(page.locator(':focus[aria-expanded="false"]')).waitFor();

    await quickHide.press('Enter');
    await chooseParts.waitFor();
    await animationTab.press('Enter');
    await hideSettings.waitFor({ state: 'hidden' });
    await animationTab.and(page.locator(':focus[aria-selected="true"]')).waitFor();
    assert.equal(await quickHide.getAttribute('aria-expanded'), 'false');
    await quickHide.press('Enter');
    await chooseParts.press('Enter');
    await model.and(page.locator(':focus')).waitFor();
    const markParts = page.getByRole('group', { name: 'Выбор деталей для скрытия', exact: true });
    const confirmHide = markParts.getByRole('button', { name: 'Скрыть', exact: true });
    assert.equal(await confirmHide.isDisabled(), true);
    await page.mouse.click(frontal.x + frontal.width * .32, frontal.y + frontal.height * .5);
    await markParts.getByText('Выбрано: 1', { exact: true }).waitFor();
    assert.ok(await hideSettings.isVisible(), 'Выбор детали на холсте сохраняет правую панель.');
    await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();
    await confirmHide.press('Enter');
    await model.and(page.locator('[data-filter-visible-parts="1"]')).waitFor();
    await hideSettings.getByRole('button', { name: 'Показать скрытое', exact: true }).press('Enter');
    await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();
    await chooseParts.and(page.locator(':focus')).waitFor();
    await hideSettings.getByRole('button', { name: 'Закрыть настройки скрытия', exact: true }).press('Enter');
    await hideSettings.waitFor({ state: 'hidden' });
    await quickHide.and(page.locator(':focus[aria-expanded="false"]')).waitFor();
    assert.ok(await canvas.evaluate((current, original) => current === original, originalCanvas));
    assert.equal(modelReads, 1, 'Настройки скрытия сохраняют одну загрузку GLB.');

    const search = partTree.getByLabel('Поиск деталей', { exact: true });
    await search.press('x');
    assert.equal(await xray.getAttribute('aria-pressed'), 'false', 'Ввод в поиске не переключает рентген.');
    await search.fill(parts[0].name);
    await partTree.getByRole('button', { name: parts[0].name, exact: true }).click();
    await model.and(page.locator('[data-selected-part="left"]')).waitFor();
    const partMenu = await checkPartMenu(page, parts[0].name);
    await page.keyboard.press('Escape');
    await partMenu.waitFor({ state: 'hidden' });
    assert.ok(await partTree.isVisible(), 'Выбор детали и Escape из её меню сохраняют дерево.');
    const overlayBox = await partTree.boundingBox();
    const anglesBox = await page.getByRole('group', { name: 'Ракурсы модели', exact: true }).boundingBox();
    assert.ok(overlayBox && anglesBox && overlayBox.y + overlayBox.height <= anglesBox.y - 2,
      'Дерево деталей оставляет ракурсы доступными при выделении.');
    const visiblePart = partTree.getByRole('checkbox', { name: 'Показывать деталь ' + parts[0].name, exact: true });
    await visiblePart.uncheck();
    await model.and(page.locator('[data-filter-visible-parts="1"]')).waitFor();
    await visiblePart.check();
    await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();
    await search.clear();
    await page.getByRole('button', { name: 'Изометрия', exact: true }).click();
    await checkToolTabs(tools);
    const treeBox = await tree.boundingBox();
    const initialCanvasBox = await canvas.boundingBox();
    assert.ok(treeBox && initialCanvasBox && treeBox.x >= initialCanvasBox.x && treeBox.x < initialCanvasBox.x + 45 &&
      treeBox.y >= initialCanvasBox.y && treeBox.y < initialCanvasBox.y + 55, 'Структура модели открывается у левого края холста.');
    const display = tools.getByRole('region', { name: 'Отображение', exact: true });
    const xrayToggle = display.getByRole('switch', { name: 'Рентген', exact: true });
    assert.equal(await xrayToggle.isChecked(), false);
    await xrayToggle.press('Space');
    assert.equal(await xray.getAttribute('aria-pressed'), 'true');
    await xrayToggle.press('Space');
    assert.equal(await xray.getAttribute('aria-pressed'), 'false');
    const outlines = display.getByRole('switch', { name: 'Контуры деталей', exact: true });
    const grid = tools.getByRole('switch', { name: 'Сетка основания', exact: true });
    const outlineLabel = tools.getByText('Контуры деталей', { exact: true });
    assert.ok(await outlineLabel.isVisible(), 'Контуры можно переключить в боковой панели.');
    assert.ok(await tools.getByRole('switch', { name: 'Текстуры', exact: true }).isChecked());
    assert.equal(await tools.getByRole('switch', { name: 'Тени', exact: true }).isChecked(), false);
    const numbers = page.getByRole('group', { name: 'Быстрые действия 3D', exact: true })
      .getByRole('button', { name: 'Номера деталей', exact: true });
    assert.equal(await numbers.getAttribute('aria-pressed'), 'false');
    await outlines.click();
    assert.equal(await outlines.isChecked(), false);
    assert.ok(await grid.isChecked(), 'Выключение контуров сохраняет сетку.');
    await grid.click();
    assert.equal(await grid.isChecked(), false);
    await grid.click();
    assert.equal(await grid.isChecked(), true);
    assert.equal(await outlines.isChecked(), false, 'Переключение сетки сохраняет настройки контуров.');
    assert.ok(await partTree.isVisible(), 'Команды боковой панели сохраняют дерево.');
    const sceneBox = await canvas.boundingBox();
    const toolsBox = await tools.boundingBox();
    assert.ok(sceneBox && toolsBox && toolsBox.x >= sceneBox.x + sceneBox.width && toolsBox.y <= sceneBox.y + 55,
      'Инструменты находятся рядом с холстом на первом экране.');
    const workspaceScroll = await page.locator('.cad-workspace').evaluate(({ scrollHeight, clientHeight, scrollTop }) =>
      ({ scrollTop, remaining: scrollHeight - clientHeight }));
    assert.deepEqual(workspaceScroll, { scrollTop: 0, remaining: 0 }, 'Настольная модель остаётся на месте при прокрутке инструментов.');
    const toolsScrollBox = await tools.locator('.mantine-ScrollArea-viewport').boundingBox();
    assert.ok(toolsScrollBox && toolsScrollBox.y + toolsScrollBox.height <= sceneBox.y + sceneBox.height + 1,
      'Область прокрутки инструментов заканчивается у нижнего края холста.');
    assert.ok(sceneBox.y + sceneBox.height >= (page.viewportSize()?.height ?? 900) - 2,
      'Холст доходит до края рабочего окна.');
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'workspace-1440x900.png'), animations: 'disabled' });
    await selectViewerTab(tools, 'Проверка модели');
    await tools.getByText('Пропущенные обработки в 3D', { exact: true }).waitFor();
    await selectViewerTab(tools, 'Проект');
    const revisionChoice = tools.getByLabel('Редакция', { exact: true });
    assert.equal(await revisionChoice.inputValue(), revisionId);
    assert.ok(await revisionChoice.evaluate(element => element.classList.contains('mantine-NativeSelect-input')),
      'Выбор редакции использует NativeSelect Mantine.');
    const downloadSource = tools.getByRole('link', { name: 'Скачать исходник', exact: true });
    assert.equal(await downloadSource.getAttribute('download'), 'Контрольные панели.b3d');
    assert.ok(await downloadSource.evaluate(element => element.classList.contains('mantine-Button-root')));
    await tools.getByRole('button', { name: 'Назначения сборщиков', exact: true }).waitFor();
    const commentsTrigger = tools.getByRole('button', { name: 'Комментарии', exact: true });
    assert.ok(await commentsTrigger.evaluate(element => element.classList.contains('mantine-Button-root')),
      'Кнопка комментариев использует Mantine.');
    const publication = tools.getByRole('region', { name: 'Обзор по ссылке', exact: true });
    const permission = publication.getByRole('checkbox', { name: 'Разрешить комментарии', exact: true });
    const publishReview = publication.getByRole('button', { name: 'Опубликовать обзор', exact: true });
    assert.ok(await publishReview.evaluate(element => element.classList.contains('mantine-Button-root')));
    assert.ok(await permission.evaluate(element => element.classList.contains('mantine-Checkbox-input')));
    assert.equal(await publication.getByRole('button', { name: 'Этапы проекта', exact: true }).count(), 0);
    await permission.setChecked(true);
    await commentsTrigger.click();
    const comments = tools.getByRole('dialog', { name: 'Комментарии', exact: true });
    await comments.getByText('Комментариев пока нет.', { exact: true }).waitFor();
    assert.ok(await comments.evaluate(element => element.classList.contains('mantine-Paper-root')));
    await comments.getByRole('button', { name: 'Закрыть комментарии', exact: true }).focus();
    await page.keyboard.press('Escape');
    await comments.waitFor({ state: 'hidden' });
    await selectViewerTab(tools, 'Чертежи');
    const drawingButton = tools.getByRole('button', { name: 'Чертежи деталей', exact: true });
    await drawingButton.click();
    const dialog = page.getByRole('dialog', { name: 'Чертежи деталей', exact: true });
    await dialog.getByLabel('Деталь', { exact: true }).selectOption('right');
    await dialog.getByRole('img', { name: 'Чертёж детали', exact: true }).evaluate(element => element.decode());
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await drawingButton.and(page.locator(':focus')).waitFor();
    await search.press('Escape');
    await partTree.waitFor({ state: 'hidden' });
    await tree.and(page.locator(':focus')).waitFor();
    await tree.press('Enter');
    await partTree.waitFor();
    await tree.click();
    await partTree.waitFor({ state: 'hidden' });
    await quickHide.press('Enter');
    const backThickness = hideSettings.getByLabel('Задние стенки: толщина до', { exact: true });
    await backThickness.fill('2.9');
    await backThickness.and(page.locator(':focus')).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await tools.waitFor({ state: 'hidden' });
    const mobileHide = page.getByRole('dialog', { name: 'Скрыть', exact: true });
    const mobileBackThickness = mobileHide.getByLabel('Задние стенки: толщина до', { exact: true });
    await quickHide.and(page.locator(':focus[aria-expanded="false"]')).waitFor();
    assert.equal(await mobileHide.count(), 0, 'Сужение окна не открывает нижнюю панель само.');
    await quickHide.press('Enter');
    await mobileHide.waitFor();
    assert.equal(await mobileBackThickness.inputValue(), '2.9');
    await mobileHide.getByRole('button', { name: 'Закрыть', exact: true }).press('Escape');
    await mobileHide.waitFor({ state: 'hidden' });
    await quickHide.and(page.locator(':focus')).waitFor();
    const mobileTree = page.getByRole('button', { name: 'Детали редакции', exact: true });
    assert.equal(await mobileTree.getAttribute('aria-expanded'), 'false', 'Мобильный Drawer закрыт по умолчанию.');
    await page.getByRole('button', { name: 'Меню инструментов 3D', exact: true }).click();
    const viewTools = page.getByRole('dialog', { name: 'Инструменты 3D', exact: true });
    await selectViewerTab(viewTools, 'Вид');
    const narrowOutlines = viewTools.getByRole('switch', { name: 'Контуры деталей', exact: true });
    assert.equal(await narrowOutlines.isChecked(), false, 'Мобильный раздел «Вид» сохраняет настройку контуров.');
    await narrowOutlines.press('Space');
    await page.keyboard.press('Escape');
    await viewTools.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Действия модели', exact: true }).click();
    const mobileActions = page.getByRole('dialog', { name: 'Действия модели', exact: true });
    assert.ok(await mobileActions.getByRole('checkbox', { name: 'Разрешить комментарии', exact: true }).isChecked());
    await page.keyboard.press('Escape');
    await mobileActions.waitFor({ state: 'hidden' });
    await quickHide.press('Enter');
    await mobileBackThickness.click();
    await mobileBackThickness.and(page.locator(':focus')).waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
    await tools.waitFor();
    await mobileHide.waitFor({ state: 'hidden' });
    await hideSettings.waitFor({ state: 'hidden' });
    assert.equal(await quickHide.getAttribute('aria-expanded'), 'false', 'Расширение окна оставляет настройки скрытия закрытыми.');
    await quickHide.and(page.locator(':focus')).waitFor();
    await quickHide.press('Enter');
    assert.equal(await backThickness.inputValue(), '2.9');
    await hideSettings.getByRole('button', { name: 'Закрыть настройки скрытия', exact: true }).press('Enter');
    await hideSettings.waitFor({ state: 'hidden' });
    await tree.and(page.locator('[aria-expanded="false"]')).waitFor();
    assert.equal(await partTree.isVisible(), false, 'Учитывается ручное закрытие после сужения окна.');
    await selectViewerTab(tools, 'Вид');
    assert.ok(await outlines.isChecked(), 'Боковая панель отражает мобильную настройку.');
    await selectViewerTab(tools, 'Проект');
    assert.ok(await permission.isChecked(), 'Настройки публикации сохраняются при смене ширины.');
    assert.ok(await canvas.evaluate((current, original) => current === original, originalCanvas),
      'Переход между боковой панелью и выдвижным меню сохраняет исходный холст.');
    await page.setViewportSize({ width: 768, height: 768 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const tabletNavigation = page.getByRole('button', { name: 'Меню PERO CAD', exact: true });
    assert.ok(await tabletNavigation.isVisible(), 'Для ширины 768 px основная навигация помещается в одну кнопку.');
    await tools.waitFor();
    await selectViewerTab(tools, 'Вид');
    const displayLabels = display.locator('.mantine-Switch-label');
    assert.ok(await displayLabels.count() > 0, 'На 768 px в разделе отображения есть подписи переключателей.');
    const clippedDisplayLabels = () => displayLabels.evaluateAll(labels => labels.flatMap(label => {
      const bounds = label.closest('.mantine-Switch-body').getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(label);
      const lines = Array.from(text.getClientRects());
      const { overflowX, overflowY } = getComputedStyle(label);
      const clipped = (overflowX !== 'visible' && label.scrollWidth > label.clientWidth + 1) ||
        (overflowY !== 'visible' && label.scrollHeight > label.clientHeight + 1) ||
        lines.some(line => line.left < bounds.left - 1 || line.right > bounds.right + 1 || line.top < bounds.top - 1 || line.bottom > bounds.bottom + 1);
      return clipped ? [{ label: label.textContent, switchBody: bounds.toJSON(), lines: lines.map(line => line.toJSON()) }] : [];
    }));
    assert.deepEqual(await clippedDisplayLabels(), [], 'На 768 px подписи переключателей видны целиком.');
    const largerFont = await page.addStyleTag({ content: '.viewer-presentation .mantine-Switch-label { font-size: 1.125rem; }' });
    assert.deepEqual(await clippedDisplayLabels(), [], 'Подписи помещаются и при увеличенном шрифте.');
    await largerFont.evaluate(style => style.remove());
    await snapshotBesideFit(page);
    await fitPage(page, 768);
    const modelReadsDuringResize = modelReads;
    assert.equal(modelReadsDuringResize, 1, 'После смены ширины не нужно повторно скачивать модель.');
    showPublishedReview();
    let failedModelRead = false;
    await page.route('**' + revisionPath + '/glb', route => {
      if (failedModelRead) return route.fallback();
      failedModelRead = true;
      return route.fulfill({ status: 503 });
    });
    await page.reload();
    const retry = page.getByRole('button', { name: 'Повторить загрузку', exact: true });
    const treeAfterReload = await tree.boundingBox();
    const retryBox = await retry.boundingBox();
    assert.ok(treeAfterReload && retryBox && retryBox.y >= treeAfterReload.y + treeAfterReload.height,
      'Повторная загрузка полной 3D-модели доступна под структурой модели.');
    await retry.click();
    await readyModel(page);
    await selectViewerTab(tools, 'Проект');
    const documentSettings = publication.getByRole('button', { name: 'Доступ к документам', exact: true });
    const embedSettings = publication.getByRole('button', { name: 'Встраивание на сайт', exact: true });
    const stagesSettings = publication.getByRole('button', { name: 'Этапы проекта', exact: true });
    for (const section of [documentSettings, embedSettings, stagesSettings]) {
      assert.equal(await section.getAttribute('aria-expanded'), 'false');
      assert.ok(await section.evaluate(element => element.classList.contains('mantine-Accordion-control')));
    }
    await documentSettings.click();
    const canDrawings = publication.getByRole('checkbox', { name: 'Разрешить скачивать чертежи', exact: true });
    await canDrawings.check();
    await embedSettings.click();
    await publication.getByRole('button', { name: 'Создать код встраивания', exact: true }).waitFor();
    assert.equal(await documentSettings.getAttribute('aria-expanded'), 'true', 'Разделы настроек открываются независимо.');
    assert.ok(await canDrawings.isChecked());
    await stagesSettings.click();
    const stage = publication.getByLabel('Название этапа', { exact: true });
    const stageComment = publication.getByLabel('Комментарий к этапу', { exact: true });
    await stage.fill('Согласование материалов');
    await stageComment.fill('Выбрали фанеру.');
    const stagePhoto = { name: 'этап.png', mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rboAAAAASUVORK5CYII=', 'base64') };
    await publication.locator('input[type="file"]').setInputFiles(stagePhoto);
    await stagesSettings.click();
    assert.equal(await stagesSettings.getAttribute('aria-expanded'), 'false');
    await stagesSettings.click();
    await publication.getByText(stagePhoto.name, { exact: true }).waitFor();
    await page.setViewportSize({ width: 320, height: 780 });
    await tools.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Действия модели', exact: true }).click();
    await fitPage(page, 320);
    const mobileRevision = mobileActions.getByLabel('Редакция', { exact: true });
    assert.equal(await mobileRevision.inputValue(), revisionId);
    assert.ok(await mobileRevision.evaluate(element => element.offsetHeight >= 44));
    const stageSummary = mobileActions.getByRole('button', { name: 'Этапы проекта', exact: true });
    assert.equal(await stageSummary.getAttribute('aria-expanded'), 'true', 'При смене ширины открытый этап остаётся развёрнут.');
    assert.ok(await mobileActions.getByRole('checkbox', { name: 'Разрешить скачивать чертежи', exact: true }).isChecked(),
      'Мобильные настройки сохраняют черновик прав скачивания.');
    assert.equal(await mobileActions.getByLabel('Название этапа', { exact: true }).inputValue(), 'Согласование материалов');
    assert.equal(await mobileActions.getByLabel('Комментарий к этапу', { exact: true }).inputValue(), 'Выбрали фанеру.');
    const selectedPhoto = mobileActions.getByText(stagePhoto.name, { exact: true });
    await selectedPhoto.waitFor();
    if (screenshotDir) {
      await mobileActions.getByRole('button', { name: 'Доступ к документам', exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(screenshotDir, 'publication-settings-320.png'), animations: 'disabled' });
      await selectedPhoto.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(screenshotDir, 'publication-stage-draft-320.png'), animations: 'disabled' });
    }
    await page.keyboard.press('Escape');
    await mobileActions.waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await tools.waitFor();
    await selectViewerTab(tools, 'Проект');
    assert.equal(await stage.inputValue(), 'Согласование материалов');
    assert.equal(await stageComment.inputValue(), 'Выбрали фанеру.');
    assert.ok(drawingReads.some(([part]) => part === 'right'));
    assert.deepEqual(writes, []);
    assert.deepEqual(unexpectedReads, []);
    assert.deepEqual(errors, []);
    return { ...measured, modelReadsDuringResize, drawingFocusRestored: true, publicationDraftPreserved: true,
      stageDraftPreserved: true, recoveredGlb: true, fullscreen: true, shortcuts: true, persistentTree: true };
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
  const desktop = await checkDesktopWorkspace(browser, base, screenshotDir);
  const context = await browser.newContext({ viewport: { width: 320, height: 780 }, isMobile: true, hasTouch: true,
    serviceWorkers: 'block', reducedMotion: 'reduce' });
  const { writes, drawingReads, unexpectedReads } = await installReadOnlyFixture(context, base);
  const page = await context.newPage();
  page.setDefaultTimeout(13_000);
  const errors = [];
  let modelReads = 0;
  page.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === revisionPath + '/glb') modelReads++;
  });
  page.on('pageerror', failure => errors.push(failure.message));
  const capture = name => screenshotDir && page.screenshot({ path: join(screenshotDir, `${name}.png`), animations: 'disabled' });

  await page.goto(`${base}/?cad=${projectId}&revision=${revisionId}`);
  const model = await readyModel(page);
  const canvas = model.locator('canvas');
  const originalCanvas = await canvas.elementHandle();
  assert.equal(await model.getAttribute('data-camera-view'), 'perspective', 'Просмотр открывается сразу в перспективе.');
  const portraitCanvas = await expectVisibleCanvas(canvas, 585);
  await fitPage(page, 320);
  const toolsTrigger = page.getByRole('button', { name: /^(Инструменты 3D|Меню инструментов 3D)$/u });
  assert.equal(await toolsTrigger.count(), 1, 'У модели одна кнопка инструментов.');
  assert.equal((await toolsTrigger.textContent()).trim(), 'Инструменты 3D',
    'Под холстом подписана кнопка инструментов модели.');
  const help = await expectViewportHelpClear(canvas);
  const header = page.locator('.pero-shell-header');
  const mainMenu = header.getByRole('button', { name: 'Меню PERO CAD', exact: true });
  assert.deepEqual(await header.getByRole('button').allTextContents(), ['Меню'], 'В шапке одна кнопка общего меню.');
  await mainMenu.tap();
  const menu = page.getByRole('menu').and(page.locator('.pero-shell-menu'));
  await menu.getByRole('menuitem', { name: 'Просмотр', exact: true }).waitFor();
  await menu.getByRole('menuitem', { name: 'Сборщики', exact: true }).waitFor();
  assert.equal(await menu.getByRole('menuitem', { name: 'Конструктор · В разработке', exact: true }).isDisabled(), true);
  assert.equal(await menu.getByRole('menuitem', { name: 'Справка и установка', exact: true }).getAttribute('href'), '/?help=1');
  assert.ok(await menu.getByRole('menuitem', { name: 'Выйти', exact: true }).isEnabled());
  assert.equal(await menu.getByRole('menuitemradio', { name: 'Светлая', exact: true }).getAttribute('aria-checked'), 'true');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await mainMenu.and(page.locator(':focus')).waitFor();

  await page.getByRole('button', { name: 'Приблизить', exact: true }).tap();
  await page.getByRole('button', { name: 'Отдалить', exact: true }).tap();
  const quickActions = page.getByRole('group', { name: 'Быстрые действия 3D', exact: true });
  assert.equal(await quickActions.getAttribute('data-orientation'), 'vertical', 'Быстрые действия собраны в группу Mantine.');
  const actionSizes = await quickActions.getByRole('button').evaluateAll(buttons => buttons.map(button => {
    const { width, height } = button.getBoundingClientRect();
    return Math.min(width, height);
  }));
  assert.ok(actionSizes.length >= 6 && actionSizes.every(size => size >= 44), 'У рейки сохраняются зоны касания 44 px.');
  const numbers = quickActions.getByRole('button', { name: 'Номера деталей', exact: true });
  assert.equal(await numbers.count(), 1, 'Номера деталей доступны у холста.');
  assert.equal(await numbers.getAttribute('aria-pressed'), 'false');
  await numbers.tap();
  assert.equal(await numbers.getAttribute('aria-pressed'), 'true');
  await numbers.tap();
  assert.equal(await numbers.getAttribute('aria-pressed'), 'false');
  const topActions = page.locator('.viewer-compact-top-actions');
  const fullscreen = topActions.getByRole('button', { name: 'На весь экран', exact: true });
  const exitFullscreen = topActions.getByRole('button', { name: 'Выйти из полноэкранного режима', exact: true });
  await fullscreen.tap();
  await page.locator('.model-body-fullscreen').waitFor();
  await exitFullscreen.tap();
  await page.locator('.model-body-fullscreen').waitFor({ state: 'hidden' });
  assert.ok(await canvas.evaluate((current, original) => current === original, originalCanvas),
    'Полноэкранный режим сохраняет тот же холст.');
  const quickXray = quickActions.getByRole('button', { name: 'Рентген', exact: true });
  await quickXray.tap();
  assert.equal(await quickXray.getAttribute('aria-pressed'), 'true');
  await quickXray.tap();
  assert.equal(await quickXray.getAttribute('aria-pressed'), 'false');
  await toolsTrigger.tap();
  const toolPanel = page.getByRole('dialog', { name: 'Инструменты 3D', exact: true });
  const toolTabsLightContrast = await checkToolTabs(toolPanel);
  await capture('tools-tabs-320');
  await selectViewerTab(toolPanel, 'Проект');
  await toolPanel.getByRole('button', { name: 'Назначения сборщиков', exact: true }).waitFor();
  await selectViewerTab(toolPanel, 'Вид');
  assert.equal(await toolPanel.getByRole('button', { name: /^(Каркас|Белые панели|Закрашенные панели)$/u }).count(), 0);
  const display = toolPanel.getByRole('region', { name: 'Отображение', exact: true });
  await checkAutomaticDimensions(page, display);
  const xray = display.getByRole('switch', { name: 'Рентген', exact: true });
  const textures = display.getByRole('switch', { name: 'Текстуры', exact: true });
  assert.equal(await xray.count(), 1);
  assert.equal(await xray.isChecked(), false);
  assert.equal(await textures.isChecked(), true);
  await textures.tap();
  assert.equal(await textures.isChecked(), false);
  await page.keyboard.press('Escape');
  await toolPanel.waitFor({ state: 'hidden' });
  await quickXray.tap();
  assert.equal(await quickXray.getAttribute('aria-pressed'), 'true');
  await toolsTrigger.tap();
  await selectViewerTab(toolPanel, 'Вид');
  assert.equal(await xray.isChecked(), true);
  assert.equal(await textures.isChecked(), false, 'Рентген не меняет состояние текстур.');
  await xray.tap();
  assert.equal(await xray.isChecked(), false);
  await textures.tap();
  assert.equal(await textures.isChecked(), true);
  await page.keyboard.press('Escape');
  await toolPanel.waitFor({ state: 'hidden' });
  assert.equal(await quickXray.getAttribute('aria-pressed'), 'false');
  await (await revealViewButton(page, 'Сверху')).tap();
  await page.getByRole('dialog', { name: 'Инструменты 3D', exact: true }).waitFor({ state: 'hidden' });
  await model.and(page.locator('[data-camera-view="top"]')).waitFor();
  await toolsTrigger.and(page.locator(':focus')).waitFor();
  await (await revealViewButton(page, 'Изометрия')).tap();
  await model.and(page.locator('[data-camera-view="iso"]')).waitFor();
  await (await revealViewButton(page, 'Перспектива')).tap();
  await model.and(page.locator('[data-camera-view="perspective"]')).waitFor();
  await revealViewButton(page, 'Вписать модель');
  const mobileSnapshotControls = await snapshotBesideFit(toolPanel);
  await mobileSnapshotControls.fit.tap();
  await toolPanel.waitFor({ state: 'hidden' });
  await model.and(page.locator('[data-camera-view="perspective"]')).waitFor();
  await (await revealViewButton(page, 'Изометрия')).tap();

  const commentTrigger = page.getByRole('button', { name: 'Комментарии', exact: true });
  await commentTrigger.tap();
  const comments = page.getByRole('dialog', { name: 'Комментарии', exact: true });
  await comments.getByText('Комментариев пока нет.', { exact: true }).waitFor();
  await comments.getByRole('button', { name: 'Закрыть комментарии', exact: true }).tap();
  await comments.waitFor({ state: 'hidden' });
  await commentTrigger.and(page.locator(':focus')).waitFor();

  await (await revealViewButton(page, 'Линейка', 'Линейка')).tap();
  const ruler = page.getByRole('region', { name: 'Линейка', exact: true });
  await ruler.waitFor();
  await commentTrigger.tap();
  await comments.waitFor();
  await comments.getByRole('button', { name: 'Закрыть комментарии', exact: true }).focus();
  await page.keyboard.press('Escape');
  await comments.waitFor({ state: 'hidden' });
  assert.ok(await ruler.isVisible(), 'Закрытие комментариев по Escape сохраняет измерение.');
  await ruler.getByRole('button', { name: 'Закрыть линейку', exact: true }).tap();
  await ruler.waitFor({ state: 'hidden' });
  await toolsTrigger.and(page.locator(':focus')).waitFor();
  await capture('viewport-320');

  await page.locator('.details-button').tap();
  const details = page.getByRole('dialog', { name: 'Детали редакции', exact: true });
  const mobileBlock = details.getByRole('treeitem').and(page.locator('[data-value="group:left-block"]'));
  const mobileToggle = mobileBlock.getByRole('button', { name: 'Свернуть Левый блок', exact: true });
  const mobileName = mobileBlock.getByRole('button', { name: parts[0].name, exact: true });
  const mobileVisibility = mobileBlock.getByRole('checkbox', { name: 'Показывать группу Левый блок', exact: true });
  const targets = await Promise.all([mobileToggle.boundingBox(), mobileName.boundingBox(),
    mobileVisibility.locator('xpath=ancestor::label[1]').boundingBox()]);
  assert.ok(targets.every(box => box && box.width >= 44 && box.height >= 44),
    'Раскрытие, выбор и видимость имеют собственные зоны касания не меньше 44 × 44 px.');
  const numberFit = await mobileName.locator('.part-tree-number').evaluate(number => {
    const text = document.createRange();
    text.selectNodeContents(number);
    return { text: number.textContent, lines: new Set([...text.getClientRects()].map(box => box.top)).size,
      fits: number.scrollWidth <= number.clientWidth };
  });
  assert.deepEqual(numberFit, { text: '№17', lines: 1, fits: true }, 'Короткий номер помещается целиком в одной строке.');
  await mobileToggle.tap();
  await mobileName.waitFor({ state: 'hidden' });
  await mobileBlock.getByRole('button', { name: 'Раскрыть Левый блок', exact: true }).tap();
  await mobileName.waitFor();
  await capture('detail-tree-320');
  await details.getByRole('button', { name: parts[0].name, exact: true }).tap();
  await details.waitFor({ state: 'hidden' });
  const selectedModel = model.and(page.locator('[data-selected-part="left"]'));
  await selectedModel.waitFor();
  const partMenu = await checkPartMenu(page, parts[0].name);
  await capture('part-menu-320');
  await partMenu.getByRole('menuitem', { name: 'Открыть', exact: true }).tap();
  await partMenu.waitFor({ state: 'hidden' });
  await page.getByRole('status').filter({ hasText: 'Открыто 1 из 1' }).waitFor({ state: 'attached' });
  const card = page.locator('.selected-part');
  await card.getByRole('button', { name: 'Закрыть', exact: true }).tap();
  await page.getByRole('status').filter({ hasText: 'Открыто 0 из 1' }).waitFor({ state: 'attached' });
  const hidePart = card.getByRole('button', { name: 'Скрыть деталь', exact: true });
  const selectedLight = await expectViewportHelpClear(canvas, true);
  await hidePart.tap({ trial: true });
  await capture('selection-320-light');

  for (const height of [568, 641]) {
    await page.setViewportSize({ width: 320, height });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await fitPage(page, 320);
    await expectViewportHelpClear(canvas, true);
    await hidePart.tap({ trial: true });
    await capture(`selection-320x${height}-light`);
  }
  await page.setViewportSize({ width: 320, height: 780 });

  await mainMenu.tap();
  await menu.getByRole('menuitemradio', { name: 'Тёмная', exact: true }).tap();
  await page.locator('html[data-theme="dark"]').waitFor({ state: 'attached' });
  await menu.waitFor({ state: 'hidden' });
  const selectedDark = await expectViewportHelpClear(canvas, true);
  await hidePart.tap({ trial: true });
  await capture('selection-320-dark');

  await page.setViewportSize({ width: 390, height: 844 });
  await fitPage(page, 390);
  const largerPortraitCanvas = await expectVisibleCanvas(canvas, 675);
  await capture('viewport-390-dark');
  await page.setViewportSize({ width: 320, height: 780 });
  await page.getByRole('button', { name: 'Действия модели', exact: true }).tap();
  const actions = page.getByRole('dialog', { name: 'Действия модели', exact: true });
  await trapFocus(page, actions.getByRole('button', { name: 'Закрыть', exact: true }),
    actions.getByRole('button', { name: 'Загруженные модели', exact: true }));
  await page.keyboard.press('Escape');
  await actions.waitFor({ state: 'hidden' });
  await toolsTrigger.tap();
  await selectViewerTab(toolPanel, 'Чертежи');
  await toolPanel.getByRole('button', { name: 'Чертежи деталей', exact: true }).tap();
  await toolPanel.waitFor({ state: 'hidden' });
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
  await toolsTrigger.and(page.locator(':focus')).waitFor();
  await readyModel(page);
  await page.locator('.cad-workspace').evaluate(element => { element.scrollTop = 0; });
  assert.ok(await page.getByRole('button', { name: 'Предупреждения модели', exact: true }).isVisible(),
    'Предупреждения готовой модели доступны в компактной панели на первом ландшафтном экране.');
  const firstLandscapeCanvas = await expectVisibleCanvas(canvas, 120);
  assert.equal(await quickActions.getAttribute('data-orientation'), 'horizontal', 'В короткой ориентации рейка лежит вдоль холста.');
  await capture('viewport-start-844x390');
  await canvas.scrollIntoViewIfNeeded();
  await expectVisibleCanvas(canvas, 120);
  await fitPage(page, 844);
  await selectedModel.waitFor();
  assert.ok(await canvas.evaluate((current, original) => current === original, originalCanvas),
    'Поворот и открытие панелей сохраняют исходный 3D-холст.');
  const selectedLandscape = await expectViewportHelpClear(canvas, true);
  await capture('selection-844x390');
  await hidePart.tap();
  await model.and(page.locator('[data-filter-visible-parts="1"]')).waitFor();
  await card.waitFor({ state: 'hidden' });
  await capture('viewport-844x390');
  const detailsTrigger = page.locator('.details-button');
  await detailsTrigger.tap();
  await details.getByRole('button', { name: 'Вернуть скрытые (1)', exact: true }).tap();
  await details.waitFor({ state: 'hidden' });
  await detailsTrigger.and(page.locator(':focus')).waitFor();
  await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();
  await toolsTrigger.tap();
  const toolTabsDarkContrast = await checkToolTabs(toolPanel);
  await capture('tools-tabs-844x390');
  await toolPanel.getByRole('tab', { name: 'Вид', exact: true }).press('Escape');
  await toolPanel.waitFor({ state: 'hidden' });
  await toolsTrigger.and(page.locator(':focus')).waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  await fitPage(page, 390);
  await (await revealViewButton(page, 'Спереди')).tap();
  await model.and(page.locator('[data-camera-view="front"]')).waitFor();
  await toolPanel.waitFor({ state: 'hidden' });
  const quickHide = quickActions.getByRole('button', { name: 'Скрыть', exact: true });
  assert.equal(await quickHide.count(), 1, 'Скрытие нескольких деталей доступно касанием у холста.');
  const hideTools = page.getByRole('dialog', { name: 'Скрыть', exact: true });
  const hideSelection = count => page.getByRole('status').filter({ hasText: new RegExp(`^Выбрано: ${count}$`, 'u') });
  const confirmHide = page.getByRole('button', { name: 'Скрыть', exact: true }).filter({ hasText: /^Скрыть$/u });

  async function tapPanel(position) {
    const box = await canvas.boundingBox();
    assert.ok(box);
    // В ракурсе спереди панели расположены по разные стороны середины холста.
    const x = Math.round(box.x + box.width * position);
    const y = Math.round(box.y + box.height * .5);
    assert.equal(await canvas.evaluate((element, [screenX, screenY]) =>
      element.ownerDocument.elementFromPoint(screenX, screenY) === element, [x, y]), true,
    'Точка касания находится на холсте.');
    await page.touchscreen.tap(x, y);
  }

  async function choosePanelsToHide() {
    const before = await canvas.boundingBox();
    await quickHide.tap();
    await hideTools.getByRole('button', { name: 'Несколько деталей', exact: true }).tap();
    await hideTools.waitFor({ state: 'hidden' });
    await hideSelection(0).waitFor();
    assert.deepEqual(await canvas.boundingBox(), before, 'Нижняя панель выбора сохраняет размер и положение холста.');
    assert.equal(await confirmHide.isDisabled(), true);
    await tapPanel(.32);
    await hideSelection(1).waitFor();
    await tapPanel(.68);
    await hideSelection(2).waitFor();
    assert.equal(await confirmHide.isEnabled(), true);
    await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();
  }

  await choosePanelsToHide();
  await capture('multi-hide-selected-390');
  await tapPanel(.68);
  await hideSelection(1).waitFor();
  await page.getByRole('button', { name: 'Отмена', exact: true }).tap();
  await hideSelection(1).waitFor({ state: 'hidden' });
  await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();

  await choosePanelsToHide();
  await tapPanel(.68);
  await hideSelection(1).waitFor();
  await confirmHide.tap();
  await model.and(page.locator('[data-filter-visible-parts="1"]')).waitFor();
  await quickHide.tap();
  const restoreFromMenu = hideTools.getByRole('button', { name: 'Показать скрытое', exact: true });
  await restoreFromMenu.tap({ trial: true });
  await restoreFromMenu.press('Enter');
  await hideTools.getByRole('button', { name: 'Несколько деталей', exact: true }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  await hideTools.waitFor({ state: 'hidden' });
  await quickHide.and(page.locator(':focus')).waitFor();
  await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();

  await choosePanelsToHide();
  await confirmHide.tap();
  await hideSelection(2).waitFor({ state: 'hidden' });
  await model.and(page.locator('[data-filter-visible-parts="0"]')).waitFor();
  const restoreParts = page.getByRole('button', { name: 'Показать скрытое · 2', exact: true });
  await restoreParts.waitFor();
  await capture('multi-hide-hidden-390');
  await page.setViewportSize({ width: 320, height: 780 });
  await fitPage(page, 320);
  assert.ok(await restoreParts.locator('.mantine-Button-label').evaluate(label => label.scrollWidth <= label.clientWidth),
    'Название команды восстановления помещается целиком.');
  await toolsTrigger.tap({ trial: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await restoreParts.tap();
  await restoreParts.waitFor({ state: 'hidden' });
  await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();
  await capture('multi-hide-restored-390');
  assert.ok(await canvas.evaluate((current, original) => current === original, originalCanvas),
    'Выбор, скрытие и восстановление деталей сохраняют исходный холст.');

  const groupCount = count => page.getByRole('status').filter({ hasText: new RegExp(`^Групп: ${count}$`, 'u') });
  const groupMode = hideTools.getByRole('button', { name: 'Блоки и группы', exact: true });
  const pickGroupsOnModel = page.getByRole('button', { name: 'Выбрать на модели', exact: true });
  async function openGroupHide() {
    await quickHide.tap();
    await hideTools.waitFor();
    assert.equal(await groupMode.count(), 1, 'Режим «Блоки и группы» доступен из панели «Скрыть».');
    if (await groupMode.getAttribute('aria-pressed') !== 'true') await groupMode.tap();
  }

  await openGroupHide();
  await pickGroupsOnModel.tap();
  await groupCount(0).waitFor();
  assert.equal(await confirmHide.isDisabled(), true);
  await tapPanel(.32);
  await groupCount(1).waitFor();
  await page.getByRole('button', { name: 'Отмена', exact: true }).tap();
  await groupCount(1).waitFor({ state: 'hidden' });
  await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();

  await openGroupHide();
  await pickGroupsOnModel.tap();
  await groupCount(0).waitFor();
  await tapPanel(.32);
  await groupCount(1).waitFor();
  await tapPanel(.32);
  await groupCount(0).waitFor();
  await tapPanel(.32);
  await tapPanel(.68);
  await groupCount(2).waitFor();
  await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();
  await confirmHide.tap();
  await groupCount(2).waitFor({ state: 'hidden' });
  await model.and(page.locator('[data-filter-visible-parts="0"]')).waitFor();
  await restoreParts.tap();
  await restoreParts.waitFor({ state: 'hidden' });
  await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();

  await openGroupHide();
  const block = page.getByRole('combobox', { name: 'Блок из модели', exact: true });
  assert.equal(await block.locator('option[value=""]').textContent(), 'Выбрать по названию…');
  assert.equal(await block.getByRole('option', { name: 'Корпус / Левый блок', exact: true }).count(), 1);
  await block.selectOption({ label: 'Корпус' });
  const footer = page.locator('.viewport-footer');
  await footer.getByText('Корпус', { exact: true }).waitFor();
  await groupCount(1).waitFor();
  await tapPanel(.32);
  await footer.getByText('Корпус / Левый блок', { exact: true }).waitFor();
  await groupCount(1).waitFor();
  await confirmHide.tap();
  await model.and(page.locator('[data-filter-visible-parts="1"]')).waitFor();
  await tapPanel(.68);
  await model.and(page.locator('[data-selected-part="right"]')).waitFor();
  const restoreBlock = page.getByRole('button', { name: 'Показать скрытое · 1', exact: true });
  await restoreBlock.tap();
  await restoreBlock.waitFor({ state: 'hidden' });
  await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();
  assert.ok(await canvas.evaluate((current, original) => current === original, originalCanvas),
    'Выбор, скрытие и восстановление групп сохраняют исходный холст.');
  assert.equal(modelReads, 1, 'Мобильный просмотр загружает GLB один раз.');

  const startArea = toolPanel.getByRole('button', { name: 'Расчёт площади панелей', exact: true });
  const areaTotal = text => page.getByRole('status').and(page.getByText(text, { exact: true }));
  const emptyArea = areaTotal('0 м² · панелей: 0');
  const onePanel = areaTotal('0,248 м² · панелей: 1');
  const twoPanels = areaTotal('0,496 м² · панелей: 2');
  const finishArea = page.getByRole('button', { name: 'Готово', exact: true });
  const resetArea = page.getByRole('button', { name: 'Сбросить', exact: true });
  const areaCanvas = await canvas.boundingBox();
  await toolsTrigger.tap();
  await selectViewerTab(toolPanel, 'Вид');
  assert.equal(await startArea.count(), 1, 'Расчёт площади панелей доступен во вкладке «Вид».');
  await startArea.tap();
  await toolPanel.waitFor({ state: 'hidden' });
  await emptyArea.waitFor();
  assert.deepEqual(await canvas.boundingBox(), areaCanvas, 'Панель площади сохраняет размеры холста.');
  assert.equal(await resetArea.isDisabled(), true);
  await tapPanel(.32);
  await onePanel.waitFor();
  await tapPanel(.68);
  await twoPanels.waitFor();
  await capture('panel-area-two-selected-390');
  await tapPanel(.68);
  await onePanel.waitFor();

  await toolsTrigger.tap();
  await selectViewerTab(toolPanel, 'Вид');
  const areaList = toolPanel.getByRole('combobox', { name: 'Выбрать панель из списка', exact: true });
  assert.equal(await areaList.evaluate(element => element.tagName), 'SELECT');
  const areaOption = name => areaList.locator('option').filter({ hasText: name });
  assert.match(await areaOption(parts[0].name).textContent(), /^✓/u);
  assert.doesNotMatch(await areaOption(parts[1].name).textContent(), /^✓/u);
  await areaList.selectOption(await areaOption(parts[1].name).getAttribute('value'));
  await toolPanel.getByRole('button', { name: 'Выбрать / снять выбор', exact: true }).tap();
  assert.match(await areaOption(parts[0].name).textContent(), /^✓/u);
  assert.match(await areaOption(parts[1].name).textContent(), /^✓/u);
  await page.keyboard.press('Escape');
  await toolPanel.waitFor({ state: 'hidden' });
  await twoPanels.waitFor();
  await finishArea.tap();
  await twoPanels.waitFor({ state: 'hidden' });

  await toolsTrigger.tap();
  await selectViewerTab(toolPanel, 'Вид');
  await toolPanel.getByText('Последний расчёт: 0,496 м² · панелей: 2', { exact: true }).waitFor();
  await startArea.tap();
  await toolPanel.waitFor({ state: 'hidden' });
  await emptyArea.waitFor();
  await tapPanel(.32);
  await onePanel.waitFor();
  await resetArea.tap();
  await emptyArea.waitFor();
  assert.equal(await resetArea.isDisabled(), true);
  await model.and(page.locator(':focus')).waitFor();
  await tapPanel(.32);
  await onePanel.waitFor();
  await toolsTrigger.tap();
  await selectViewerTab(toolPanel, 'Линейка');
  await selectViewerTab(toolPanel, 'Вид');
  await toolPanel.getByText('Последний расчёт: 0,248 м² · панелей: 1', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await toolPanel.waitFor({ state: 'hidden' });
  await onePanel.waitFor({ state: 'hidden' });
  assert.ok(await canvas.evaluate((current, original) => current === original, originalCanvas),
    'Расчёт площади сохраняет исходный холст.');
  assert.equal(modelReads, 1, 'Расчёт площади сохраняет одну загрузку GLB.');

  const beforeQuickHide = await canvas.boundingBox();
  assert.ok(beforeQuickHide);
  await quickHide.tap();
  await hideTools.waitFor();
  const hideFronts = hideTools.getByRole('button', { name: 'Скрыть фасады · 1', exact: true });
  assert.equal(await hideFronts.count(), 1, 'Панель «Скрыть» предлагает команду для одного фасада.');
  const choosePanels = hideTools.getByRole('button', { name: 'Несколько деталей', exact: true });
  await hideFronts.tap();
  await hideTools.getByText('Скрыто деталей: 1 · блоков и групп: 0', { exact: true }).waitFor();
  await model.and(page.locator('[data-filter-visible-parts="1"]')).waitFor();
  await choosePanels.and(page.locator(':focus')).waitFor();

  const thickness = hideTools.getByLabel('Задние стенки: толщина до', { exact: true });
  const hideNoBacks = hideTools.getByRole('button', { name: 'Скрыть задние стенки', exact: true });
  const hideOneBack = hideTools.getByRole('button', { name: 'Скрыть задние стенки · 1', exact: true });
  async function setBackThreshold(value) {
    await thickness.tap();
    await thickness.fill(value);
    await thickness.press('Tab');
    assert.equal(Number(await thickness.inputValue()), Number(value));
  }
  await setBackThreshold('2.9');
  assert.ok(await thickness.evaluate(input => input.closest('.viewer-back-thickness')?.textContent?.includes('мм')),
    'Порог отображается в миллиметрах.');
  assert.equal(await hideNoBacks.isDisabled(), true);
  await setBackThreshold('3');
  await hideOneBack.waitFor();
  assert.equal(await hideOneBack.isEnabled(), true);
  await hideOneBack.tap();
  await hideTools.getByText('Скрыто деталей: 2 · блоков и групп: 0', { exact: true }).waitFor();
  await model.and(page.locator('[data-filter-visible-parts="0"]')).waitFor();
  await choosePanels.and(page.locator(':focus')).waitFor();
  await capture('quick-hide-two-panels-390');

  await setBackThreshold('2.9');
  await hideTools.getByText('Скрыто деталей: 2 · блоков и групп: 0', { exact: true }).waitFor();
  await hideTools.getByRole('button', { name: 'Закрыть', exact: true }).tap();
  await hideTools.waitFor({ state: 'hidden' });
  await restoreParts.tap();
  await restoreParts.waitFor({ state: 'hidden' });
  await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();
  await quickHide.tap();
  await hideFronts.waitFor();
  assert.equal(Number(await thickness.inputValue()), 2.9, 'Возвращение деталей сохраняет порог задних стенок.');
  assert.equal(await hideNoBacks.isDisabled(), true);
  await hideTools.getByRole('button', { name: 'Закрыть', exact: true }).tap();
  await hideTools.waitFor({ state: 'hidden' });
  await capture('quick-hide-restored-390');
  const afterQuickHide = await canvas.boundingBox();
  assert.ok(afterQuickHide);
  assert.deepEqual([afterQuickHide.width, afterQuickHide.height], [beforeQuickHide.width, beforeQuickHide.height],
    'Быстрое скрытие и возврат сохраняют размер холста.');
  assert.ok(await canvas.evaluate((current, original) => current === original, originalCanvas),
    'Быстрое скрытие и возврат сохраняют исходный холст.');
  assert.equal(modelReads, 1, 'Быстрое скрытие и возврат сохраняют одну загрузку GLB.');

  await page.setViewportSize({ width: 844, height: 390 });
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await mainMenu.tap();
  await menu.waitFor();
  const menuBounds = await menu.boundingBox();
  assert.ok(menuBounds && menuBounds.y >= 0 && menuBounds.y + menuBounds.height <= 390,
    'В альбомной ориентации меню помещается на экране.');
  await menu.getByRole('menuitem', { name: 'Выйти', exact: true }).tap({ trial: true });
  assert.ok(await menu.evaluate(element => element.scrollTop > 0), 'Последний пункт доступен прокруткой.');
  await menu.getByRole('menuitem', { name: 'Справка и установка', exact: true }).press('Enter');
  await menu.waitFor({ state: 'hidden' });
  const helpTitle = page.getByRole('heading', { name: 'Справка и установка', exact: true });
  await helpTitle.and(page.locator(':focus')).waitFor();
  assert.equal(await page.evaluate(() => performance.timeOrigin), documentStart, 'Справка открылась в том же документе.');
  assert.ok(drawingReads.some(([part, face]) => part === 'right' && face === 'face-b'));
  assert.deepEqual(writes, [], 'Синтетическая проверка не отправляет изменяющих запросов.');
  assert.deepEqual(unexpectedReads, [], 'Все запросы сценария обслуживает синтетический набор.');
  assert.deepEqual(errors, [], 'Нет исключений браузера.');
  await context.close();
  const failedRevision = await checkFailedRevision(browser, base, screenshotDir);
  console.log(JSON.stringify({ scenario: 'cad-mobile-chrome', status: 'passed', data: 'synthetic', widths: [320, 390, 844],
    landscapeHeight: 390, scrolled, help, readyModel: true, landscapeCanvasVisible: true, focusTrapped: true, focusRestored: true, rotatedDrawing: true,
    toolTabsContrast: { light: toolTabsLightContrast, dark: toolTabsDarkContrast },
    selection: { light: selectedLight, dark: selectedDark, landscape: selectedLandscape, hideWorks: true, multiHideTouch: true, groupHideTouch: true },
    panelAreaTouch: true, quickHideThreshold: true, snapshotBesideFit: true, portraitCanvas, largerPortraitCanvas, firstLandscapeCanvas,
    failedRevision, desktop }));
} finally {
  await browser.close();
}
