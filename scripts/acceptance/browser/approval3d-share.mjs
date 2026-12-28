// Браузерная приёмка с локальной подменой HTTP, настоящим компилятором и WebGL.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { compile } from '../../approval3d/geometry.mjs';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, 'screenshots-dir': { type: 'string' } } });
const target = new URL(values['base-url']);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname));
const output = values['screenshots-dir'];
if (output) await mkdir(output, { recursive: true });

const scene = compile({
  name: 'Комод с дубовыми фасадами, тремя ящиками и распашной дверцей для гостиной', size: [1200, 780, 460],
  dimensionSources: { width: 'confirmed', depth: 'assumed', height: 'assumed' },
  materials: { oak: { color: '#b98352', texture: 'wood' }, moss: { color: '#536955', texture: 'plain' } },
  cabinets: [{ id: 'cab', body: 'oak', front: 'oak', plinth: 80, handle: 'bar',
    sections: [{ rows: [{ kind: 'door', shelves: 1, material: 'moss' }] }, { rows: [{ kind: 'drawer', count: 3 }] }] }],
  questions: ['Вопрос сотруднику'], assumptions: ['Допущение сотрудника'],
});
const revisions = [1, 2].map(number => ({ id: randomUUID(), number, note: 'Внутреннее задание', answer: 'Вопрос сотруднику' }));
const summary = { id: randomUUID(), name: scene.name, currentId: revisions[1].id, updatedAt: '2026-12-27T09:00:00Z' };
const endpoint = '/api/web/approval3d/projects/' + summary.id;
const tokens = [];
const comments = [];
let published;
const browser = await chromium.launch({ executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const newPage = () => browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const shot = async (page, name) => output && page.screenshot({ path: join(output, name + '.png'),
  mask: [page.getByRole('textbox', { name: 'Ссылка для клиента' })], maskColor: '#ded8d2' });

try {
  const owner = await newPage();
  const errors = [];
  owner.on('pageerror', error => errors.push(error.message));
  await owner.context().grantPermissions(['clipboard-write', 'clipboard-read'], { origin: target.origin });
  await owner.route('**/api/web/**', async route => {
    const req = route.request();
    const { pathname, searchParams } = new URL(req.url());
    if (pathname === '/api/web/approval3d/models' && req.method() === 'GET') {
      return route.fulfill({ json: { profiles: [] } });
    }
    if (pathname === '/api/web/session') return route.fulfill({ json: { authenticated: true, demoAvailable: false } });
    if (pathname === '/api/web/approval3d/projects') return route.fulfill({ json: { projects: [summary] } });
    if (pathname === endpoint) {
      const current = revisions.find(r => r.id === searchParams.get('revisionId')) ?? revisions[1];
      return route.fulfill({ json: { project: { ...summary, revisions, revision: { ...current, scene } } } });
    }
    if (pathname === endpoint + '/share') {
      if (req.method() === 'POST') {
        if (req.postDataJSON().shareId !== (published?.shareId ?? null)) {
          return route.fulfill({ status: 409, json: { error: 'Ссылка изменилась в другом окне.' } });
        }
        published = { revisionId: req.postDataJSON().revisionId, token: randomBytes(32).toString('base64url'), shareId: randomUUID() };
        tokens.push(published.token);
        return route.fulfill({ json: published });
      }
      const revisionId = searchParams.get('revisionId');
      if (req.method() === 'DELETE' && published?.revisionId === revisionId && searchParams.get('shareId') === published.shareId) {
        published = undefined;
      }
      const active = published?.revisionId === revisionId;
      return route.fulfill({ json: { active, revisionId, shareId: active ? published.shareId : null,
        comments: revisionId === revisions[0].id ? comments : [] } });
    }
    return route.fulfill({ status: 404, json: { error: 'Неизвестный запрос' } });
  });

  await owner.goto(target.origin + '/?approval3d=1');
  await button(owner, 'Проекты').click();
  await owner.getByRole('button', { name: /Комод с дубовыми фасадами/ }).click();
  const picker = owner.getByRole('combobox', { name: 'Редакция модели' });
  await picker.selectOption(revisions[0].id);
  await owner.getByText('Правка создаст новую редакцию на основе выбранной.').waitFor();
  await button(owner, 'Клиентская ссылка').click();
  await button(owner, 'Создать ссылку').click();
  const linkField = owner.getByRole('textbox', { name: 'Ссылка для клиента' });
  await linkField.waitFor();
  assert.equal(published.revisionId, revisions[0].id);
  const link = target.origin + '/#approval3d=' + published.token;
  assert.equal(await linkField.inputValue(), link);
  await button(owner, 'Скопировать ссылку').click();
  await owner.getByText('Ссылка скопирована.').waitFor();
  assert.equal(await owner.evaluate(() => navigator.clipboard.readText()), link);
  await button(owner, 'Закрыть').click();
  await button(owner, 'Клиентская ссылка').click();
  await linkField.waitFor();
  assert.equal(tokens.length, 1, 'Повторное открытие не заменяет ссылку');
  const guest = await newPage();
  guest.on('pageerror', error => errors.push(error.message));
  const submitted = [];
  const guestMessages = new Map();
  let failOnce = true;
  guest.on('request', req => {
    if (tokens.some(value => req.url().includes(value) || req.postData()?.includes(value) || req.headers().referer?.includes(value))) {
      errors.push('Токен попал в адрес запроса, Referer или тело запроса');
    }
  });
  await guest.route('**/api/web/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (!['/api/web/approval3d/guest', '/api/web/approval3d/guest/comments'].includes(path)) {
      errors.push('Лишний запрос гостя ' + path);
    }
    if (!published || req.headers()['x-pero-approval-token'] !== published.token) {
      return route.fulfill({ status: 404, json: { error: 'Доступ закрыт.' } });
    }
    const visible = guestMessages.get(published.shareId) ?? [];
    if (path.endsWith('/guest')) {
      return route.fulfill({ json: { name: scene.name, number: 1, scene: { ...scene, assumptions: [], questions: [] }, comments: visible } });
    }
    if (req.method() === 'POST') {
      submitted.push({ key: req.headers()['idempotency-key'], ...req.postDataJSON() });
      if (failOnce) {
        failOnce = false;
        return route.fulfill({ status: 503, json: { error: 'Повторите отправку.' } });
      }
      const saved = { id: randomUUID(), ...req.postDataJSON(), createdAt: '2026-12-27T09:00:00Z' };
      comments.push(saved);
      visible.push(saved);
      guestMessages.set(published.shareId, visible);
    }
    return route.fulfill({ json: { comments: visible } });
  });
  await guest.goto(link);
  const canvas = guest.getByLabel('Трёхмерная модель');
  await canvas.waitFor();
  await guest.getByText('Редакция 1', { exact: true }).waitFor();
  assert.ok(await guest.getByText('Эскиз для согласования', { exact: true }).isVisible(),
    'Назначение модели видно клиенту сразу после открытия ссылки');
  assert.doesNotMatch(await guest.locator('body').textContent(), /Черновик|задание|сотрудник|Проекты|Войти|Допущения|Перед изготовлением/iu);
  await button(guest, 'Размеры').click();
  await guest.getByText('Ширина 1200 мм').waitFor();
  await button(guest, 'Открыть всё').click();
  await button(guest, 'Закрыть всё').waitFor();
  await guest.getByRole('textbox', { name: 'Ваше имя' }).fill('Анна');
  const message = 'Можно светлее сделать фасад слева?';
  await guest.getByRole('textbox', { name: 'Комментарий', exact: true }).fill(message);
  await button(guest, 'Отправить комментарий').click();
  await guest.getByText('Повторите отправку.').waitFor();
  assert.equal(await guest.getByRole('textbox', { name: 'Комментарий', exact: true }).inputValue(), message);
  await button(guest, 'Отправить комментарий').click();
  await guest.getByText(message).waitFor();
  assert.deepEqual(submitted[0], submitted[1]);
  assert.equal(submitted[0].author, 'Анна');
  assert.match(submitted[0].key, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
  await shot(guest, 'guest');
  await button(owner, 'Обновить комментарии').click();
  await owner.getByText(message).waitFor();
  await shot(owner, 'owner');
  await button(owner, 'Закрыть').click();
  await picker.selectOption(revisions[1].id);
  await owner.getByText('Правка создаст новую редакцию на основе выбранной.').waitFor({ state: 'hidden' });
  await button(owner, 'Клиентская ссылка').click();
  await button(owner, 'Создать ссылку').waitFor();
  assert.equal(await owner.getByText(message).count(), 0, 'У другой редакции отдельное обсуждение');
  await button(owner, 'Закрыть').click();
  await picker.selectOption(revisions[0].id);
  await owner.getByText('Правка создаст новую редакцию на основе выбранной.').waitFor();
  for (const [width, height] of [[390, 844], [320, 844], [844, 390], [1440, 900]]) {
    await guest.setViewportSize({ width, height });
    await owner.setViewportSize({ width, height });
    await canvas.waitFor();
    await guest.waitForFunction(() => document.querySelector('canvas').width === document.querySelector('canvas').clientWidth);
    assert.ok((await canvas.boundingBox()).width >= width * 0.64);
    assert.ok((await canvas.boundingBox()).height >= height * 0.36);
    assert.equal(await guest.evaluate(() => document.body.scrollWidth), width);
    const title = guest.getByRole('heading', { name: scene.name, exact: true });
    assert.ok(await title.evaluate(node => node.scrollHeight <= node.clientHeight + 1), 'Заголовок обрезан на ' + width);
    const scope = await guest.getByText('Эскиз для согласования', { exact: true }).boundingBox();
    assert.ok(scope.y + scope.height <= (await canvas.boundingBox()).y + 1);
    await shot(guest, 'model-' + width);
    if (width <= 844) {
      await button(guest, 'Комментарии').click();
      await guest.getByText(message).waitFor();
      await shot(guest, 'comments-' + width);
      await button(guest, 'Модель').click();
      await button(guest, 'Закрыть всё').waitFor();
      await shot(owner, 'toolbar-' + width);
    }
    await button(owner, 'Клиентская ссылка').click();
    await linkField.waitFor();
    await shot(owner, 'owner-' + width);
    assert.equal(await owner.evaluate(() => document.body.scrollWidth), width);
    if (width <= 844) await button(owner, 'Закрыть').click();
  }
  await button(owner, 'Заменить ссылку').click();
  await button(owner, 'Отмена').click();
  assert.equal(tokens.length, 1);
  await button(owner, 'Отозвать ссылку').click();
  await button(owner, 'Отмена').click();
  assert.equal(await linkField.inputValue(), link);
  await button(owner, 'Отозвать ссылку').click();
  await button(owner, 'Подтвердить отзыв').click();
  await button(owner, 'Создать ссылку').waitFor();
  assert.equal(published, undefined);
  await button(guest, 'Обновить комментарии').click();
  await guest.getByText('Ссылка недоступна').waitFor();
  assert.equal(await canvas.count(), 0);
  assert.equal(await guest.getByText(message).count(), 0);
  await shot(guest, 'revoked');
  await button(owner, 'Создать ссылку').click();
  await linkField.waitFor();
  const secondLink = await linkField.inputValue();
  await button(owner, 'Заменить ссылку').click();
  await button(owner, 'Подтвердить замену').click();
  await linkField.waitFor();
  assert.equal(tokens.length, 3);
  assert.notEqual(await linkField.inputValue(), secondLink);
  await guest.goto(secondLink);
  await guest.getByText('Ссылка недоступна').waitFor();
  await guest.goto(await linkField.inputValue());
  await canvas.waitFor();
  assert.equal(await guest.getByText(message).count(), 0, 'У новой ссылки нет предыдущих комментариев клиента');
  await guest.goBack();
  await guest.getByText('Ссылка недоступна').waitFor();
  assert.equal(await canvas.count(), 0);
  assert.deepEqual(errors, []);
  console.log('Проверены создание, копирование и отзыв ссылки, замена, изоляция редакций, комментарии, повтор после 503 и мобильный просмотр.');
} finally {
  await browser.close();
}
