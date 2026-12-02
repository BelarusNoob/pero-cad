import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, stepped: { type: 'boolean', default: false } } });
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
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const ready = '[data-model-phase="ready"]';

function hasMixedTurns(points) {
  const turns = points.map(([ax, az], index) => {
    const [bx, bz] = points[(index + 1) % points.length];
    const [cx, cz] = points[(index + 2) % points.length];
    return (bx - ax) * (cz - bz) - (bz - az) * (cx - bx);
  });
  return turns.some(turn => turn > 1) && turns.some(turn => turn < -1);
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const session = await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 });
  assert.equal(session.status(), 200, 'Вход сотрудника');
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await page.getByRole('button', { name: 'Создать проект', exact: true }).click();
  await page.getByRole('textbox', { name: 'Название помещения', exact: true }).fill(
    values.stepped ? 'Приёмка ступенчатого помещения' : 'Приёмка черчения в 3D');
  await page.getByRole('button', { name: 'Создать помещение', exact: true }).click();
  await page.locator(ready).waitFor({ timeout: 45_000 });
  const toolbar = page.getByRole('toolbar', { name: 'Инструменты конструктора' });
  await toolbar.waitFor();
  for (const name of ['Стены', 'Каталог', 'ИИ', 'Сохранить'])
    await toolbar.getByRole('button', { name, exact: true }).waitFor();
  assert.equal(await page.getByRole('tab', { name: '2D', exact: true }).count(), 0);
  const walls = toolbar.getByRole('button', { name: 'Стены', exact: true });
  if (await walls.getAttribute('aria-pressed') !== 'true') await walls.click();
  const projectId = new URL(page.url()).searchParams.get('planner');
  assert.ok(projectId && projectId !== 'list');
  const projectUrl = base + '/api/web/cad/planner/projects/' + projectId;
  const previous = await page.locator(ready).getAttribute('data-model-revision');
  assert.equal(Number(await page.locator(ready).getAttribute('data-rendered-parts')), 0, 'Начальная сцена пустая');
  const viewport = page.locator('.viewport-host');
  const bounds = await viewport.boundingBox();
  assert.ok(bounds && bounds.height > 540, 'Под черчение оставлена основная часть окна');
  const canvas = viewport.locator('canvas');
  const drawingCanvas = values.stepped ? await canvas.elementHandle() : undefined;
  const screenPoints = values.stepped ? [[.25, .36], [.73, .36], [.68, .54], [.49, .54], [.49, .70], [.25, .70]]
    : [[.25, .36], [.71, .36], [.60, .63], [.25, .68]];
  const points = screenPoints.map(([x, y]) => ({ x: bounds.x + bounds.width * x, y: bounds.y + bounds.height * y }));
  for (const [index, from] of points.entries()) {
    const to = points[(index + 1) % points.length];
    await page.mouse.click(from.x, from.y);
    await page.mouse.move(to.x, to.y);
    await page.getByText(/[0-9][0-9,.\s]*\sсм$/u).first().waitFor();
    await page.mouse.click(to.x, to.y);
  }
  if (values.stepped) {
    await viewport.and(page.locator('[data-wall-tool="drawing"]')).waitFor();
    const stage = page.getByRole('region', { name: '3D-конструктор' });
    await stage.getByRole('button', { name: 'Изометрия', exact: true }).click();
    await viewport.and(page.locator('[data-wall-tool="view"]')).waitFor();
    await stage.getByRole('button', { name: 'Сверху', exact: true }).click();
    await viewport.and(page.locator('[data-wall-tool="drawing"]')).waitFor();
    assert.equal(await canvas.count(), 1);
    assert.ok(await canvas.evaluate((current, original) => current === original, drawingCanvas),
      'Черчение и смена ракурса используют исходный 3D-холст');
  }
  const saving = page.waitForResponse(response => response.url() === projectUrl + '/revisions' &&
    response.request().method() === 'POST');
  await toolbar.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const saved = await saving;
  assert.equal(saved.status(), 201, await saved.text());
  const { project } = await saved.json();
  const current = project.revision.id;
  assert.notEqual(current, previous);
  const { vertices, walls: segments } = project.revision.snapshot.room.wallGraph;
  const expectedWalls = values.stepped ? 6 : 4;
  const positions = new Map(vertices.map(vertex => [vertex.id, vertex]));
  if (values.stepped) {
    const outline = segments.map((edge, index) => {
      assert.equal(edge.endVertexId, segments[(index + 1) % segments.length].startVertexId, 'Стены соединены в замкнутую цепь');
      const { xMm, zMm } = positions.get(edge.startVertexId);
      return [xMm, zMm];
    });
    assert.ok(hasMixedTurns(outline), 'Ступенчатый контур содержит повороты в обе стороны');
  }
  assert.equal(vertices.length, expectedWalls, 'Последний клик замкнул контур по существующей вершине');
  assert.equal(segments.length, expectedWalls);
  assert.equal(segments[segments.length - 1].endVertexId, segments[0].startVertexId);
  const obliqueWalls = segments.filter(edge => {
    const a = positions.get(edge.startVertexId), b = positions.get(edge.endVertexId);
    return Math.abs(a.xMm - b.xMm) >= 10 && Math.abs(a.zMm - b.zMm) >= 10;
  });
  if (values.stepped) assert.equal(obliqueWalls.length, 1, 'Сохранилась одна косая стена');
  else assert.ok(obliqueWalls.length > 0, 'Сохранилась косая стена');
  const savedScene = await context.request.get(projectUrl + '/revisions/' + current + '/scene');
  assert.equal(savedScene.status(), 200);
  const scene = await savedScene.json();
  const parts = [...scene.panels, ...(scene.solids ?? [])];
  assert.equal(parts.filter(part => part.role === 'room-wall').length, expectedWalls);
  const floors = parts.filter(part => part.role === 'room-floor');
  assert.equal(floors.length, 1);
  if (values.stepped) {
    const outline = floors[0].geometry?.contours?.[0];
    assert.equal(outline?.length, expectedWalls, 'Пол повторяет все стороны контура');
    assert.ok(hasMixedTurns(outline.map(segment => segment.start)), 'Пол сохраняет вогнутую ступень');
  }
  await page.reload();
  await page.locator(ready + '[data-model-revision="' + current + '"]').waitFor({ timeout: 45_000 });
  assert.equal(Number(await page.locator(ready).getAttribute('data-rendered-parts')), expectedWalls + 1);
  if (values.stepped) {
    assert.equal(await canvas.count(), 1);
    const reopened = await context.request.get(projectUrl);
    assert.equal(reopened.status(), 200);
    assert.deepEqual((await reopened.json()).project.revision.snapshot.room.wallGraph, project.revision.snapshot.room.wallGraph);
  }
  await page.goto(base);
  await page.getByRole('button', { name: 'Создать проект', exact: true }).click();
  await page.getByRole('textbox', { name: 'Название помещения', exact: true }).fill('Приёмка точной длины стены');
  await page.getByRole('button', { name: 'Создать помещение', exact: true }).click();
  await page.locator(ready).waitFor({ timeout: 45_000 });
  if (await walls.getAttribute('aria-pressed') !== 'true') await walls.click();
  const secondId = new URL(page.url()).searchParams.get('planner');
  assert.ok(secondId && secondId !== projectId);
  const secondUrl = base + '/api/web/cad/planner/projects/' + secondId;
  const secondBounds = await viewport.boundingBox();
  assert.ok(secondBounds);
  const drawingY = secondBounds.y + secondBounds.height * .36;
  await page.mouse.click(secondBounds.x + secondBounds.width * .25, drawingY);
  await page.mouse.move(secondBounds.x + secondBounds.width * .73, drawingY);
  await page.getByRole('button', { name: 'Задать точную длину стены' }).click();
  await page.getByRole('textbox', { name: 'Длина стены, см' }).fill('123,5');
  await page.getByRole('button', { name: 'Применить длину' }).click();
  const savingExact = page.waitForResponse(response => response.url() === secondUrl + '/revisions' &&
    response.request().method() === 'POST');
  await toolbar.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const savedExact = await savingExact;
  assert.equal(savedExact.status(), 201, await savedExact.text());
  const { project: exactProject } = await savedExact.json();
  const exactGraph = exactProject.revision.snapshot.room.wallGraph;
  assert.equal(exactGraph.walls.length, 1);
  assert.equal(exactGraph.vertices.length, 2);
  const [a, b] = exactGraph.vertices;
  const exactLengthMm = Math.hypot(b.xMm - a.xMm, b.zMm - a.zMm);
  assert.ok(Math.abs(exactLengthMm - 1235) < 1e-6, 'Точная длина стены сохранена в миллиметрах');
  await page.reload();
  await page.locator(ready + '[data-model-revision="' + exactProject.revision.id + '"]').waitFor({ timeout: 45_000 });
  assert.equal(Number(await page.locator(ready).getAttribute('data-rendered-parts')), 1, 'Незамкнутая стена без пола');
  assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
  console.log(JSON.stringify({ scenario: values.stepped ? 'cad-wall-drawing-stepped' : 'cad-wall-drawing',
    base, project: projectId, previous, revision: current,
    vertices: vertices.length, walls: segments.length, floor: true, source: 'pointer',
    exactLengthMm, openProject: secondId, openRevision: exactProject.revision.id, status: 'passed' }));
} catch (error) {
  console.error((error instanceof Error ? error.message : String(error)).replaceAll(invite, '[скрыто]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
