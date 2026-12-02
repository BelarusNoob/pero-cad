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
assert.ok(values.file?.toLowerCase().endsWith('.b3d'), 'Укажите контрольный B3D.');
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const fixture = await readFile(values.file);
const prefix = base + '/api/web/cad';
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

async function json(response, expected) {
  assert.equal(response.status(), expected);
  return response.json();
}

try {
  const context = await browser.newContext({ viewport: { width: 320, height: 780 }, isMobile: true, hasTouch: true });
  await json(await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const submitted = await json(await context.request.post(prefix + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Проверка дерева.b3d', mimeType: 'application/octet-stream', buffer: fixture } },
  }), 202);
  const projectPath = prefix + '/projects/' + submitted.project.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await context.request.get(projectPath), 200));
    if (project.status === 'ready' || project.status === 'failed') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready');
  const revision = project.revisions[0];
  const scene = await json(await context.request.get(projectPath + '/revisions/' + revision.id + '/scene'), 200);
  const parts = [...scene.panels, ...scene.solids ?? [], ...scene.previewParts ?? []];
  const names = new Map();
  for (const part of parts) names.set(part.name, (names.get(part.name) ?? 0) + 1);
  const uniquePanel = part => names.get(part.name) === 1;
  const part = scene.panels.find(part => part.sourcePartNumber && uniquePanel(part)) ?? scene.panels.find(uniquePanel);
  assert.ok(part, 'В образце есть панель с уникальным названием');
  const number = part.sourcePartNumber ?? String(parts.indexOf(part) + 1);

  const page = await context.newPage();
  await page.goto(base + '/?cad=' + project.id);
  const model = page.locator('[data-model-phase="ready"]');
  await model.waitFor({ timeout: 45_000 });
  const visible = Number(await model.getAttribute('data-filter-visible-parts'));
  assert.ok(Number.isInteger(visible) && visible > 1, '3D показывает детали перед настройкой видимости');
  const openDetails = page.locator('.details-button');
  await openDetails.click();
  const details = page.getByRole('dialog', { name: 'Детали редакции', exact: true });
  const search = details.getByRole('textbox', { name: 'Поиск деталей', exact: true });
  await search.fill(number);
  await details.getByText('№' + number, { exact: true }).first().waitFor();
  const leaf = details.getByRole('button', { name: part.name, exact: true });
  await leaf.waitFor();
  const toggle = details.getByRole('checkbox', { name: 'Показывать деталь ' + part.name, exact: true });
  const expectVisible = expected => page.waitForFunction(count =>
    Number(document.querySelector('[data-model-phase="ready"]')?.getAttribute('data-filter-visible-parts')) === count,
  expected);
  await toggle.uncheck();
  await expectVisible(visible - 1);
  await toggle.check();
  await expectVisible(visible);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  const screenshots = values['screenshots-dir'];
  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    await page.screenshot({ path: join(screenshots, 'part-search-320.png'), animations: 'disabled' });
  }

  await page.keyboard.press('Escape');
  await details.waitFor({ state: 'hidden' });
  await openDetails.and(page.locator(':focus')).waitFor();
  await openDetails.click();
  await search.fill(number);
  await leaf.click();
  await details.waitFor({ state: 'hidden' });
  const selected = page.locator('.selected-part');
  const menu = page.getByRole('menu', { name: 'Действия с деталью ' + part.name, exact: true });
  await Promise.all([selected.waitFor(), menu.waitFor()]);
  const [selectedBox, menuBox] = await Promise.all([selected.boundingBox(), menu.boundingBox()]);
  assert.ok(selectedBox && menuBox && menuBox.y + menuBox.height < selectedBox.y,
    'Меню действий не должно закрывать размеры выбранной детали.');
  assert.equal(await model.getAttribute('data-rendered-parts'), String(parts.length));
  if (screenshots) await page.screenshot({ path: join(screenshots, 'part-action-320.png'), animations: 'disabled' });
  console.log(JSON.stringify({ scenario: 'cad-part-tree', status: 'passed', project: project.id, revision: revision.id,
    parts: parts.length, numberSource: part.sourcePartNumber ? 'b3d' : 'revision', hideAndRestore: true, separateMenu: true,
    width: 320 }));
} catch (failure) {
  const message = failure instanceof Error ? failure.message : String(failure);
  console.error(message.replaceAll(invite, '[скрыто]').split(/\r?\n/u, 1)[0]);
  process.exitCode = 1;
} finally {
  await browser.close();
}
