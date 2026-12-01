import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
} });
if (!values['base-url'] || !values.file) throw new Error('Укажите --base-url и --file.');
const target = new URL(values['base-url']);
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) && target.protocol === 'http:';
const staging = target.hostname === 'cad-staging.peromebel.by' && target.protocol === 'https:' && !target.port;
assert.ok((local || staging) && !target.username && !target.password, 'Используйте HTTPS staging или локальный стенд.');
const base = target.origin;
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8')
  : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда через PERO_ACCEPTANCE_INVITE_FILE или PERO_ACCEPTANCE_INVITE.');

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const modelSelector = '[data-model-phase="ready"]';
const unavailable = 'Ссылка на обзор недоступна';
let ownerContext;
let ownerRoute;
let token;

try {
  ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const session = await ownerContext.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 });
  assert.equal(session.status(), 200, 'Вход сотрудника');
  const owner = await ownerContext.newPage();
  await owner.goto(base);
  await owner.getByRole('button', { name: 'Загрузить модель', exact: true }).click();
  await owner.getByLabel('Файл B3D').setInputFiles(values.file);
  await owner.getByRole('button', { name: 'Загрузить B3D', exact: true }).click();
  await owner.locator(modelSelector).waitFor({ timeout: 90_000 });
  const project = new URL(owner.url()).searchParams.get('cad');
  const revision = await owner.locator(modelSelector).getAttribute('data-model-revision');
  assert.match(project ?? '', /^[a-f0-9-]{36}$/u);
  ownerRoute = base + '/api/web/cad/projects/' + project + '/review';
  await owner.getByRole('button', { name: 'Опубликовать обзор', exact: true }).click();
  const linkField = owner.getByRole('textbox', { name: 'Ссылка на обзор' });
  await linkField.waitFor();
  const link = new URL(await linkField.inputValue());
  token = new URLSearchParams(link.hash.slice(1)).get('review');
  assert.equal(link.origin, base);
  assert.equal(link.pathname, '/');
  assert.equal(link.search, '');
  assert.match(token ?? '', /^[A-Za-z0-9_-]{43}$/u);
  await owner.getByRole('button', { name: 'Скопировать ссылку', exact: true }).waitFor();

  const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const desktopPage = await desktop.newPage();
  const mobilePage = await mobile.newPage();
  const unauth = await desktop.request.get(base + '/api/web/session');
  assert.equal((await unauth.json()).authenticated, false);
  await Promise.all([desktopPage.goto(link.href), mobilePage.goto(link.href)]);
  for (const guest of [desktopPage, mobilePage]) {
    const model = guest.locator(modelSelector);
    await model.waitFor({ timeout: 45_000 });
    assert.equal(await model.getAttribute('data-model-revision'), revision);
    assert.ok(Number(await model.getAttribute('data-rendered-parts')) > 0);
    assert.equal(await guest.getByRole('link', { name: 'Скачать исходник' }).count(), 0);
  }
  assert.equal((await desktop.request.get(base + '/api/web/cad/review/glb')).status(), 404);

  await mobile.setOffline(true);
  await mobilePage.locator(modelSelector).waitFor({ state: 'detached', timeout: 14_000 });
  await mobile.setOffline(false);
  await mobilePage.locator(modelSelector).waitFor({ timeout: 18_000 });

  await owner.getByRole('button', { name: 'Отключить обзор', exact: true }).click();
  for (const guest of [desktopPage, mobilePage]) {
    await guest.getByRole('heading', { name: unavailable }).waitFor({ timeout: 9_000 });
    assert.equal(await guest.locator(modelSelector).count(), 0);
  }
  const revokedGlb = await desktop.request.get(base + '/api/web/cad/review/glb', {
    headers: { authorization: `Bearer ${token}` }, maxRedirects: 0,
  });
  assert.equal(revokedGlb.status(), 404);
  await mobilePage.reload();
  await mobilePage.getByRole('heading', { name: unavailable }).waitFor();
  console.log(JSON.stringify({ scenario: 'public-review', base, project, revision, guests: 2, status: 'passed' }));
} catch (error) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [invite, token].filter(Boolean)) message = message.replaceAll(secret, '[скрыто]');
  console.error(message);
  process.exitCode = 1;
} finally {
  if (ownerRoute && ownerContext) {
    const active = await ownerContext.request.get(ownerRoute).catch(() => undefined);
    const review = active?.ok() ? (await active.json()).review : null;
    if (review?.id) await ownerContext.request.delete(ownerRoute + '/' + review.id).catch(() => undefined);
  }
  await browser.close();
}
