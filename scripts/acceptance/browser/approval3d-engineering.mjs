// Проверка решения сотрудника в локальной веб-сборке с подменой HTTP.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { makeWorkshopB3dFixture } from '../fixtures/workshop-b3d.mjs';
import { compile, inspect } from '../../approval3d/geometry.mjs';
import { controlDimensions, verifyControls, verifyNoControls, verifyOffline } from './approval3d-controls.mjs';
import { verifySketch } from './approval3d-sketch.mjs';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, 'screenshots-dir': { type: 'string' } } });
const target = new URL(values['base-url']);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname));
const output = values['screenshots-dir'];
if (output) await mkdir(output, { recursive: true });

const revisions = [1, 2].map(number => ({ id: randomUUID(), number, note: 'Проверить комод', answer: 'Проверьте размеры' }));
const project = { id: randomUUID(), name: 'Комод с тремя ящиками', currentId: revisions[1].id, updatedAt: '2026-12-27T09:00:00Z' };
const endpoint = '/api/web/approval3d/projects/' + project.id;
const expected = { width: 1200, depth: 490.1254, height: 780 };
const measurements = { ...expected, drawers: 3, doors: 1, drawerDirection: 'front' };
function model(revision) {
  const first = revision.number === 1;
  const width = first ? 1200 : 1300;
  const depth = expected.depth - 30;
  // В первой редакции корпус уже заявленной ширины, на трёх ящиках ручки-кнопки,
  // у двух боковин волокна вдоль толщины.
  const scene = compile({
    name: project.name, size: [first ? width + 4 : width, 780, depth],
    materials: { oak: { color: '#b98352', texture: 'wood' } },
    cabinets: [{ id: 'cab', size: [width, 780, depth], body: 'oak', front: 'oak', plinth: 80, handle: 'bar',
      sections: [{ rows: [{ kind: 'door', shelves: 1 }] },
        { rows: [{ kind: 'drawer', count: 3, handle: first ? 'knob' : 'bar' }] }] }],
    overrides: first ? { 'cab.left': { grain: 'x' }, 'cab.right': { grain: 'x' } } : {},
    questions: [], assumptions: [],
  });
  if (!first) for (const part of scene.parts) part.radius ??= 0;
  if (!first) scene.controlDimensions = controlDimensions(scene);
  return { ...revision, scene, actual: { ...measurements, width } };
}

for (const revision of revisions) {
  const geometry = inspect(model(revision).scene);
  assert.deepEqual(geometry.errors, []);
  assert.equal(geometry.warnings.length, revision.number === 1 ? 1 : 0);
  if (revision.number === 1) assert.match(geometry.warnings[0], /^Проверьте габарит по оси X/);
}

const revisionId = revisions[0].id;
const engineering = endpoint + '/revisions/' + revisionId + '/engineering';
const reference = { name: 'local-reference.b3d', mimeType: 'application/octet-stream',
  buffer: makeWorkshopB3dFixture({ references: 1, omittedCuts: 0 }) };
const referenceSha256 = createHash('sha256').update(reference.buffer).digest('hex');
const otherReference = { ...reference, buffer: makeWorkshopB3dFixture({ panels: 2, references: 1, omittedCuts: 0 }) };
const otherHash = createHash('sha256').update(otherReference.buffer).digest('hex');
const invalidFile = { ...reference, buffer: Buffer.from('not a model') };
const candidateSha256 = 'a'.repeat(64);
const reportName = 'local-report.json';
const privateMessage = 'UNTRUSTED_REPORT_MESSAGE';
const localData = [reference.name, reportName, privateMessage, candidateSha256,
  ...[reference, otherReference, invalidFile].flatMap(file => [file.buffer.toString('latin1'), file.buffer.toString('base64')])];
const order = 'Тест-17';
const material = { uid: 400, expected: 'Декор А' };
const history = [];
const posts = [];
const keys = [];
let jobs = 0;
let jobDimensions = expected;
let forbidden = false;
let failOnce = false;
let loseReply = false;

function addDecision(input) {
  const decision = { ...input, id: randomUUID(), number: history.length + 1, revisionId, createdAt: project.updatedAt,
    questions: input.confirmed ? [] : ['Подтвердите размеры и открывание.'] };
  history.unshift(decision);
  return decision;
}

function result(items) {
  return { current: items[0] ?? null, history: items, releaseAllowed: false };
}

const browser = await chromium.launch({ executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', serviceWorkers: 'block' });
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() => localStorage.setItem('pero-theme', 'system'));
  const errors = [];
  const downloads = [];
  page.on('download', file => downloads.push(file.suggestedFilename()));
  page.on('pageerror', error => errors.push(error.message));
  const shot = async name => output && page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  const button = name => page.getByRole('button', { name, exact: true });
  await page.route('**/*', async route => {
    const req = route.request();
    const { origin, pathname, searchParams } = new URL(req.url());
    const data = [req.url(), req.postDataBuffer()?.toString('latin1'), JSON.stringify(req.headers())].join(' ');
    if (localData.some(secret => data.includes(secret))) {
      errors.push('Данные локальных файлов попали в запрос');
      return route.abort();
    }
    if (origin !== target.origin || (req.method() !== 'GET' && !(req.method() === 'POST' && pathname === engineering))) {
      errors.push('Запрос вне локального сценария ' + req.method() + ' ' + pathname);
      return route.abort();
    }
    if (!pathname.startsWith('/api/')) return route.continue();
    if (pathname === '/api/web/approval3d/models' && req.method() === 'GET') {
      return route.fulfill({ json: { profiles: [] } });
    }
    if (pathname === '/api/web/session') return route.fulfill({ json: { authenticated: true, demoAvailable: false } });
    if (pathname === '/api/web/approval3d/guest') {
      // Даже при ошибочной выдаче внутренних данных просмотр гостя не должен раскрывать замеры.
      const { scene } = model(revisions[0]);
      scene.controlDimensions = controlDimensions(scene);
      return route.fulfill({ json: { name: project.name, number: 1, scene, comments: [] } });
    }
    if (pathname === '/api/web/approval3d/guest/comments') return route.fulfill({ json: { comments: [] } });
    if (pathname === '/api/web/approval3d/projects') return route.fulfill({ json: { projects: [project] } });
    if (pathname === endpoint) {
      const current = revisions.find(r => r.id === searchParams.get('revisionId')) ?? revisions[1];
      return route.fulfill({ json: { project: { ...project, revisions, revision: model(current) } } });
    }
    if (pathname === engineering) {
      if (forbidden) return route.fulfill({ status: 403, json: { error: 'Доступ закрыт.' } });
      if (req.method() === 'POST') {
        keys.push(req.headers()['idempotency-key']);
        const body = req.postDataJSON();
        posts.push(body);
        const { expectedDecisionId, ...input } = body;
        if (failOnce) {
          failOnce = false;
          return route.fulfill({ status: 503, json: { error: 'Связь прервалась' } });
        }
        if (expectedDecisionId !== (history[0]?.id ?? null)) {
          return route.fulfill({ status: 409, json: { error: 'Другая запись' } });
        }
        addDecision(input);
        if (loseReply) {
          loseReply = false;
          return route.abort('failed');
        }
      }
      return route.fulfill({ json: result(history) });
    }
    if (pathname === endpoint + '/revisions/' + revisions[1].id + '/engineering' && req.method() === 'GET') {
      return route.fulfill({ json: result([]) });
    }
    const current = history[0];
    if (current?.confirmed && req.method() === 'GET' && pathname === engineering + '/' + current.id + '/job') {
      jobs++;
      return route.fulfill({ json: { version: 1, confirmed: true, revisionId, decisionId: current.id,
        referenceSha256: current.referenceSha256, material: current.material, dimensions: jobDimensions } });
    }
    errors.push('Неожиданный запрос ' + pathname);
    return route.fulfill({ status: 404, json: { error: 'Неизвестный запрос' } });
  });

  await page.goto(target.origin + '/?approval3d=1');
  await button('Проекты').waitFor();
  assert.equal(await button('БАЗИС').count(), 0, 'Без сохранённой редакции подтверждение недоступно');
  await button('Проекты').click();
  await page.getByRole('button', { name: /Комод с тремя ящиками/ }).click();
  const picker = page.getByRole('combobox', { name: 'Редакция модели' });
  const dialog = page.getByRole('dialog', { name: 'Проверка в БАЗИСе' });
  const orderField = dialog.getByLabel('Заказ', { exact: true });
  const checked = dialog.getByRole('checkbox', { name: 'Подтверждаю размеры и открывание' });
  const confirm = button('Подтвердить эталон');
  const download = button('Скачать задание');
  const close = () => dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
  async function openDecision() {
    await button('БАЗИС').click();
    await dialog.waitFor();
    await dialog.getByText(/Требует уточнений|Эталон подтверждён|Параметры подтверждены/).first().waitFor();
  }
  async function verifyLayout(name) {
    const { width, height } = page.viewportSize();
    const box = await dialog.boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height, name);
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), 'Горизонтальная прокрутка ' + name);
    assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
    if (await orderField.isVisible()) {
      const lines = await orderField.evaluate(input => {
        const text = [...input.labels[0].childNodes].find(node => node.textContent.trim() === 'Заказ');
        const range = document.createRange();
        range.selectNodeContents(text);
        return range.getClientRects().length;
      });
      assert.equal(lines, 1, 'Подпись «Заказ» разорвана на ' + width);
    }
    await shot(name + '-' + width);
  }

  await verifyControls(page, shot);
  const scenario = { page, dialog, endpoint: target.origin + endpoint, verifyLayout };
  await openDecision();
  await verifySketch({ ...scenario, revision: model(revisions[1]), close });
  await picker.selectOption(revisions[0].id);
  await page.getByText('Правка создаст новую редакцию на основе выбранной.').waitFor();
  await verifyNoControls(page);
  await shot('controls-legacy');
  const message = page.getByRole('textbox', { name: 'Сообщение' });
  await message.fill('Увеличь ширину до 1800 мм');
  await openDecision();
  assert.match(await dialog.innerText(), /Неотправленные правки/);
  assert.match(await dialog.innerText(), /Редакция 1/);
  assert.match(await dialog.innerText(), /1200 мм/);
  assert.match(await dialog.innerText(), /490,1254 мм/);
  assert.ok(!(await checked.isChecked()));
  assert.ok(await confirm.isDisabled());
  assert.equal(await download.count(), 0);
  await orderField.fill(order);
  await dialog.getByRole('radio', { name: 'Параметры изделия' }).check();
  const unsavedPanels = dialog.getByLabel('Панели и кромки');
  await unsavedPanels.fill('Проверить кромку на фасаде');
  await verifySketch({ ...scenario, revision: model(revisions[0]), otherId: revisions[1].id });
  assert.equal(await unsavedPanels.inputValue(), 'Проверить кромку на фасаде');
  await dialog.getByRole('radio', { name: 'Эталон', exact: true }).check();
  assert.equal(await orderField.inputValue(), order);
  assert.ok(!(await checked.isChecked()));
  assert.equal(posts.length, 0);
  assert.deepEqual(downloads, ['ЭСКИЗ-редакция-2.b3d', 'ЭСКИЗ-редакция-1.b3d']);
  await button('Сохранить черновик').click();
  await dialog.getByText(/История решений \(1\)/).waitFor();
  assert.deepEqual(posts, [{ expectedDecisionId: null, order, mode: 'reference', confirmed: false }]);
  const draft = history[0];
  await close();
  assert.equal(await message.inputValue(), 'Увеличь ширину до 1800 мм');
  await message.fill('');
  await openDecision();
  assert.equal(await orderField.inputValue(), order);
  await verifyLayout('draft');
  const file = dialog.getByLabel('Выбрать эталон .b3d');
  await file.setInputFiles(invalidFile);
  await dialog.getByText(/заголовок BZ85/).waitFor();
  assert.ok(await confirm.isDisabled());
  await file.setInputFiles(reference);
  await dialog.getByText(referenceSha256).first().waitFor();
  const replace = dialog.getByRole('checkbox', { name: 'Заменить материал панели' });
  const uid = dialog.getByLabel('UID панели');
  const decor = dialog.getByLabel('Новый материал');
  await replace.check();
  await uid.fill(String(material.uid));
  await decor.fill(material.expected);
  assert.ok(await confirm.isDisabled());
  await checked.check();
  await file.setInputFiles(reference);
  await dialog.getByText(referenceSha256).first().waitFor();
  assert.ok(await replace.isChecked(), 'Выбор того же файла сбросил замену материала');
  assert.equal(await uid.inputValue(), String(material.uid));
  assert.equal(await decor.inputValue(), material.expected);
  await file.setInputFiles(invalidFile);
  await button('Вернуть прежний эталон').waitFor();
  assert.ok(await confirm.isDisabled());
  assert.ok(await button('Сохранить черновик').isDisabled());
  await button('Вернуть прежний эталон').click();
  await dialog.getByText(referenceSha256).first().waitFor();
  assert.equal(await uid.inputValue(), String(material.uid));
  assert.equal(await decor.inputValue(), material.expected);
  assert.equal(posts.length, 1, 'Подтверждение требует отдельного действия');
  await verifyLayout('reference');
  await confirm.click();
  await download.waitFor();
  const confirmed = history[0];
  const input = { order, mode: 'reference', confirmed: true, measurements, referenceSha256, material };
  assert.deepEqual(posts[1], { expectedDecisionId: draft.id, ...input });
  assert.match(await dialog.innerText(), /Эталон подтверждён/);
  assert.match(await dialog.innerText(), /Нужна проверка в БАЗИСе/);
  const binding = { revisionId, decisionId: confirmed.id, referenceSha256 };
  const [job] = await Promise.all([page.waitForEvent('download'), download.click()]);
  assert.equal(jobs, 1);
  assert.deepEqual(JSON.parse(await readFile(await job.path(), 'utf8')), {
    version: 1, confirmed: true, ...binding, material, dimensions: expected,
  });

  // Синтетические счётчики для одной панели и одной установки из контрольного B3D.
  const counts = { objects: 4, panels: 1, butts: 0, cuts: 0, holes: 1, holeOwners: 1 };
  const check = { before: counts, after: counts, differences: 0, issues: 0, findings: [] };
  const dimensions = { expected, reference: expected, candidate: expected, toleranceMm: 0.001, status: 'matched' };
  const report = { ...binding, candidateSha256, status: 'matched', dimensions, releaseAllowed: false,
    physicalDrillingVerified: false, connectionsVerified: false, file: check, native: check, message: privateMessage };
  const readReport = data => dialog.getByLabel('Открыть локальный отчёт').setInputFiles({
    name: reportName, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)),
  });
  const matched = dialog.getByText('В отчёте указано совпадение проверенных данных.');
  await readReport({ ...report, decisionId: draft.id });
  await dialog.getByText(/Проверьте формат отчёта/).waitFor();
  assert.equal(await matched.count(), 0);
  await shot('rejected');
  await readReport({ ...report, status: 'different', file: { ...check, differences: 1 } });
  await dialog.getByText('В отчёте указаны расхождения.').waitFor();
  await readReport({ ...report, status: 'incomplete', native: undefined });
  await dialog.getByText('По отчёту проверка неполная.').waitFor();
  await dialog.getByText(/Нет протоколов повторного открытия/).waitFor();
  await readReport({ ...report, dimensions: undefined });
  await dialog.getByText(/Скачайте новое задание/).waitFor();
  assert.equal(await matched.count(), 0);
  const wrong = { ...expected, depth: 478.1254 };
  await readReport({ ...report, dimensions: { ...dimensions, candidate: wrong } });
  await dialog.getByText(/Проверьте формат отчёта/).waitFor();
  assert.equal(await matched.count(), 0);
  const partialCounts = { ...counts, objects: 9, panels: 5 };
  await readReport({ ...report, status: 'incomplete', file: { ...check, before: partialCounts, after: partialCounts },
    native: undefined, dimensions: { ...dimensions, candidate: undefined, status: 'incomplete',
      candidatePanels: { width: 1184.5, depth: 460.125, height: 780, measured: 3, total: 5 },
    } });
  await dialog.getByText('По отчёту проверка неполная.').waitFor();
  const sizes = dialog.getByRole('region', { name: 'Габариты, мм' });
  assert.equal(await sizes.getByText('Нет данных', { exact: true }).count(), 3);
  const panels = dialog.getByRole('region', { name: 'По контурам панелей' });
  assert.match(await panels.innerText(), /Копия.+3 из 5/s);
  assert.match(await panels.innerText(), /1184,5.+460,125.+780/s);
  assert.match(await panels.innerText(), /Без учёта кромок, выборок и фурнитуры/);
  assert.equal(await dialog.locator('.engineering-delta').count(), 0);
  assert.equal(await matched.count(), 0);
  for (const scheme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, scheme);
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      await panels.evaluate(el => el.scrollIntoView({ block: 'center' }));
      await verifyLayout('incomplete-' + scheme);
    }
  }
  await readReport({ ...report, status: 'different', dimensions: {
    ...dimensions, status: 'different', reference: wrong, candidate: { ...wrong, width: 1201.2345678901234 },
  } });
  await dialog.getByText('В отчёте указаны расхождения.').waitFor();
  assert.equal(await matched.count(), 0);
  assert.equal(await panels.count(), 0);
  assert.equal(await sizes.getByText('490,1254', { exact: true }).count(), 1);
  assert.equal(await sizes.getByText('478,1254', { exact: true }).count(), 2);
  assert.equal(await sizes.getByText('−12', { exact: true }).count(), 2);
  assert.equal(await sizes.getByText('1201,234568', { exact: true }).getAttribute('title'),
    String(1201.2345678901234).replace('.', ','));
  assert.equal(await sizes.getByText('+1,234568', { exact: true }).count(), 1);
  assert.ok(!(await dialog.innerText()).includes(privateMessage));
  for (const scheme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, scheme);
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      await sizes.evaluate(el => el.parentElement.scrollIntoView({ block: 'start' }));
      await dialog.evaluate(el => el.scrollBy(0, -68));
      assert.ok(await sizes.evaluate(el => [...el.querySelectorAll('dt, dd, span')].every(cell =>
        cell.scrollWidth <= cell.clientWidth)), 'Обрезан размер на ' + width);
      if (width === 1440) {
        const offsets = await sizes.getByText('Копия', { exact: true })
          .evaluateAll(rows => rows.map(row => row.getBoundingClientRect().top));
        assert.equal(new Set(offsets).size, 1, 'Строки замеров копии выровнены между осями');
      }
      await verifyLayout('different-' + scheme);
    }
  }
  await readReport(report);
  await matched.waitFor();
  assert.match(await dialog.innerText(), /Физическая присадка не подтверждена/);
  assert.match(await sizes.innerText(), /0,001 мм/);
  assert.match(await dialog.innerText(), /Выпуск в цех заблокирован/);
  assert.ok(!(await dialog.innerText()).includes(privateMessage));
  assert.equal(posts.length, 2);
  await verifyLayout('report');

  jobDimensions = { ...expected, depth: 490.125 };
  page.once('download', () => errors.push('Скачано задание с округлённым замером'));
  await download.click();
  await dialog.getByText(/Решение изменилось/).waitFor();
  assert.equal(await matched.count(), 0);
  assert.equal(await download.count(), 0);
  jobDimensions = expected;
  await button('Обновить').click();
  await download.waitFor();
  await readReport(report);
  await matched.waitFor();

  // Между чтением и отзывом другой сотрудник сохранил ещё одно решение.
  const concurrent = addDecision({ ...input, comment: 'Изменено в другом окне' });
  await button('Снять подтверждение').click();
  await dialog.getByText(/Решение изменилось/).waitFor();
  assert.equal(history[0], concurrent);
  assert.equal(posts[2].expectedDecisionId, confirmed.id);
  await shot('conflict');
  await button('Обновить').click();
  await dialog.getByText(concurrent.comment).first().waitFor();
  assert.equal(await matched.count(), 0, 'Отчёт сбрасывается при смене решения');
  await button('Снять подтверждение').click();
  await dialog.getByText(/История решений \(4\)/).waitFor();
  assert.equal(posts[3].expectedDecisionId, concurrent.id);
  assert.equal(posts[3].confirmed, false);
  assert.ok(!posts[3].measurements);
  assert.equal(await download.count(), 0);
  assert.ok(!(await checked.isChecked()));
  await dialog.getByText(/История решений \(4\)/).click();
  await dialog.getByText(/№2 Эталон подтверждён/).click();
  await dialog.getByText(referenceSha256).last().scrollIntoViewIfNeeded();
  await verifyLayout('revoked');
  await close();

  await picker.selectOption(revisions[1].id);
  await page.getByText('Правка создаст новую редакцию на основе выбранной.').waitFor({ state: 'hidden' });
  const restored = button('Контрольные размеры');
  await restored.waitFor();
  assert.equal(await restored.getAttribute('aria-pressed'), 'false');
  await openDecision();
  assert.match(await dialog.innerText(), /Редакция 2/);
  assert.match(await dialog.innerText(), /1300 мм/);
  assert.equal(await orderField.inputValue(), '');
  assert.ok(!(await checked.isChecked()));
  assert.ok(!(await dialog.innerText()).includes(referenceSha256));
  assert.equal(await download.count(), 0);
  await close();

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await picker.selectOption(revisionId);
  await page.getByText('Правка создаст новую редакцию на основе выбранной.').waitFor();
  const details = { panels: 'ЛДСП 18 мм, кромка 1 мм', hardware: 'Полное выдвижение', connections: 'Шканты', drilling: 'По чертежу 3' };
  for (const [width, height] of [[390, 844], [320, 844], [844, 390], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    if (await button('Чат').isVisible()) await button('Чат').click();
    await button('БАЗИС').waitFor();
    assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
    await shot('chat-' + width);
    await openDecision();
    assert.equal(await orderField.inputValue(), order);
    await verifyLayout('dark');
    await dialog.getByRole('radio', { name: 'Параметры изделия' }).check();
    const parameters = button('Подтвердить параметры');
    await checked.check();
    await dialog.getByLabel('Панели и кромки').fill(details.panels);
    await dialog.getByLabel('Фурнитура и ход').fill(details.hardware);
    await dialog.getByLabel('Крепления и соединения').fill(details.connections);
    assert.ok(await parameters.isDisabled());
    await dialog.getByLabel('Схема присадки').fill(details.drilling);
    assert.ok(await parameters.isEnabled());
    await parameters.scrollIntoViewIfNeeded();
    await verifyLayout('parameters');
    if (width === 1440) {
      const expectedDecisionId = history[0].id;
      await parameters.click();
      await dialog.getByText('Параметры подтверждены', { exact: true }).waitFor();
      assert.deepEqual(posts[4], { expectedDecisionId, mode: 'parameters', confirmed: true, order,
        comment: concurrent.comment, measurements, details });
      assert.equal(await download.count(), 0);
      await verifyLayout('confirmed-parameters');
    }
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  }
  const localDetails = {
    panels: 'Боковины 18 мм, фасады 19 мм, кромка 2 мм по периметру. За дверцей две полки.',
    hardware: 'Направляющие скрытого монтажа, полный ход 400 мм. Створка на двух петлях 110°.',
    connections: 'Соединить крышку с боковинами эксцентриками. Заднюю стенку установить в паз.',
    drilling: 'Шканты диаметром 8 мм, глубина 12 мм. Центры на расстоянии 37 мм от края.',
  };
  const fields = { panels: 'Панели и кромки', hardware: 'Фурнитура и ход',
    connections: 'Крепления и соединения', drilling: 'Схема присадки' };
  const comment = dialog.getByRole('textbox', { name: /Комментарий/ });
  const restore = button('Вернуть мой ввод');
  const newMaterial = { uid: 401, expected: 'Декор Б' };
  for (const status of [409, 503]) for (const mode of ['parameters', 'reference']) {
    const usesFile = mode === 'reference';
    const submit = usesFile ? confirm : button('Подтвердить параметры');
    const baseId = history[0].id;
    const sent = posts.length;
    const change = {
      order: 'Пробный-' + status, mode, confirmed: true, measurements, comment: 'Моя правка ' + (sent + 1),
      ...(usesFile ? { referenceSha256: otherHash, material: newMaterial } : { details: localDetails }),
    };
    await openDecision();
    await button('Изменить решение').click();
    await orderField.fill(change.order);
    await comment.fill(change.comment);
    if (usesFile) {
      await dialog.getByRole('radio', { name: 'Эталон', exact: true }).check();
      await file.setInputFiles(reference);
      await replace.check();
      await uid.fill(String(material.uid));
      await decor.fill(material.expected);
      // Имя файла прежнее, байты и хеш изменились.
      await file.setInputFiles(otherReference);
      await dialog.getByText(/Эталон изменился. Укажите замену материала заново/).waitFor();
      assert.ok(!await replace.isChecked());
      await replace.check();
      assert.equal(await uid.inputValue(), '');
      assert.equal(await decor.inputValue(), '');
      await uid.fill(String(newMaterial.uid));
      await decor.fill(newMaterial.expected);
    } else {
      await dialog.getByRole('radio', { name: 'Параметры изделия' }).check();
      for (const [key, title] of Object.entries(fields)) await dialog.getByLabel(title).fill(localDetails[key]);
    }
    await checked.check();
    if (status === 409) addDecision({ ...input, comment: 'Изменено до записи ' + (sent + 1) });
    else failOnce = true;
    const latest = history[0];
    await submit.click();
    await dialog.getByText(status === 409 ? /Решение изменилось/ : /Результат сохранения неизвестен/).waitFor();
    assert.ok(await submit.isDisabled());
    assert.deepEqual(posts[sent], { ...change, expectedDecisionId: baseId });
    await button('Обновить').click();
    await restore.waitFor();
    assert.ok((await dialog.innerText()).includes(latest.comment));
    await verifyLayout('refresh-' + status + '-' + mode);
    await restore.click();
    assert.equal(await orderField.inputValue(), change.order);
    assert.equal(await comment.inputValue(), change.comment);
    assert.ok(!await checked.isChecked());
    assert.ok(await submit.isDisabled());
    if (usesFile) {
      assert.ok((await dialog.innerText()).includes(otherHash));
      assert.equal(await uid.inputValue(), String(newMaterial.uid));
      assert.equal(await decor.inputValue(), newMaterial.expected);
    } else {
      for (const [key, title] of Object.entries(fields)) assert.equal(await dialog.getByLabel(title).inputValue(), localDetails[key]);
    }
    assert.equal(posts.length, sent + 1, 'Обновление и восстановление ввода не должны повторять запись');
    assert.equal(history[0], latest);
    await checked.check();
    await submit.click();
    await button('Изменить решение').waitFor();
    assert.deepEqual(posts[sent + 1], { ...change, expectedDecisionId: latest.id });
    assert.equal(keys[sent] === keys[sent + 1], status === 503, 'У повтора без изменений сохраняется ключ');
    await close();
  }
  // Запись уже принята. Ответ потерялся до того, как браузер его получил.
  await openDecision();
  await button('Изменить решение').click();
  const savedComment = 'Сверено до потери связи';
  await comment.fill(savedComment);
  await checked.check();
  const before = history.length;
  loseReply = true;
  await confirm.click();
  await dialog.getByText(/Результат сохранения неизвестен/).waitFor();
  assert.equal(history.length, before + 1);
  await close();
  await openDecision();
  await restore.waitFor();
  assert.ok((await dialog.innerText()).includes(savedComment));
  await button('Отменить ввод').click();
  await download.waitFor();
  assert.equal(history.length, before + 1);
  assert.equal(history[0].comment, savedComment);
  await close();

  forbidden = true;
  await button('БАЗИС').click();
  await dialog.getByText('Нет доступа к этой редакции.').waitFor();
  assert.equal(await dialog.locator('.approval-sketch').count(), 0);
  assert.equal(await orderField.count(), 0);
  assert.equal(await download.count(), 0);
  assert.ok(!(await dialog.innerText()).includes(order));
  await shot('forbidden');
  await page.goto(target.origin + '/#approval3d=' + 'a'.repeat(43));
  await page.getByText('Редакция 1', { exact: true }).waitFor();
  await button('Отправить комментарий').waitFor();
  await verifyNoControls(page);
  await button('Размеры').click();
  await page.getByText('Ширина ≈1204 мм').waitFor();
  await button('Размеры').click();
  assert.equal(await button('БАЗИС').count(), 0);
  assert.equal(await page.locator('.approval-sketch, a[download]').count(), 0);
  assert.doesNotMatch(await page.locator('main').textContent(), /B3D/i);
  await shot('guest');
  assert.equal(downloads.length, 3, 'Два эскиза и одно задание');
  assert.equal(posts.length, 14);
  assert.equal(new Set(keys).size, posts.length - 2);
  for (const key of keys) assert.match(key, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
  assert.equal(jobs, 2);
  assert.deepEqual(errors, []);
  await verifyOffline(browser, model(revisions[1]).scene, output);
  console.log('Проверены редакции, контрольные размеры на сайте и в автономном HTML, эскизы B3D, доступ гостя, черновик, эталон, задание, локальный отчёт, отзыв и восстановление ввода после сбоя.');
} finally {
  await browser.close();
}
