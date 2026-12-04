import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { makeWorkshopB3dFixture } from '../fixtures/workshop-b3d.mjs';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const position = '01.02';
// Контрольная метка позиции `01.02` в форматах Code 128 и QR.
const code128Widths = ['211214', '123122', '123221', '122231', '123122', '223211', '231311', '2331112'];
const bars = code128Widths.flatMap(character => [...character].map((width, index) =>
  (index % 2 ? '0' : '1').repeat(Number(width)))).join('');
const qrRows = [
  '111111100001001111111', '100000100110101000001', '101110100111101011101', '101110100101001011101',
  '101110100110101011101', '100000101111101000001', '111111101010101111111', '000000000011100000000',
  '100101101010010100000', '010010011100001001001', '010000100110110001111', '101011000101000000011',
  '001010110110101010001', '000000001011000110111', '111111100110010101000', '100000101111110111000',
  '101110100101001111001', '101110101101000100011', '101110100000100010101', '100000100110011101000',
  '111111101011100010010',
];

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' }, 'workshop-original': { type: 'string' }, 'screenshots-dir': { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
const original = values['workshop-original'];
if (original) assert.equal(new URL(base).protocol, 'http:', 'Рабочий оригинал можно проверять только локально.');
const file = original ? await readFile(original) : makeWorkshopB3dFixture({ panels: 3, references: 0, omittedCuts: 0,
  labels: [{ name: 'Первая панель', position }, { name: 'Вторая панель', position }, { name: '01.02' }] });
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const screenshots = values['screenshots-dir'];
if (screenshots) await mkdir(screenshots, { recursive: true });

function qrVideo() {
  const width = 640, height = 480, module = 12;
  const frame = Buffer.alloc(width * height * 3 / 2, 128);
  frame.fill(235, 0, width * height);
  for (const [moduleY, row] of qrRows.entries()) for (const [moduleX, bit] of [...row].entries()) {
    if (bit === '0') continue;
    const x = (width - module * row.length) / 2 + moduleX * module;
    const startY = (height - module * qrRows.length) / 2 + moduleY * module;
    for (let y = startY; y < startY + module; y++) frame.fill(16, y * width + x, y * width + x + module);
  }
  return Buffer.concat([Buffer.from('YUV4MPEG2 W640 H480 F8:1 Ip A1:1 C420jpeg\nFRAME\n'), frame]);
}

const mediaDir = await mkdtemp(join(tmpdir(), 'pero-scan-'));
const video = join(mediaDir, 'label.y4m');
await writeFile(video, qrVideo());
let browser;
let activeScanner;
let step = 'загрузка модели';

async function json(response, status) {
  assert.equal(response.status(), status);
  return response.json();
}

try {
  browser = await chromium.launch({
    headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream', '--use-file-for-fake-video-capture=' + video],
  });
  const owner = await browser.newContext({ viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true });
  const api = base + '/api/web/cad';
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const submitted = await json(await owner.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Модель для считывания бирки.b3d', mimeType: 'application/octet-stream', buffer: file } },
  }), 202);
  const projectPath = api + '/projects/' + submitted.project.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await owner.request.get(projectPath), 200));
    assert.notEqual(project.status, 'failed');
    if (project.status === 'ready') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready');
  const revision = project.revisions[0].id;
  const scene = await json(await owner.request.get(`${projectPath}/revisions/${revision}/scene`), 200);
  const matches = original ? scene.panels.filter(panel => panel.name === 'крючек')
    : scene.panels.filter(panel => panel.sourcePartNumber === position);
  assert.equal(matches.length, original ? 5 : 2);

  const page = await owner.newPage();
  page.setDefaultTimeout(13_000);
  await page.goto(base + '/?cad=' + project.id);
  const model = page.locator(`[data-model-phase="ready"][data-model-revision="${revision}"]`);
  await model.waitFor({ timeout: 45_000 });
  const actions = page.getByRole('button', { name: 'Действия модели', exact: true });
  const viewportScan = page.locator('.cad-viewport-utilities').getByRole('button', { name: 'Считать бирку', exact: true });
  const scanner = page.getByRole('dialog', { name: 'Считать бирку', exact: true });
  activeScanner = scanner;
  const candidates = scanner.getByRole('radiogroup', { name: 'Найденные детали', exact: true }).getByRole('radio');
  const drawing = page.getByRole('dialog', { name: 'Чертежи деталей', exact: true });

  let returnToScan = actions;
  async function openScan(tab, fromViewport = false) {
    returnToScan = fromViewport ? viewportScan : actions;
    if (fromViewport) await viewportScan.tap();
    else {
      await actions.tap();
      await page.getByRole('dialog', { name: 'Действия модели', exact: true })
        .getByRole('button', { name: 'Считать бирку', exact: true }).tap();
    }
    await scanner.getByRole('tab', { name: tab, exact: true }).tap();
  }

  async function pick(index) {
    await candidates.nth(matches.length - 1).waitFor();
    assert.equal(await candidates.count(), matches.length);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
    if (screenshots && index === 1) await page.screenshot({ path: join(screenshots, 'label-matches-320.png'), animations: 'disabled' });
    await candidates.nth(index).check();
    await scanner.getByRole('button', { name: 'Открыть деталь', exact: true }).tap();
    await scanner.waitFor({ state: 'hidden' });
    const selected = matches[index].id;
    const loaded = drawing.getByRole('img', { name: 'Чертёж детали', exact: true });
    await loaded.waitFor();
    await loaded.evaluate(async element => { await element.decode(); });
    assert.equal(await drawing.getByRole('combobox', { name: 'Деталь', exact: true }).inputValue(), selected);
    await model.and(page.locator(`[data-selected-part="${selected}"]`)).waitFor();
    await page.keyboard.press('Escape');
    await drawing.waitFor({ state: 'hidden' });
    await returnToScan.and(page.locator(':focus')).waitFor();
  }

  step = 'ручной ввод';
  await openScan('Ввод', true);
  const tabBoxes = await Promise.all(['Камера', 'Фото', 'Ввод'].map(name => scanner.getByRole('tab', { name, exact: true }).boundingBox()));
  assert.ok(tabBoxes.every(box => box && Math.abs(box.y - tabBoxes[0].y) < 1), 'Все способы считывания помещаются в одной строке.');
  const input = scanner.getByLabel('Позиция или название', { exact: true });
  if (!original) {
    step = 'повёрнутое фото Code 128';
    await input.fill('1.2');
    await scanner.getByRole('button', { name: 'Найти', exact: true }).tap();
    await scanner.getByText('В этой редакции совпадений нет.', { exact: true }).waitFor();
  }
  await input.fill(original ? '  КРЮЧЕК  ' : position);
  await input.press('Enter');
  await pick(1);

  if (!original) {
    const png = await page.evaluate(code => {
      const canvas = document.createElement('canvas');
      canvas.width = 480; canvas.height = 640;
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff'; context.fillRect(0, 0, 480, 640);
      context.translate(240, 320); context.rotate(Math.PI / 2); context.fillStyle = '#000';
      [...code].forEach((value, index) => { if (value === '1') context.fillRect(-code.length * 2 + index * 4, -48, 4, 96); });
      return canvas.toDataURL('image/png').split(',')[1];
    }, bars);
    await openScan('Фото');
    const photo = scanner.locator('input[type="file"]');
    const imageBytes = Buffer.from(png, 'base64');
    const oversizedHeader = Buffer.from(imageBytes.subarray(0, 33));
    oversizedHeader.writeUInt32BE(20000, 16);
    oversizedHeader.writeUInt32BE(20000, 20);
    await photo.setInputFiles({ name: 'large-header.png', mimeType: 'image/png', buffer: oversizedHeader });
    await scanner.getByText('Выберите фото до 32 мегапикселей со стороной до 8192 пикселей.', { exact: true }).waitFor();
    await photo.setInputFiles({ name: 'code-128.png', mimeType: 'image/png', buffer: imageBytes });
    await pick(0);
    step = 'QR с камеры';
    await openScan('Камера');
    await scanner.getByRole('button', { name: 'Включить камеру', exact: true }).tap();
    await pick(1);
    assert.equal(await page.locator('video').count(), 0);
  }

  console.log(JSON.stringify({ scenario: 'cad-label-scan', status: 'passed', project: project.id, revision,
    nativeOriginal: Boolean(original), matches: matches.length, manual: true, cameraQr: !original, photoCode128: !original,
    drawingPinnedToPickedPart: true, width: 320 }));
} catch (failure) {
  const message = (failure instanceof Error ? failure.message : String(failure)).replaceAll(invite, '[скрыто]');
  const statuses = activeScanner ? await activeScanner.getByRole('status').allTextContents().catch(() => []) : [];
  const errors = activeScanner ? await activeScanner.getByRole('alert').allTextContents().catch(() => []) : [];
  console.error(JSON.stringify({ step, statuses, errors }));
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  await browser?.close();
  await unlink(video);
  await rmdir(mediaDir);
}
