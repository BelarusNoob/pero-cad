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
  'skp-lines': { type: 'string' },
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
const lineFixture = values['skp-lines'];
assert.ok(lineFixture === undefined || format === 'skp' && (lineFixture === 'single' || lineFixture === 'radius'),
  'Для проверки отрезков укажите SKP и режим single или radius.');
const fixture = authoredB3d ? makeAuthoredDimensionB3dFixture() : await readFile(values.file);
const digest = createHash('sha256').update(fixture).digest('hex');
const skpHashes = {
  solid: ['8d99f5af1fc7821cc1ea337a75a50285eec9cbe627d4bb6ac69f1a8abce9cd3e',
    'b31541f2686fd2565b4b41d4c2ab19f2e11a40be93279abb6760594300e76e9c'],
  single: ['13b70723c884303c2234bd0fb95a69f79ed0d6160057c3fe6325684ca42d598b',
    '0a31931d84cad3c5ecb45e85821ce99e036d55c2a167f94ec8a96ac54d19765f'],
  radius: ['ad98961af2d5b5a7434733d05728655441e09b9f0da0064ea5e0e60c95f0b83b',
    '81c29492740aeca233563fde9354312ac5ba83fb1a77cc5ff42eab99c7362c94'],
};
if (format === 'skp') assert.ok(skpHashes[lineFixture ?? 'solid'].includes(digest),
  'Контрольный SKP не совпадает с закреплёнными образцами 2017/2026.');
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

async function tapCorner(page, model, side, horizontalLine) {
  await model.scrollIntoViewIfNeeded();
  const rect = await model.boundingBox();
  assert.ok(rect && rect.width > 250 && rect.height > 200, 'Видимая область модели должна вмещать обе точки линейки.');
  // Камера ортографического вида вписывает куб с полями. Луч ставим чуть внутри видимой вершины.
  const padding = rect.width / rect.height < .85 ? 1.36 : 1.29;
  const inset = Math.min(rect.width, rect.height) / (2 * padding) - 4;
  const x = rect.x + rect.width / 2 + side * inset;
  const y = rect.y + rect.height / 2 + (horizontalLine ? 0 : inset);
  const visible = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.matches('.viewport-host canvas'), { x, y });
  assert.ok(visible, 'Точка модели должна попадать в доступную для касания область 3D');
  await page.touchscreen.tap(x, y);
}

async function measureWidth(page, model, ruler, horizontalLine = false) {
  const height = await model.evaluate(element => element.getBoundingClientRect().height);
  const stableHeight = async () => {
    const currentHeight = await model.evaluate(element => element.getBoundingClientRect().height);
    assert.ok(Math.abs(currentHeight - height) < 1, 'Подпись точки не должна смещать область 3D');
  };
  await tapCorner(page, model, -1, horizontalLine);
  await ruler.and(page.locator('[data-measurement-count="1"]')).waitFor();
  await stableHeight();
  await tapCorner(page, model, 1, horizontalLine);
  await ruler.and(page.locator('[data-measurement-count="2"]')).waitFor();
  await stableHeight();
  const distance = Number(await ruler.getAttribute('data-measurement-mm'));
  assert.ok(Math.abs(distance - 1000) < .02, 'Расстояние между вершинами должно быть 1000 мм');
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
  assert.equal(project.status, 'ready', project.error || 'Контрольный файл должен открываться.');
  const revision = project.revisions[0].id;
  const revisionPath = projectPath + '/revisions/' + revision;
  const scene = await json(await context.request.get(revisionPath + '/scene'), 200);
  const expectedSize = lineFixture === 'radius' ? [1000, 0, 500] : lineFixture === 'single' ? [1000, 0, 0] : [1000, 1000, 1000];
  assert.ok(scene.bounds.max.every((value, i) => Math.abs(value - scene.bounds.min[i] - expectedSize[i]) < .02));
  assert.equal(scene.panels.length + (scene.solids?.length ?? 0) + (scene.previewParts?.length ?? 0), 1);
  let lineSegments;
  if (lineFixture) {
    assert.equal(scene.previewParts[0].primitive, 'lines');
    assert.equal(scene.previewParts[0].appearanceEditable, false);
    const reply = await context.request.get(revisionPath + '/glb');
    assert.equal(reply.status(), 200);
    const glb = await reply.body();
    const asset = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString('utf8'));
    const node = asset.nodes.find(node => node.extras?.partId === scene.previewParts[0].id);
    const [primitive] = asset.meshes[node.mesh].primitives;
    assert.equal(primitive.mode, 1);
    lineSegments = asset.accessors[primitive.attributes.POSITION].count / 2;
    assert.equal(lineSegments, lineFixture === 'radius' ? 12 : 1);
    const source = await context.request.get(revisionPath + '/source');
    assert.equal(source.status(), 200);
    assert.equal(createHash('sha256').update(await source.body()).digest('hex'), digest);
  }
  const dimensions = scene.authoredDimensions ?? [];
  const expectedDimensions = lineFixture === 'radius' ? 1 : lineFixture === 'single' ? 0 : format === 'skp' ? 2 : authoredB3d ? 1 : 0;
  assert.equal(dimensions.length, expectedDimensions, 'Число авторских размеров должно совпадать с образцом');
  const expectedValue = lineFixture === 'radius' ? 500 : authoredB3d ? 950 : 1000;
  const expectedKind = lineFixture === 'radius' ? 'radius' : 'linear';
  assert.ok(dimensions.every(item => item.source === format && item.kind === expectedKind && Math.abs(item.valueMm - expectedValue) < .02));
  if (authoredB3d) assert.deepEqual([dimensions[0].start, dimensions[0].end, dimensions[0].lineStart, dimensions[0].lineEnd],
    [[0, 1000, 1000], [1000, 1000, 1000], [0, 1084, 1000], [1000, 1084, 1000]]);

  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  await page.goto(base + '/?cad=' + project.id);
  const model = page.locator('[data-model-phase="ready"]');
  await model.waitFor({ timeout: 45_000 });
  const openTools = page.getByRole('button', { name: 'Инструменты 3D', exact: true });
  await page.getByRole('button', { name: lineFixture === 'radius' ? 'Сверху' : 'Спереди', exact: true }).tap();
  await openTools.tap();
  const tools = page.getByRole('dialog', { name: 'Инструменты 3D', exact: true });
  await tools.waitFor();
  if (lineFixture) assert.equal(await tools.getByRole('button', { name: 'Примерить в AR', exact: true }).count(), 0);
  const authored = tools.getByRole('checkbox', { name: 'Авторские размеры', exact: true });
  if (dimensions.length) {
    const overlay = page.locator('.dimension-canvas');
    await authored.uncheck();
    const onlyOverall = await overlay.evaluate(canvas => canvas.toDataURL());
    await authored.check();
    await page.waitForFunction(reference => document.querySelector('.dimension-canvas')?.toDataURL() !== reference, onlyOverall);
    if (authoredB3d || lineFixture) await tools.getByRole('list', { name: 'Значения авторских размеров' })
      .getByText(new RegExp(`${expectedValue} мм`, 'u')).waitFor();
  } else assert.equal(await authored.count(), 0, 'Кнопка авторских размеров видна только при наличии размеров в исходнике');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);

  let frontMm, sideMm;
  const ruler = page.getByRole('region', { name: 'Линейка', exact: true });
  if (lineFixture === 'radius') {
    await page.keyboard.press('Escape');
    await tools.waitFor({ state: 'hidden' });
  } else {
    await tools.getByRole('button', { name: 'Линейка', exact: true }).tap();
    await tools.waitFor({ state: 'hidden' });
    await ruler.waitFor();
    frontMm = await measureWidth(page, model, ruler, lineFixture === 'single');
    await page.getByRole('button', { name: lineFixture === 'single' ? 'Изометрия' : 'Слева', exact: true }).tap();
    assert.equal(Number(await ruler.getAttribute('data-measurement-mm')), frontMm, 'Поворот камеры сохраняет измерение');
    if (!lineFixture) {
      await ruler.getByRole('button', { name: 'Очистить измерение', exact: true }).tap();
      sideMm = await measureWidth(page, model, ruler);
    }
    assert.match(await ruler.innerText(), /Вершина/u);
  }
  const screenshots = values['screenshots-dir'];
  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    await page.screenshot({ path: join(screenshots, `ruler-${width}.png`), animations: 'disabled', fullPage: true });
  }
  if (lineFixture !== 'radius') {
    await ruler.getByRole('button', { name: 'Закрыть линейку', exact: true }).tap();
    await ruler.waitFor({ state: 'hidden' });
  }
  await openTools.and(page.locator(':focus')).waitFor();
  assert.equal(await model.getAttribute('data-model-revision'), revision);
  console.log(JSON.stringify({ scenario: 'cad-measurements', status: 'passed', project: project.id, revision,
    format, sourceSha256: digest, authored: dimensions.length, frontMm, sideMm, lineSegments, width }));
} catch (failure) {
  const message = (failure instanceof Error ? failure.message : String(failure)).replaceAll(invite, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
