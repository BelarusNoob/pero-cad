import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const scenario = 'cad-assembler-session';
const cases = ['create', 'reset', 'password'];

function installFixture(kind) {
  const fetchAsset = window.fetch.bind(window);
  const assembler = { id: 'assembler-fixture', email: 'assembler@example.test', mustChangePassword: false };
  const guest = { authenticated: false, demoAvailable: false, demoSession: false };
  const master = { ...guest, authenticated: true, role: 'master',
    organization: { id: 'organization-fixture', name: 'Проверочная мастерская' } };
  let session = kind === 'password' ? { ...master, role: 'assembler', mustChangePassword: true } : master;
  const mutation = {
    create: '/api/web/assemblers',
    reset: '/api/web/assemblers/assembler-fixture/temporary-password',
    password: '/api/web/account/password',
  }[kind];
  window.useFixtureMaster = () => { session = master; };
  window.fetch = (input, init) => {
    const url = new URL(String(input), location.origin);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return fetchAsset(input, init);
    const method = init?.method ?? 'GET';
    if (url.pathname === '/api/web/session') {
      if (method === 'POST') session = master;
      if (method === 'DELETE') session = guest;
      return Promise.resolve(Response.json(session));
    }
    if (url.pathname === '/api/web/assemblers' && method === 'GET') {
      return Promise.resolve(Response.json({ assemblers: [assembler] }));
    }
    if (url.pathname === mutation && method === 'POST') {
      // Транспорт намеренно возвращает старый ответ даже после отмены запроса.
      window.staleRequestSignal = init?.signal;
      return new Promise(resolve => {
        window.finishStaleRequest = () => resolve(kind === 'password' ? Response.json(guest)
          : Response.json({ error: 'Старая сессия завершена.' }, { status: 401 }));
      });
    }
    return Promise.resolve(Response.json({ error: 'Проверочный API.' }, { status: 404 }));
  };
}

async function checkRace(browser, base, kind) {
  const context = await browser.newContext();
  try {
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      return url.origin === base.origin && !url.pathname.startsWith('/api/') ? route.continue() : route.abort();
    });
    await context.addInitScript(installFixture, kind);
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const button = name => page.getByRole('button', { name, exact: true });
    const assemblers = page.getByRole('link', { name: 'Сборщики', exact: true });
    await page.goto(base.href, { waitUntil: 'domcontentloaded' });
    if (kind === 'password') {
      await page.getByLabel('Текущий пароль', { exact: true }).fill('temporary-example');
      await page.getByLabel('Новый пароль', { exact: true }).fill('permanent-example');
      await button('Сменить пароль').click();
      await page.waitForFunction(() => Boolean(window.finishStaleRequest));
      await page.evaluate(() => { location.hash = 'review=test'; });
      await page.getByRole('heading', { name: 'Ссылка на обзор недоступна', exact: true }).waitFor();
      await page.evaluate(() => {
        window.useFixtureMaster();
        location.hash = '';
      });
    } else {
      await assemblers.click();
      if (kind === 'create') {
        await page.getByLabel('Электронная почта сборщика', { exact: true }).fill('another@example.test');
        await page.getByLabel('Временный пароль', { exact: true }).fill('temporary-example');
        await button('Добавить сборщика').click();
      } else {
        await button('Задать временный пароль для assembler@example.test').click();
        const dialog = page.getByRole('dialog', { name: 'Задать временный пароль', exact: true });
        await dialog.getByLabel('Временный пароль', { exact: true }).fill('temporary-renewed');
        await dialog.getByRole('button', { name: 'Сохранить пароль', exact: true }).click();
      }
      await page.waitForFunction(() => Boolean(window.finishStaleRequest));
      if (kind === 'reset') await page.goBack();
      await button('Выйти').click();
      await button('Войти').click();
      const dialog = page.getByRole('dialog', { name: 'Вход в PERO', exact: true });
      await dialog.getByLabel('Электронная почта', { exact: true }).fill('master@example.test');
      await dialog.getByLabel('Пароль', { exact: true }).fill('permanent-example');
      await dialog.getByRole('button', { name: 'Войти', exact: true }).click();
    }
    await assemblers.click();
    await page.getByRole('heading', { name: 'Сборщики', exact: true }).waitFor();
    await button('Выйти').waitFor();
    const aborted = await page.evaluate(async () => {
      window.finishStaleRequest();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return window.staleRequestSignal?.aborted === true;
    });
    assert.equal(new URL(page.url()).searchParams.get('assemblers'), '1', 'stale-route');
    assert.equal(await button('Выйти').isVisible(), true, 'stale-session');
    assert.equal(aborted, true, 'not-aborted');
  } finally {
    await context.close();
  }
}

const report = { scenario, status: 'failed', checks: {} };
try {
  const { values } = parseArgs({ options: { 'base-url': { type: 'string' } } });
  const base = new URL(values['base-url']);
  assert.ok(base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) &&
    !base.username && !base.password && base.pathname === '/' && !base.search && !base.hash);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined });
  try {
    for (const kind of cases) {
      try {
        await checkRace(browser, base, kind);
        report.checks[kind] = 'passed';
      } catch (failure) {
        report.checks[kind] = failure instanceof assert.AssertionError ? failure.message : 'browser-step-failed';
      }
    }
    if (Object.values(report.checks).every(status => status === 'passed')) report.status = 'passed';
  } finally {
    await browser.close();
  }
} catch {
  report.failure = 'setup';
}
console.log(JSON.stringify(report));
if (report.status !== 'passed') process.exitCode = 1;
