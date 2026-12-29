// Локальная приёмка прототипа без запросов к поставщикам.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const target = new URL(process.argv[2] || 'http://127.0.0.1:5187/');
const portable = target.protocol === 'file:' && !target.host && target.pathname.endsWith('/pero-studio.html');
assert.ok(
  portable || (target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)),
);
const directory = process.argv[3] || '.tmp/studio-checks';
await mkdir(directory, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  args: ['--enable-unsafe-swiftshader'],
});
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  context.setDefaultTimeout(12500);
  if (portable) await context.setOffline(true);
  const page = await context.newPage();

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const remote = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol) && url.origin !== target.origin) remote.push(url.origin);
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const snap = async (name) => {
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        }),
    );
    return page.screenshot({ path: join(directory, name + '.png') });
  };
  await page.goto(target.href);
  await page.getByLabel('Комод Линия', { exact: false }).waitFor();
  for (const name of ['Главная', 'Просмотр', 'Создание']) await button(name).waitFor();
  await button('Главная').click();
  await snap('home');
  await page.getByRole('heading', { name: 'PERO CAD' }).waitFor();
  await button('Создание').click();
  await page.getByLabel('Комод Линия', { exact: false }).waitFor();
  await snap('initial');
  // Нажимаем на поверхность, а не только на список деталей.
  await page.getByLabel('Комод Линия', { exact: false }).click({ position: { x: 295, y: 315 } });
  await button('Открыть ящик').waitFor();
  await button('Снять выбор деталей').click();
  await page.getByLabel('Пометка к изделию').fill('Незавершённая пометка');
  await button('Новое изделие').click();
  await page.getByRole('button', { name: 'К изделиям' }).click();
  assert.equal(await page.getByLabel('Пометка к изделию').inputValue(), 'Незавершённая пометка');
  const stale = await page.context().newPage();

  await stale.goto(target.href);
  await stale.getByLabel('Пометка к изделию').waitFor();
  await button('Выбрать детали').click();
  await button('Верхний левый фасад').click();
  await button('Выбрать детали').click();
  await button('Орех').click();
  await snap('walnut');
  await button('Редакция 2').waitFor();
  await button('Рентген').click();
  await button('Сравнить').click();
  assert.equal(await button('Рентген').getAttribute('aria-pressed'), 'false');
  await button('К изменениям').click();
  assert.equal(await button('Рентген').getAttribute('aria-pressed'), 'true');
  await button('Рентген').click();
  await page.getByLabel('Пометка к изделию').fill('Сохранить кромку');
  await button('Добавить пометку').click();
  await page.getByText('Сохранить кромку', { exact: true }).waitFor();
  await stale.getByRole('button', { name: 'Шалфей', exact: true }).click();
  await stale
    .getByRole('alert')
    .getByText(/другой вкладке/)
    .waitFor();
  await stale.close();
  await page.reload();
  await page.getByText('Сохранить кромку', { exact: true }).waitFor();
  await button('Редакция 2').click();
  await button('Перейти к редакции 1').click();
  await button('Редакция 1').waitFor();
  await button('Открыть все').click();
  await button('Закрыть все').waitFor();
  // Снимок после движения, а не только смена названия кнопки.
  await page.waitForTimeout(500);
  await snap('opened');
  await button('Закрыть все').click();
  await button('Тёмная тема').click();
  await button('Размеры').click();
  await page.waitForTimeout(500);
  await snap('dimensions');
  await button('Рентген').click();
  await button('Сетка').click();
  await button('Развернуть модель').click();
  await page.getByLabel('Обсуждение').waitFor({ state: 'hidden' });
  await button('Показать чат').click();
  await page.getByLabel('Обсуждение').waitFor();
  await snap('xray');
  await button('Просмотр').click();
  await page.getByLabel('Обсуждение').waitFor({ state: 'hidden' });
  await button('Создание').click();
  await button('Новое изделие').click();
  await snap('brief');
  await page.getByLabel('Выбрать файл').setInputFiles({
    name: 'invalid.png',
    mimeType: 'image/png',
    buffer: Buffer.from('not an image'),
  });
  await page.getByRole('alert').waitFor();
  await page.getByLabel('Выбрать файл').setInputFiles(join(directory, 'initial.png'));
  await button('Отправить описание').click();
  await snap('question');
  await button('Шалфей').click();
  await page.getByLabel('Пожелание').fill('Нужны вставки');
  await button('Дополнить сейчас').click();
  await button('Просмотр').click();
  await button('Создание').click();
  await page.getByLabel('Пожелание').waitFor();
  await page.getByLabel('Пожелание').fill('Покажи второй вариант');
  await button('В очередь').click();
  await snap('in-progress');
  await button('Остановить').click();
  await page.getByText('Показ остановлен.', { exact: false }).waitFor();
  await button('Шалфей').click();
  await button('Открыть комод').click();
  await page.getByText('Нужны вставки', { exact: true }).waitFor();
  await page.getByText('Затем — Покажи второй вариант', { exact: true }).waitFor();
  assert.equal(await button('Шалфей').getAttribute('aria-pressed'), 'true');
  await page.reload();
  await button('Светлая тема').waitFor();
  await button('Изделия').click();
  await page.getByLabel('Поиск изделий').fill('рифлёные');
  await page.getByRole('dialog').getByRole('button', { name: /Комод/ }).click();
  await page.getByText('Сохранить кромку', { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await button('Чат').click();
  await page.getByText('Сохранить кромку', { exact: true }).waitFor();
  await button('Скрыть чат').click();
  await button('Чат').waitFor();
  await snap('mobile');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.evaluate(() => localStorage.setItem('pero.studio.samples.1', '{"incorrect":true}'));
  await page.reload();
  await page.getByRole('alert').waitFor();
  assert.equal(
    await page.evaluate(() => localStorage.getItem('pero.studio.samples.1')),
    '{"incorrect":true}',
  );
  console.log('Сценарии студии пройдены');
  assert.deepEqual(errors, []);
  assert.deepEqual(remote, []);
} finally {
  await browser.close();
}
