import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' } } });
assert.ok(values['base-url'], 'Укажите --base-url.');
const url = new URL(values['base-url']);
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.protocol === 'http:';
const staging = url.hostname === 'cad-staging.peromebel.by' && url.protocol === 'https:' && !url.port;
assert.ok((local || staging) && !url.username && !url.password, 'Используйте HTTPS staging или локальный стенд.');
const base = url.origin;
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8')
  : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const browser = await chromium.launch({ headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });

const vertices = [[0, 2400], [4000, 2400], [2200, 0], [0, 0]]
  .map(([xMm, zMm], index) => ({ id: 'v-' + index, xMm, zMm }));
const walls = ['north', 'diagonal', 'south', 'west'].map((id, index) => ({ id, startVertexId: vertices[index].id,
  endVertexId: vertices[(index + 1) % vertices.length].id }));
const window = { id: 'window', wall: 'north', kind: 'window', offsetMm: 500, widthMm: 1200, bottomMm: 950, heightMm: 1100 };
const door = { id: 'door', wall: 'south', kind: 'door', offsetMm: 550, widthMm: 900, bottomMm: 0, heightMm: 2100 };
const cabinet = { id: 'cabinet', templateId: 'base-door', templateVersion: 1, dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 },
  wall: 'north', offsetMm: 2200, elevationMm: 0 };

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  assert.equal((await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 })).status(), 200);
  const created = await context.request.post(base + '/api/web/cad/planner/projects', { headers: { 'idempotency-key': randomUUID() },
    data: { name: 'Приёмка перемещения в 3D',
    room: { widthMm: 4000, depthMm: 2400, heightMm: 2600, wallThicknessMm: 100, openings: [window, door], wallGraph: { vertices, walls } },
    blocks: [cabinet] } });
  assert.equal(created.status(), 201, await created.text());
  const { project } = await created.json();
  const projectUrl = `${base}/api/web/cad/planner/projects/${project.id}`;
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${base}/?planner=${project.id}`);
  const stage = page.getByRole('region', { name: '3D-конструктор' });
  const viewport = stage.locator('.viewport-host').first();
  await viewport.and(page.locator('[data-model-phase="ready"]')).waitFor({ timeout: 45_000 });
  const cover = stage.getByRole('button', { name: 'Скрыть стены', exact: true });
  if (await cover.count()) await cover.click();
  await stage.getByRole('button', { name: 'Сверху', exact: true }).click();
  const canvas = viewport.locator('canvas');
  await canvas.evaluate(element => { element.dataset.placementAcceptance = 'initial'; });
  const seed = await (await context.request.get(`${projectUrl}/revisions/${project.revision.id}/scene`)).json();
  const { min, max } = seed.bounds;
  const bounds = await canvas.boundingBox();
  assert.ok(bounds);
  const pixelsPerMm = Math.min(bounds.width / (max[0] - min[0]), bounds.height / (max[2] - min[2])) / 1.29;
  const point = ([x, z]) => ({ x: bounds.x + bounds.width / 2 - (x - (min[0] + max[0]) / 2) * pixelsPerMm,
    y: bounds.y + bounds.height / 2 - (z - (min[2] + max[2]) / 2) * pixelsPerMm });

  async function drag(from, to, wall, allowed = true) {
    const start = point(from), end = point(to);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 12 });
    await stage.locator(`[data-placement-valid="${allowed}"][data-placement-wall="${wall}"]`).waitFor({ timeout: 4000 });
    await page.mouse.up();
  }

  await drag([1100, 2450], [0, 1650], 'west');
  await drag([1200, -50], [2500, 350], 'diagonal');
  await drag([2500, 2070], [2620, 230], 'diagonal', false);
  await drag([2500, 2070], [3280, 1110], 'diagonal');
  assert.equal(await canvas.getAttribute('data-placement-acceptance'), 'initial', 'Перемещения на одном 3D-холсте');

  const toolbar = page.getByRole('toolbar', { name: 'Инструменты конструктора' });
  await toolbar.getByRole('button', { name: 'Каталог', exact: true }).click();
  const catalog = page.getByRole('dialog', { name: 'Каталог блоков', exact: true });
  await catalog.getByRole('button', { name: 'Нижний шкаф с ящиками', exact: true }).click();
  const place = catalog.getByRole('button', { name: 'Разместить на холсте', exact: true });
  await place.dragTo(toolbar.getByRole('button', { name: 'ИИ', exact: true }));
  await viewport.and(page.locator('[data-placement-tool="move"]')).waitFor({ timeout: 5000 });
  const destination = point([2100, 2380]);
  await place.dragTo(viewport, { targetPosition: { x: destination.x - bounds.x, y: destination.y - bounds.y } });
  await catalog.waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(await canvas.getAttribute('data-placement-acceptance'), 'initial');
  assert.deepEqual((await (await context.request.get(projectUrl)).json()).project.revision, project.revision,
    'Черновые перемещения сохраняются только после команды');
  const waiting = page.waitForResponse(response => response.url() === projectUrl + '/revisions' && response.request().method() === 'POST');
  await toolbar.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const saved = await waiting;
  assert.equal(saved.status(), 201, await saved.text());
  const { project: { revision } } = await saved.json();
  assert.deepEqual(revision.snapshot.room.openings.map(({ id, wall }) => [id, wall]), [['window', 'west'], ['door', 'diagonal']]);
  assert.equal(revision.snapshot.blocks.find(block => block.id === 'cabinet')?.wall, 'diagonal');
  assert.equal(revision.snapshot.blocks.find(block => block.templateId === 'base-drawers')?.wall, 'north');
  const after = await (await context.request.get(`${projectUrl}/revisions/${revision.id}/scene`)).json();
  assert.equal(after.solids.filter(part => part.role === 'room-window-glass').length, 2);
  assert.equal(after.solids.filter(part => part.role === 'room-door-leaf').length, 1);
  assert.equal(after.solids.filter(part => part.role === 'room-door-handle').length, 6);
  const side = after.panels.find(part => part.id === 'cabinet/side-l');
  assert.equal(side.frame.thickness, 16);
  assert.ok(side.frame.rotation.filter(value => Math.abs(value) > .05).length >= 2, 'Панель повернулась вместе со шкафом');
  await page.reload();
  await viewport.and(page.locator(`[data-model-phase="ready"][data-model-revision="${revision.id}"]`)).waitFor({ timeout: 45_000 });
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать B3D', exact: true }).click();
  const bytes = await readFile(await (await downloading).path());
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'BZ85');
  assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
  console.log(JSON.stringify({ scenario: 'cad-direct-placement', base, project: project.id, revision: revision.id,
    openingWalls: ['west', 'diagonal'], furnitureWalls: ['diagonal', 'north'], invalidDropRejected: true,
    b3dSha256: createHash('sha256').update(bytes).digest('hex'), status: 'passed' }));
} catch (error) {
  console.error((error instanceof Error ? error.message : String(error)).replaceAll(invite, '[скрыто]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
