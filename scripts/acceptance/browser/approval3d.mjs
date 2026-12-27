// Локальная приёмка интерфейса с предсказуемыми ответами API. Реальные WebGL, компилятор геометрии и выбор файлов.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { compile } from '../../approval3d/geometry.mjs';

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
const comparison = { width: 1300, depth: 490, drawers: 3, drawerDirection: 'front' };
const conflict = 'Ширина — задано 1200.5 мм, по модели 1200 мм.\nЧисло створок — задано 0, по модели 1.';
function project(revisionId, revisions = submissions.length > 1 ? [first, second] : [first], id = 'p1') {
  const revision = revisions.find(item => item.id === revisionId) ?? revisions.at(-1);
  const updated = revision.number === 2;
  const scene = compile(updated ? { ...spec, size: [1300, 780, 460],
    dimensionSources: { ...spec.dimensionSources, depth: 'calculated' } } : spec);
  const requirements = updated ? comparison : id === 'p1' ? undefined : submissions.at(-1).requirements;
  return { id, name: spec.name, currentId: revisions.at(-1).id, updatedAt: '2026-12-27T09:00:00Z',
    revisions, revision: { ...revision, scene, requirements,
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
  let failOnce = false;
  page.on('pageerror', error => errors.push(error.message));
  const shot = async name => output && page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  const button = name => page.getByRole('button', { name, exact: true });
  await page.route('**/api/web/**', async route => {
    const req = route.request();
    const { pathname, searchParams } = new URL(req.url());
    if (pathname === '/api/web/session') return route.fulfill({ json: { authenticated: true, demoAvailable: false } });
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
      const { importSpec, projectId, quick, requirements } = submissions.at(-1);
      if (requirements?.doors === 0) return route.fulfill({ status: 422, json: { error: conflict } });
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
  assert.ok(await button('Модель').isVisible(), 'Для открытия готового файла есть кнопка «Модель»');
  const quick = page.getByRole('switch', { name: 'Быстрый черновик', exact: true });
  assert.ok(await quick.isVisible(), 'Сотруднику доступен выбор быстрого черновика до отправки задания');
  assert.equal(await quick.isChecked(), false, 'По умолчанию выбран обычный режим');
  await shot('start');
  const parameters = page.getByRole('button', { name: /Параметры/ });
  const widthInput = page.getByLabel('Ширина, мм');
  const depthInput = page.getByLabel('Глубина с ручками, мм');
  const drawers = page.getByLabel('Число ящиков');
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
  await button('Изменить параметры').click();
  await widthInput.fill('1300');
  await depthInput.fill('490');
  await drawers.fill('3');
  await direction.selectOption('front');
  await button('Применить').click();
  assert.ok(await button('Отправить').isEnabled(), 'Сотрудник может исправить параметры без дополнительного сообщения');
  await quick.focus();
  await page.keyboard.press('Space');
  assert.ok(await quick.isChecked());
  await page.getByText('GLM-5.3-Flash. Сверьте конструкцию и размеры с исходником.').waitFor();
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
  const rows = dialog.getByRole('row');
  await rows.first().waitFor();
  assert.deepEqual(await rows.first().getByRole('columnheader').allInnerTexts(), ['Параметр', 'Задано', 'По модели']);
  assert.deepEqual(await rows.filter({ hasText: 'Высота' }).getByRole('cell').allInnerTexts(), ['Не задано', '780 мм']);
  assert.deepEqual(await rows.filter({ hasText: 'Глубина' }).getByRole('cell').allInnerTexts(), ['490 мм', '490 мм']);
  assert.match(await dialog.innerText(), /Деталей с новой геометрией\s+17/u);
  await shot('comparison');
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
    if (width <= 844) {
      await button('Чат').click();
      await parameters.click();
      assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      await shot('comparison-' + width);
      await button('Изменить параметры').click();
      assert.equal(await widthInput.inputValue(), '1300');
      assert.equal(await direction.inputValue(), 'front');
      assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      await shot('parameters-' + width);
      await widthInput.fill('');
      await button('Применить').click();
      await dialog.getByRole('alert').waitFor();
      await widthInput.fill('1300');
      await drawers.fill('0');
      assert.ok(await direction.isDisabled());
      await page.keyboard.press('Escape');
      assert.ok(await quick.isChecked());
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
  await page.getByLabel('Файл модели').setInputFiles({
    name: 'spec.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(spec)),
  });
  assert.equal(await quick.count(), 0, 'У импорта нет переключателя режима');
  await parameters.click();
  await depthInput.fill('490');
  await button('Применить').click();
  await button('Отправить').click();
  await canvas.waitFor();
  assert.deepEqual(submissions[4].importSpec, spec);
  assert.deepEqual(submissions[4].requirements, { depth: 490 });
  assert.equal(submissions[4].instruction, '');
  assert.ok(!Object.hasOwn(submissions[4], 'quick'));
  assert.equal(await quick.isChecked(), false, 'После импорта режим не наследуется от несохранённого задания');
  await button('Новое изделие').click();
  await quick.press('Space');
  await photos.setInputFiles(photo);
  await message.fill(first.note);
  await parameters.click();
  assert.equal(await depthInput.inputValue(), '', 'У нового изделия нет ранее заданной глубины');
  for (const [field, invalid] of [[widthInput, '0'], [widthInput, '1e2'], [drawers, '33'], [drawers, '1,5']]) {
    await field.fill(invalid);
    await button('Применить').click();
    await dialog.getByRole('alert').waitFor();
    await field.fill('');
  }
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
  assert.deepEqual(submissions[5].requirements, { width: 1200.5, drawers: 3, doors: 0, drawerDirection: 'front' });
  await parameters.click();
  assert.equal(await widthInput.inputValue(), '1200,5');
  await widthInput.fill('1200');
  await page.getByLabel('Число створок').fill('');
  await button('Применить').click();
  await button('Отправить').click();
  await canvas.waitFor();
  assert.deepEqual(submissions[6].requirements, { width: 1200, drawers: 3, drawerDirection: 'front' });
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
  assert.deepEqual(errors, []);
  console.log('Проверены фото и импорт, режимы, ввод и сверка параметров, правка без текста, редакции, отказ 422, повтор после ошибки, открывание и малые экраны.');
} finally {
  await browser.close();
}
