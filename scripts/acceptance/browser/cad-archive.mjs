import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { archiveUrl, download, get, login, waitRevision } from './driver.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  baseline: { type: 'string' },
} });
if (!values['base-url'] || !values.baseline) throw new Error('Укажите --base-url и --baseline.');

const origin = new URL(values['base-url']);
const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) && origin.protocol === 'http:';
const staging = origin.origin === 'https://cad-staging.peromebel.by';
assert.ok((loopback || staging) && !origin.username && !origin.password && origin.pathname === '/' && !origin.search && !origin.hash,
  'Укажите адрес HTTPS staging или локального стенда.');

const baseline = JSON.parse(await readFile(values.baseline, 'utf8'));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
assert.ok(baseline && typeof baseline.base === 'string' && new URL(baseline.base).origin === origin.origin &&
  typeof baseline.projectId === 'string' && uuid.test(baseline.projectId) &&
  typeof baseline.revisionId === 'string' && uuid.test(baseline.revisionId) &&
  Number.isSafeInteger(baseline.bytes) && baseline.bytes > 4 &&
  typeof baseline.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(baseline.sha256),
  'Проверьте адрес стенда, идентификаторы редакции, размер и SHA-256 в контрольном отчёте.');
const { projectId, revisionId } = baseline;
const projectPath = '/api/web/projects/' + projectId;
const assetPath = projectPath + '/revisions/' + revisionId + '/bazis';
const assetUrl = new URL(assetPath, origin);
assert.ok(typeof baseline.asset === 'string' && new URL(baseline.asset, origin).href === assetUrl.href,
  'Контрольный файл должен относиться к указанной редакции.');
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8')
  : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite && invite.length <= 256, 'Укажите действующее приглашение стенда.');

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const sessionUrl = new URL('/api/web/session', origin);
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  let loginProof = {};
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(16_000);
    let pageErrors = 0;
    let listReads = 0;
    page.on('pageerror', () => pageErrors++);
    page.on('request', request => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && url.origin === origin.origin && url.pathname === '/api/web/projects') listReads++;
    });

    await login(page, origin, invite, loginProof);
    await page.getByRole('button', { name: 'Загрузить модель', exact: true }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Создать проект', exact: true }).waitFor({ state: 'visible' });
    assert.equal(page.url(), origin.href, 'После входа открывается выбор режимов на главной странице.');
    assert.equal(listReads, 0, 'На главной странице не загружается архив.');

    const archive = page.getByRole('link', { name: 'Архив проектов', exact: true });
    assert.equal(new URL(await archive.getAttribute('href'), origin).href, archiveUrl(origin).href,
      'Ссылка на архив указывает на список старых проектов.');
    await archive.click();
    const list = page.getByRole('navigation', { name: 'Список проектов', exact: true });
    await list.waitFor({ state: 'visible' });
    const { project } = await (await get(page, origin, projectPath)).json();
    assert.ok(project?.id === projectId && typeof project.name === 'string' && project.name && Array.isArray(project.revisions),
      'Проект из контрольного отчёта доступен владельцу.');
    const revision = project.revisions.find(item => item.id === revisionId);
    assert.ok(revision && new URL(revision.bazis?.url, origin).href === assetUrl.href, 'Архивная редакция сохранила адрес файла B3D.');
    await list.getByRole('button').filter({ has: page.getByText(project.name, { exact: true }) }).click();
    assert.ok(listReads > 0, 'Архив загружает проекты по запросу сотрудника.');
    await page.waitForURL(url => url.origin === origin.origin && url.searchParams.get('project') === projectId);

    const picker = page.getByRole('combobox', { name: 'Выбрать редакцию', exact: true }).filter({ visible: true }).first();
    await picker.selectOption(revisionId);
    await waitRevision(page, revision);
    const direct = new URL(origin);
    direct.searchParams.set('project', projectId);
    direct.searchParams.set('revision', revisionId);
    await page.goto(direct.href, { waitUntil: 'domcontentloaded' });
    await waitRevision(page, revision);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitRevision(page, revision);
    assert.equal(page.url(), direct.href, 'Прямая ссылка сохранила проект и редакцию после обновления.');
    if (project.activeRevisionId && project.activeRevisionId !== revisionId) {
      await page.getByText('Архивная редакция', { exact: true }).waitFor({ state: 'visible' });
    }

    await page.getByRole('tab', { name: 'В Базис', exact: true }).click();
    const control = page.getByRole('link', { name: 'Скачать B3D', exact: true });
    const href = await control.getAttribute('href');
    assert.ok(href && new URL(href, origin).href === assetUrl.href, 'Ссылка скачивает именно выбранную редакцию.');
    const bytes = await download(page, control, '.b3d');
    assert.ok(bytes.subarray(0, 4).equals(Buffer.from('BZ85')), 'Скачанный файл имеет заголовок B3D.');
    assert.equal(bytes.length, baseline.bytes, 'Размер файла архивной редакции.');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    assert.equal(sha256, baseline.sha256, 'SHA-256 файла архивной редакции.');
    assert.equal(pageErrors, 0, 'Исключения JavaScript в браузере.');

    const closed = await context.request.delete(sessionUrl.href, { maxRedirects: 0 });
    assert.equal(closed.status(), 200, 'Вход для приёмки завершён.');
    loginProof = {};
    const denied = await context.request.get(assetUrl.href, { maxRedirects: 0 });
    assert.equal(denied.status(), 401, 'Архивный файл после выхода доступен только владельцу.');
    console.log(JSON.stringify({ scenario: 'cad-archive', base: origin.origin,
      projectId, revisionId, asset: assetPath, bytes: bytes.length, sha256, status: 'passed' }));
  } finally {
    if (loginProof.submitted) await context.request.delete(sessionUrl.href, { maxRedirects: 0, timeout: 5000 }).catch(() => undefined);
    await context.close();
  }
} finally {
  await browser.close();
}
