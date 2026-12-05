import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { revealDesktopSection, revealPartTree } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
  appearance: { type: 'boolean', default: false },
  comments: { type: 'boolean', default: false },
  republish: { type: 'boolean', default: false },
  embed: { type: 'boolean', default: false },
  'part-name': { type: 'string', default: 'Крышка' },
  'machining-notice': { type: 'boolean', default: false },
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
const partName = values['part-name'];
const displayFormat = /\.skp$/iu.test(values.file) ? 'SKP' : 'B3D';
const unavailable = 'Ссылка на обзор недоступна';
const commentText = 'Уточнить исполнение выбранной детали в контрольной модели';
let ownerContext;
let ownerRoute;
let token;
let embedToken;

async function verifyMachiningNotice(page) {
  const trigger = page.getByRole('button', { name: 'Предупреждения модели', exact: true });
  const compact = await trigger.isVisible();
  if (compact) await trigger.click();
  else if (!await revealDesktopSection(page, 'Проверка модели')) await revealDesktopSection(page, 'Вид');
  const notice = page.getByRole('complementary', { name: 'Пропущенные обработки в 3D', exact: true });
  await notice.getByRole('listitem').filter({ hasText: partName }).waitFor();
  if (compact) {
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'Предупреждения модели', exact: true }).waitFor({ state: 'hidden' });
  }
}

async function waitForPaint(canvas, baseline) {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (!baseline.equals(await canvas.screenshot())) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('Вторая вкладка не показала выбранный декор.');
}

async function verifySharedAppearance(desktopPage, mobilePage) {
  const panel = desktopPage.getByRole('dialog', { name: 'Декор детали' });
  const canvas = mobilePage.locator(modelSelector + ' canvas').first();
  const baseline = await canvas.screenshot();
  const parts = await revealPartTree(desktopPage);
  await parts.getByRole('button', { name: partName, exact: true }).first().click();
  await desktopPage.getByRole('menuitem', { name: 'Материал…', exact: true }).click();
  await panel.waitFor();
  const saving = desktopPage.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname === '/api/web/cad/review/appearance');
  await panel.locator('.decor-tile').first().click();
  const response = await saving;
  assert.equal(response.status(), 200);
  const state = await response.json();
  assert.equal(state.overrides.length, 1);
  await waitForPaint(canvas, baseline);
  await mobilePage.reload();
  await mobilePage.locator(modelSelector).waitFor({ timeout: 45_000 });
  await waitForPaint(canvas, baseline);

  const restoring = desktopPage.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname === '/api/web/cad/review/appearance');
  await panel.getByRole('button', { name: 'Вернуть исходный материал' }).click();
  const restored = await restoring;
  assert.equal(restored.status(), 200);
  assert.equal((await restored.json()).overrides.length, 0);
  await panel.getByRole('button', { name: 'Закрыть панель' }).click();
}

async function verifySharedComment(desktopPage, mobilePage) {
  async function sendComment(view, text) {
    await desktopPage.getByRole('button', { name: view, exact: true }).click();
    const parts = await revealPartTree(desktopPage);
    await parts.getByRole('button', { name: partName, exact: true }).first().click();
    await desktopPage.getByRole('menuitem', { name: 'Комментировать…', exact: true }).click();
    const panel = desktopPage.getByRole('dialog', { name: 'Комментарии' });
    const commentField = panel.getByRole('textbox', { name: 'Комментарий к детали' });
    const send = panel.getByRole('button', { name: 'Отправить комментарий' });
    assert.ok(await commentField.evaluate(element => element.classList.contains('mantine-Textarea-input')));
    assert.ok(await send.evaluate(element => element.classList.contains('mantine-Button-root')));
    await commentField.fill(text);
    const [response] = await Promise.all([
      desktopPage.waitForResponse(reply => reply.request().method() === 'POST' &&
        new URL(reply.url()).pathname === '/api/web/cad/review/comments'),
      send.click(),
    ]);
    assert.equal(response.status(), 200);
    return response.request().postDataJSON().view;
  }
  async function openComment(text) {
    await mobilePage.getByRole('button', { name: 'Комментарии', exact: true }).click();
    await mobilePage.getByRole('dialog', { name: 'Комментарии' }).getByRole('button', { name: text, exact: true }).click();
    await mobilePage.locator('.selected-part').getByText(partName, { exact: true }).waitFor();
  }
  assert.equal((await sendComment('Сверху', commentText)).projection, undefined);
  await openComment(commentText);
  await mobilePage.reload();
  await mobilePage.locator(modelSelector).waitFor();
  await openComment(commentText);

  const perspectiveComment = 'Проверить стык в перспективе';
  assert.equal((await sendComment('Перспектива', perspectiveComment)).projection, 'perspective');
  await mobilePage.reload();
  await mobilePage.locator(modelSelector).waitFor();
  await openComment(perspectiveComment);
  await mobilePage.locator(`${modelSelector}[data-camera-view="perspective"]`).waitFor();
}

async function verifyEmbed(owner, desktopPage, revision) {
  await revealDesktopSection(desktopPage, 'Проект');
  const download = desktopPage.getByRole('button', { name: 'Скачать исходник', exact: true });
  assert.equal(await download.count(), 0);
  await owner.getByText('Доступ к документам', { exact: true }).click();
  const allowOriginal = owner.getByRole('checkbox', { name: 'Разрешить скачивать исходный файл', exact: true });
  const save = owner.getByRole('button', { name: 'Сохранить права скачивания', exact: true });
  await allowOriginal.check();
  await save.click();
  await download.waitFor({ timeout: 12_000 });
  const downloading = desktopPage.waitForEvent('download');
  await download.click();
  assert.ok((await readFile(await (await downloading).path())).equals(await readFile(values.file)),
    'Гостевой исходник должен совпадать с загруженным файлом.');

  await owner.getByText('Встраивание на сайт', { exact: true }).click();
  await owner.getByRole('button', { name: 'Создать код встраивания', exact: true }).click();
  const markup = await owner.getByRole('textbox', { name: 'Код встраивания', exact: true }).inputValue();
  const src = /<iframe[^>]+src="([^"]+)"/u.exec(markup)?.[1];
  assert.ok(src, 'Код должен содержать iframe с адресом обзора.');
  const address = new URL(src);
  embedToken = new URLSearchParams(address.hash.slice(1)).get('embed');
  assert.equal(address.origin, base);
  assert.equal(address.pathname, '/api/web/embed');
  assert.equal(address.search, '');
  assert.match(embedToken ?? '', /^[A-Za-z0-9_-]{43}$/u);

  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const parent = await context.newPage();
  const replies = [];
  parent.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith('/api/web/cad/embed')) replies.push({ path, status: response.status() });
  });
  const parentUrl = staging ? 'https://embed-fixture.example.test/show' : base + '/__embed-fixture';
  await parent.route(parentUrl, route => route.fulfill({ contentType: 'text/html', body:
    `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>iframe { width:99%;height:760px }</style><iframe src="${address.href}" title="Проверка обзора"></iframe>`,
  }));
  await parent.goto(parentUrl);
  const frame = parent.frameLocator('iframe');
  const model = frame.locator(modelSelector);
  await model.waitFor({ timeout: 35_000 });
  assert.equal(await model.getAttribute('data-model-revision'), revision);
  assert.equal(await frame.getByRole('button', { name: 'Комментарии', exact: true }).count(), 0);
  assert.equal(await frame.getByRole('button', { name: 'Скачать исходник', exact: true }).count(), 0);
  assert.equal(await frame.getByRole('navigation', { name: 'Основная навигация' }).count(), 0);
  return { frame, allowOriginal, save, download, replies };
}

try {
  ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const session = await ownerContext.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 });
  assert.equal(session.status(), 200, 'Вход сотрудника');
  const owner = await ownerContext.newPage();
  await owner.goto(base);
  await owner.getByRole('button', { name: 'Загрузить модель', exact: true }).click();
  await owner.getByLabel('Файл B3D').setInputFiles(values.file);
  await owner.getByRole('button', { name: `Загрузить ${displayFormat}`, exact: true }).click();
  await owner.locator(modelSelector).waitFor({ timeout: 90_000 });
  if (values['machining-notice']) await verifyMachiningNotice(owner);
  const project = new URL(owner.url()).searchParams.get('cad');
  const revision = await owner.locator(modelSelector).getAttribute('data-model-revision');
  assert.match(project ?? '', /^[a-f0-9-]{36}$/u);
  ownerRoute = base + '/api/web/cad/projects/' + project + '/review';
  await revealDesktopSection(owner, 'Проект');
  if (values.appearance) await owner.getByRole('checkbox', { name: 'Разрешить менять декоры' }).check();
  if (values.comments) await owner.getByRole('checkbox', { name: 'Разрешить комментарии' }).check();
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
    if (values['machining-notice']) await verifyMachiningNotice(guest);
  }
  assert.equal((await desktop.request.get(base + '/api/web/cad/review/glb')).status(), 404);

  const embedded = values.embed ? await verifyEmbed(owner, desktopPage, revision) : null;
  if (values.appearance) await verifySharedAppearance(desktopPage, mobilePage);
  if (values.comments) await verifySharedComment(desktopPage, mobilePage);
  await mobile.setOffline(true);
  await mobilePage.locator(modelSelector).waitFor({ state: 'detached', timeout: 14_000 });
  await mobile.setOffline(false);
  await mobilePage.locator(modelSelector).waitFor({ timeout: 18_000 });

  let latestRevision = revision;
  if (values.republish) {
    const first = await (await ownerContext.request.get(ownerRoute)).json();
    await owner.getByRole('button', { name: 'Загрузить редакцию', exact: true }).click();
    await owner.getByLabel('Файл B3D').setInputFiles(values.file);
    await owner.getByRole('button', { name: `Загрузить ${displayFormat}`, exact: true }).click();
    const next = owner.locator(`${modelSelector}:not([data-model-revision="${revision}"])`);
    await next.waitFor({ timeout: 90_000 });
    latestRevision = await next.getAttribute('data-model-revision');
    assert.ok(latestRevision && latestRevision !== revision);
    for (const guest of [desktopPage, mobilePage]) {
      assert.equal(await guest.locator(modelSelector).getAttribute('data-model-revision'), revision,
        'Сохранение модели без публикации оставляет прежнюю редакцию у гостя.');
    }
    if (embedded) assert.equal(await embedded.frame.locator(modelSelector).getAttribute('data-model-revision'), revision);
    const switching = owner.waitForResponse(response => response.request().method() === 'POST' &&
      response.url() === ownerRoute + '/' + first.review.id + '/publish');
    await owner.getByRole('button', { name: 'Опубликовать редакцию 02', exact: true }).click();
    assert.equal((await switching).status(), 200);
    assert.equal(await linkField.inputValue(), link.href, 'Адрес согласования сохраняется при публикации.');
    if (embedded) {
      try {
        await embedded.frame.locator(`${modelSelector}[data-model-revision="${latestRevision}"]`).waitFor({ timeout: 24_000 });
      } catch (failure) {
        console.error(JSON.stringify({ embedResponses: embedded.replies.slice(-12),
          denied: await embedded.frame.getByRole('heading', { name: 'Встроенный обзор недоступен', exact: true }).count(),
          rendered: await embedded.frame.locator(modelSelector).count() }));
        throw failure;
      }
    }
    for (const guest of [desktopPage, mobilePage]) {
      await guest.locator(`${modelSelector}[data-model-revision="${latestRevision}"]`).waitFor({ timeout: 24_000 });
      assert.equal(new URL(guest.url()).href, link.href);
    }
    const stale = await desktop.request.get(base + '/api/web/cad/review/glb', {
      headers: { authorization: `Bearer ${token}`, 'x-pero-review-id': first.review.id }, maxRedirects: 0,
    });
    assert.equal(stale.status(), 412);
  }

  if (embedded) {
    await owner.getByRole('button', { name: 'Отозвать встраивание', exact: true }).click();
    await embedded.frame.getByRole('heading', { name: 'Встроенный обзор недоступен', exact: true }).waitFor({ timeout: 12_000 });
    assert.equal(await desktopPage.locator(modelSelector).getAttribute('data-model-revision'), latestRevision);
    await revealDesktopSection(desktopPage, 'Проект');
    await embedded.download.focus();
    await embedded.allowOriginal.uncheck();
    await embedded.save.click();
    await embedded.download.waitFor({ state: 'hidden', timeout: 12_000 });
    await desktopPage.getByRole('tab', { name: 'Проект', exact: true }).and(desktopPage.locator(':focus')).waitFor();
  }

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
  if (values.comments) {
    await revealDesktopSection(owner, 'Проект');
    if (values.republish) await owner.getByRole('combobox', { name: 'Редакция', exact: true }).selectOption(revision);
    await owner.getByRole('button', { name: 'Комментарии', exact: true }).click();
    await owner.getByRole('dialog', { name: 'Комментарии' }).getByRole('button', { name: commentText, exact: true }).click();
    await owner.locator('.selected-part').getByText(partName, { exact: true }).waitFor();
  }
  console.log(JSON.stringify({ scenario: 'public-review', base, project, revision, latestRevision, guests: 2,
    appearance: values.appearance, comments: values.comments, machiningNotice: values['machining-notice'],
    embed: embedded ? (staging ? 'cross-origin-https' : 'same-origin-loopback') : undefined, status: 'passed' }));
} catch (error) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [invite, token, embedToken].filter(Boolean)) message = message.replaceAll(secret, '[скрыто]');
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
