import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
  'screenshots-dir': { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
assert.ok(values.file?.toLowerCase().endsWith('.b3d'), 'Укажите контрольный B3D с четырьмя панелями.');
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const api = base + '/api/web/cad';
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const mobile = { viewport: { width: 320, height: 780 }, isMobile: true, hasTouch: true };
let owner;
let reviewUrl;
let guestToken;

async function json(response, expected) {
  assert.equal(response.status(), expected);
  return response.json();
}

try {
  owner = await browser.newContext(mobile);
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const submitted = await json(await owner.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Проверка пересечений.b3d', mimeType: 'application/octet-stream', buffer: await readFile(values.file) } },
  }), 202);
  const projectPath = api + '/projects/' + submitted.project.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await owner.request.get(projectPath), 200));
    if (project.status === 'ready' || project.status === 'failed') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready');
  const revision = project.revisions[0].id;
  const revisionPath = projectPath + '/revisions/' + revision;
  const scene = await json(await owner.request.get(revisionPath + '/scene'), 200);
  assert.equal(scene.panels.length, 4);
  const panelId = name => scene.panels.find(panel => panel.name === name)?.id;
  const left = panelId('Левая контрольная панель');
  const right = panelId('Правая контрольная панель');
  const copy = panelId('Копия контрольной панели');
  const touching = panelId('Соседняя контрольная панель');
  assert.ok([left, right, copy, touching].every(Boolean));
  const endpoint = revisionPath + '/production-checks';
  const response = await owner.request.get(endpoint);
  const result = await json(response, 200);
  assert.equal(response.headers()['cache-control'], 'private, no-store');
  assert.equal(result.revisionId, revision);
  const findings = result.result.findings;
  const pair = (kind, a, b) => findings.find(finding => finding.kind === kind && finding.partIds.includes(a) && finding.partIds.includes(b));
  assert.ok(Math.abs((pair('overlap', left, right)?.volumeMm3 ?? 0) - 36_000) < 0.1);
  assert.ok(pair('duplicate', left, copy), 'Совпавшие замкнутые объёмы подтверждены как дубль');
  assert.ok(!findings.some(finding => ['duplicate', 'overlap'].includes(finding.kind) && finding.partIds.includes(touching)),
    'Касание с общей гранью не создаёт предупреждение о пересечении');

  const page = await owner.newPage();
  page.setDefaultTimeout(13_000);
  await page.goto(base + '/?cad=' + project.id);
  await page.locator('[data-model-phase="ready"]').waitFor({ timeout: 45_000 });
  const actions = page.getByRole('button', { name: 'Действия модели', exact: true });
  await actions.tap();
  await page.getByRole('button', { name: 'Проверки модели', exact: true }).tap();
  const dialog = page.getByRole('dialog', { name: 'Проверки модели', exact: true });
  await dialog.getByRole('heading', { name: 'Редакция 01', exact: true }).waitFor();
  const overlaps = dialog.getByRole('region', { name: 'Пересечения', exact: true });
  await overlaps.getByText(/Левая контрольная панель/u).first().waitFor();
  const contrast = await overlaps.locator('.production-check-parts li').first().evaluate(element => {
    let panel = element.parentElement;
    while (panel && getComputedStyle(panel).backgroundColor === 'rgba(0, 0, 0, 0)') panel = panel.parentElement;
    const luminance = color => color.match(/\d+/gu).slice(0, 3).map(Number).map(byte => byte / 255)
      .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
      .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
    const foreground = luminance(getComputedStyle(element).color);
    const background = luminance(getComputedStyle(panel ?? document.body).backgroundColor);
    return (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05);
  });
  assert.ok(contrast >= 4.5, 'Названия деталей различимы на фоне ведомости');
  await dialog.getByRole('region', { name: 'Дубли', exact: true }).getByText(/Копия контрольной панели/u).first().waitFor();
  await dialog.getByRole('region', { name: 'Крепёж', exact: true }).getByText('Нет проверенных данных', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), mobile.viewport.width);
  if (values['screenshots-dir']) {
    await mkdir(values['screenshots-dir'], { recursive: true });
    await page.screenshot({ path: join(values['screenshots-dir'], 'production-checks-320.png'), animations: 'disabled' });
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await actions.and(page.locator(':focus')).waitFor();

  const published = await json(await owner.request.post(projectPath + '/review', { data: { revisionId: revision } }), 201);
  guestToken = published.token;
  reviewUrl = projectPath + '/review/' + published.review.id;
  const guest = await browser.newContext(mobile);
  const denied = await guest.request.get(endpoint, {
    headers: { Authorization: 'Bearer ' + guestToken, 'X-Pero-Review-Id': published.review.id }, maxRedirects: 0,
  });
  assert.equal(denied.status(), 401);
  console.log(JSON.stringify({ scenario: 'cad-production-checks', status: 'passed', project: project.id, revision,
    overlapMm3: pair('overlap', left, right).volumeMm3, duplicate: true, touchingAllowed: true,
    guestDenied: true, width: mobile.viewport.width }));
} catch (failure) {
  let message = failure instanceof Error ? failure.message : String(failure);
  for (const value of [invite, guestToken].filter(Boolean)) message = message.replaceAll(value, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  if (reviewUrl) await owner.request.delete(reviewUrl).catch(() => undefined);
  await browser.close();
}
