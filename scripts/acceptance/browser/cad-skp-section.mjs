import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' }, file: { type: 'string' }, version: { type: 'string' },
  'filled-sha256': { type: 'string' },
  'screenshots-dir': { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
const expectedHashes = {
  2017: '4b65f7a3fb70630111c8be553e5fcba9eb9332415b89974ee66a4e4bbd6973e7',
  2026: '495a4a53dc05b0defaaa18464f0e4ee45956ac907b16910a76ad5e324d1f866c',
};
assert.ok(Object.hasOwn(expectedHashes, values.version) && values.file, 'Укажите исходник и версию 2017 или 2026.');
const filledHash = values['filled-sha256'];
assert.ok(filledHash === undefined || values.version === '2026' && /^[a-f0-9]{64}$/u.test(filledHash),
  'Для контрольного куба с заливкой укажите SHA-256 исходника SKP 2026.');
const fillColor = filledHash ? '#26AB59' : undefined;
const source = await readFile(values.file);
const sourceSha256 = createHash('sha256').update(source).digest('hex');
assert.equal(sourceSha256, filledHash ?? expectedHashes[values.version]);
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const width = values.version === '2017' ? 320 : 390;
const screenshots = values['screenshots-dir'];
if (screenshots) await mkdir(screenshots, { recursive: true });

async function json(response, status) {
  assert.equal(response.status(), status);
  return response.json();
}

const readyModel = page => page.locator('[data-model-phase="ready"]');
const modelCanvas = page => readyModel(page).locator('canvas').first();
const paint = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function showModel(page, url, viewName = 'Спереди') {
  await page.goto(url);
  await readyModel(page).waitFor({ timeout: 45_000 });
  const view = page.getByRole('button', { name: viewName, exact: true });
  await view.tap();
  await view.and(page.locator('[aria-pressed="true"]')).waitFor();
  await modelCanvas(page).scrollIntoViewIfNeeded();
  await paint(page);
}

async function tapModel(page, y) {
  await page.bringToFront();
  const canvas = modelCanvas(page);
  await canvas.scrollIntoViewIfNeeded();
  const rect = await canvas.boundingBox();
  assert.ok(rect && rect.width > 250 && rect.height > 200);
  const point = { x: rect.x + rect.width * .5, y: rect.y + rect.height * y };
  assert.ok(await canvas.evaluate((element, { x, y }) => document.elementFromPoint(x, y) === element, point),
    'Касание попадает на холст 3D.');
  await page.touchscreen.tap(point.x, point.y);
  await paint(page);
}

async function compareSection(page, control, section, fill) {
  return page.evaluate(async ([uncutBase64, cutBase64, fillColor]) => {
    async function readFrame(data) {
      const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      image.close();
      return context.getImageData(0, 0, canvas.width, canvas.height);
    }
    const [uncut, cut] = await Promise.all([readFrame(uncutBase64), readFrame(cutBase64)]);
    if (uncut.width !== cut.width || uncut.height !== cut.height) throw new Error('Размер кадра изменился при сечении.');
    const { width, height } = cut;
    if (fillColor) {
      const color = [1, 3, 5].map(offset => Number.parseInt(fillColor.slice(offset, offset + 2), 16));
      let controlPixels = 0, filledPixels = 0;
      for (let i = 0; i < cut.data.length; i += 4) {
        if (color.every((value, channel) => Math.abs(uncut.data[i + channel] - value) <= 8)) controlPixels++;
        if (color.every((value, channel) => Math.abs(cut.data[i + channel] - value) <= 8)) filledPixels++;
      }
      return { controlPixels, filledPixels, framePixels: width * height };
    }
    const firstX = Math.ceil(width * .24), lastX = Math.floor(width * .76);
    const delta = i => Math.max(...[0, 1, 2].map(channel => Math.abs(uncut.data[i + channel] - cut.data[i + channel])));
    function band(start, end) {
      let total = 0, changed = 0;
      for (let y = Math.ceil(height * start); y < height * end; y++) {
        for (let x = firstX; x < lastX; x++) {
          total++;
          if (delta((y * width + x) * 4) >= 12) changed++;
        }
      }
      return changed / total;
    }
    let outline = 0;
    for (let y = Math.ceil(height * .47); y < height * .53; y++) {
      let line = 0;
      for (let x = firstX; x < lastX; x++) {
        const i = (y * width + x) * 4;
        if (Math.max(cut.data[i], cut.data[i + 1], cut.data[i + 2]) <= 48 && delta(i) >= 30) line++;
      }
      outline = Math.max(outline, line / (lastX - firstX));
    }
    return { upperChanged: band(.32, .44), lowerChanged: band(.56, .68), outline };
  }, [control.toString('base64'), section.toString('base64'), fill]);
}

const browser = await chromium.launch({
  headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const context = await browser.newContext({ viewport: { width, height: width === 320 ? 780 : 844 },
    isMobile: true, hasTouch: true, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const api = base + '/api/web/cad';
  await json(await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const { project: submitted } = await json(await context.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Контроль сечения SketchUp.skp', mimeType: 'application/octet-stream', buffer: source } },
  }), 202);
  const projectPath = api + '/projects/' + submitted.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await context.request.get(projectPath), 200));
    if (project.status === 'ready' || project.status === 'failed') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready', project.error || 'Контрольное сечение должно открыться.');
  const revision = project.revisions[0].id;
  const revisionPath = projectPath + '/revisions/' + revision;
  const scene = await json(await context.request.get(revisionPath + '/scene'), 200);
  assert.ok(scene.bounds.max.every((value, i) => Math.abs(value - scene.bounds.min[i] - 1000) < .02));
  const plane = scene.sectionPlane;
  assert.ok(plane && plane.normal.every((axis, i) => Math.abs(axis - [0, -1, 0][i]) < 1e-8));
  assert.ok(Math.abs(plane.constantMm - 500) < .02);
  assert.deepEqual([plane.lineColor, plane.lineWidthPx], ['#000000', 3]);
  assert.equal(plane.fillColor, fillColor);
  const original = await context.request.get(revisionPath + '/source');
  assert.equal(original.status(), 200);
  assert.equal(createHash('sha256').update(await original.body()).digest('hex'), sourceSha256);

  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(revisionPath + '/scene', route => route.fulfill({ json: { ...scene, sectionPlane: undefined } }));
  const projectUrl = base + '/?cad=' + project.id;
  await showModel(page, projectUrl + '&control=1');
  const uncut = await modelCanvas(page).screenshot({ animations: 'disabled' });
  if (screenshots) await writeFile(join(screenshots, 'uncut-3d.png'), uncut);
  await tapModel(page, .38);
  assert.ok(await readyModel(page).getAttribute('data-selected-part'), 'Контроль полного куба принимает касание верхней половины.');
  await page.unroute(revisionPath + '/scene');

  await showModel(page, projectUrl);
  const clipped = await modelCanvas(page).screenshot({ animations: 'disabled' });
  const pixels = await compareSection(page, uncut, clipped);
  if (screenshots) await page.screenshot({ path: join(screenshots, `skp-section-${width}.png`), animations: 'disabled' });
  assert.ok(pixels.upperChanged > .65 && pixels.lowerChanged < .10 && pixels.outline > .65,
    `Сечение убирает верхнюю половину и показывает линию среза (${JSON.stringify(pixels)}).`);

  await tapModel(page, .38);
  assert.equal(await readyModel(page).getAttribute('data-selected-part'), null);
  await tapModel(page, .62);
  assert.equal(await page.getByRole('button', { name: /Вернуть скрытые/u }).count(), 0, 'Касание не скрывает выбранную деталь.');
  await readyModel(page).and(page.locator('[data-selected-part]')).waitFor({ timeout: 8000 });
  await page.getByRole('button', { name: 'Инструменты 3D', exact: true }).tap();
  const tools = page.getByRole('dialog', { name: 'Инструменты 3D', exact: true });
  await tools.getByRole('button', { name: 'Линейка', exact: true }).tap();
  await tools.waitFor({ state: 'hidden' });
  const ruler = page.getByRole('region', { name: 'Линейка', exact: true });
  await tapModel(page, .38);
  assert.equal(await ruler.getAttribute('data-measurement-count'), '0');
  await tapModel(page, .62);
  await ruler.and(page.locator('[data-measurement-count="1"]')).waitFor();
  let fillPixels;
  if (fillColor) {
    const { fillColor: _fillColor, ...unfilled } = plane;
    await page.route(revisionPath + '/scene', route => route.fulfill({ json: { ...scene, sectionPlane: unfilled } }));
    await showModel(page, projectUrl + '&control=unfilled', 'Изометрия');
    const unfilledFrame = await modelCanvas(page).screenshot({ animations: 'disabled' });
    if (screenshots) await writeFile(join(screenshots, 'unfilled-section.png'), unfilledFrame);
    await page.unroute(revisionPath + '/scene');
    await showModel(page, projectUrl, 'Изометрия');
    for (let attempt = 0; attempt < 20; attempt++) {
      const frame = await modelCanvas(page).screenshot({ animations: 'disabled' });
      fillPixels = await compareSection(page, unfilledFrame, frame, fillColor);
      if (fillPixels.filledPixels > fillPixels.framePixels * .015) break;
      await pause(100);
    }
    assert.ok(fillPixels.filledPixels > fillPixels.framePixels * .015 && fillPixels.controlPixels < 10,
      `Замкнутый срез куба показывает сохранённый цвет (${JSON.stringify(fillPixels)}).`);
    if (screenshots) await page.screenshot({ path: join(screenshots, 'filled-section-390.png'), animations: 'disabled' });
  }
  assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
  console.log(JSON.stringify({ scenario: 'cad-skp-section', status: 'passed', version: values.version, width,
    project: project.id, revision, sourceSha256, planeMm: plane.constantMm, pixels, fillPixels, selection: true, measurement: true }));
} catch (error) {
  console.error((error instanceof Error ? error.message : String(error)).replaceAll(invite, '[скрыто]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
