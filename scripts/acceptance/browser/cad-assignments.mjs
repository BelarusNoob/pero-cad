import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { chromium } from 'playwright';
import { revealViewButton, selectViewerTab } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' }, file: { type: 'string' },
  'mail-container': { type: 'string' }, 'mail-origin': { type: 'string' },
  parts: { type: 'string' }, width: { type: 'string' },
  'unresolved-fasteners': { type: 'string' }, 'screenshots-dir': { type: 'string' },
  'pinned-labels': { type: 'boolean' },
  'scan-labels': { type: 'boolean' },
  'offline-package': { type: 'boolean' },
  'assembly-feedback': { type: 'boolean' },
  'offline-retention': { type: 'boolean' },
  'assembly-push': { type: 'boolean' },
  'encoded-assembly': { type: 'boolean' },
} });
const base = loopback(values['base-url']);
const container = values['mail-container'];
assert.ok(values.file && Boolean(container) !== Boolean(values['mail-origin']), 'Укажите файл B3D и один способ чтения изолированной почты.');
assert.ok(!values['assembly-feedback'] || values['offline-package'], 'Для проверки передачи замечаний нужен офлайн-комплект.');
assert.ok(!values['offline-retention'] || values['offline-package'], 'Для проверки срока хранения нужен офлайн-комплект.');
assert.ok(!values['encoded-assembly'] || values['offline-package'], 'Для проверки формата SVG нужен офлайн-комплект.');
const parts = Number(values.parts ?? 80);
const width = Number(values.width ?? 390);
const unresolvedFasteners = Number(values['unresolved-fasteners'] ?? 0);
assert.ok(Number.isSafeInteger(parts) && parts > 1 && [320, 390].includes(width) &&
  Number.isSafeInteger(unresolvedFasteners) && unresolvedFasteners >= 0, 'Проверьте параметры модели и экрана.');
const screenshots = values['screenshots-dir'];
if (screenshots) await mkdir(screenshots, { recursive: true });
if (container) assert.match(container, /^pero-acceptance-[0-9]+-[0-9]+-web$/u);
const mailOrigin = container ? undefined : loopback(values['mail-origin']);
const run = promisify(execFile);

function loopback(value) {
  const url = new URL(value);
  assert.ok(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    !url.username && !url.password, 'Используйте изолированный сайт на loopback.');
  return url.origin;
}

async function capturedMail(email) {
  if (mailOrigin) {
    const response = await fetch(mailOrigin + '/inbox?to=' + encodeURIComponent(email));
    assert.equal(response.status, 200);
    return response.json();
  }
  const { stdout } = await run('docker', ['exec', container, 'node', '-e',
    "fetch('http://127.0.0.1:5539/inbox?to='+encodeURIComponent(process.argv[1])).then(async r=>{if(!r.ok)process.exit(1);process.stdout.write(await r.text())})",
    email], { timeout: 8000, maxBuffer: 12_000 });
  return JSON.parse(stdout);
}

async function holdAbandonedOfflineLease(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    let unlock;
    const continueTask = new Promise(done => { unlock = done; });
    const held = navigator.locks.request('pero-offline-assembly-sync-v1', async () => {
      const request = indexedDB.open('pero-offline-assembly-v1');
      const db = await new Promise((done, fail) => {
        request.onsuccess = () => done(request.result);
        request.onerror = () => fail(request.error);
      });
      const expiresAt = Date.now() + 180_000;
      try {
        await new Promise((done, fail) => {
          const transaction = db.transaction(['identity', 'lease'], 'readwrite');
          const owner = transaction.objectStore('identity').get('current');
          owner.onsuccess = () => {
            if (!owner.result) { transaction.abort(); return; }
            const { identity, generation } = owner.result;
            transaction.objectStore('lease').put({ id: crypto.randomUUID(), accountKey: identity.key, generation,
              expiresAt, browserLock: true }, 'current');
          };
          transaction.oncomplete = done;
          transaction.onabort = () => fail(transaction.error ?? Error('Не удалось подготовить прерванную офлайн-загрузку.'));
        });
      } finally { db.close(); }
      resolve(expiresAt);
      await continueTask;
    });
    window.peroReleaseOfflineLeaseFixture = async () => { unlock(); await held; };
    held.catch(reject);
  }));
}

const batch = randomUUID();
const master = 'assembly-master-' + batch + '@example.test';
const worker = 'assembly-worker-' + batch + '@example.test';
const masterPassword = 'Мастер проверки назначений 43';
const temporary = 'Временный пароль назначения 43';
const chosen = 'Рабочий пароль назначения 43';
const chromePath = process.env.PERO_ACCEPTANCE_CHROME;
const browser = await chromium.launch({
  executablePath: chromePath || undefined, headless: true,
  // Headless Shell отклоняет Notification.permission даже при разрешении через Playwright.
  channel: values['assembly-push'] && !chromePath ? 'chromium' : undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
let token;
let phase = 'вход и выдача назначения';
try {
  const mobile = { viewport: { width, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true };
  const owner = await browser.newContext(mobile);
  const assembler = await browser.newContext(mobile);
  if (values['offline-package']) await assembler.addInitScript(() => {
    if (typeof ServiceWorkerContainer === 'undefined' || navigator.serviceWorker.controller) return;
    const registrationContainer = ServiceWorkerContainer.prototype;
    const register = registrationContainer.register;
    let resume;
    const delayed = new Promise(resolve => { resume = resolve; });
    registrationContainer.register = function (...args) {
      return delayed.then(() => register.apply(this, args));
    };
    window.peroResumeAssemblyShellFixture = () => {
      registrationContainer.register = register;
      resume();
    };
  });
  const encodings = new Map();
  if (values['encoded-assembly']) assembler.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === base && url.pathname.endsWith('/offline'))
      encodings.set(url.pathname, request.headers()['x-pero-offline-archive']);
  });
  if (values['assembly-push']) {
    await assembler.grantPermissions(['notifications'], { origin: base });
    const crypto = createECDH('prime256v1');
    const pushFixture = { endpoint: `https://fcm.googleapis.com/wp/ci-${batch}`, expirationTime: null,
      keys: { p256dh: crypto.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
    await assembler.addInitScript(data => {
      let active = null;
      PushManager.prototype.getSubscription = async function () { return active; };
      PushManager.prototype.subscribe = async function (options) {
        if (!options?.userVisibleOnly || !options?.applicationServerKey) throw Error('Нет параметров Web Push.');
        active = { options, toJSON: () => data, unsubscribe: async () => { active = null; return true; } };
        return active;
      };
    }, pushFixture);
  }
  const errors = [];
  const api = base + '/api/web/';
  const post = (context, path, data) => context.request.post(api + path, { data });
  assert.equal((await post(owner, 'registration', { email: master, organizationName: 'Сборочная бригада QA' })).status(), 202);
  const mail = await capturedMail(master);
  const link = mail.text.split('\n').find(line => line.startsWith(base + '/#confirm-email='));
  assert.ok(link, 'Письмо подтверждения ведёт на проверочный сайт.');
  token = new URLSearchParams(new URL(link).hash.slice(1)).get('confirm-email');
  assert.equal((await post(owner, 'registration/confirm', { token, password: masterPassword })).status(), 200);
  assert.equal((await post(owner, 'session', { email: master, password: masterPassword })).status(), 200);
  assert.equal((await post(owner, 'assemblers', { email: worker, temporaryPassword: temporary })).status(), 201);

  const source = await readFile(values.file);
  const uploaded = await owner.request.post(api + 'cad/imports', { headers: { 'Idempotency-Key': batch }, multipart: {
    file: { name: 'reference-tumba.b3d', mimeType: 'application/octet-stream', buffer: source },
  } });
  assert.equal(uploaded.status(), 202);
  const projectId = (await uploaded.json()).project.id;
  const projectPath = 'cad/projects/' + projectId;
  let revisionId;
  for (let tries = 0; tries < 70; tries++) {
    const { project } = await (await owner.request.get(api + projectPath)).json();
    assert.notEqual(project.status, 'failed', 'Сцена B3D должна подготовиться.');
    if (project.status === 'ready') { revisionId = project.revisions[0].id; break; }
    await pause(300);
  }
  assert.ok(revisionId, 'Получена готовая редакция B3D.');

  const ownerPage = await owner.newPage();
  ownerPage.setDefaultTimeout(10_000);
  ownerPage.on('pageerror', error => errors.push(error.message));
  await ownerPage.goto(base + '/?cad=' + projectId);
  await ownerPage.getByRole('button', { name: 'Действия модели' }).tap();
  await ownerPage.getByRole('button', { name: 'Назначения сборщиков', exact: true }).tap();
  const dialog = ownerPage.getByRole('dialog', { name: 'Назначения сборщиков', exact: true });
  await dialog.getByRole('combobox', { name: 'Сборщик', exact: true }).fill(worker);
  await dialog.getByRole('option', { name: worker, exact: true }).tap();
  const assignedUrl = api + projectPath + '/assignments';
  const setting = ownerPage.waitForResponse(response => response.url() === assignedUrl && response.request().method() === 'POST');
  await dialog.getByRole('button', { name: 'Назначить сборщика', exact: true }).tap();
  const assigned = await setting;
  assert.equal(assigned.status(), 201);
  const { assignment } = await assigned.json();
  assert.equal(assignment.revision.id, revisionId);
  const feedbackPath = `assembly/assignments/${assignment.id}/revisions/${revisionId}/feedback`;
  const masterFeedbackPath = `${projectPath}/assignments/${assignment.id}/revisions/${revisionId}/feedback`;
  const assemblyComment = 'Проверить крепление полки\nУточнить перед монтажом.';

  const page = await assembler.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => errors.push(error.message));
  async function login(password) {
    await page.getByLabel('Электронная почта', { exact: true }).fill(worker);
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Войти', exact: true }).tap();
  }
  await page.goto(base + '/?assignment=' + assignment.id);
  await login(temporary);
  await page.getByRole('heading', { name: 'Смена временного пароля', exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('assignment'), assignment.id);
  await page.getByLabel('Текущий пароль', { exact: true }).fill(temporary);
  await page.getByLabel('Новый пароль', { exact: true }).fill(chosen);
  await page.getByRole('button', { name: 'Сменить пароль', exact: true }).tap();
  await login(chosen);
  const model = page.locator('[data-model-phase="ready"][data-model-revision="' + revisionId + '"]');
  await model.waitFor({ timeout: 25_000 });
  assert.equal(Number(await model.getAttribute('data-rendered-parts')), parts);
  assert.equal(new URL(page.url()).searchParams.get('assignment'), assignment.id);
  assert.equal(await page.evaluate(() => document.documentElement.clientWidth === document.documentElement.scrollWidth), true);
  assert.equal(await page.getByRole('link', { name: 'Скачать исходник', exact: true }).count(), 0);

  if (unresolvedFasteners) {
    const trigger = page.getByRole('button', { name: 'Предупреждения модели', exact: true });
    await trigger.tap();
    const warnings = page.getByRole('dialog', { name: 'Предупреждения модели', exact: true });
    const hardware = warnings.getByRole('complementary', { name: 'Крепёж пропущен в 3D', exact: true });
    await hardware.getByText(new RegExp(`^${unresolvedFasteners} позици[яий] без подтверждённой геометрии\\.$`, 'u')).waitFor();
    if (screenshots) await page.screenshot({ path: join(screenshots, `assembler-warning-${width}.png`), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await warnings.waitFor({ state: 'hidden' });
    await trigger.and(page.locator(':focus')).waitFor();
  }

  const toolsTrigger = page.getByRole('button', { name: 'Меню инструментов 3D', exact: true });
  await toolsTrigger.tap();
  const tools = page.getByRole('dialog', { name: 'Инструменты 3D', exact: true });
  await selectViewerTab(tools, 'Анимации');
  await tools.getByRole('slider', { name: 'Разнесение деталей', exact: true }).press('End');
  await page.locator('[data-explosion-percent="100"]').waitFor();
  await selectViewerTab(tools, 'Вид');
  const taking = page.waitForEvent('download');
  await tools.getByRole('button', { name: 'Сохранить снимок PNG', exact: true }).tap();
  const snapshot = await taking;
  assert.match(snapshot.url(), /^blob:/u);
  assert.equal((await readFile(await snapshot.path())).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  await page.keyboard.press('Escape');
  await tools.waitFor({ state: 'hidden' });

  const productionUrl = api + 'assembly/assignments/' + assignment.id + '/production-sheet';
  const production = await assembler.request.get(productionUrl);
  assert.equal(production.status(), 200);
  const productionData = await production.json();
  assert.equal(productionData.revisionId, revisionId);
  assert.ok(productionData.sheet.totals.panelCount > 1);
  if (unresolvedFasteners) {
    assert.equal(productionData.sheet.status, 'partial');
    assert.equal(productionData.sheet.unresolvedB3dFasteners, unresolvedFasteners);
    assert.equal(productionData.sheet.totals.panelCount, parts);
  }
  await (await revealViewButton(page, 'Ведомость деталей', 'Чертежи')).tap();
  const sheet = page.getByRole('dialog', { name: 'Ведомость деталей', exact: true });
  await sheet.getByText('Редакция 01', { exact: true }).waitFor();
  await sheet.getByText('Площадь по контуру', { exact: true }).first().waitFor();
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'hidden' });

  const drawingsUrl = api + 'assembly/assignments/' + assignment.id + '/drawings';
  const drawings = await assembler.request.get(drawingsUrl);
  assert.equal(drawings.status(), 200);
  const drawingList = await drawings.json();
  assert.equal(drawingList.revisionId, revisionId);
  assert.ok(drawingList.parts.length > 1);
  const partDrawingUrl = drawingsUrl + '/' + encodeURIComponent(drawingList.parts[0].partId) + '?view=face-a';
  assert.equal((await assembler.request.get(partDrawingUrl)).status(), 200);
  const portrait = page.viewportSize();
  const assignmentCanvas = model.locator('canvas');
  const initialCanvas = await assignmentCanvas.elementHandle();
  await page.setViewportSize({ width: 1280, height: 800 });
  const sidebar = page.getByRole('complementary', { name: 'Инструменты модели', exact: true });
  await sidebar.getByRole('tab', { name: 'Чертежи', exact: true }).waitFor();
  await selectViewerTab(sidebar, 'Чертежи');
  await sidebar.getByRole('button', { name: 'Чертежи деталей', exact: true }).tap();
  const drawingDialog = page.getByRole('dialog', { name: 'Чертежи деталей', exact: true });
  const drawingImage = drawingDialog.getByRole('img', { name: 'Чертёж детали', exact: true });
  await drawingImage.waitFor();
  await drawingImage.evaluate(async image => { await image.decode(); });
  await page.setViewportSize(portrait);
  await sidebar.waitFor({ state: 'hidden' });
  assert.ok(await assignmentCanvas.evaluate((canvas, previous) => canvas === previous, initialCanvas));
  await drawingImage.evaluate(async image => { await image.decode(); });
  await page.keyboard.press('Escape');
  await drawingDialog.waitFor({ state: 'hidden' });
  await toolsTrigger.and(page.locator(':focus')).waitFor();

  const assemblyUrl = api + 'assembly/assignments/' + assignment.id + '/assembly-documents';
  const assembly = await assembler.request.get(assemblyUrl);
  assert.equal(assembly.status(), 200);
  assert.equal((await assembly.json()).revisionId, revisionId);
  await (await revealViewButton(page, 'Сборочные виды', 'Чертежи')).tap();
  const assemblyDialog = page.getByRole('dialog', { name: 'Сборочные виды', exact: true });
  const assemblyImage = assemblyDialog.getByRole('img', { name: 'Сборочный вид', exact: true });
  await assemblyImage.waitFor();
  await assemblyImage.evaluate(async image => { await image.decode(); });
  await page.keyboard.press('Escape');
  await assemblyDialog.waitFor({ state: 'hidden' });

  if (values['scan-labels']) {
    const part = drawingList.parts.find(entry => drawingList.parts.filter(item => item.name === entry.name).length === 1);
    assert.ok(part, 'В контрольном изделии нужна деталь с уникальным названием.');
    const scanTrigger = page.getByRole('button', { name: 'Считать бирку', exact: true });
    await scanTrigger.tap();
    const scanner = page.getByRole('dialog', { name: 'Считать бирку', exact: true });
    const input = scanner.getByLabel('Позиция или название', { exact: true });
    await input.fill(part.name);
    await input.press('Enter');
    await scanner.getByRole('button', { name: 'Открыть деталь', exact: true }).tap();
    await scanner.waitFor({ state: 'hidden' });
    await drawingDialog.getByRole('img', { name: 'Чертёж детали', exact: true }).waitFor();
    assert.equal(await drawingDialog.getByRole('combobox', { name: 'Деталь', exact: true }).inputValue(), part.partId);
    await model.and(page.locator(`[data-selected-part="${part.partId}"]`)).waitFor();
    await page.keyboard.press('Escape');
    await drawingDialog.waitFor({ state: 'hidden' });
    await scanTrigger.and(page.locator(':focus')).waitFor();
  }

  if (values['offline-package']) {
    const identityResponse = await assembler.request.get(api + 'session');
    assert.equal(identityResponse.status(), 200);
    const { offlineAssemblerKey } = await identityResponse.json();
    assert.match(offlineAssemblerKey ?? '', /^[a-f0-9]{64}$/u);
    const labelsReply = await owner.request.get(api + projectPath + '/revisions/' + revisionId + '/labels');
    assert.equal(labelsReply.status(), 200);
    const partLabel = (await labelsReply.json()).parts[0];
    assert.ok(partLabel?.key);
    const labelPath = '/?label=' + encodeURIComponent(partLabel.key);
    const labelUrl = api + 'cad/labels/' + encodeURIComponent(partLabel.key);
    const labelHeading = page.getByRole('heading', { name: `Деталь № ${partLabel.number}`, exact: true });
    const labelModel = page.getByRole('button', { name: 'Открыть деталь в 3D', exact: true });
    phase = 'готовность скачанного комплекта при задержке оболочки';
    await page.getByRole('button', { name: 'К назначениям', exact: true }).tap();
    const assignmentLink = page.locator(`a[href="/?assignment=${encodeURIComponent(assignment.id)}"]`);
    const row = page.getByRole('listitem').filter({ has: assignmentLink });
    const ready = page.locator(`[data-offline-ready="${revisionId}"]`);
    const waiting = 'Редакция 01 скачана. Готовим запуск без сети…';
    await row.getByRole('button', { name: 'Удалить офлайн-копию', exact: true }).waitFor({ timeout: 125_000 });
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller === null), true);
    assert.equal(await ready.count(), 0, 'Скачанная копия не готова к запуску без активной оболочки.');
    await row.getByText(waiting, { exact: true }).waitFor();
    await assignmentLink.tap();
    await page.getByText(waiting, { exact: true }).waitFor();
    assert.equal(await ready.count(), 0, 'Карточка назначения также ждёт активации оболочки.');
    await page.evaluate(() => window.peroResumeAssemblyShellFixture());
    await ready.waitFor({ timeout: 45_000 });
    if (values['encoded-assembly']) assert.equal(encodings.get(`/api/web/assembly/assignments/${assignment.id}/revisions/${revisionId}/offline`),
      'gzip-assembly-svg', 'Клиент запросил сжатые сборочные SVG для доступного офлайн-комплекта.');
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 45_000 });

    phase = 'потеря доступа к серверу в открытой модели';
    await model.waitFor();
    const listUrl = api + 'assembly/assignments';
    const detailUrl = listUrl + '/' + encodeURIComponent(assignment.id);
    const blockedReads = new Set([detailUrl]);
    const blockedRoute = url => blockedReads.has(url.href);
    const abortRead = route => route.abort('failed');
    const focus = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
    async function observeFocusRead(read) {
      let done = false;
      const observed = read.finally(() => { done = true; });
      async function requestFocus() {
        // Пока предыдущая проверка выполняется, одно событие фокуса может быть объединено с ней.
        while (!done) {
          await focus();
          if (!done) await pause(100);
        }
      }
      try { await Promise.all([observed, requestFocus()]); }
      finally { done = true; }
    }
    async function failWorkspaceRead(url) {
      const failed = page.waitForEvent('requestfailed', {
        predicate: request => request.url() === url && request.method() === 'GET',
      });
      await observeFocusRead(failed);
      assert.equal(await page.evaluate(() => navigator.onLine), true, 'Браузер по-прежнему сообщает о доступной сети.');
    }
    const offlineStatus = page.getByText('Работа без сети', { exact: true });
    await page.route(blockedRoute, abortRead);
    try {
      await failWorkspaceRead(detailUrl);
      await page.locator(`main[data-offline-active="${revisionId}"]`).waitFor();
      await offlineStatus.waitFor();
      await model.waitFor();
      assert.equal(Number(await model.getAttribute('data-rendered-parts')), parts);

      phase = 'потеря доступа к серверу в открытом списке';
      await page.getByRole('button', { name: 'К назначениям', exact: true }).tap();
      await assignmentLink.waitFor();
      await offlineStatus.waitFor({ state: 'hidden' });
      blockedReads.add(listUrl);
      await failWorkspaceRead(listUrl);
      await offlineStatus.waitFor();
      await assignmentLink.waitFor();
      await ready.waitFor();
    } finally { await page.unroute(blockedRoute, abortRead); }

    phase = 'возврат доступа к серверу без смены состояния браузера';
    const listRestored = page.waitForResponse(response => response.url() === listUrl && response.ok() && response.request().method() === 'GET');
    await observeFocusRead(listRestored);
    await offlineStatus.waitFor({ state: 'hidden' });
    await assignmentLink.waitFor();

    phase = 'скачанная бирка при недоступном API';
    const missingLabel = 'Бирка не найдена или её редакция недоступна.';
    let breakLabelRead = true;
    const labelRead = route => breakLabelRead ? route.abort('failed') : route.fulfill({ status: 404, json: { error: missingLabel } });
    const failedLabelRead = () => page.waitForEvent('requestfailed', {
      predicate: request => request.url() === labelUrl && request.method() === 'GET',
    });
    await page.route(labelUrl, labelRead);
    try {
      const disconnected = failedLabelRead();
      await page.evaluate(path => {
        history.pushState(null, '', path);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, labelPath);
      await disconnected;
      assert.equal(await page.evaluate(() => navigator.onLine), true);
      await labelHeading.waitFor();
      await page.getByText('Редакция 01', { exact: true }).waitFor();
      await labelModel.waitFor();

      phase = 'подтверждённый отказ после открытия скачанной бирки';
      breakLabelRead = false;
      const denied = page.waitForResponse(response => response.url() === labelUrl && response.status() === 404);
      await focus();
      await denied;
      await page.getByRole('alert').getByText(missingLabel, { exact: true }).waitFor();
      await labelHeading.waitFor({ state: 'hidden' });
      await labelModel.waitFor({ state: 'hidden' });

      phase = 'запрет скачанной бирки после полной перезагрузки';
      breakLabelRead = true;
      const sessionRead = page.waitForResponse(response => response.url() === api + 'session' && response.ok() &&
        response.request().method() === 'GET');
      const coldFailure = failedLabelRead();
      const [reloaded, savedSession] = await Promise.all([page.reload(), sessionRead, coldFailure]);
      assert.equal(reloaded?.fromServiceWorker(), true);
      const session = await savedSession.json();
      assert.ok(session.authenticated && session.role === 'assembler' && session.offlineAssemblerKey === offlineAssemblerKey);
      assert.equal(await page.evaluate(() => navigator.onLine), true);
      await page.getByRole('alert').getByText('Бирка недоступна.', { exact: true }).waitFor();
      assert.equal(await labelHeading.count(), 0);
      assert.equal(await labelModel.count(), 0);
      const savedRevision = await page.evaluate(key => new Promise((resolve, reject) => {
        const opening = indexedDB.open('pero-offline-assembly-v1');
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const db = opening.result;
          const read = db.transaction('packages').objectStore('packages').get(key);
          read.onsuccess = () => { db.close(); resolve(read.result?.manifest.assignment.revision.id); };
          read.onerror = () => { db.close(); reject(read.error); };
        };
      }), [offlineAssemblerKey, assignment.id]);
      assert.equal(savedRevision, revisionId, 'Запрет бирки сохранился при физически существующей офлайн-редакции.');
    } finally { await page.unroute(labelUrl, labelRead); }

    phase = 'возврат серверного доступа к бирке';
    const labelRestored = page.waitForResponse(response => response.url() === labelUrl && response.ok());
    await focus();
    const restoredLabel = await (await labelRestored).json();
    assert.deepEqual([restoredLabel.assignmentId, restoredLabel.revisionId, restoredLabel.label.partId],
      [assignment.id, revisionId, partLabel.partId]);
    await labelHeading.waitFor();
    await labelModel.waitFor();

    phase = 'холодный запуск при зависшей проверке сеанса';
    const coldStart = await assembler.newPage();
    try {
      await coldStart.addInitScript(() => {
        const wait = window.setTimeout.bind(window);
        window.setTimeout = (callback, delay, ...args) => wait(callback, delay === 10_000 ? 50 : delay, ...args);
      });
      await coldStart.route(api + 'session', () => { /* Ответ намеренно не поступает. */ });
      const sessionCheck = coldStart.waitForRequest(api + 'session');
      await coldStart.goto(base + '/?assignment=' + assignment.id);
      await sessionCheck;
      await coldStart.locator(`main[data-offline-active="${revisionId}"]`).waitFor();
      await coldStart.locator('.viewport-host[data-model-phase="ready"]').waitFor();
    } finally {
      await coldStart.close();
    }
    const requests = [];
    const observe = request => {
      if (new URL(request.url()).pathname.startsWith('/api/web/assembly/assignments')) requests.push(request.method());
    };
    await assembler.setOffline(true);
    page.on('request', observe);
    try {
      phase = 'чтение первой редакции без сети';
      await page.goto('about:blank');
      const coldResponse = await page.goto(base + '/?assignment=' + assignment.id);
      assert.equal(coldResponse?.status(), 200);
      assert.equal(coldResponse.fromServiceWorker(), true);
      await page.locator(`main[data-offline-active="${revisionId}"]`).waitFor({ timeout: 30_000 });
      await page.getByText('Работа без сети', { exact: true }).waitFor();
      await model.waitFor({ timeout: 30_000 });
      assert.equal(Number(await model.getAttribute('data-rendered-parts')), parts);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      const refreshed = await model.evaluate(async host => {
        const canvas = host.querySelector('canvas');
        const channel = new BroadcastChannel('pero-offline-assembly-v1');
        const original = IDBIndex.prototype.getAll;
        let modelReads = 0;
        let complete;
        let deadline;
        const read = new Promise(resolve => { complete = resolve; });
        IDBIndex.prototype.getAll = function (...args) {
          const result = original.apply(this, args);
          if (this.objectStore.name === 'packages' && this.name === 'account') {
            this.objectStore.transaction.addEventListener('complete', complete, { once: true });
          }
          if (this.objectStore.name === 'blocks' && this.name === 'file' && args[0]?.[1] === 'model.glb') modelReads++;
          return result;
        };
        try {
          channel.postMessage('changed');
          await Promise.race([read, new Promise((_, reject) => {
            deadline = setTimeout(() => reject(new Error('Не обновились метаданные офлайн-комплекта.')), 5_000);
          })]);
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          return { sameCanvas: !!canvas && host.querySelector('canvas') === canvas, modelReads };
        } finally {
          clearTimeout(deadline);
          IDBIndex.prototype.getAll = original;
          channel.close();
        }
      });
      assert.deepEqual(refreshed, { sameCanvas: true, modelReads: 0 }, 'Обновление того же комплекта сохраняет открытую 3D-модель.');
      const offlineCanvas = model.locator('canvas');
      const beforeRotate = await offlineCanvas.elementHandle();
      const portraitViewport = page.viewportSize();
      await page.setViewportSize({ width: 844, height: 390 });
      await toolsTrigger.waitFor();
      await page.setViewportSize(portraitViewport);
      assert.ok(await offlineCanvas.evaluate((canvas, previous) => canvas === previous, beforeRotate),
        'Холст офлайн-комплекта сохраняется при повороте.');
      const bounds = await model.boundingBox();
      const viewportHeight = page.viewportSize().height;
      const visibleModelHeight = Math.min(bounds.y + bounds.height, viewportHeight) - Math.max(bounds.y, 0);
      assert.ok(visibleModelHeight >= viewportHeight * 0.45, `Видимая область 3D занимает ${visibleModelHeight}px на экране ${viewportHeight}px.`);
      if (screenshots) await page.screenshot({ path: join(screenshots, `assembler-offline-model-${width}.png`), animations: 'disabled' });

      if (values['assembly-feedback']) {
        const feedback = page.getByRole('dialog', { name: 'Замечания и готовность', exact: true });
        await (await revealViewButton(page, 'Замечания и готовность', 'Проект')).tap();
        await feedback.getByRole('textbox', { name: 'Замечание', exact: true }).fill(assemblyComment);
        await feedback.getByRole('button', { name: 'Сохранить замечание', exact: true }).tap();
        await feedback.getByRole('button', { name: 'Отметить готовность', exact: true }).tap();
        await feedback.locator('[data-feedback-state="pending"]').nth(1).waitFor();
        await page.reload();
        await page.locator(`main[data-offline-active="${revisionId}"]`).waitFor();
        await model.waitFor();
        await (await revealViewButton(page, 'Замечания и готовность', 'Проект')).tap();
        await feedback.locator('[data-feedback-state="pending"]').nth(1).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        if (screenshots) await page.screenshot({ path: join(screenshots, `assembler-offline-feedback-${width}.png`), animations: 'disabled' });
        await page.keyboard.press('Escape');
        await feedback.waitFor({ state: 'hidden' });
        await toolsTrigger.and(page.locator(':focus')).waitFor();
      }

      await (await revealViewButton(page, 'Ведомость деталей', 'Чертежи')).tap();
      await sheet.getByText('Редакция 01', { exact: true }).waitFor();
      await sheet.getByText('Площадь по контуру', { exact: true }).first().waitFor();
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });

      await (await revealViewButton(page, 'Чертежи деталей', 'Чертежи')).tap();
      await drawingImage.waitFor();
      await drawingImage.evaluate(async image => { await image.decode(); });
      assert.match(await drawingImage.getAttribute('src'), /^blob:/u);
      await page.keyboard.press('Escape');
      await drawingDialog.waitFor({ state: 'hidden' });

      await (await revealViewButton(page, 'Сборочные виды', 'Чертежи')).tap();
      await assemblyImage.waitFor();
      await assemblyImage.evaluate(async image => { await image.decode(); });
      assert.match(await assemblyImage.getAttribute('src'), /^blob:/u);
      if (screenshots) await page.screenshot({ path: join(screenshots, `assembler-offline-${width}.png`), animations: 'disabled' });
      await page.keyboard.press('Escape');
      await assemblyDialog.waitFor({ state: 'hidden' });

      await page.goto(base + labelPath);
      await labelHeading.waitFor();
      await labelModel.tap();
      await model.and(page.locator(`[data-selected-part="${partLabel.partId}"]`)).waitFor();
      assert.deepEqual(requests, [], 'Сцена и документы взяты из проверенного офлайн-комплекта.');
    } finally {
      page.off('request', observe);
      if (!values['assembly-feedback']) await assembler.setOffline(false);
    }
    if (values['assembly-feedback']) {
      phase = 'передача локальных действий';
      const operations = [];
      await assembler.route(api + feedbackPath, async route => {
        if (route.request().method() !== 'POST') { await route.continue(); return; }
        const operation = route.request().postDataJSON();
        operations.push(operation);
        if (operations.length > 1) { await route.continue(); return; }
        const accepted = await route.fetch();
        assert.equal(accepted.status(), 200);
        await route.abort('failed');
      });
      const lostReply = page.waitForEvent('requestfailed', { timeout: 25_000,
        predicate: request => request.url() === api + feedbackPath && request.method() === 'POST' });
      await assembler.setOffline(false);
      // Перехват имитирует потерю ответа только после подтверждения записи сервером.
      await lostReply;
      assert.equal(operations[0]?.kind, 'comment', 'Первое замечание дошло до сервера при восстановлении связи.');
      const beforeRetry = await owner.request.get(api + masterFeedbackPath);
      assert.equal(beforeRetry.status(), 200);
      assert.equal((await beforeRetry.json()).comments.length, 1);
      const readinessReceived = page.waitForResponse(response => response.url() === api + feedbackPath && response.ok() &&
        response.request().method() === 'POST' && response.request().postDataJSON().kind === 'ready', { timeout: 25_000 });
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await readinessReceived;
      assert.deepEqual(operations[1], operations[0], 'Повтор использует исходный идентификатор действия.');
      assert.equal(operations[2]?.kind, 'ready');
      await assembler.unroute(api + feedbackPath);
      const authoritative = await owner.request.get(api + masterFeedbackPath);
      assert.equal(authoritative.status(), 200);
      const history = await authoritative.json();
      assert.equal(history.revisionId, revisionId);
      assert.equal(history.ready.operationId, operations[2].operationId);
      assert.equal(history.comments.length, 1);
      assert.equal(history.comments[0].text, assemblyComment);
    }
    await page.locator('main[data-offline-active]').waitFor({ state: 'hidden' });
    await model.waitFor();
  }

  if (values['offline-retention'] || values['assembly-push']) {
    await page.getByRole('button', { name: 'К назначениям', exact: true }).tap();
    await page.getByRole('heading', { name: 'Рабочее место сборщика', exact: true }).waitFor();
    if (values['offline-retention']) {
      phase = 'очистка по сроку хранения';
      const currentCopy = page.locator(`[data-offline-ready="${revisionId}"]`);
      await currentCopy.waitFor();
      await assembler.setOffline(true);
      await page.clock.setFixedTime(new Date(Date.now() + 123 * 24 * 60 * 60 * 1000));
      await page.reload();
      await page.getByText('Нет сохранённых назначений. Подключитесь к сети, чтобы загрузить комплекты.', { exact: true }).waitFor();
      await page.clock.setSystemTime(new Date());
      await assembler.setOffline(false);
      await page.locator('[data-offline-removed="expired"]').waitFor();
      const download = page.getByRole('button', { name: 'Скачать офлайн', exact: true });
      await download.tap();
      phase = 'загрузка удалённой офлайн-копии';
      await currentCopy.waitFor({ timeout: 125_000 });
      await page.getByRole('button', { name: 'Удалить офлайн-копию', exact: true }).tap();
      await page.locator('[data-offline-removed="manual"]').waitFor();
      await page.reload();
      await page.locator('[data-offline-removed="manual"]').waitFor();
      assert.equal(await currentCopy.count(), 0);
      if (screenshots) await page.screenshot({ path: join(screenshots, `assembler-offline-retention-${width}.png`), animations: 'disabled' });
    }
    if (values['assembly-push']) {
      phase = 'системные уведомления';
      assert.equal(await page.evaluate(() => Notification.permission), 'granted',
        'В браузере приёмки нужно разрешить показ системных уведомлений.');
      await page.getByRole('button', { name: 'Включить уведомления', exact: true }).tap();
      await page.getByText('Уведомления включены на этом устройстве.', { exact: true }).waitFor();
      const devtools = await assembler.newCDPSession(page);
      let registrationId;
      devtools.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
        registrationId ??= registrations.find(item => !item.isDeleted && item.scopeURL === base + '/')?.registrationId;
      });
      try {
        await devtools.send('ServiceWorker.enable');
        for (let tries = 0; !registrationId && tries < 40; tries++) await pause(100);
        assert.ok(registrationId, 'У тестового приложения зарегистрирован service worker.');
        await devtools.send('ServiceWorker.deliverPushMessage', { origin: base, registrationId,
          data: JSON.stringify({ type: 'assembly-assignment' }) });
        await page.waitForFunction(async () => (await (await navigator.serviceWorker.ready).getNotifications({ tag: 'pero-assembly-assignment' }))
          .some(notice => notice.title === 'PERO CAD' && notice.body === 'Назначения обновились.'));
      } finally { await devtools.detach(); }
      if (screenshots) await page.screenshot({ path: join(screenshots, `assembler-notifications-${width}.png`), animations: 'disabled' });
      await page.getByRole('button', { name: 'Отключить уведомления', exact: true }).tap();
      await page.getByRole('button', { name: 'Включить уведомления', exact: true }).waitFor();
    }
    await page.getByRole('link', { name: 'Открыть модель', exact: true }).tap();
    await model.waitFor();
  }

  if (values['pinned-labels']) {
    phase = 'бирка и смена редакции';
    const labels = await owner.request.get(api + projectPath + '/revisions/' + revisionId + '/labels');
    assert.equal(labels.status(), 200);
    const index = await labels.json();
    assert.equal(index.revisionId, revisionId);
    const part = index.parts.find(label => label.partId === drawingList.parts[0].partId);
    assert.ok(part, 'Начальная редакция содержит бирку проверенной детали.');

    const labelPage = await assembler.newPage();
    labelPage.setDefaultTimeout(10_000);
    labelPage.on('pageerror', error => errors.push(error.message));
    const labelUrl = base + '/?' + new URLSearchParams({ label: part.key });
    const labelHeading = labelPage.getByRole('heading', { name: 'Деталь № ' + part.number, exact: true });
    const openFromLabel = labelPage.getByRole('button', { name: 'Открыть деталь в 3D', exact: true });
    await labelPage.goto(labelUrl);
    await labelHeading.waitFor();
    await openFromLabel.tap();
    await labelPage.waitForFunction(([expectedRevision, expectedPart]) =>
      [...document.querySelectorAll('[data-model-phase="ready"]')].some(element =>
        element.getAttribute('data-model-revision') === expectedRevision && element.getAttribute('data-selected-part') === expectedPart),
    [revisionId, part.partId]);

    await labelPage.goBack();
    assert.equal(labelPage.url(), labelUrl);
    await labelHeading.waitFor();
    await openFromLabel.waitFor();
    const secondUpload = await owner.request.post(api + projectPath + '/imports', {
      headers: { 'Idempotency-Key': randomUUID() },
      multipart: {
        file: { name: 'reference-tumba-v2.b3d', mimeType: 'application/octet-stream', buffer: source },
        baseRevisionId: revisionId,
      },
    });
    assert.equal(secondUpload.status(), 202);
    let updatedRevision;
    for (let tries = 0; tries < 70; tries++) {
      const { project } = await (await owner.request.get(api + projectPath)).json();
      assert.notEqual(project.status, 'failed', 'Должна подготовиться следующая редакция B3D.');
      const latest = project.revisions[0];
      if (project.status === 'ready' && latest?.number === assignment.revision.number + 1) {
        updatedRevision = latest.id;
        break;
      }
      await pause(300);
    }
    assert.ok(updatedRevision && updatedRevision !== revisionId, 'У проекта появилась новая редакция.');
    const abandonedUntil = values['offline-retention'] ? await holdAbandonedOfflineLease(page) : undefined;
    try {
      const reassigned = await post(owner, projectPath + '/assignments', { assemblerId: assignment.assembler.id, revisionId: updatedRevision });
      assert.equal(reassigned.status(), 201);
      const { assignment: updatedAssignment } = await reassigned.json();
      assert.equal(updatedAssignment.id, assignment.id);
      assert.equal(updatedAssignment.revision.id, updatedRevision);
    } finally {
      if (abandonedUntil) await page.evaluate(async () => {
        await window.peroReleaseOfflineLeaseFixture();
        delete window.peroReleaseOfflineLeaseFixture;
      });
    }
    if (values['offline-retention']) {
      phase = 'автозагрузка новой редакции';
      await page.bringToFront();
      await page.waitForFunction(() => document.visibilityState === 'visible');
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.locator(`[data-offline-ready="${updatedRevision}"]`).waitFor({ timeout: 125_000 });
      assert.ok(await page.evaluate(() => Date.now()) < abandonedUntil,
        'Новая вкладка продолжила загрузку до истечения срока прерванной аренды.');
    }

    const assetPath = `/api/web/assembly/assignments/${assignment.id}/revisions/`;
    const assetRequests = [];
    labelPage.on('request', request => {
      const pathname = new URL(request.url()).pathname;
      if (pathname.startsWith(assetPath) && /\/(scene|glb)$/u.test(pathname)) assetRequests.push(pathname);
    });

    async function expectStaleRevisionDenied() {
      const latestModel = labelPage.locator('[data-model-phase="ready"]');
      const stale = labelPage.getByText('Эта редакция больше не назначена вам.', { exact: true });
      const state = await Promise.race([
        stale.waitFor().then(() => 'closed'),
        latestModel.waitFor().then(() => 'mounted'),
      ]);
      assert.equal(state, 'closed', 'Ссылка закреплённой редакции ошибочно открыла модель после переназначения.');
      assert.equal(await labelPage.locator('[data-model-phase]').count(), 0);
      assert.deepEqual(assetRequests, [], 'Старая ссылка не запрашивает сцену предыдущей или новой редакции.');
    }

    await openFromLabel.tap();
    await expectStaleRevisionDenied();
    await labelPage.goto(base + '/?' + new URLSearchParams({ assignment: assignment.id, revision: revisionId }));
    await expectStaleRevisionDenied();
    await labelPage.close();
  }

  const revoked = ownerPage.waitForResponse(response =>
    response.url() === assignedUrl + '/' + assignment.id && response.request().method() === 'DELETE');
  await dialog.getByRole('button', { name: 'Отозвать назначение для ' + worker, exact: true }).tap();
  assert.equal((await revoked).status(), 204);
  phase = 'закрытие модели после подтверждённого отзыва';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('alert').getByText('Назначение недоступно.', { exact: true }).waitFor({ timeout: 36_000 });
  await page.locator('.viewport-host').waitFor({ state: 'detached' });
  assert.equal(await page.locator('main[data-offline-active]').count(), 0, 'Отозванное назначение не открывается из сохранённой копии.');
  assert.equal((await assembler.request.get(api + 'assembly/assignments/' + assignment.id)).status(), 404);
  assert.equal((await assembler.request.get(productionUrl)).status(), 404);
  assert.equal((await assembler.request.get(partDrawingUrl)).status(), 404);
  assert.equal((await assembler.request.get(assemblyUrl)).status(), 404);
  if (values['assembly-feedback']) {
    assert.equal((await assembler.request.get(api + feedbackPath)).status(), 404);
    await dialog.getByText('Замечания и готовность', { exact: true }).click();
    await dialog.getByRole('button', { name: 'История замечаний для ' + worker, exact: true }).tap();
    await dialog.getByText(/Проверить крепление полки/u).waitFor();
    await dialog.getByText('Готовность отмечена', { exact: true }).first().waitFor();
    if (screenshots) await ownerPage.screenshot({ path: join(screenshots, `master-offline-feedback-${width}.png`), animations: 'disabled' });
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ scenario: 'cad-assignments', parts, firstLoginLinkPreserved: true,
    revocationRemovedViewer: true, localPng: true, assignedSheet: true, assignedDrawing: true, assignedAssemblyView: true,
    pinnedLabel: values['pinned-labels'] || undefined,
    scannedLabel: values['scan-labels'] || undefined,
    offlinePackage: values['offline-package'] || undefined,
    liveOfflineFallback: values['offline-package'] || undefined,
    liveOfflineLabel: values['offline-package'] || undefined,
    assemblyFeedback: values['assembly-feedback'] || undefined,
    offlineRetention: values['offline-retention'] || undefined,
    assemblyPush: values['assembly-push'] || undefined,
    encodedAssembly: values['encoded-assembly'] || undefined,
    width, unresolvedFasteners, status: 'passed' }));
} catch (error) {
  let message = error instanceof Error ? error.message : String(error);
  for (const value of [token, master, worker, masterPassword, temporary, chosen].filter(Boolean)) {
    message = message.replaceAll(value, '[данные скрыты]');
  }
  console.error(`Проверка «${phase}» завершилась ошибкой.\n${message}`);
  process.exitCode = 1;
} finally {
  await browser.close();
}
