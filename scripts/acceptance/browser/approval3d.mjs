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
  name: 'Комод с дубовыми фасадами', size: [1200, 780, 460],
  dimensionSources: { width: 'confirmed', depth: 'assumed', height: 'assumed' },
  materials: { oak: { color: '#b98352', texture: 'wood' }, moss: { color: '#536955', texture: 'plain' } },
  cabinets: [{ id: 'cab', body: 'oak', front: 'oak', plinth: 80, handle: 'bar',
    sections: [{ rows: [{ kind: 'door', shelves: 1, material: 'moss' }] }, { rows: [{ kind: 'drawer', count: 3 }] }] }],
  questions: [question], assumptions: ['За дверью одна полка.'],
};
const first = { id: 'r1', number: 1, note: 'Сделай комод шириной 1200 мм.', answer: 'За дверью одна полка.\n' + question };
const second = { id: 'r2', number: 2, note: 'Увеличь только ширину до 1300 мм.', answer: 'Увеличил ширину, глубину и высоту сохранил.' };
const submissions = [];
function project(revisionId) {
  const revisions = submissions.length > 1 ? [first, second] : [first];
  const revision = revisions.find(item => item.id === revisionId) ?? revisions.at(-1);
  const scene = compile(revision === second ? { ...spec, size: [1300, 780, 460] } : spec);
  return { id: 'p1', name: spec.name, currentId: revisions.at(-1).id, updatedAt: '2026-12-27T09:00:00Z',
    revisions, revision: { ...revision, scene } };
}

const browser = await chromium.launch({ executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(20_000);
  const errors = [];
  let failOnce = false;
  page.on('pageerror', error => errors.push(error.message));
  const shot = async name => output && page.screenshot({ path: join(output, name + '.png') });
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
  await shot('start');

  const photo = { name: 'комод.png', mimeType: 'image/png', buffer: await page.screenshot() };
  const photos = page.getByLabel('Фотографии изделия');
  const message = page.getByRole('textbox', { name: 'Сообщение' });
  await photos.setInputFiles([photo, { ...photo, name: 'вид сбоку.png' }]);
  await message.fill(first.note);
  await button('Отправить').click();
  await page.getByText(question, { exact: false }).first().waitFor();
  await page.getByLabel('Трёхмерная модель').waitFor().catch(async error => {
    await shot('failed');
    console.log(await page.locator('body').innerText(), errors);
    throw error;
  });
  assert.equal(submissions.length, 1);
  assert.match(submissions[0].key, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
  assert.equal(submissions[0].instruction, first.note);
  assert.equal(submissions[0].images.length, 2);
  assert.deepEqual(submissions[0].images[0], { name: photo.name, mime: 'image/png', data: photo.buffer.toString('base64') });
  await button('Размеры').click();
  await page.getByText('Ширина 1200 мм', { exact: true }).waitFor();
  await shot('model');

  await message.fill(second.note);
  await button('Отправить').click();
  await page.getByText(second.answer).waitFor();
  await page.getByText(/^1300 × ≈460 × ≈780 мм/).waitFor();
  assert.equal(submissions[1].projectId, 'p1');
  assert.equal(submissions[1].baseRevisionId, 'r1');
  assert.notEqual(submissions[1].key, submissions[0].key);
  await page.getByRole('combobox', { name: 'Редакция модели' }).selectOption('r1');
  await page.getByText(/^1200 × ≈460 × ≈780 мм/).waitFor();
  assert.equal(await page.getByLabel('Трёхмерная модель').count(), 1);
  await button('Новое изделие').click();
  await button('Проекты').click();
  await page.getByRole('button', { name: /Комод с дубовыми фасадами/ }).click();
  await page.getByText(/^1300 × ≈460 × ≈780 мм/).waitFor();
  const canvas = page.getByLabel('Трёхмерная модель');
  for (const [width, height] of [[390, 844], [320, 844], [844, 390], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    await canvas.waitFor();
    await page.waitForFunction(() => document.querySelector('canvas').width === document.querySelector('canvas').clientWidth);
    assert.ok((await canvas.boundingBox()).width >= width * 0.64);
    assert.ok((await canvas.boundingBox()).height >= height * 0.36);
    assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
    await shot('model-' + width);
    if (width <= 844) {
      await button('Чат').click();
      await message.fill('Измени только левый фасад');
      await shot('chat-' + width);
      await button('3D').click();
    }
  }
  assert.equal(await message.inputValue(), 'Измени только левый фасад');
  await page.getByRole('combobox', { name: 'Редакция модели' }).selectOption('r1');
  await page.getByText(/^1200 × ≈460 × ≈780 мм/).waitFor();
  await message.fill(second.note);
  failOnce = true;
  await button('Отправить').click();
  await page.getByText('Сервис временно недоступен.').waitFor();
  assert.equal(await message.inputValue(), second.note);
  await button('Отправить').click();
  await page.getByText(/^1300 × ≈460 × ≈780 мм/).waitFor();
  assert.equal(submissions[2].baseRevisionId, 'r1');
  assert.deepEqual(submissions[3], submissions[2]);
  await button('Новое изделие').click();
  await photos.setInputFiles(Array(5).fill(photo));
  await page.getByText(/не более четырёх изображений/).waitFor();
  assert.ok(await button('Отправить').isDisabled());
  await page.getByLabel('Файл модели').setInputFiles({
    name: 'spec.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(spec)),
  });
  await button('Отправить').click();
  await canvas.waitFor();
  assert.deepEqual(submissions[4].importSpec, spec);
  assert.equal(submissions[4].instruction, '');
  assert.deepEqual(errors, []);
  console.log('Проверены фото, модель, история, изменение ранней редакции, повтор после ошибки, малые экраны и импорт.');
} finally {
  await browser.close();
}
