import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({
  options: {
    'base-url': { type: 'string' },
    catalog: { type: 'boolean', default: false },
    layout: { type: 'boolean', default: false },
    'export-b3d': { type: 'boolean', default: false },
    'b3d-out': { type: 'string' },
    'planner-review': { type: 'boolean', default: false },
    'ai-resize': { type: 'boolean', default: false },
    'ai-kitchen': { type: 'boolean', default: false },
  },
});
if (!values['base-url']) throw new Error('Укажите --base-url.');
if (values['ai-resize'] && !values.layout) throw new Error('Для ИИ-правки добавьте --layout.');
if ((values['export-b3d'] || values['b3d-out'] || values['planner-review']) && !values.layout && !values['ai-kitchen']) {
  throw new Error('Для проверки мебели используйте --layout или --ai-kitchen.');
}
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

async function runLayout(page, context, project) {
  async function add(name, index, wall, offset) {
    await page.getByRole('button', { name: 'Каталог блоков', exact: true }).click();
    const catalog = page.getByRole('dialog', { name: 'Каталог блоков' });
    await catalog.getByRole('button', { name, exact: true }).click();
    await catalog.getByLabel('Ширина блока', { exact: true }).fill('600');
    await catalog.getByRole('button', { name: 'Добавить в помещение', exact: true }).click();
    const block = page.getByRole('group', { name: `Блок ${index}`, exact: true });
    await block.getByRole('combobox', { name: 'Стена блока' }).selectOption(wall);
    await block.getByLabel('Отступ блока от угла', { exact: true }).fill(String(offset));
    return block;
  }

  async function save(expected) {
    const waiting = page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname.endsWith('/revisions'));
    await page.getByRole('button', { name: 'Сохранить помещение', exact: true }).click();
    const reply = await waiting;
    assert.equal(reply.status(), 201, 'Сохранение расстановки');
    const { project: updated } = await reply.json();
    assert.equal(updated.revision.snapshot.blocks.length, expected);
    return updated;
  }

  const original = await add('Нижний шкаф с дверцами', 1, 'back', 2700);
  await add('Нижний шкаф с ящиками', 2, 'back', 3300);
  const straight = await save(2);
  assert.ok(await page.locator('[data-planner-block]').count() >= 2);
  await add('Нижний шкаф с дверцами', 3, 'right', 620);
  await save(3);
  await original.getByLabel('Ширина блока', { exact: true }).fill('800');
  await original.getByLabel('Отступ блока от угла', { exact: true }).fill('2500');
  const resized = await save(3);
  assert.equal(resized.revision.snapshot.blocks[0].dimensions.widthMm, 800);
  assert.deepEqual(resized.revision.snapshot.blocks[1], straight.revision.snapshot.blocks[1]);
  await page.getByRole('tab', { name: '3D', exact: true }).click();
  const model = page.locator('[data-model-phase="ready"]');
  await model.waitFor({ timeout: 45_000 });
  const sceneRoute = `/api/web/cad/planner/projects/${project.id}/revisions/${resized.revision.id}/scene`;
  const shape = await (await context.request.get(base + sceneRoute)).json();
  assert.equal(shape.panels.filter(panel => panel.role === 'countertop').length, 2);
  const side = shape.panels.find(panel => panel.id === resized.revision.snapshot.blocks[0].id + '/side-l');
  assert.equal(side.max[0] - side.min[0], 16);
  await page.getByRole('tab', { name: '2D', exact: true }).click();
  await page.reload();
  await page.getByRole('group', { name: 'Блок 3', exact: true }).waitFor();
  assert.equal(await page.getByRole('group', { name: 'Блок 1', exact: true }).getByLabel('Ширина блока').inputValue(), '800');
  return resized.revision.id;
}

async function runAiResize(page, context, project) {
  const projectPath = '/api/web/cad/planner/projects/' + project.id;
  const form = page.getByRole('group', { name: 'Блок 1', exact: true });
  const width = form.getByLabel('Ширина блока', { exact: true });
  const revisionReply = () => page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname === projectPath + '/revisions');
  await width.fill('600');
  const preparing = revisionReply();
  await page.getByRole('button', { name: 'Сохранить помещение', exact: true }).click();
  const start = await preparing;
  assert.equal(start.status(), 201);
  const { project: { revision: before } } = await start.json();
  const original = before.snapshot.blocks[0];
  assert.equal(original.dimensions.widthMm, 600);
  const room = before.snapshot.room;

  await width.focus();
  const title = 'Изменить шкаф с ИИ';
  await form.getByRole('button', { name: title, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: title });
  await dialog.getByRole('textbox', { name: 'Команда для ИИ', exact: true }).fill('Сделай выбранный шкаф на 20 сантиметров шире.');
  const reading = page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname === projectPath + '/resize-proposal', { timeout: 65_000 });
  await dialog.getByRole('button', { name: 'Получить предложение', exact: true }).click();
  const answer = await reading;
  assert.equal(answer.status(), 200, await answer.text());
  const { proposal, inference } = await answer.json();
  assert.equal(inference?.modelId, 'glm-5.3-flash', 'Стенд вызвал живую модель');
  assert.equal(inference?.operation, 'planner_resize');
  assert.equal(proposal.baseRevisionId, before.id);
  assert.equal(proposal.kind, 'resize');
  assert.equal(proposal.blockId, original.id);
  assert.deepEqual(proposal.before, original.dimensions);
  assert.deepEqual(proposal.after, { ...original.dimensions, widthMm: 800 });
  await dialog.getByRole('list', { name: 'Предлагаемые размеры' }).getByText(/600\s*→\s*800\s*мм/u).waitFor();
  assert.equal(await width.inputValue(), '600', 'Предложение не меняет размеры до применения');
  const unchanged = await (await context.request.get(base + projectPath)).json();
  assert.equal(unchanged.project.revision.id, before.id, 'Предложение не сохраняет редакцию');

  const saving = revisionReply();
  await dialog.getByRole('button', { name: 'Применить предложение', exact: true }).click();
  const saved = await saving;
  assert.equal(saved.status(), 201);
  const { project: { revision: after } } = await saved.json();
  assert.deepEqual(after.snapshot.room, room);
  assert.deepEqual(after.snapshot.blocks, [
    { ...original, dimensions: { ...original.dimensions, widthMm: 800 } }, ...before.snapshot.blocks.slice(1),
  ]);
  const scene = await (await context.request.get(base + projectPath + '/revisions/' + after.id + '/scene')).json();
  const side = scene.panels.find(part => part.id === original.id + '/side-l');
  assert.ok(side);
  assert.equal(side.max[0] - side.min[0], 16, 'Толщина боковины 16 мм после ИИ-правки');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await width.inputValue(), '800');
  return { revision: after.id, inference, beforeMm: 600, afterMm: 800, thicknessMm: 16 };
}

async function checkWalls(view, wallsShown) {
  const show = view.getByRole('button', { name: 'Показать стены', exact: true });
  const hide = view.getByRole('button', { name: 'Скрыть стены', exact: true });
  const action = wallsShown ? hide : show;
  const inverse = wallsShown ? show : hide;
  await action.waitFor();
  const canvas = view.locator('[data-model-phase="ready"] canvas').first();
  const original = await canvas.screenshot();
  await action.click();
  await inverse.waitFor();
  let changed = false;
  for (let attempt = 0; attempt < 20 && !changed; attempt++) {
    changed = !original.equals(await canvas.screenshot());
    if (!changed) await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.ok(changed, 'Переключение стен изменяет 3D-вид помещения');
  await inverse.click();
  await action.waitFor();
  for (let attempt = 0; attempt < 20; attempt++) {
    if (original.equals(await canvas.screenshot())) return;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.fail('После обратного переключения исходный вид помещения не восстановился.');
}

async function runAiKitchens(page, context, project) {
  const projectPath = '/api/web/cad/planner/projects/' + project.id;
  const forms = [
    {
      shape: 'straight', label: 'Прямая кухня', tops: 1,
      instruction: 'Прямая кухня 2,4 м вдоль задней стены. Только нижние модули высотой 900 мм и глубиной 620 мм. Нужны мойка шириной ровно 800 мм, ящики и место под духовку.',
      legs: [{ wall: 'back', lengthMm: 2400, reservedMm: 0 }],
    },
    {
      shape: 'corner', label: 'Г-образная кухня', tops: 2,
      instruction: 'Г-образная кухня. Длины от общего угла: 3000 мм по задней стене, 1800 мм по правой. Только нижние модули высотой 900 мм и глубиной 620 мм. На задней стене мойка и ящики, на правой шкафы с дверцами.',
      legs: [{ wall: 'back', lengthMm: 3000, reservedMm: 0 }, { wall: 'right', lengthMm: 1800, reservedMm: 620 }],
    },
  ];
  const scenarios = [];
  for (const form of forms) {
    const { project: { revision: before } } = await (await context.request.get(base + projectPath)).json();
    const title = 'Спроектировать кухню с ИИ';
    await page.getByRole('button', { name: title, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: title });
    await dialog.getByRole('textbox', { name: 'Задание для кухни', exact: true }).fill(form.instruction);
    const preparing = page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === projectPath + '/kitchen-proposal', { timeout: 90_000 });
    await dialog.getByRole('button', { name: 'Получить предложение', exact: true }).click();
    const answer = await preparing;
    assert.equal(answer.status(), 200, await answer.text());
    const { proposal, inference } = await answer.json();
    assert.equal(inference?.modelId, 'glm-5.3-flash', 'Стенд вызвал живую модель');
    assert.equal(inference?.operation, 'planner_kitchen');
    assert.equal(proposal.kind, 'kitchen', proposal.message);
    assert.equal(proposal.baseRevisionId, before.id);
    assert.equal(proposal.shape, form.shape);
    assert.deepEqual(proposal.legs.map(({ wall, lengthMm, reservedMm }) => ({ wall, lengthMm, reservedMm })), form.legs);
    for (const leg of proposal.legs) {
      const modules = proposal.blocks.filter(block => block.wall === leg.wall);
      assert.ok(modules.length >= 1);
      assert.ok(modules.every(block => block.elevationMm === 0 && block.dimensions.depthMm === 620 && block.dimensions.heightMm === 900));
      const width = modules.reduce((total, module) => total + module.dimensions.widthMm, 0);
      assert.ok(Math.abs(width + leg.reservedMm - leg.lengthMm) < 0.000001, 'Расстановка занимает весь заданный габарит');
    }
    if (form.shape === 'straight') {
      assert.equal(proposal.blocks.find(block => block.templateId === 'sink-base')?.dimensions.widthMm, 800);
      assert.ok(proposal.blocks.some(block => block.templateId === 'base-drawers'));
      assert.ok(proposal.blocks.some(block => block.templateId === 'appliance-base'));
    }
    await dialog.getByText(form.label, { exact: true }).waitFor();
    const unchanged = await (await context.request.get(base + projectPath)).json();
    assert.deepEqual(unchanged.project.revision, before, 'Предложение не поменяло рабочую редакцию');

    const applying = page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === projectPath + '/revisions');
    await dialog.getByRole('button', { name: 'Применить предложение', exact: true }).click();
    const saved = await applying;
    assert.equal(saved.status(), 201, await saved.text());
    const { project: { revision: after } } = await saved.json();
    assert.deepEqual(after.snapshot.room, before.snapshot.room);
    assert.deepEqual(after.snapshot.blocks, proposal.blocks);
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('tab', { name: '3D', exact: true }).click();
    await page.locator(`[data-model-phase="ready"][data-model-revision="${after.id}"]`).waitFor({ timeout: 45_000 });
    if (form.shape === 'corner') await checkWalls(page, false);
    const scene = await (await context.request.get(base + projectPath + '/revisions/' + after.id + '/scene')).json();
    assert.equal(scene.panels.filter(part => part.role === 'countertop').length, form.tops);
    await page.getByRole('tab', { name: '2D', exact: true }).click();
    scenarios.push({ shape: form.shape, revision: after.id, legs: proposal.legs, blocks: proposal.blocks.length, inference });
  }
  await page.reload();
  await page.locator('[data-planner-block]').first().waitFor();
  const { project: { revision } } = await (await context.request.get(base + projectPath)).json();
  assert.equal(revision.id, scenarios.at(-1).revision);
  return scenarios;
}

let reviewSecret;

async function runPlannerReview(page, context, project, revision) {
  const shapeUrl = `/api/web/cad/planner/projects/${project.id}/revisions/${revision}/scene`;
  const source = await (await context.request.get(base + shapeUrl)).json();
  const part = source.panels.find(panel => panel.moduleId !== 'room-context' &&
    source.materials.some(material => material.id === panel.materialId && material.kind === 'front'));
  assert.ok(part, 'В кухне есть фасад для согласования');
  await page.getByRole('checkbox', { name: 'Разрешить менять декоры' }).check();
  await page.getByRole('checkbox', { name: 'Разрешить комментарии' }).check();
  await page.getByRole('button', { name: 'Опубликовать обзор', exact: true }).click();
  const linkField = page.getByRole('textbox', { name: 'Ссылка на обзор' });
  await linkField.waitFor();
  const link = new URL(await linkField.inputValue());
  assert.equal(link.origin, base);
  reviewSecret = new URLSearchParams(link.hash.slice(1)).get('review');

  const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const secondContext = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const guest = await guestContext.newPage();
  const second = await secondContext.newPage();
  const model = guest.locator('[data-model-phase="ready"]');
  const secondModel = second.locator('[data-model-phase="ready"]');
  const canvas = secondModel.locator('canvas').first();
  async function waitForDecor(baseline) {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (!baseline.equals(await canvas.screenshot())) return;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error('Вторая сессия не показала выбранный декор кухни.');
  }
  async function selectPart() {
    await guest.locator('.details-button').click();
    await guest.locator('.part-options').getByRole('button', { name: part.name, exact: true }).first().click();
  }
  try {
    await Promise.all([guest.goto(link.href), second.goto(link.href)]);
    await Promise.all([model.waitFor({ timeout: 45_000 }), secondModel.waitFor({ timeout: 45_000 })]);
    assert.equal(await model.getAttribute('data-model-revision'), revision);
    assert.equal(await secondModel.getAttribute('data-model-revision'), revision);
    await checkWalls(second, false);
    const baseline = await canvas.screenshot();
    await selectPart();
    await guest.getByRole('menuitem', { name: 'Материал…', exact: true }).click();
    const decorPanel = guest.getByRole('dialog', { name: 'Декор детали' });
    const applied = guest.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/web/cad/review/appearance');
    await decorPanel.locator('.decor-tile').first().click();
    const appearance = await (await applied).json();
    assert.equal(appearance.overrides[0].partId, part.id);
    await waitForDecor(baseline);
    await decorPanel.getByRole('button', { name: 'Закрыть панель' }).click();
    await selectPart();
    await guest.getByRole('menuitem', { name: 'Комментировать…', exact: true }).click();
    const comments = guest.getByRole('dialog', { name: 'Комментарии' });
    const comment = 'Выбранный фасад согласован';
    await comments.getByRole('textbox', { name: 'Комментарий к детали' }).fill(comment);
    const sent = guest.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/web/cad/review/comments');
    await comments.getByRole('button', { name: 'Отправить комментарий' }).click();
    assert.equal((await sent).status(), 200);
    await comments.getByRole('button', { name: comment, exact: true }).waitFor();
    await second.getByRole('button', { name: 'Комментарии', exact: true }).click();
    await second.getByRole('dialog', { name: 'Комментарии' }).getByRole('button', { name: comment, exact: true }).click();
    await second.locator('.selected-part').getByText(part.name, { exact: true }).waitFor();

    await page.getByRole('button', { name: 'Обновить выбор клиента', exact: true }).click();
    await page.getByRole('list', { name: 'Декоры по деталям' }).getByText(part.name, { exact: true }).waitFor();
    const approval = page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname.endsWith('/review-appearance'));
    await page.getByRole('button', { name: 'Применить декоры обзора', exact: true }).click();
    const result = await approval;
    assert.equal(result.status(), 201);
    const { project: edited } = await result.json();
    assert.notEqual(edited.revision.id, revision);
    assert.deepEqual(edited.revision.snapshot.appearance, appearance.overrides);
    const newScene = await (await context.request.get(base + `/api/web/cad/planner/projects/${project.id}/revisions/${edited.revision.id}/scene`)).json();
    const updated = newScene.panels.find(panel => panel.id === part.id);
    assert.equal(newScene.materials.find(material => material.id === updated.materialId).texture.image, appearance.overrides[0].decorId);
    assert.deepEqual(updated.min, part.min);
    assert.deepEqual(updated.max, part.max);
    await guest.reload();
    await model.waitFor({ timeout: 45_000 });
    assert.equal(await model.getAttribute('data-model-revision'), revision, 'Обзор остаётся на опубликованной редакции');
    await page.getByRole('button', { name: 'Отключить обзор', exact: true }).click();
    await Promise.all([guest, second].map(guestPage =>
      guestPage.getByRole('heading', { name: 'Ссылка на обзор недоступна' }).waitFor({ timeout: 10_000 })));
    await page.getByRole('button', { name: 'История обзоров', exact: true }).click();
    const history = page.getByRole('dialog', { name: 'История обзоров' });
    await history.getByRole('combobox', { name: 'Редакция обзора' }).selectOption(revision);
    await history.locator(`[data-model-phase="ready"][data-model-revision="${revision}"]`).waitFor({ timeout: 45_000 });
    await history.getByRole('button', { name: 'Комментарии', exact: true }).click();
    await history.getByRole('button', { name: comment, exact: true }).click();
    await history.locator('.selected-part').getByText(part.name, { exact: true }).waitFor();
    await history.getByRole('button', { name: 'Закрыть', exact: true }).click();
    return edited.revision.id;
  } finally {
    const ownerRoute = base + '/api/web/cad/projects/' + project.id + '/review';
    const active = await context.request.get(ownerRoute).catch(() => undefined);
    const review = active?.ok() ? (await active.json()).review : null;
    if (review?.id) await context.request.delete(ownerRoute + '/' + review.id).catch(() => undefined);
    await Promise.all([guestContext.close(), secondContext.close()]);
  }
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const session = await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 });
  assert.equal(session.status(), 200, 'Вход сотрудника');
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await page.getByRole('button', { name: 'Загрузить модель', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Архив проектов', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Создать проект', exact: true }).click();
  await page.getByRole('button', { name: 'На главную', exact: true }).click();
  await page.getByRole('button', { name: 'Создать проект', exact: true }).click();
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
  await checkWalls(page, true);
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
  if (values.catalog) {
    await page.getByLabel('Ширина помещения', { exact: true }).fill('4000');
    await page.getByRole('button', { name: 'Каталог блоков', exact: true }).click();
    const catalog = page.getByRole('dialog', { name: 'Каталог блоков' });
    await catalog.waitFor();
    for (const name of ['Нижний шкаф с дверцами', 'Нижний шкаф с ящиками', 'Тумба под мойку',
      'Модуль под технику', 'Навесной шкаф', 'Пенал', 'Угловой добор']) {
      await catalog.getByRole('button', { name, exact: true }).waitFor();
    }
    await catalog.getByRole('button', { name: 'Нижний шкаф с дверцами', exact: true }).click();
    const shapeReady = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.endsWith('/catalog/base-door/1/scene') && url.searchParams.get('widthMm') === '800' && response.ok();
    });
    await catalog.getByLabel('Ширина блока', { exact: true }).fill('800');
    await catalog.getByLabel('Ширина блока', { exact: true }).press('Tab');
    const template = await (await shapeReady).json();
    assert.equal(template.bounds.max[0] - template.bounds.min[0], 800);
    await catalog.locator('[data-model-phase="ready"]').waitFor({ timeout: 45_000 });
    await catalog.getByRole('button', { name: 'Закрыть', exact: true }).click();
    assert.equal(await page.getByLabel('Ширина помещения', { exact: true }).inputValue(), '4000');
    const existing = await (await context.request.get(base + '/api/web/cad/planner/projects/' + project.id)).json();
    assert.equal(existing.project.revision.id, project.revision.id, 'Предпросмотр не создаёт редакцию комнаты');
    await page.getByLabel('Ширина помещения', { exact: true }).fill('3900');
  }
  let checkedRevision = values.layout ? await runLayout(page, context, project) : project.revision.id;
  const aiResize = values['ai-resize'] ? await runAiResize(page, context, project) : undefined;
  if (aiResize) checkedRevision = aiResize.revision;
  const aiKitchen = values['ai-kitchen'] ? await runAiKitchens(page, context, project) : undefined;
  if (aiKitchen) checkedRevision = aiKitchen.at(-1).revision;
  if (values['planner-review']) checkedRevision = await runPlannerReview(page, context, project, checkedRevision);
  let b3dSha256;
  if (values['export-b3d'] || values['b3d-out']) {
    const waiting = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Скачать B3D', exact: true }).click();
    const download = await waiting;
    assert.ok(/\.b3d$/iu.test(download.suggestedFilename()));
    const bytes = await readFile(await download.path());
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'BZ85');
    const address = `/api/web/cad/planner/projects/${project.id}/revisions/${checkedRevision}/b3d`;
    const repeat = await context.request.get(base + address);
    assert.ok(bytes.equals(await repeat.body()), 'B3D той же редакции побайтно совпадает');
    b3dSha256 = createHash('sha256').update(bytes).digest('hex');
    if (values['b3d-out']) await writeFile(values['b3d-out'], bytes, { flag: 'wx' });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await plan.isVisible(), 'План доступен на мобильном экране');
  assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
  console.log(JSON.stringify({ scenario: 'planner-room', base, project: project.id, revision: checkedRevision,
    dimensions: [3900, 2800, 2600], openings: 2, catalog: values.catalog, layout: values.layout,
    aiResize, aiKitchen, plannerReview: values['planner-review'], b3dSha256, status: 'passed' }));
} catch (error) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [invite, reviewSecret].filter(Boolean)) message = message.replaceAll(secret, '[скрыто]');
  console.error(message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
