import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' } } });
assert.ok(values['base-url'], 'Укажите --base-url.');
const target = new URL(values['base-url']);
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) && target.protocol === 'http:';
const staging = target.hostname === 'cad-staging.peromebel.by' && target.protocol === 'https:' && !target.port;
assert.ok((local || staging) && !target.username && !target.password, 'Используйте HTTPS staging или локальный стенд.');
const base = target.origin;
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8')
  : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const browser = await chromium.launch({ headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const ready = '[data-model-phase="ready"]';
let reviewUrl;
try {
  const owner = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  assert.equal((await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 })).status(), 200);
  const listing = await owner.request.get(base + '/api/web/cad/planner/interior-catalog');
  assert.equal(listing.status(), 200, await listing.text());
  const { items } = await listing.json();
  assert.equal(items.length, 634, 'Все проверенные модели пакета Sweet Home 3D 1.9.3');
  const groups = {};
  for (const item of items) groups[item.category] = (groups[item.category] ?? 0) + 1;
  assert.equal(Object.keys(groups).length, 9);
  const chair = items.find(item => item.id === 'sh3f-blendswap-cc-by-e4c8788a68e98e4ee9e5');
  const window = items.find(item => item.id === 'sh3f-contributions-db13ecf78be46e4be1c4');
  assert.ok(chair && window);
  const projectBase = base + '/api/web/cad/planner/projects';
  const created = await owner.request.post(projectBase, { headers: { 'idempotency-key': randomUUID() }, data: {
    name: 'Приёмка открытых моделей', room: { widthMm: 4000, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] },
  } });
  assert.equal(created.status(), 201, await created.text());
  const { project } = await created.json();
  const projectUrl = `${projectBase}/${project.id}`;
  const page = await owner.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${base}/?planner=${project.id}`);
  const stage = page.getByRole('region', { name: '3D-конструктор' });
  const viewport = stage.locator(ready).first();
  await viewport.waitFor({ timeout: 45_000 });
  await stage.getByRole('button', { name: 'Сверху' }).click();
  const bounds = await viewport.boundingBox();
  assert.ok(bounds);
  const pixelsPerMm = Math.min(bounds.width / 4200, bounds.height / 3000) / 1.29;
  const point = (x, z) => ({ x: bounds.x + bounds.width / 2 - (x - 2000) * pixelsPerMm,
    y: bounds.y + bounds.height / 2 - (z - 1400) * pixelsPerMm });
  const toolbar = page.getByRole('toolbar', { name: 'Инструменты конструктора' });

  async function openCatalog() {
    await toolbar.getByRole('button', { name: 'Каталог', exact: true }).click();
    const catalog = page.getByRole('dialog', { name: 'Каталог блоков' });
    await catalog.getByRole('button', { name: 'Для интерьера', exact: true }).click();
    await catalog.getByRole('searchbox', { name: 'Поиск' }).waitFor();
    return catalog;
  }

  async function place(catalog, item, destination, preview = false) {
    await catalog.getByRole('searchbox', { name: 'Поиск' }).fill(item.id);
    await catalog.getByRole('button', { name: item.name, exact: true }).click();
    if (preview) {
      await catalog.getByRole('button', { name: 'Открыть 3D' }).click();
      await catalog.locator(ready).waitFor({ timeout: 45_000 });
      assert.equal(Number(await catalog.locator(ready).getAttribute('data-rendered-parts')), 1);
    }
    await catalog.getByRole('button', { name: 'Разместить на холсте' }).click();
    await page.mouse.move(destination.x, destination.y);
    await stage.locator('[data-placement-valid="true"]').waitFor();
    await page.mouse.click(destination.x, destination.y);
  }

  const catalog = await openCatalog();
  await catalog.getByRole('combobox', { name: 'Группа' }).selectOption(chair.category);
  await catalog.getByRole('searchbox', { name: 'Поиск' }).fill('Chair');
  await catalog.getByText('Размеры, мм', { exact: true }).click();
  await catalog.getByRole('textbox', { name: 'Макс. ширина, мм' }).fill('10');
  await catalog.getByText('По этим фильтрам ничего не найдено.').waitFor();
  await catalog.getByRole('textbox', { name: 'Макс. ширина, мм' }).fill('650');
  await place(catalog, chair, point(2000, 1400), true);
  await place(await openCatalog(), window, point(1800, 2795));
  const waiting = page.waitForResponse(response => response.url() === projectUrl + '/revisions' && response.request().method() === 'POST');
  await toolbar.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const save = await waiting;
  assert.equal(save.status(), 201, await save.text());
  const { project: { revision } } = await save.json();
  assert.deepEqual(revision.snapshot.catalogItems.map(item => item.anchor.kind), ['floor', 'opening']);
  assert.deepEqual(revision.snapshot.catalogItems.map(item => item.asset.id), [chair.id, window.id]);
  const saved = await (await owner.request.get(`${projectUrl}/revisions/${revision.id}/scene`)).json();
  assert.equal(saved.previewParts.length, 2);
  assert.equal(saved.solids?.some(part => part.role === 'room-window-frame') ?? false, false, 'Выбрана готовая модель окна');
  await stage.locator(`${ready}[data-model-revision="${revision.id}"]`).waitFor({ timeout: 45_000 });
  assert.equal(await page.getByRole('button', { name: 'Скачать B3D' }).count(), 0);

  await page.getByRole('button', { name: 'Согласование', exact: true }).click();
  const sharing = page.getByRole('dialog', { name: 'Согласование', exact: true });
  await sharing.getByRole('checkbox', { name: 'Разрешить комментарии' }).check();
  await sharing.getByRole('button', { name: 'Опубликовать обзор' }).click();
  const link = sharing.getByRole('textbox', { name: 'Ссылка на обзор' });
  await link.waitFor();
  reviewUrl = await link.inputValue();
  const guest = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const review = await guest.newPage();
  await review.goto(reviewUrl);
  await review.locator(`${ready}[data-model-revision="${revision.id}"]`).waitFor({ timeout: 45_000 });
  await review.getByRole('button', { name: 'Модели и лицензии' }).click();
  const credits = review.getByRole('dialog', { name: 'Модели и лицензии' });
  await credits.getByText(chair.credit.author, { exact: true }).waitFor();
  await credits.getByText(window.credit.author, { exact: true }).waitFor();
  assert.equal(await credits.getByRole('link', { name: 'Исходная модель' }).count(), 2);
  await credits.getByRole('button', { name: 'Закрыть' }).click();
  await sharing.getByRole('button', { name: 'Отключить обзор' }).click();
  await review.getByRole('heading', { name: 'Ссылка на обзор недоступна' }).waitFor({ timeout: 15_000 });
  assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
  console.log(JSON.stringify({ scenario: 'cad-interior-catalog', base, count: items.length, groups, project: project.id,
    revision: revision.id, contextModels: saved.previewParts.length, guestCredits: true, revoked: true, status: 'passed' }));
} catch (error) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [invite, reviewUrl, reviewUrl && new URL(reviewUrl).hash.slice(8)].filter(Boolean)) message = message.replaceAll(secret, '[скрыто]');
  console.error(message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
