import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, webkit } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, 'screenshots-dir': { type: 'string' }, webkit: { type: 'boolean' } } });
const base = cadAcceptanceOrigin(values['base-url']);
const proof = values['screenshots-dir'];
if (proof) await mkdir(proof, { recursive: true });
const browser = await chromium.launch({ headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined });
let webkitBrowser;
let relay;
let step = 'манифест';

async function temporaryOrigin() {
  const forward = new URL(base).protocol === 'https:' ? httpsRequest : httpRequest;
  const server = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url ?? '/', base);
    if (url.origin !== base || !['GET', 'HEAD'].includes(incoming.method)) { outgoing.writeHead(400).end(); return; }
    const upstream = forward(url, { method: incoming.method }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    upstream.on('error', () => outgoing.destroy());
    outgoing.on('close', () => upstream.destroy());
    upstream.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

function stopOrigin(server) {
  return new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

try {
  const context = await browser.newContext({ viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true });
  const manifestResponse = await context.request.get(base + '/manifest.webmanifest');
  assert.equal(manifestResponse.status(), 200);
  assert.match(manifestResponse.headers()['content-type'], /^application\/manifest\+json/u);
  assert.match(manifestResponse.headers()['x-robots-tag'], /noindex.*nofollow/iu);
  const manifest = await manifestResponse.json();
  assert.equal(manifest.name, 'PERO CAD');
  assert.equal(manifest.lang, 'ru');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.id, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.start_url, '/');
  for (const dimensions of [192, 512]) {
    const icon = manifest.icons.find(item => item.sizes === `${dimensions}x${dimensions}` && item.purpose === 'any');
    const resource = await context.request.get(new URL(icon.src, base).href);
    assert.equal(resource.status(), 200);
    const png = await resource.body();
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), dimensions);
    assert.equal(png.readUInt32BE(20), dimensions);
  }
  assert.ok(manifest.icons.some(item => item.sizes === '512x512' && item.purpose === 'maskable'));
  const worker = await context.request.get(base + '/sw.js');
  assert.equal(worker.status(), 200);
  assert.match(worker.headers()['cache-control'], /no-cache/u);
  assert.match(worker.headers()['content-type'], /javascript/u);
  assert.match(worker.headers()['x-robots-tag'], /noindex.*nofollow/iu);

  step = 'установка из справки';
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', failure => errors.push(failure.message));
  await page.goto(base + '/');
  await page.getByRole('link', { name: 'Справка и установка', exact: true }).first().tap();
  await page.getByRole('heading', { name: 'Справка и установка', exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('help'), '1');
  await page.evaluate(() => {
    window.peroTestInstallPrompts = 0;
    const event = new Event('beforeinstallprompt', { cancelable: true });
    event.prompt = async () => { window.peroTestInstallPrompts++; };
    event.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'web' });
    window.dispatchEvent(event);
  });
  await page.getByRole('button', { name: 'Установить PERO CAD', exact: true }).tap();
  assert.equal(await page.evaluate(() => window.peroTestInstallPrompts), 1);
  assert.equal(await page.getByText('PERO CAD уже установлено', { exact: true }).count(), 0);
  await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
  await page.getByText('PERO CAD уже установлено', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  if (proof) await page.screenshot({ path: join(proof, 'pwa-help-320.png'), animations: 'disabled' });

  step = 'открытие интерфейса без сети';
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 50_000 });
  const assetCount = await page.evaluate(async () => {
    const keys = await caches.keys();
    const requests = (await Promise.all(keys.map(async key => (await caches.open(key)).keys()))).flat();
    const paths = requests.map(request => new URL(request.url).pathname);
    if (!paths.includes('/') || paths.some(path => path.startsWith('/api/'))) throw Error('Кэш оболочки содержит неожиданные маршруты.');
    return paths.length;
  });
  assert.ok(assetCount > 4);
  await context.setOffline(true);
  await page.reload();
  await page.getByRole('heading', { name: 'Справка и установка', exact: true }).waitFor();
  await page.getByText('Без сети открывается интерфейс приложения.', { exact: true }).waitFor();
  const sessionFromCache = await page.evaluate(async () => {
    try { return (await fetch('/api/web/session', { cache: 'no-store' })).ok; }
    catch { return false; }
  });
  assert.equal(sessionFromCache, false);
  await context.setOffline(false);

  step = 'инструкция для Safari';
  if (values.webkit) {
    webkitBrowser = await webkit.launch();
    relay = await temporaryOrigin();
  }
  const safariOrigin = relay ? `http://127.0.0.1:${relay.address().port}` : base;
  const safari = await (webkitBrowser ?? browser).newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Mobile/15E148 Safari/604.1' });
  const help = await safari.newPage();
  help.on('pageerror', failure => errors.push(failure.message));
  await help.goto(safariOrigin + '/?help=1');
  await help.getByRole('heading', { name: 'Справка и установка', exact: true }).waitFor();
  await help.getByText(/На экран «Домой»/u).first().waitFor();
  assert.equal(await help.evaluate(() => document.documentElement.scrollWidth), 390);
  if (proof) await help.screenshot({ path: join(proof, 'pwa-safari-390.png'), animations: 'disabled' });
  if (webkitBrowser) {
    step = 'офлайн-запуск в WebKit';
    await help.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 50_000 });
    // В WebKit эмуляция setOffline блокирует и ответы service worker. Проверяем при закрытом порте.
    await stopOrigin(relay);
    await help.reload();
    await help.getByRole('heading', { name: 'Справка и установка', exact: true }).waitFor();
    await help.getByText('Без сети открывается интерфейс приложения.', { exact: true }).waitFor();
    assert.equal(await help.evaluate(() => document.documentElement.scrollWidth), 390);
    if (proof) await help.screenshot({ path: join(proof, 'pwa-webkit-offline-390.png'), animations: 'disabled' });
    assert.equal(await help.evaluate(async () => {
      try { return (await fetch('/api/web/session', { cache: 'no-store' })).ok; }
      catch { return false; }
    }), false);
    const fresh = await webkitBrowser.newPage();
    await assert.rejects(fresh.goto(safariOrigin + '/?help=1', { timeout: 5000 }));
    await fresh.close();
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ scenario: 'cad-pwa', status: 'passed', shellAssets: assetCount,
    installPrompt: true, offlineShell: true, privateApiUncached: true, webkitOfflineShell: values.webkit || undefined, widths: [320, 390] }));
} catch (failure) {
  console.error(JSON.stringify({ step }));
  const message = failure instanceof Error ? failure.message : String(failure);
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  if (relay?.listening) await stopOrigin(relay);
  await webkitBrowser?.close();
  await browser.close();
}
