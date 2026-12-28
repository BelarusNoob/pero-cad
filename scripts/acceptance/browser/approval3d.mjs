// Локальная приёмка интерфейса с предсказуемыми ответами API. Реальные WebGL, компилятор геометрии и выбор файлов.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { compile, overallSize } from '../../approval3d/geometry.mjs';
import { measureLayout } from '../../approval3d/geometry-layout.mjs';
import { recipeSpec } from '../../approval3d/recipe.mjs';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, 'screenshots-dir': { type: 'string' } } });
const target = new URL(values['base-url']);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname));
const output = values['screenshots-dir'];
if (output) await mkdir(output, { recursive: true });

const question = 'Подтвердите глубину 460 мм и три ящика справа.';
const spec = {
  name: 'Комод с дубовыми фасадами, тремя ящиками и распашной дверцей для гостиной', size: [1200, 780, 460],
  dimensionSources: { width: 'confirmed', depth: 'assumed', height: 'assumed' },
  materials: { oak: { color: '#b98352', texture: 'wood' }, moss: { color: '#536955', texture: 'plain' } },
  cabinets: [{ id: 'cab', body: 'oak', front: 'oak', plinth: 80, handle: 'bar',
    sections: [{ rows: [{ kind: 'door', shelves: 1, material: 'moss' }] }, { rows: [{ kind: 'drawer', count: 3 }] }] }],
  questions: [question], assumptions: ['За дверью одна полка.'],
};
const first = { id: 'r1', number: 1, note: 'Сделай комод шириной 1200 мм.', answer: 'За дверью одна полка.\n' + question };
const second = { id: 'r2', number: 2, quick: true, note: 'Увеличь только ширину до 1300 мм.', answer: 'Увеличил ширину, глубину и высоту сохранил.' };
const fast = { ...first, id: 'fast', quick: true };
const normalEdit = { ...second, id: 'normal', number: 2, quick: undefined };
const submissions = [];
const recipe = { name: 'Тумба с двумя ящиками', kind: 'case', size: [800, 900, 450], top: 'overhang',
  bands: [{ columns: [{ type: 'drawers', count: 2, handle: 'bar' }] }] };
function cabinetProject(requirements) {
  const revisions = [{ id: 'cab1', number: 1, note: 'Импорт модели', answer: 'Проверьте габариты тумбы.' }];
  const model = structuredClone(recipe);
  if (requirements) {
    revisions.push({ id: 'cab2', number: 2, note: 'Уточнение замеров', answer: 'Пересчитал размеры без ИИ.' });
    model.size = [requirements.width, requirements.height, requirements.depth];
    model.dimensionSources = { width: 'confirmed', height: 'confirmed', depth: 'confirmed' };
  }
  const scene = compile(recipeSpec(model));
  const [width, height, depth] = overallSize(scene);
  const revision = revisions.at(-1);
  return { id: 'cabinet', name: recipe.name, currentId: revision.id, revisions,
    revision: { ...revision, scene, requirements, canResize: true,
      actual: { width, height, depth, drawers: 2, doors: 0, drawerDirection: 'front' } } };
}
const layout = { drawerRows: [1, 1, 1], doorRows: [1], handles: 4, openCells: 0 };
const comparison = { width: 1300, depth: 490, drawers: 3, drawerDirection: 'front', ...layout };
const conflict = 'Ширина — задано 1200.5 мм, по модели 1200 мм.\nЧисло створок — задано 0, по модели 1.';
function project(revisionId, revisions = submissions.length > 1 ? [first, second] : [first], id = 'p1') {
  const revision = revisions.find(item => item.id === revisionId) ?? revisions.at(-1);
  const updated = revision.number === 2;
  const scene = compile(updated ? { ...spec, size: [1300, 780, 460],
    dimensionSources: { ...spec.dimensionSources, depth: 'calculated' } } : id === 'imported' ? submissions.at(-1).importSpec : spec);
  const requirements = updated ? comparison : id === 'p1' ? undefined : submissions.at(-1).requirements;
  return { id, name: spec.name, currentId: revisions.at(-1).id, updatedAt: '2026-12-27T09:00:00Z',
    revisions, revision: { ...revision, scene, requirements,
      layout: id === 'p1' && !updated ? { drawerRows: layout.drawerRows } : measureLayout(scene),
      actual: { width: updated ? 1300 : 1200, depth: 490, height: 780, drawers: 3, doors: 1, drawerDirection: 'front' },
      changes: updated ? { added: 0, removed: 0, geometry: 17, finish: 0, motions: 1 } : undefined,
    } };
}

const browser = await chromium.launch({ executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(20_000);
  const errors = [];
  await page.addInitScript(() => localStorage.setItem('pero-theme', 'system'));
  let failOnce = false;
  page.on('pageerror', error => errors.push(error.message));
  const shot = async name => output && page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  const button = name => page.getByRole('button', { name, exact: true });
  await page.route('**/api/web/**', async route => {
    const req = route.request();
    const { pathname, searchParams } = new URL(req.url());
    if (pathname === '/api/web/session') return route.fulfill({ json: { authenticated: true, demoAvailable: false } });
    if (pathname === '/api/web/approval3d/models' && req.method() === 'GET') {
      return route.fulfill({ json: { profiles: [] } });
    }
    if (pathname === '/api/web/approval3d/projects') {
      const { id, name, currentId, updatedAt } = project();
      return route.fulfill({ json: { projects: submissions.length ? [{ id, name, currentId, updatedAt }] : [] } });
    }
    if (pathname === '/api/web/approval3d/turn' && req.method() === 'POST') {
      submissions.push({ key: req.headers()['idempotency-key'], ...req.postDataJSON() });
      if (failOnce) {
        failOnce = false;
        return route.fulfill({ status: 503, json: { error: 'Сервис временно недоступен.' } });
      }
      const { importRecipe, importSpec, projectId, quick, requirements } = submissions.at(-1);
      if (requirements?.doors === 0) return route.fulfill({ status: 422, json: { error: conflict } });
      if (importRecipe || projectId === 'cabinet') return route.fulfill({ json: { project: cabinetProject(requirements) } });
      if (importSpec) return route.fulfill({ json: { project: project(null, [{ ...first, note: 'Импорт модели' }], 'imported') } });
      if (projectId === 'fast-project') return route.fulfill({ json: { project: project(null, [fast, normalEdit], projectId) } });
      if (!projectId && quick) return route.fulfill({ json: { project: project(null, [fast], 'fast-project') } });
      return route.fulfill({ json: { project: project() } });
    }
    if (pathname === '/api/web/approval3d/projects/p1') {
      return route.fulfill({ json: { project: project(searchParams.get('revisionId')) } });
    }
    return route.fulfill({ status: 404, json: { error: 'Неизвестный запрос' } });
  });

  await page.goto(target.origin);
  await button('Загрузить модель').waitFor();
  await shot('home');
  await button('Мебель по фото').click();
  await page.waitForURL('**/?approval3d=1');
  await button('Добавить фото').waitFor();
  await page.getByText('Загружаем модели ИИ…').waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('combobox', { name: 'Модель ИИ' }).count(), 0);
  assert.equal(submissions.length, 0, 'Открытие списка не отправляет задания');
  assert.ok(await button('Модель').isVisible(), 'Для открытия готового файла есть кнопка «Модель»');
  assert.match(await button('Модель').getAttribute('title'), /spec\.json.*recipe\.json/);
  const importHint = page.getByText(/Есть готовый эскиз/);
  assert.ok(await importHint.isVisible());
  const quick = page.getByRole('switch', { name: 'Быстрый черновик', exact: true });
  assert.ok(await quick.isVisible(), 'Сотруднику доступен выбор быстрого черновика до отправки задания');
  assert.equal(await quick.isChecked(), false, 'По умолчанию выбран обычный режим');
  await shot('start');
  const parameters = page.getByRole('button', { name: /Параметры/ });
  const widthInput = page.getByLabel('Ширина, мм');
  const depthInput = page.getByLabel('Глубина с ручками, мм');
  const drawers = page.getByLabel('Число ящиков');
  const drawerRows = page.getByLabel('Ящики по рядам');
  const doorRows = page.getByLabel('Створки по рядам');
  const handles = page.getByLabel('Ручки', { exact: true });
  const openCells = page.getByLabel('Открытые ячейки', { exact: true });
  const openColumns = page.getByLabel('Ячейки по столбцам');
  const layoutToggle = page.getByText('Ряды, ручки и ячейки', { exact: true });
  const direction = page.getByLabel('Выдвижение ящиков');
  const dialog = page.getByRole('dialog', { name: 'Параметры изделия' });
  assert.ok(await parameters.isVisible(), 'Сотрудник может задать параметры до отправки задания');

  const photo = { name: 'комод.png', mimeType: 'image/png', buffer: await page.screenshot() };
  const photos = page.getByLabel('Фотографии изделия');
  const message = page.getByRole('textbox', { name: 'Сообщение' });
  await photos.setInputFiles([photo, { ...photo, name: 'вид сбоку.png' }]);
  await message.fill(first.note);
  await button('Отправить').click();
  await page.getByRole('log').getByText(question, { exact: false }).waitFor();
  await page.getByLabel('Трёхмерная модель').waitFor().catch(async error => {
    await shot('failed');
    console.log(await page.locator('body').innerText(), errors);
    throw error;
  });
  assert.equal(submissions.length, 1);
  assert.ok(await page.getByText('Эскиз для согласования', { exact: true }).isVisible(),
    'Назначение модели видно сотруднику без открытия дополнительных окон');
  await button('Черновик').click();
  await page.getByRole('dialog', { name: 'Черновик модели' })
    .getByText('Перед изготовлением отдельно проверьте конструкцию, детали и фурнитуру.').waitFor();
  await shot('draft');
  await page.keyboard.press('Escape');
  assert.match(submissions[0].key, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
  assert.equal(submissions[0].instruction, first.note);
  assert.ok(!Object.hasOwn(submissions[0], 'requirements'), 'Для черновика замеры необязательны');
  assert.ok(!Object.hasOwn(submissions[0], 'quick'), 'Обычное задание сохраняет прежний формат');
  assert.equal(submissions[0].images.length, 2);
  assert.deepEqual(submissions[0].images[0], { name: photo.name, mime: 'image/png', data: photo.buffer.toString('base64') });
  await button('Размеры').click();
  await page.getByText('Ширина 1200 мм', { exact: true }).waitFor();
  await page.getByText('Глубина без ручек ≈460 мм, с ручками ≈490 мм').waitFor();
  await shot('model');
  const stage = await page.getByLabel('Трёхмерная модель').boundingBox();
  await page.mouse.click(stage.x + stage.width * 0.39, stage.y + stage.height * 0.49);
  await button('Закрыть всё').click();

  assert.ok(await button('Отправить').isDisabled());
  await parameters.click();
  const rows = dialog.getByRole('row');
  const cells = label => rows.filter({ hasText: label }).getByRole('cell').allInnerTexts();
  await rows.first().waitFor();
  assert.deepEqual(await cells('Ящики по рядам'), ['Не задано', '1, 1, 1'], 'В ранней редакции видна измеренная раскладка');
  assert.deepEqual(await cells('Ручки'), ['Не задано', 'Неясно'], 'Неопределённое число ручек не подменяем нулём');
  assert.deepEqual(await cells('Ячейки по столбцам'), [], 'В старой редакции нет сведений о столбцах');
  await button('Изменить параметры').click();
  assert.doesNotMatch(await dialog.innerText(), /без ИИ/i, 'Старая редакция не обещает локального пересчёта');
  await widthInput.fill('1300');
  await depthInput.fill('490');
  await drawers.fill('3');
  await direction.selectOption('front');
  await layoutToggle.click();
  await drawerRows.fill('1, 1 1');
  await doorRows.fill('1');
  await handles.fill('4');
  await openCells.fill('0');
  await button('Применить').click();
  assert.ok(await button('Отправить').isEnabled(), 'Сотрудник может исправить параметры без дополнительного сообщения');
  await quick.focus();
  await page.keyboard.press('Space');
  assert.ok(await quick.isChecked());
  await page.getByText('Сверьте конструкцию и размеры с исходником.', { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('.photo-quick').innerText(), /GLM|DeepSeek|GPT/i);
  assert.equal(submissions.length, 1, 'Смена режима не отправляет задания');
  await shot('quick-desktop');
  await button('Отправить').click();
  await page.getByText(second.answer).waitFor();
  await page.getByText(/^1300 × 490 × ≈780 мм/).waitFor();
  assert.equal(submissions[1].projectId, 'p1');
  assert.equal(submissions[1].baseRevisionId, 'r1');
  assert.equal(submissions[1].quick, true);
  assert.equal(submissions[1].instruction, '');
  assert.ok(await button('Отправить').isDisabled(), 'Повтор сохранённых параметров не создаёт правку');
  assert.deepEqual(submissions[1].requirements, comparison);
  await parameters.click();
  await rows.first().waitFor();
  assert.deepEqual(await rows.first().getByRole('columnheader').allInnerTexts(), ['Параметр', 'Задано', 'По модели']);
  assert.deepEqual(await rows.filter({ hasText: 'Высота' }).getByRole('cell').allInnerTexts(), ['Не задано', '780 мм']);
  assert.deepEqual(await rows.filter({ hasText: 'Глубина' }).getByRole('cell').allInnerTexts(), ['490 мм', '490 мм']);
  assert.deepEqual(await cells('Ящики по рядам'), ['1, 1, 1', '1, 1, 1']);
  assert.deepEqual(await cells('Створки по рядам'), ['1', '1']);
  assert.deepEqual(await cells('Число створок'), ['1\nпо рядам', '1']);
  assert.deepEqual(await cells('Ручки'), ['4', '4']);
  assert.deepEqual(await cells('Открытые ячейки'), ['0', '0']);
  assert.deepEqual(await cells('Ячейки по столбцам'), ['Не задано', '0'], 'Модель без открытых столбцов');
  assert.match(await dialog.innerText(), /Деталей с новой геометрией\s+17/u);
  await shot('comparison');
  await button('Изменить параметры').click();
  await drawerRows.fill('1 1 1');
  await button('Применить').click();
  assert.ok(await button('Отправить').isDisabled(), 'Повтор тех же рядов не создаёт правку');
  await parameters.click();
  await button('Изменить параметры').click();
  await drawerRows.fill('');
  await button('Применить').click();
  await dialog.getByRole('alert').waitFor();
  await drawerRows.fill('3 2');
  await button('Применить').click();
  assert.match(await dialog.getByRole('alert').innerText(), /5.+3/);
  await drawerRows.fill('2 1');
  await button('Применить').click();
  assert.ok(await button('Отправить').isEnabled(), 'Изменение только рядов можно отправить без текста');
  await page.getByText(/Ящики по рядам сверху вниз 2, 1/).waitFor();
  await parameters.click();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.matches('button') && document.activeElement.textContent.includes('Параметры'));
  assert.ok(await quick.isChecked(), 'Следующая правка сохраняет выбранный режим');
  assert.notEqual(submissions[1].key, submissions[0].key);
  await page.getByRole('combobox', { name: 'Редакция модели' }).selectOption('r1');
  await page.getByText(/^1200 × ≈490 × ≈780 мм/).waitFor();
  assert.equal(await quick.isChecked(), false, 'Ранняя редакция без признака quick использует обычный режим');
  await parameters.click();
  await button('Изменить параметры').click();
  assert.equal(await widthInput.inputValue(), '', 'Параметры поздней редакции не переносятся в раннюю');
  await layoutToggle.click();
  assert.equal(await drawerRows.inputValue(), '');
  assert.equal(await handles.inputValue(), '');
  await page.keyboard.press('Escape');
  assert.equal(await page.getByLabel('Трёхмерная модель').count(), 1);
  await button('Новое изделие').click();
  await button('Проекты').click();
  await page.getByRole('button', { name: /Комод с дубовыми фасадами/ }).click();
  await page.getByText(/^1300 × 490 × ≈780 мм/).waitFor();
  assert.ok(await quick.isChecked(), 'При открытии из истории восстанавливается режим текущей редакции');
  const canvas = page.getByLabel('Трёхмерная модель');
  await button('Размеры').click();
  await page.getByText('Ширина 1300 мм').waitFor();
  for (const [width, height] of [[390, 844], [320, 844], [844, 390], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    await canvas.waitFor();
    await page.waitForFunction(() => document.querySelector('canvas').width === document.querySelector('canvas').clientWidth);
    assert.ok((await canvas.boundingBox()).width >= width * 0.64);
    assert.ok((await canvas.boundingBox()).height >= height * 0.36);
    assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
    const heading = page.getByRole('heading', { name: spec.name, exact: true });
    assert.ok(await heading.evaluate(node => node.scrollHeight <= node.clientHeight + 1), 'Заголовок обрезан на ' + width);
    const scope = await page.getByText('Эскиз для согласования', { exact: true }).boundingBox();
    assert.ok(scope.y + scope.height <= (await canvas.boundingBox()).y + 1);
    const sizes = await page.getByLabel('Габариты').locator('text').evaluateAll(nodes =>
      nodes.map(node => node.getBoundingClientRect().toJSON()));
    assert.equal(sizes.length, 3);
    for (const [i, a] of sizes.entries()) for (const b of sizes.slice(i + 1)) {
      assert.ok(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top,
        'Подписи размеров перекрываются на ' + width);
    }
    await shot('model-' + width);
    if (width <= 844) await button('Чат').click();
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, colorScheme);
      await parameters.click();
      assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      await rows.filter({ hasText: 'Ячейки по столбцам' }).scrollIntoViewIfNeeded();
      await shot('comparison-' + width + '-' + colorScheme);
      await button('Изменить параметры').click();
      assert.equal(await widthInput.inputValue(), '1300');
      assert.equal(await direction.inputValue(), 'front');
      assert.equal(await drawerRows.inputValue(), '1, 1, 1');
      assert.equal(await openCells.inputValue(), '0');
      await doorRows.fill('4 2 2');
      await dialog.getByText('Всего 8', { exact: true }).waitFor();
      await button('Применить').scrollIntoViewIfNeeded();
      assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      await shot('parameters-' + width + '-' + colorScheme);
      await drawerRows.fill('4 2 2');
      await layoutToggle.click();
      await button('Применить').click();
      const error = dialog.getByRole('alert');
      await error.waitFor();
      assert.match(await error.innerText(), /8.+3/);
      assert.ok(await drawerRows.evaluate(el => el === document.activeElement));
      await page.waitForFunction(() => {
        const notice = document.querySelector('[role=dialog] [role=alert]');
        if (!notice) return false;
        const box = notice.getBoundingClientRect();
        return box.bottom <= innerHeight && document.elementFromPoint(box.x + 2, box.y + 2) === notice;
      });
      if (colorScheme === 'light') await shot('rows-error-' + width);
      await widthInput.fill('');
      await button('Применить').click();
      await dialog.getByRole('alert').waitFor();
      await widthInput.fill('1300');
      await drawers.fill('0');
      assert.ok(await direction.isDisabled());
      await page.keyboard.press('Escape');
      assert.ok(await quick.isChecked());
    }
    await page.emulateMedia({ colorScheme: 'light' });
    if (width <= 844) {
      await message.fill('Измени только левый фасад');
      if (width === 320) {
        await quick.click();
        assert.equal(await quick.isChecked(), false);
        await quick.click();
        assert.ok(await quick.isChecked());
      }
      await shot('chat-' + width);
      await button('3D').click();
    }
  }
  assert.equal(await message.inputValue(), 'Измени только левый фасад');
  await page.getByRole('combobox', { name: 'Редакция модели' }).selectOption('r1');
  await page.getByText(/^1200 × ≈490 × ≈780 мм/).waitFor();
  await message.fill(second.note);
  await quick.press('Space');
  failOnce = true;
  await button('Отправить').click();
  await page.getByText('Сервис временно недоступен.').waitFor();
  assert.equal(await message.inputValue(), second.note);
  assert.ok(await quick.isChecked(), 'При ошибке не теряется режим задания');
  await button('Отправить').click();
  await page.getByText(/^1300 × 490 × ≈780 мм/).waitFor();
  assert.equal(submissions[2].baseRevisionId, 'r1');
  assert.equal(submissions[2].quick, true);
  assert.deepEqual(submissions[3], submissions[2]);
  await button('Новое изделие').click();
  assert.equal(await quick.isChecked(), false, 'Новое изделие всегда начинается в обычном режиме');
  await photos.setInputFiles(Array(5).fill(photo));
  await page.getByText(/не более четырёх изображений/).waitFor();
  assert.ok(await button('Отправить').isDisabled());
  await quick.press('Space');
  const withShelves = structuredClone(spec);
  withShelves.cabinets[0].sections.push({ rows: [{ kind: 'open', count: 3 }] }, { rows: [{ kind: 'open' }] });
  await page.getByLabel('Файл модели').setInputFiles({
    name: 'spec.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(withShelves)),
  });
  assert.equal(await quick.count(), 0, 'У импорта нет переключателя режима');
  await parameters.click();
  await depthInput.fill('490');
  await layoutToggle.click();
  await handles.fill('4');
  await openColumns.fill('3 1');
  await openCells.fill('5');
  await button('Применить').click();
  assert.match(await dialog.getByRole('alert').innerText(), /столбцам.+4.+5/);
  await openCells.fill('');
  await button('Применить').click();
  await button('Отправить').click();
  await canvas.waitFor();
  assert.deepEqual(submissions[4].importSpec, withShelves);
  assert.deepEqual(submissions[4].requirements, { depth: 490, handles: 4, openColumns: [3, 1] });
  assert.equal(submissions[4].instruction, '');
  assert.ok(!Object.hasOwn(submissions[4], 'quick'));
  assert.equal(await quick.isChecked(), false, 'После импорта режим не наследуется от несохранённого задания');
  await parameters.click();
  await rows.first().waitFor();
  assert.deepEqual(await cells('Ячейки по столбцам'), ['3, 1', '3, 1']);
  assert.deepEqual(await cells('Открытые ячейки'), ['4\nпо столбцам', '4']);
  await rows.filter({ hasText: 'Ячейки по столбцам' }).getByText('слева направо').waitFor();
  await shot('columns');
  await button('Изменить параметры').click();
  assert.equal(await openColumns.inputValue(), '3, 1');
  await openColumns.fill('1, 3');
  await button('Применить').click();
  await page.getByText(/Ячейки по столбцам слева направо 1, 3/).waitFor();
  assert.ok(await button('Отправить').isEnabled(), 'Изменение порядка столбцов при той же сумме можно отправить отдельно');
  await button('Новое изделие').click();
  await quick.press('Space');
  await photos.setInputFiles(photo);
  await message.fill(first.note);
  await parameters.click();
  assert.equal(await depthInput.inputValue(), '', 'У нового изделия нет ранее заданной глубины');
  await layoutToggle.click();
  for (const [field, invalid] of [[widthInput, '0'], [widthInput, '1e2'], [drawers, '33'], [drawers, '1,5'],
    [drawerRows, '1,,2'], [drawerRows, '2 0'], [drawerRows, '1 32'], [doorRows, '-2'], [handles, '1001'], [openCells, '1.5'],
    [openColumns, '1 0'], [openColumns, '500 501'], [openColumns, Array(101).fill(1).join(' ')]]) {
    await field.fill(invalid);
    await button('Применить').click();
    await dialog.getByRole('alert').waitFor();
    await field.fill('');
  }
  await drawerRows.fill('0');
  assert.ok(await direction.isDisabled());
  await drawerRows.fill('1 1 1');
  assert.ok(await direction.isEnabled());
  await doorRows.fill('0');
  await handles.fill('4');
  await openCells.fill('0');
  await openColumns.fill('0');
  await widthInput.fill('1200,5');
  await drawers.fill('3');
  await page.getByLabel('Число створок').fill('0');
  await direction.selectOption('front');
  await shot('parameters');
  await button('Применить').click();
  await shot('quick-create');
  await button('Отправить').click();
  assert.equal(await page.getByRole('alert').textContent(), conflict);
  assert.equal(await message.inputValue(), first.note);
  assert.ok(await button('Убрать комод.png').isVisible());
  await shot('conflict');
  for (const [width, height] of [[320, 844], [844, 390]]) {
    await page.setViewportSize({ width, height });
    await shot('conflict-' + width);
    assert.ok(await parameters.isVisible());
    const send = await button('Отправить').boundingBox();
    assert.ok(send.y + send.height <= height, 'После отказа кнопка повторной отправки видна без прокрутки на ' + width);
    assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(submissions[5].quick, true);
  assert.deepEqual(submissions[5].requirements, { width: 1200.5, drawers: 3, doors: 0, drawerDirection: 'front', ...layout, doorRows: [], openColumns: [] });
  await parameters.click();
  assert.equal(await widthInput.inputValue(), '1200,5');
  await widthInput.fill('1200');
  assert.equal(await doorRows.inputValue(), '0');
  assert.equal(await openColumns.inputValue(), '0');
  await openColumns.fill('');
  await doorRows.fill('1');
  await page.getByLabel('Число створок').fill('');
  await button('Применить').click();
  await button('Отправить').click();
  await canvas.waitFor();
  assert.deepEqual(submissions[6].requirements, { width: 1200, drawers: 3, drawerDirection: 'front', ...layout });
  assert.ok(await quick.isChecked());
  await quick.press('Space');
  await message.fill(second.note);
  await parameters.click();
  await button('Изменить параметры').click();
  await widthInput.fill('1300');
  await depthInput.fill('490');
  await button('Применить').click();
  await button('Отправить').click();
  await page.getByText(/^1300 × 490 × ≈780 мм/).waitFor();
  assert.equal(submissions[7].baseRevisionId, 'fast');
  assert.deepEqual(submissions[7].requirements, comparison);
  assert.ok(!Object.hasOwn(submissions[7], 'quick'), 'Явное отключение возвращает прежний формат правки');
  assert.equal(await quick.isChecked(), false);
  await button('Новое изделие').click();
  await page.getByLabel('Файл модели').setInputFiles({
    name: 'тумба.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(recipe)),
  });
  assert.ok(await importHint.isHidden());
  assert.ok(await button('Прикрепить фото').isDisabled());
  await button('Отправить').click();
  await page.getByText('Проверьте габариты тумбы.').waitFor();
  assert.deepEqual(submissions[8].importRecipe, recipe);
  assert.ok(!Object.hasOwn(submissions[8], 'importSpec'));
  await parameters.click();
  await rows.first().waitFor();
  assert.deepEqual(await cells('Глубина с ручками'), ['Не задано', '450 мм']);
  await button('Изменить параметры').click();
  await dialog.getByText(/без ИИ.*без фото и сообщения/).waitFor();
  await widthInput.fill('830');
  await depthInput.fill('485');
  await page.getByLabel('Высота, мм').fill('940');
  await shot('resize');
  await page.setViewportSize({ width: 320, height: 844 });
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await shot('resize-mobile');
  await page.setViewportSize({ width: 1440, height: 900 });
  await button('Применить').click();
  assert.equal(submissions.length, 9);
  await button('Отправить').click();
  await page.getByText('Пересчитал размеры без ИИ.').waitFor();
  const { key, ...turn } = submissions[9];
  assert.deepEqual(turn, { instruction: '', projectId: 'cabinet', baseRevisionId: 'cab1',
    requirements: { width: 830, depth: 485, height: 940 } });
  await parameters.click();
  await rows.first().waitFor();
  for (const [label, size] of [['Ширина', '830 мм'], ['Глубина с ручками', '485 мм'], ['Высота', '940 мм']]) {
    assert.deepEqual(await cells(label), [size, size]);
  }
  await shot('resize-result');
  assert.deepEqual(errors, []);
  console.log('Проверены фото и импорт обеих моделей, режимы, три замера без текста и фото, сверка параметров, редакции, отказ 422, повтор после ошибки, открывание и малые экраны.');
} finally {
  await browser.close();
}
