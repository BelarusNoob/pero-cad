import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' } } });
assert.ok(values['base-url'], 'Укажите --base-url.');
const address = new URL(values['base-url']);
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname) && address.protocol === 'http:';
const staging = address.hostname === 'cad-staging.peromebel.by' && address.protocol === 'https:' && !address.port;
assert.ok((local || staging) && !address.username && !address.password, 'Используйте HTTPS staging или локальный стенд.');
const base = address.origin;
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') :
  process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const browser = await chromium.launch({ headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const ready = '[data-model-phase="ready"]';

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  assert.equal((await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 })).status(), 200);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', failure => errors.push(failure.message));
  await page.goto(base);
  await page.getByRole('button', { name: 'Создать проект', exact: true }).click();
  await page.getByRole('textbox', { name: 'Название помещения' }).fill('Приёмка текстовых команд ИИ');
  await page.getByRole('button', { name: 'Создать помещение', exact: true }).click();
  const stage = page.getByRole('region', { name: '3D-конструктор' });
  await stage.locator(ready).waitFor({ timeout: 45_000 });
  const projectId = new URL(page.url()).searchParams.get('planner');
  assert.ok(projectId && projectId !== 'list');
  const projectUrl = `${base}/api/web/cad/planner/projects/${projectId}`;
  const project = async () => (await (await context.request.get(projectUrl)).json()).project;
  const empty = (await project()).revision;
  assert.equal(empty.snapshot.room.wallGraph.walls.length, 0);
  const toolbar = page.getByRole('toolbar', { name: 'Инструменты конструктора' });
  await toolbar.getByRole('button', { name: 'ИИ', exact: true }).click();
  const panel = page.getByRole('complementary', { name: /ИИ.?помощник/u });
  const commandUrl = projectUrl + '/command-proposal';
  await panel.getByRole('textbox', { name: 'Команда для ИИ' }).fill(
    'Спроектируй комнату сложного ступенчатого контура от пола до потолка, затем предложи сложную мебель и расстановку.');
  const first = page.waitForRequest(request => request.url() === commandUrl && request.method() === 'POST');
  await panel.getByRole('button', { name: 'Получить предложение', exact: true }).click();
  await first;
  await new Promise(resolve => setTimeout(resolve, 450));
  const occupied = await context.request.post(commandUrl, { data: { baseRevisionId: empty.id, instruction: 'Проверь помещение.' } });
  assert.equal(occupied.status(), 429, 'Первый запрос ещё выполняется');
  await panel.getByRole('button', { name: 'Отменить запрос', exact: true }).click();
  await new Promise(resolve => setTimeout(resolve, 550));

  async function ask(instruction, revision) {
    await panel.getByRole('textbox', { name: 'Команда для ИИ' }).fill(instruction);
    const arriving = page.waitForResponse(response => response.url() === projectUrl + '/command-proposal' &&
      response.request().method() === 'POST', { timeout: 125_000 });
    await panel.getByRole('button', { name: 'Получить предложение', exact: true }).click();
    const result = await arriving;
    assert.equal(result.status(), 200, await result.text());
    const proposal = await result.json();
    assert.equal(proposal.kind, 'proposal', proposal.message);
    assert.equal(proposal.baseRevisionId, revision.id);
    assert.equal(proposal.inference?.modelId, 'deepseek-v4.1-flash');
    assert.equal(proposal.inference?.operation, 'planner_commands');
    await stage.locator(`${ready}[data-model-revision="${proposal.id}"]`).waitFor({ timeout: 45_000 });
    assert.equal(await stage.locator('.viewport-host').count(), 1);
    assert.deepEqual((await project()).revision, revision);
    const url = `${projectUrl}/proposals/${proposal.id}`;
    return { proposal, url, bytes: await (await context.request.get(url + '/glb')).body(),
      scene: await (await context.request.get(url + '/scene')).json() };
  }

  async function apply(prepared) {
    const waiting = page.waitForResponse(response => response.url() === prepared.url + '/apply' && response.request().method() === 'POST');
    await panel.getByRole('button', { name: 'Применить предложение', exact: true }).click();
    const result = await waiting;
    assert.equal(result.status(), 201, await result.text());
    const { project: { revision } } = await result.json();
    await stage.locator(`${ready}[data-model-revision="${revision.id}"]`).waitFor({ timeout: 45_000 });
    const bytes = await (await context.request.get(`${projectUrl}/revisions/${revision.id}/glb`)).body();
    assert.ok(bytes.equals(prepared.bytes), 'Сохранённый GLB совпадает с точным предпросмотром');
    return revision;
  }

  const blank = await ask('Измени только высоту потолка на 2700 мм. Контур стен пока оставь пустым.', empty);
  assert.equal(blank.scene.panels.length + (blank.scene.solids?.length ?? 0), 0);
  assert.equal(await panel.getByRole('button', { name: 'Применить предложение', exact: true }).isEnabled(), true);
  await panel.getByRole('button', { name: 'Отменить предложение', exact: true }).click();
  await stage.locator(`${ready}[data-model-revision="${empty.id}"]`).waitFor();
  const layout = await ask('Начерти прямоугольное помещение. Внутренние размеры 4000 на 3000 мм, высота 2700 мм, толщина стен 100 мм. ' +
    'На задней стене поставь окно шириной 1100 мм и высотой 1050 мм, низ 950 мм, отступ слева 1600 мм. ' +
    'Добавь на той же стене одну тумбу под мойку шириной 800 мм, высотой 900 мм и глубиной 620 мм, отступ слева 600 мм.', empty);
  assert.ok(layout.scene.solids.some(part => part.role === 'room-floor'));
  assert.equal(layout.scene.solids.filter(part => part.role === 'room-window-glass').length, 2);
  const built = await apply(layout);
  assert.equal(built.snapshot.room.heightMm, 2700);
  assert.equal(built.snapshot.room.widthMm, 4000);
  assert.equal(built.snapshot.room.depthMm, 3000);
  const [window] = built.snapshot.room.openings;
  assert.deepEqual([window.wall, window.offsetMm, window.widthMm, window.bottomMm, window.heightMm], ['back', 1600, 1100, 950, 1050]);
  const [block] = built.snapshot.blocks;
  assert.deepEqual([block.templateId, block.dimensions.widthMm, block.offsetMm], ['sink-base', 800, 600]);

  const moved = await ask('Перенеси единственное окно на левую стену. Отступ по левой стене 1200 мм. Сохрани ширину, высоту и высоту от пола.', built);
  assert.equal(moved.scene.groups.find(group => group.properties?.openingId === window.id).parentId, 'room-context/left');
  await panel.getByRole('button', { name: 'Отменить предложение', exact: true }).click();
  await stage.locator(`${ready}[data-model-revision="${built.id}"]`).waitFor({ timeout: 45_000 });
  assert.deepEqual((await project()).revision, built);
  await expectDiscarded(context, moved.url);

  const selected = layout.scene.panels.find(part => part.id === block.id + '/side-l');
  assert.ok(selected);
  await stage.locator('.details-button').click();
  await stage.locator('.part-options').getByRole('button', { name: selected.name, exact: true }).first().click();
  const decors = await (await context.request.get(`${base}/api/web/decors?q=${encodeURIComponent('дуб')}&limit=6`)).json();
  const decor = decors.items.find(item => item.code && item.name);
  assert.ok(decor);
  const decorate = await ask(`Назначь выбранной боковине декор «${decor.name}», код ${decor.code}. Остальные детали сохрани.`, built);
  const after = await apply(decorate);
  assert.ok(after.snapshot.appearance.some(choice => choice.partId === selected.id && choice.decorId === decor.id));
  assert.deepEqual(after.snapshot.room, built.snapshot.room);
  assert.deepEqual(after.snapshot.blocks, built.snapshot.blocks);
  assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
  console.log(JSON.stringify({ scenario: 'cad-ai-commands', base, project: projectId, revision: after.id,
    previews: [blank, layout, moved, decorate].map(item => item.proposal.inference), cancelledAndRetried: true, windowMovedInPreview: true,
    exactPreviewSha256: createHash('sha256').update(decorate.bytes).digest('hex'), status: 'passed' }));
} catch (error) {
  console.error((error instanceof Error ? error.message : String(error)).replaceAll(invite, '[скрыто]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}

async function expectDiscarded(context, url) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if ((await context.request.get(url + '/scene')).status() === 404) return;
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  assert.fail('Отменённый предпросмотр остался доступен.');
}
