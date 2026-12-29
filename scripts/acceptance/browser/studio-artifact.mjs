import { chromium } from 'playwright';
import { strict as assert } from 'node:assert';
import { resolve, join } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const [bundle, out, ...sources] = process.argv.slice(2);
assert.ok(bundle && out && sources.length === 2);
await mkdir(out, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  args: ['--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await page.context().setOffline(true);
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (req) => {
    if (/^https?:/.test(req.url())) errors.push('Внешняя загрузка');
  });
  const btn = (name) => page.getByRole('button', { name, exact: true });
  const shot = async (label) => {
    await page.waitForTimeout(650);
    await page.screenshot({ path: join(out, label + '.png') });
  };
  await page.goto(pathToFileURL(resolve(bundle)).href);
  await page.getByRole('heading', { name: 'Консоль «Линия»' }).waitFor();
  const model = page.getByLabel('Модель из B3D');
  await model.waitFor();
  const drawn = async () => {
    await page.waitForFunction(() => {
      const canvas = document.querySelector('canvas[aria-label="Модель из B3D"]');
      return (
        canvas?.width &&
        getComputedStyle(canvas).opacity === '1' &&
        !document.querySelector('.proof [role="status"]')
      );
    });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
  };
  const rendered = async () => {
    const rect = await model.boundingBox();
    return page.screenshot({
      clip: {
        x: rect.x + rect.width * 0.25,
        y: rect.y + rect.height * 0.2,
        width: rect.width * 0.5,
        height: rect.height * 0.58,
      },
    });
  };
  let closed;
  for (const [index, source] of sources.entries()) {
    if (index) await btn('Редакция 2').click();
    const scene = JSON.parse(await readFile(join(source, 'scene.json'), 'utf8'));
    const digest = (b) => createHash('sha256').update(b).digest('hex');
    const original = await readFile(join(source, 'model.b3d'));
    const expected = Math.round(scene.bounds.max[0] - scene.bounds.min[0]);
    assert.ok(
      (await page.getByLabel('Габариты изделия').innerText()).replace(/\s/gu, '').includes(String(expected)),
    );
    await drawn();
    await shot('rev-' + (index + 1));
    const pixels = await rendered();
    if (closed) assert.ok(!pixels.equals(closed), 'Модель не изменилась после переключения редакции');
    closed = pixels;
    const rect = await model.boundingBox();
    await model.click({ position: { x: rect.width * 0.47, y: rect.height * 0.35 } });
    await page.getByLabel('Просмотр файла').getByText('Фасад ящика', { exact: true }).waitFor();
    await btn('Снять выбор').click();
    const task = page.waitForEvent('download');
    await btn('Скачать B3D').click();
    const file = await task;
    const dest = join(out, 'browser-' + expected + '.b3d');
    await file.saveAs(dest);
    assert.equal(digest(await readFile(dest)), digest(original));
    console.log(expected, digest(original));
  }
  await btn('Открыть ящик').click();
  await btn('Закрыть ящик').waitFor();
  await shot('opened');
  assert.ok(!(await rendered()).equals(closed), '3D осталось неподвижным после открытия ящика');
  await btn('Рентген').click();
  await btn('Размеры').click();
  await btn('Сетка').click();
  await shot('inside');
  await btn('Создание').click();
  await btn('Новое изделие').waitFor();
  await btn('Просмотр').click();
  await btn('Закрыть ящик').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await btn('Светлая тема').or(btn('Тёмная тема')).click();
  await btn('Рентген').click();
  await shot('mobile');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
