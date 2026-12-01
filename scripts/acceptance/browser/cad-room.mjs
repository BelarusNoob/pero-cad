import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' } } });
if (!values['base-url']) throw new Error('Укажите --base-url.');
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

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const session = await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 });
  assert.equal(session.status(), 200, 'Вход сотрудника');
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await page.getByRole('button', { name: 'План помещения', exact: true }).click();
  await page.getByRole('textbox', { name: 'Название помещения' }).fill('Контрольное помещение');
  await page.getByRole('button', { name: 'Создать помещение', exact: true }).click();
  const plan = page.getByLabel('План помещения 2D');
  await plan.waitFor();
  await page.getByLabel('Ширина помещения', { exact: true }).fill('3900');
  await page.getByRole('button', { name: 'Добавить дверь', exact: true }).click();
  const door = page.getByRole('group', { name: 'Дверь 1', exact: true });
  await door.getByLabel('Ширина проёма').fill('900');
  await door.getByLabel('Высота проёма').fill('2100');
  await page.getByRole('button', { name: 'Добавить окно', exact: true }).click();
  const window = page.getByRole('group', { name: 'Окно 1', exact: true });
  await window.getByLabel('Отступ от угла').fill('1200');
  await window.getByLabel('Ширина проёма').fill('900');
  await window.getByLabel('Высота проёма').fill('1100');

  const saved = page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname.endsWith('/revisions'));
  await page.getByRole('button', { name: 'Сохранить помещение', exact: true }).click();
  const response = await saved;
  assert.equal(response.status(), 201);
  const { project } = await response.json();
  assert.equal(project.revision.snapshot.room.widthMm, 3900);
  assert.equal(project.revision.snapshot.room.depthMm, 2800);
  assert.equal(project.revision.snapshot.room.heightMm, 2600);
  assert.equal(project.revision.snapshot.room.openings.length, 2);

  await page.getByRole('tab', { name: '3D', exact: true }).click();
  const model = page.locator('[data-model-phase="ready"]');
  await model.waitFor({ timeout: 45_000 });
  assert.ok(Number(await model.getAttribute('data-rendered-parts')) > 5);
  const sceneRoute = `/api/web/cad/planner/projects/${project.id}/revisions/${project.revision.id}/scene`;
  const shape = await (await context.request.get(base + sceneRoute)).json();
  const occupies = point => shape.panels.some(panel =>
    point.every((coordinate, axis) => coordinate > panel.min[axis] && coordinate < panel.max[axis]));
  assert.equal(occupies([3150, 1000, -50]), false, 'Дверной проём свободен');
  assert.equal(occupies([1400, 1200, 2850]), false, 'Оконный проём свободен');
  assert.equal(occupies([400, 1200, 2850]), true, 'Задняя стена имеет толщину');

  await page.reload();
  await page.getByLabel('Ширина помещения', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Ширина помещения', { exact: true }).inputValue(), '3900');
  assert.equal(await page.getByRole('group', { name: 'Окно 1', exact: true }).getByLabel('Отступ от угла').inputValue(), '1200');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await plan.isVisible(), 'План доступен на мобильном экране');
  assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
  console.log(JSON.stringify({ scenario: 'planner-room', base, project: project.id, revision: project.revision.id,
    dimensions: [3900, 2800, 2600], openings: 2, status: 'passed' }));
} catch (error) {
  console.error((error instanceof Error ? error.message : String(error)).replaceAll(invite, '[скрыто]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
