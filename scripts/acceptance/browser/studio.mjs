// Локальная приёмка прототипа без запросов к поставщикам.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const target = new URL(process.argv[2] || 'http://127.0.0.1:5187/');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname));
const directory = process.argv[3] || '.tmp/studio-checks';
await mkdir(directory, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  args: ['--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const remote = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol) && url.origin !== target.origin) remote.push(url.origin);
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const snap = name => page.screenshot({path:join(directory, name + '.png')});
  await page.goto(target.href);
  for (const name of ['Главная', 'Просмотр', 'Создание']) await button(name).waitFor();
  await button('Главная').click();
  await page.getByRole('heading', { name: 'PERO CAD' }).waitFor();
  await button('Создание').click();
  await snap('shell');
  assert.deepEqual(errors, []);
  assert.deepEqual(remote, []);
} finally {
  await browser.close();
}
