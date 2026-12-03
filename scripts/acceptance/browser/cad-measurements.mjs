import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';
import { makeAuthoredDimensionB3dFixture } from '../fixtures/workshop-b3d.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
  'b3d-authored': { type: 'boolean' },
  'screenshots-dir': { type: 'string' },
  width: { type: 'string', default: '390' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
const authoredB3d = values['b3d-authored'];
assert.ok(authoredB3d ? values.file === undefined : values.file && /\.(?:b3d|skp)$/iu.test(values.file),
  'Укажите контрольный B3D или SKP с габаритами 1000 мм либо выберите --b3d-authored.');
const width = Number(values.width);
assert.ok(width === 320 || width === 390, 'Укажите одну из проверочных ширин экрана: 320 или 390.');
const format = authoredB3d || values.file.toLowerCase().endsWith('.b3d') ? 'b3d' : 'skp';
const fixture = authoredB3d ? makeAuthoredDimensionB3dFixture() : await readFile(values.file);
const digest = createHash('sha256').update(fixture).digest('hex');
if (format === 'skp') assert.ok([
  '8d99f5af1fc7821cc1ea337a75a50285eec9cbe627d4bb6ac69f1a8abce9cd3e',
  'b31541f2686fd2565b4b41d4c2ab19f2e11a40be93279abb6760594300e76e9c',
].includes(digest), 'Контрольный SKP не совпадает с закреплёнными образцами 2017/2026.');
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const api = base + '/api/web/cad';
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

async function json(response, expected) {
  assert.equal(response.status(), expected);
  return response.json();
}

async function tapCorner(page, model, side) {
  await model.scrollIntoViewIfNeeded();
  const rect = await model.boundingBox();
  assert.ok(rect && rect.width > 250 && rect.height > 200, 'Видимая область модели должна вмещать обе точки линейки.');
  // Камера ортографического вида вписывает куб с полями. Луч ставим чуть внутри видимой вершины.
  const padding = rect.width / rect.height < .85 ? 1.36 : 1.29;
  const inset = Math.min(rect.width, rect.height) / (2 * padding) - 4;
  const x = rect.x + rect.width / 2 + side * inset;
  const y = rect.y + rect.height / 2 + inset;
  const visible = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.matches('.viewport-host canvas'), { x, y });
  assert.ok(visible, 'Точка куба должна попадать в доступную для касания область 3D');
  await page.touchscreen.tap(x, y);
}

async function measureWidth(page, model, ruler) {
  const height = await model.evaluate(element => element.getBoundingClientRect().height);
  const stableHeight = async () => {
    const currentHeight = await model.evaluate(element => element.getBoundingClientRect().height);
    assert.ok(Math.abs(currentHeight - height) < 1, 'Подпись точки не должна смещать область 3D');
  };
  await tapCorner(page, model, -1);
  await ruler.and(page.locator('[data-measurement-count="1"]')).waitFor();
  await stableHeight();
  await tapCorner(page, model, 1);
  await ruler.and(page.locator('[data-measurement-count="2"]')).waitFor();
  await stableHeight();
  const distance = Number(await ruler.getAttribute('data-measurement-mm'));
  assert.ok(Math.abs(distance - 1000) < .02, 'Расстояние между вершинами куба должно быть 1000 мм');
  assert.equal(await ruler.getAttribute('data-snap-first'), 'vertex');
  assert.equal(await ruler.getAttribute('data-snap-second'), 'vertex');
  return distance;
}

try {
  const context = await browser.newContext({ viewport: { width, height: width === 320 ? 780 : 844 }, isMobile: true, hasTouch: true,
    reducedMotion: 'reduce' });
  await json(await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const submitted = await json(await context.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Проверка размеров.' + format, mimeType: 'application/octet-stream', buffer: fixture } },
  }), 202);
  const projectPath = api + '/projects/' + submitted.project.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await context.request.get(projectPath), 200));
    if (project.status === 'ready' || project.status === 'failed') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready');
  const revision = project.revisions[0].id;
  const scene = await json(await context.request.get(projectPath + '/revisions/' + revision + '/scene'), 200);
  assert.ok(scene.bounds.max.every((value, i) => Math.abs(value - scene.bounds.min[i] - 1000) < .02));
  assert.equal(scene.panels.length + (scene.solids?.length ?? 0) + (scene.previewParts?.length ?? 0), 1);
  const dimensions = scene.authoredDimensions ?? [];
  assert.equal(dimensions.length, format === 'skp' ? 2 : authoredB3d ? 1 : 0, 'Число авторских размеров должно совпадать с образцом');
  const expectedValue = authoredB3d ? 950 : 1000;
  assert.ok(dimensions.every(item => item.source === format && item.kind === 'linear' && Math.abs(item.valueMm - expectedValue) < .02));
  if (authoredB3d) assert.deepEqual([dimensions[0].start, dimensions[0].end, dimensions[0].lineStart, dimensions[0].lineEnd],
    [[0, 1000, 1000], [1000, 1000, 1000], [0, 1084, 1000], [1000, 1084, 1000]]);

  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  await page.goto(base + '/?cad=' + project.id);
  const model = page.locator('[data-model-phase="ready"]');
  await model.waitFor({ timeout: 45_000 });
  const openTools = page.getByRole('button', { name: 'Инструменты 3D', exact: true });
  await page.getByRole('button', { name: 'Спереди', exact: true }).tap();
  await openTools.tap();
  const tools = page.getByRole('dialog', { name: 'Инструменты 3D', exact: true });
  const authored = tools.getByRole('checkbox', { name: 'Авторские размеры', exact: true });
  if (dimensions.length) {
    const overlay = page.locator('.dimension-canvas');
    await authored.uncheck();
    const onlyOverall = await overlay.evaluate(canvas => canvas.toDataURL());
    await authored.check();
    await page.waitForFunction(reference => document.querySelector('.dimension-canvas')?.toDataURL() !== reference, onlyOverall);
    if (authoredB3d) await tools.getByRole('list', { name: 'Значения авторских размеров' }).getByText(/950 мм/u).waitFor();
  } else assert.equal(await authored.count(), 0, 'Кнопка авторских размеров видна только при наличии размеров в исходнике');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);

  await tools.getByRole('button', { name: 'Линейка', exact: true }).tap();
  await tools.waitFor({ state: 'hidden' });
  const ruler = page.getByRole('region', { name: 'Линейка', exact: true });
  await ruler.waitFor();
  const frontMm = await measureWidth(page, model, ruler);
  await page.getByRole('button', { name: 'Слева', exact: true }).tap();
  assert.equal(Number(await ruler.getAttribute('data-measurement-mm')), frontMm, 'Поворот камеры сохраняет измерение');
  await ruler.getByRole('button', { name: 'Очистить измерение', exact: true }).tap();
  const sideMm = await measureWidth(page, model, ruler);
  assert.match(await ruler.innerText(), /Вершина/u);
  const screenshots = values['screenshots-dir'];
  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    await page.screenshot({ path: join(screenshots, `ruler-${width}.png`), animations: 'disabled', fullPage: true });
  }
  await ruler.getByRole('button', { name: 'Закрыть линейку', exact: true }).tap();
  await ruler.waitFor({ state: 'hidden' });
  await openTools.and(page.locator(':focus')).waitFor();
  assert.equal(await model.getAttribute('data-model-revision'), revision);
  console.log(JSON.stringify({ scenario: 'cad-measurements', status: 'passed', project: project.id, revision,
    format, sourceSha256: digest, authored: dimensions.length, frontMm, sideMm, width }));
} catch (failure) {
  const message = (failure instanceof Error ? failure.message : String(failure)).replaceAll(invite, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
