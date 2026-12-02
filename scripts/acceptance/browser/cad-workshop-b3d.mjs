import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';
import { makeWorkshopB3dFixture } from '../fixtures/workshop-b3d.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' }, 'workshop-original': { type: 'string' }, 'screenshots-dir': { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
const original = values['workshop-original'];
if (original) assert.equal(new URL(base).protocol, 'http:', 'Рабочий оригинал можно проверять только локально.');
const expected = original ? { parts: 6, fasteners: 10, machining: 5 } : { parts: 1, fasteners: 2, machining: 1 };
const source = original ? await readFile(original) : makeWorkshopB3dFixture();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const screenshots = values['screenshots-dir'];
if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({
  headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const api = base + '/api/web/cad';
const mobile = { viewport: { width: 320, height: 780 }, isMobile: true, hasTouch: true };
let owner;
let reviewUrl;
let guestToken;

async function json(response, status) {
  assert.equal(response.status(), status);
  return response.json();
}

async function openModel(page, url, revision, width, screenshot) {
  await page.goto(url);
  const ready = page.locator(`[data-model-phase="ready"][data-model-revision="${revision}"]`);
  await ready.waitFor({ timeout: 45_000 });
  assert.equal(Number(await ready.getAttribute('data-rendered-parts')), expected.parts);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  const trigger = page.getByRole('button', { name: 'Предупреждения модели', exact: true });
  await trigger.tap();
  const dialog = page.getByRole('dialog', { name: 'Предупреждения модели', exact: true });
  const hardware = dialog.getByRole('complementary', { name: 'Крепёж пропущен в 3D', exact: true });
  await hardware.getByText(new RegExp(`^${expected.fasteners} позици[яий] без подтверждённой геометрии\\.$`, 'u')).waitFor();
  if (expected.machining) await dialog.getByText('Пропущенные обработки в 3D', { exact: true }).waitFor();
  if (screenshots) await page.screenshot({ path: join(screenshots, screenshot), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await trigger.and(page.locator(':focus')).waitFor();
}

try {
  owner = await browser.newContext(mobile);
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const submitted = await json(await owner.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Контроль неполной геометрии.b3d', mimeType: 'application/octet-stream', buffer: source } },
  }), 202);
  const projectPath = api + '/projects/' + submitted.project.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await owner.request.get(projectPath), 200));
    if (project.status === 'ready' || project.status === 'failed') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready', 'Известные панели подготовлены.');
  const revision = project.revisions[0].id;
  const revisionPath = projectPath + '/revisions/' + revision;
  const scene = await json(await owner.request.get(revisionPath + '/scene'), 200);
  assert.equal(scene.panels.length, expected.parts);
  assert.equal(scene.unresolvedB3dFasteners, expected.fasteners);
  assert.equal(scene.solids?.length ?? 0, 0);
  assert.ok(scene.panels.every(panel => panel.contours?.length && !panel.holes?.length && !panel.milling?.length));
  if (original) {
    const segments = scene.panels.flatMap(panel => panel.contours.flat());
    assert.equal(segments.length, 134);
    assert.equal(segments.filter(segment => segment.type === 'arc').length, 60);
  }
  const machining = (scene.importWarnings ?? []).filter(warning => warning.code === 'UNSUPPORTED_B3D_MACHINING');
  assert.equal(machining.reduce((sum, warning) => sum + warning.count, 0), expected.machining);

  const downloaded = await owner.request.get(revisionPath + '/source', { maxRedirects: 0 });
  assert.equal(downloaded.status(), 200);
  const sourceSha256 = sha256(source);
  assert.equal(sha256(await downloaded.body()), sourceSha256);

  const { sheet } = await json(await owner.request.get(revisionPath + '/production-sheet'), 200);
  assert.equal(sheet.status, 'partial');
  assert.equal(sheet.unresolvedB3dFasteners, expected.fasteners);
  assert.equal(sheet.totals.panelCount, expected.parts);
  assert.ok(sheet.totals.areaMm2 > 0);
  assert.equal(sheet.totals.finishedAreaMm2, undefined);
  const { result } = await json(await owner.request.get(revisionPath + '/production-checks'), 200);
  const fastener = result.checks.find(check => check.kind === 'fastener');
  assert.deepEqual({ coverage: fastener.coverage, examined: fastener.examined, count: fastener.unresolvedB3dFasteners },
    { coverage: 'partial', examined: 0, count: expected.fasteners });
  const documents = revisionPath + '/assembly-documents';
  const index = await json(await owner.request.get(documents), 200);
  assert.equal(index.plan.unresolvedB3dFasteners, expected.fasteners);
  const product = index.plan.scopes.find(scope => scope.kind === 'product');
  assert.equal(product.partIds.length, expected.parts);
  const query = new URLSearchParams({ scope: product.key, view: 'overview', format: 'svg' });
  const drawing = await owner.request.get(documents + '/view?' + query);
  assert.equal(drawing.status(), 200);
  assert.ok((await drawing.text()).includes(`Крепёж всего изделия без подтверждённой геометрии — ${expected.fasteners} экз.`));

  const page = await owner.newPage();
  page.setDefaultTimeout(13_000);
  await openModel(page, base + '/?cad=' + project.id, revision, 320, 'owner-warning-320.png');
  await page.getByRole('button', { name: 'Действия модели', exact: true }).tap();
  await page.getByRole('button', { name: 'Ведомость деталей', exact: true }).tap();
  const sheetDialog = page.getByRole('dialog', { name: 'Ведомость деталей', exact: true });
  const sheetWarning = sheetDialog.getByText('Подтверждена только часть производственных данных', { exact: true });
  await sheetWarning.waitFor();
  const contrast = await sheetWarning.evaluate(element => {
    function luminance(color) {
      const channels = color.match(/\d+(?:\.\d+)?/gu).slice(0, 3).map(value => Number(value) / 255);
      const linear = channels.map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
      return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
    }
    const text = luminance(getComputedStyle(element).color);
    const background = luminance(getComputedStyle(element.closest('.mantine-Alert-root')).backgroundColor);
    return (Math.max(text, background) + .05) / (Math.min(text, background) + .05);
  });
  assert.ok(contrast >= 4.5, `Контраст текста предупреждения ведомости ${contrast.toFixed(2)}:1.`);
  if (screenshots) await page.screenshot({ path: join(screenshots, 'production-warning-320.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await sheetDialog.waitFor({ state: 'hidden' });

  const publication = await json(await owner.request.post(projectPath + '/review', { data: { revisionId: revision } }), 201);
  guestToken = publication.token;
  reviewUrl = projectPath + '/review/' + publication.review.id;
  const guest = await browser.newContext({ ...mobile, viewport: { width: 390, height: 844 } });
  const guestPage = await guest.newPage();
  guestPage.setDefaultTimeout(13_000);
  await openModel(guestPage, base + '/#review=' + guestToken, revision, 390, 'guest-warning-390.png');
  const headers = { Authorization: 'Bearer ' + guestToken, 'X-Pero-Review-Id': publication.review.id };
  assert.equal((await guest.request.get(api + '/review/source', { headers })).status(), 403);
  console.log(JSON.stringify({ scenario: 'cad-workshop-b3d', status: 'passed', project: project.id, revision,
    ...expected, sourceSha256, sheetWarningContrast: contrast, widths: [320, 390] }));
} catch (failure) {
  let message = failure instanceof Error ? failure.message : String(failure);
  for (const value of [invite, guestToken].filter(Boolean)) message = message.replaceAll(value, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  if (reviewUrl) await owner.request.delete(reviewUrl).catch(() => undefined);
  await browser.close();
}
