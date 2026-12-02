import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') :
  process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const browser = await chromium.launch({ headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const ready = '[data-model-phase="ready"]';

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, reducedMotion: 'reduce' });
  assert.equal((await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 })).status(), 200);
  const catalogue = base + '/api/web/cad/planner/catalog';
  const listed = await context.request.get(catalogue);
  assert.equal(listed.status(), 200);
  const { templates } = await listed.json();
  assert.ok(templates.length >= 36);
  const groups = {};
  for (const template of templates) groups[template.group] = (groups[template.group] ?? 0) + 1;
  for (const group of ['lower', 'upper', 'tall', 'wardrobes', 'dressers', 'shelves', 'hallway']) assert.ok(groups[group]);
  const wardrobe = templates.find(item => item.id === 'wardrobe-mirror');
  assert.ok(wardrobe);
  const width = Math.min(wardrobe.defaults.widthMm + 100, wardrobe.max.widthMm);
  assert.ok(width > wardrobe.defaults.widthMm);
  const room = { widthMm: 5200, depthMm: 3200, heightMm: 2800, wallThicknessMm: 100, openings: [], wallGraph: {
    vertices: [[0, 3200], [5200, 3200], [2800, 0], [0, 0]].map(([xMm, zMm], index) => ({ id: 'v-' + index, xMm, zMm })),
    walls: ['north', 'diagonal', 'south', 'west'].map((id, index) => ({ id, startVertexId: 'v-' + index, endVertexId: 'v-' + ((index + 1) % 4) })),
  } };
  const projects = base + '/api/web/cad/planner/projects';
  const created = await context.request.post(projects, { headers: { 'idempotency-key': randomUUID() }, data: { name: 'Приёмка расширенного каталога', room } });
  assert.equal(created.status(), 201, await created.text());
  const { project } = await created.json();
  const projectUrl = `${projects}/${project.id}`;
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${base}/?planner=${project.id}`);
  const stage = page.getByRole('region', { name: '3D-конструктор' });
  const model = stage.locator(ready).first();
  await model.waitFor({ timeout: 45_000 });
  await stage.getByRole('button', { name: 'Сверху' }).click();
  const original = await (await context.request.get(`${projectUrl}/revisions/${project.revision.id}/scene`)).json();
  const viewport = await model.boundingBox();
  assert.ok(viewport);
  const { min, max } = original.bounds;
  const zoom = Math.min(viewport.width / (max[0] - min[0]), viewport.height / (max[2] - min[2])) / 1.29;
  const destination = { x: viewport.x + viewport.width / 2 - (4300 - (min[0] + max[0]) / 2) * zoom,
    y: viewport.y + viewport.height / 2 - (2000 - (min[2] + max[2]) / 2) * zoom };
  const toolbar = page.getByRole('toolbar', { name: 'Инструменты конструктора' });
  await toolbar.getByRole('button', { name: 'Каталог', exact: true }).click();
  const catalog = page.getByRole('dialog', { name: 'Каталог блоков', exact: true });
  await catalog.getByRole('combobox', { name: 'Группа' }).selectOption('wardrobes');
  await catalog.getByRole('searchbox', { name: 'Поиск' }).fill('wardrobe mirror');
  await catalog.getByRole('button', { name: wardrobe.name, exact: true }).click();
  const measuring = page.waitForResponse(response => response.url().includes(`/${wardrobe.id}/${wardrobe.version}/scene?`) &&
    new URL(response.url()).searchParams.get('widthMm') === String(width));
  await catalog.getByLabel('Ширина блока', { exact: true }).fill(String(width));
  const preview = await measuring;
  assert.equal(preview.status(), 200, await preview.text());
  const demo = await preview.json();
  assert.ok(Math.abs(demo.bounds.max[0] - demo.bounds.min[0] - width) < .001);
  await catalog.locator(ready).waitFor({ timeout: 45_000 });
  await catalog.getByRole('button', { name: 'Разместить на холсте' }).click();
  await page.mouse.move(destination.x, destination.y);
  await stage.locator('[data-placement-valid="true"][data-placement-wall="diagonal"]').waitFor();
  await page.mouse.click(destination.x, destination.y);
  const saving = page.waitForResponse(response => response.url() === projectUrl + '/revisions' && response.request().method() === 'POST');
  await toolbar.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const saved = await saving;
  assert.equal(saved.status(), 201, await saved.text());
  const { project: { revision } } = await saved.json();
  const [block] = revision.snapshot.blocks;
  assert.equal(block.templateId, wardrobe.id);
  assert.equal(block.wall, 'diagonal');
  assert.equal(block.dimensions.widthMm, width);
  await stage.locator(`${ready}[data-model-revision="${revision.id}"]`).waitFor({ timeout: 45_000 });
  const scene = await (await context.request.get(`${projectUrl}/revisions/${revision.id}/scene`)).json();
  const hinges = scene.motions.filter(motion => motion.kind === 'door');
  assert.equal(hinges.length, 1, 'Зеркальная дверь имеет одну петлевую группу');
  const members = new Set(hinges[0].tracks.flatMap(track => track.partIds));
  assert.ok(members.size >= 2, 'Зеркало движется вместе с полотном');
  const part = scene.panels.find(part => members.has(part.id));
  assert.ok(part);
  assert.ok(scene.panels.some(part => part.moduleId === block.id && part.frame?.thickness === 16 && Math.abs(part.frame.rotation[1]) > .05));
  await stage.locator('.details-button').click();
  await stage.locator('.part-options').getByRole('button', { name: part.name, exact: true }).first().click();
  await stage.getByRole('menuitem', { name: 'Открыть', exact: true }).click();
  await stage.getByText(`Открыто 1 из ${scene.motions.length}`, { exact: true }).waitFor();
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать B3D' }).click();
  const bytes = await readFile(await (await downloading).path());
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'BZ85');
  assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
  console.log(JSON.stringify({ scenario: 'cad-parametric-catalog', base, count: templates.length, groups, project: project.id,
    revision: revision.id, cabinetWidthMm: width, hinges: hinges.length, b3dSha256: createHash('sha256').update(bytes).digest('hex'), status: 'passed' }));
} catch (error) {
  console.error((error instanceof Error ? error.message : String(error)).replaceAll(invite, '[скрыто]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
