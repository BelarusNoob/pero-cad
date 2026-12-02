import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
  parts: { type: 'string' },
  'screenshots-dir': { type: 'string' },
} });
const base = new URL(values['base-url']);
const local = base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
assert.ok((local || base.origin === 'https://cad-staging.peromebel.by') &&
  !base.username && !base.password && base.pathname === '/' && !base.search && !base.hash,
  'Используйте изолированный сервер на loopback или cad-staging.peromebel.by.');
const format = /\.(b3d|skp)$/iu.exec(values.file ?? '')?.[1].toUpperCase();
const expectedParts = values.parts === undefined ? undefined : Number(values.parts);
assert.ok(format && (expectedParts === undefined || Number.isSafeInteger(expectedParts) && expectedParts > 0),
  'Укажите файл B3D или SKP. Ожидаемое число деталей задаётся через --parts.');
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение изолированного стенда.');
const source = await readFile(values.file);
const screenshotDir = values['screenshots-dir'];
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const uploads = '/api/web/cad/uploads';
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const session = await context.request.post(new URL('/api/web/session', base).href, { data: { token: invite }, maxRedirects: 0 });
  assert.equal(session.status(), 200, 'Вход сотрудника');
  const page = await context.newPage();
  page.setDefaultTimeout(25_000);
  let checkpoint;
  let droppedRead = false;
  let resuming = false;
  let starts = 0;
  let resumedReads = 0;
  const offsets = [];
  const isUpload = url => url.origin === base.origin && (url.pathname === uploads || url.pathname.startsWith(uploads + '/'));
  await page.route(isUpload, async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === uploads && request.method() === 'POST') starts++;
    if (pathname.endsWith('/chunks') && request.method() === 'POST') {
      offsets.push(Number(request.headers()['upload-offset']));
      if (!checkpoint && !resuming) {
        const response = await route.fetch({ maxRedirects: 0 });
        if (response.ok()) checkpoint = (await response.json()).upload;
        // Сервер сохранил настоящий файл. Браузер теряет ответ и следующую сверку.
        return route.abort('failed');
      }
    }
    if (checkpoint && request.method() === 'GET' && pathname === uploads + '/' + checkpoint.id) {
      if (resuming) resumedReads++;
      else { droppedRead = true; return route.abort('failed'); }
    }
    return route.continue();
  });

  await page.goto(base.href);
  await page.getByRole('button', { name: 'Загрузить модель', exact: true }).click();
  const field = page.getByLabel('Файл B3D');
  const submit = page.getByRole('button', { name: `Загрузить ${format}`, exact: true });
  await field.setInputFiles(values.file);
  await submit.click();
  await page.getByRole('alert').filter({ hasText: 'Нет связи с сервисом' }).waitFor();
  assert.ok(checkpoint?.id && checkpoint.offset > 0 && checkpoint.offset <= source.length && droppedRead,
    'Прерывание произошло после подтверждения первой части сервером.');
  assert.equal(await page.getByRole('progressbar', { name: 'Передано серверу' }).getAttribute('aria-valuenow'), '0',
    'Потерянный ответ не засчитан до сверки.');
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'interrupted-upload-390.png') });

  resuming = true;
  await page.reload();
  await field.setInputFiles(values.file);
  await page.getByText('Найдена незавершённая загрузка этого файла.', { exact: true }).waitFor();
  await submit.click();
  const model = page.locator('[data-model-phase="ready"]');
  await model.waitFor({ timeout: 90_000 });
  const parts = Number(await model.getAttribute('data-rendered-parts'));
  assert.ok(Number.isSafeInteger(parts) && parts > 0, 'После продолжения в 3D есть детали.');
  if (expectedParts !== undefined) assert.equal(parts, expectedParts, 'Детали в 3D после продолжения');
  assert.equal(starts, 1, 'Загрузка возобновлена в исходной сессии.');
  assert.ok(resumedReads > 0, 'После перезагрузки клиент сверил состояние исходной сессии.');
  assert.deepEqual(offsets, Array.from({ length: Math.ceil(source.length / checkpoint.chunkSize) },
    (_, index) => index * checkpoint.chunkSize), 'Подтверждённая часть отправлена один раз.');

  const project = new URL(page.url()).searchParams.get('cad');
  const revision = await model.getAttribute('data-model-revision');
  assert.ok(project && revision, 'Кабинет открыл готовую редакцию.');
  const stored = await context.request.get(new URL(`/api/web/cad/projects/${project}/revisions/${revision}/source`, base).href,
    { maxRedirects: 0 });
  assert.equal(stored.status(), 200);
  assert.ok((await stored.body()).equals(source), 'Исходник сохранился побайтно.');
  if (screenshotDir) {
    await page.setViewportSize({ width: 320, height: 780 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
    await page.screenshot({ path: join(screenshotDir, 'resumed-model-320.png') });
  }
  console.log(JSON.stringify({ scenario: 'cad-resumable-upload', status: 'passed', parts, bytes: source.length,
    sourceSha256: createHash('sha256').update(source).digest('hex'), resumedAt: checkpoint.offset, chunks: offsets.length }));
} catch (failure) {
  const message = failure instanceof Error ? failure.message : String(failure);
  console.error(message.replaceAll(invite, '[скрыто]').split(/\r?\n/u, 1)[0]);
  process.exitCode = 1;
} finally {
  await browser.close();
}
