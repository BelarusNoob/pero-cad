import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' }, file: { type: 'string' }, 'workshop-original': { type: 'string' },
  'expect-module': { type: 'boolean' }, 'screenshots-dir': { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
const original = values['workshop-original'];
if (original) assert.equal(new URL(base).protocol, 'http:', 'Рабочий оригинал можно проверять только локально.');
assert.ok(Boolean(original) !== Boolean(values.file), 'Укажите один файл для проверки AR.');
const fixture = original ?? values.file;
const extension = extname(fixture).toLowerCase();
assert.ok(['.b3d', '.skp'].includes(extension));
const file = await readFile(fixture);
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const screenshots = values['screenshots-dir'];
if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({
  headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const api = base + '/api/web/cad';
let step = 'открытие модели';

async function json(response, status) {
  assert.equal(response.status(), status);
  return response.json();
}

async function contextWithCapability(quickLook) {
  const context = await browser.newContext({ viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true });
  await context.addInitScript(supported => {
    Object.defineProperty(navigator, 'xr', { value: undefined, configurable: true });
    const originalSupports = DOMTokenList.prototype.supports;
    DOMTokenList.prototype.supports = function (token) {
      return token === 'ar' ? supported : originalSupports.call(this, token);
    };
  }, quickLook);
  await json(await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  return context;
}

async function openAr(page, project, revision) {
  page.setDefaultTimeout(17_000);
  await page.goto(`${base}/?cad=${project}&revision=${revision}`);
  await page.locator(`[data-model-phase="ready"][data-model-revision="${revision}"]`).waitFor({ timeout: 50_000 });
  await page.getByRole('button', { name: /^(Инструменты 3D|Меню инструментов 3D)$/u }).tap();
  await page.getByRole('button', { name: 'Примерить в AR', exact: true }).tap();
  return page.getByRole('dialog', { name: 'Примерка в AR', exact: true });
}

async function inspectUsdz(page, dialog) {
  const anchor = dialog.getByRole('link', { name: 'Открыть AR на iPhone или iPad', exact: true });
  await anchor.waitFor({ timeout: 45_000 });
  assert.match(await anchor.getAttribute('href'), /^blob:.*#allowsContentScaling=0$/u);
  assert.equal(await anchor.getAttribute('rel'), 'ar');
  assert.equal(await anchor.locator('img').count(), 1);
  const payload = await anchor.evaluate(async element => {
    const asset = await (await fetch(element.href)).arrayBuffer();
    return { bytes: asset.byteLength, signature: Array.from(new Uint8Array(asset, 0, 4)) };
  });
  assert.deepEqual(payload.signature, [80, 75, 3, 4]);
  assert.ok(payload.bytes > 100);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  return { anchor, bytes: payload.bytes };
}

try {
  const owner = await contextWithCapability(true);
  const uploaded = await json(await owner.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Контроль примерки' + extension, mimeType: 'application/octet-stream', buffer: file } },
  }), 202);
  const projectPath = api + '/projects/' + uploaded.project.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await owner.request.get(projectPath), 200));
    assert.notEqual(project.status, 'failed');
    if (project.status === 'ready') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready');
  const revision = project.revisions[0].id;
  const scene = await json(await owner.request.get(`${projectPath}/revisions/${revision}/scene`), 200);

  step = 'браузер без AR';
  const unsupported = await contextWithCapability(false);
  const fallbackPage = await unsupported.newPage();
  const fallback = await openAr(fallbackPage, project.id, revision);
  await fallback.getByText('AR недоступна на этом устройстве. Вернитесь к просмотру в 3D.', { exact: true }).waitFor();
  assert.equal(await fallback.getByRole('button', { name: 'Запустить AR', exact: true }).count(), 0);
  await fallbackPage.keyboard.press('Escape');
  await fallback.waitFor({ state: 'hidden' });
  await fallbackPage.getByRole('button', { name: /^(Инструменты 3D|Меню инструментов 3D)$/u }).and(fallbackPage.locator(':focus')).waitFor();
  await unsupported.close();

  step = 'подготовка приватного USDZ';
  const page = await owner.newPage();
  const externalRequests = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (['http:', 'https:'].includes(url.protocol) && url.origin !== base) externalRequests.push(url.origin);
  });
  const dialog = await openAr(page, project.id, revision);
  const product = await inspectUsdz(page, dialog);
  const size = dialog.locator('[data-ar-size-mm]');
  const productSize = JSON.parse(await size.getAttribute('data-ar-size-mm'));
  const modelSize = scene.bounds.max.map((value, index) => value - scene.bounds.min[index]);
  assert.equal(productSize.length, 3);
  assert.ok(productSize.every((value, index) => value > 0 && Math.abs(value - modelSize[index]) < 1), 'Размер в AR должен совпадать с геометрией GLB.');
  if (screenshots) {
    await page.screenshot({ path: join(screenshots, 'ar-product-320.png'), animations: 'disabled' });
    const bytes = await product.anchor.evaluate(async element => [...new Uint8Array(await (await fetch(element.href)).arrayBuffer())]);
    await writeFile(join(screenshots, 'product.usdz'), Buffer.from(bytes));
  }

  let moduleSize;
  if (values['expect-module']) {
    step = 'подготовка модуля';
    const scope = dialog.getByLabel('Объект AR', { exact: true });
    const choices = await scope.evaluate(element => [...element.options].map(option => option.value));
    assert.ok(choices.some(key => /^(?:module|group):/u.test(key)), 'У контрольного изделия должен быть отдельный узел.');
    for (const key of choices.slice(1, 5)) {
      const previous = await dialog.getByRole('link', { name: 'Открыть AR на iPhone или iPad', exact: true }).getAttribute('href');
      await scope.selectOption(key);
      await page.waitForFunction(old => [...document.querySelectorAll('a[rel="ar"]')].some(link => link.getAttribute('href') !== old), previous);
      await inspectUsdz(page, dialog);
      const measured = JSON.parse(await size.getAttribute('data-ar-size-mm'));
      if (measured.some((value, index) => Math.abs(value - productSize[index]) > 1)) { moduleSize = measured; break; }
    }
    assert.ok(moduleSize?.every((value, index) => value > 0 && value <= productSize[index] + 1), 'Габариты модуля должны соответствовать подмножеству изделия.');
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^(Инструменты 3D|Меню инструментов 3D)$/u }).and(page.locator(':focus')).waitFor();
  assert.deepEqual(externalRequests, [], 'AR использует данные с того же сайта.');
  console.log(JSON.stringify({ scenario: 'cad-ar', status: 'passed', project: project.id, revision, format: extension.slice(1),
    nativeOriginal: Boolean(original), productMm: productSize, moduleMm: moduleSize, usdzBytes: product.bytes,
    fixedScale: true, unsupportedFallback: true, localGeometry: true, width: 320 }));
} catch (failure) {
  const message = (failure instanceof Error ? failure.message : String(failure)).replaceAll(invite, '[скрыто]');
  console.error(JSON.stringify({ step }));
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
