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
  'next-file': { type: 'string' },
  'preview-file': { type: 'string' },
  'screenshots-dir': { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
assert.ok(values.file && values['next-file'] && values['preview-file'], 'Укажите куб B3D, вторую модель B3D и SKP для просмотра.');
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

async function importModel(context, file, name, projectId, baseRevision) {
  const projectPath = projectId ? api + '/projects/' + projectId : undefined;
  const submitted = await json(await context.request.post((projectPath ?? api) + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: {
      file: { name, mimeType: 'application/octet-stream', buffer: await readFile(file) },
      ...(baseRevision && { baseRevisionId: baseRevision.id }),
    },
  }), 202);
  const url = api + '/projects/' + submitted.project.id;
  const expectedNumber = baseRevision ? baseRevision.number + 1 : 1;
  for (let attempt = 0; attempt < 160; attempt++) {
    const { project } = await json(await context.request.get(url), 200);
    assert.notEqual(project.status, 'failed');
    if (project.status === 'ready' && project.revisions[0]?.number === expectedNumber) return project;
    await pause(250);
  }
  assert.fail('Не удалось получить подготовленную редакцию.');
}

async function openSheet(page, project, revision) {
  await page.goto(base + '/?cad=' + project.id + '&revision=' + revision.id);
  await page.locator('[data-model-phase="ready"][data-model-revision="' + revision.id + '"]').waitFor({ timeout: 45_000 });
  const actions = page.getByRole('button', { name: 'Действия модели', exact: true });
  await actions.tap();
  await page.getByRole('button', { name: 'Ведомость деталей', exact: true }).tap();
  const dialog = page.getByRole('dialog', { name: 'Ведомость деталей', exact: true });
  await dialog.getByText('Редакция ' + String(revision.number).padStart(2, '0'), { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), mobile.viewport.width);
  return dialog;
}

try {
  owner = await browser.newContext(mobile);
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const project = await importModel(owner, values.file, 'Куб для ведомости.b3d');
  const first = project.revisions[0];
  const projectPath = api + '/projects/' + project.id;
  const firstUrl = projectPath + '/revisions/' + first.id + '/production-sheet';
  const response = await owner.request.get(firstUrl);
  const firstResult = await json(response, 200);
  assert.match(response.headers()['cache-control'] ?? '', /no-store/u);
  assert.equal(firstResult.revisionId, first.id);
  assert.equal(firstResult.sheet.totals.panelCount, 1);
  assert.equal(firstResult.sheet.totals.areaMm2, 1_000_000);
  assert.equal(firstResult.sheet.panels[0].number, '1');
  const nextProject = await importModel(owner, values['next-file'], 'Тумба для ведомости.b3d', project.id, first);
  const current = nextProject.revisions[0];
  const currentResult = await json(await owner.request.get(projectPath + '/revisions/' + current.id + '/production-sheet'), 200);
  assert.equal(currentResult.revisionId, current.id);
  assert.ok(currentResult.sheet.totals.panelCount > 1, 'Новая редакция содержит другую ведомость');
  assert.deepEqual(await json(await owner.request.get(firstUrl), 200), firstResult, 'Ведомость старой редакции сохраняется');

  const screenshots = values['screenshots-dir'];
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const page = await owner.newPage();
  page.setDefaultTimeout(13_000);
  const firstDialog = await openSheet(page, project, first);
  await firstDialog.getByText('Площадь по контуру', { exact: true }).first().waitFor();
  const firstPanel = firstResult.sheet.panels[0];
  await firstDialog.getByRole('heading', { name: `№ ${firstPanel.number} · ${firstPanel.name}`, exact: true }).waitFor();
  if (screenshots) await page.screenshot({ path: join(screenshots, 'production-sheet-320.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await firstDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Действия модели', exact: true }).and(page.locator(':focus')).waitFor();
  const currentDialog = await openSheet(page, nextProject, current);
  const currentPanel = currentResult.sheet.panels[0];
  await currentDialog.getByRole('heading', { name: `№ ${currentPanel.number} · ${currentPanel.name}`, exact: true }).first().waitFor();

  const preview = await importModel(owner, values['preview-file'], 'SKP без производственных данных.skp');
  const previewRevision = preview.revisions[0];
  const previewResult = await json(await owner.request.get(
    api + '/projects/' + preview.id + '/revisions/' + previewRevision.id + '/production-sheet'), 200);
  assert.equal(previewResult.sheet.status, 'unavailable');
  assert.equal(previewResult.sheet.unavailableReason, 'preview-only');
  assert.deepEqual(previewResult.sheet.panels, []);
  const previewDialog = await openSheet(page, preview, previewRevision);
  await previewDialog.getByText('Нет производственных данных', { exact: true }).waitFor();

  const published = await json(await owner.request.post(projectPath + '/review', { data: { revisionId: current.id } }), 201);
  guestToken = published.token;
  reviewUrl = projectPath + '/review/' + published.review.id;
  const guest = await browser.newContext(mobile);
  const denied = await guest.request.get(firstUrl, {
    headers: { Authorization: 'Bearer ' + guestToken, 'X-Pero-Review-Id': published.review.id }, maxRedirects: 0,
  });
  assert.ok([401, 403, 404].includes(denied.status()), 'Гостевой доступ к 3D не даёт производственную ведомость');
  const guestPage = await guest.newPage();
  await guestPage.goto(base + '/#review=' + guestToken);
  await guestPage.locator('[data-model-phase="ready"]').waitFor({ timeout: 45_000 });
  assert.equal(await guestPage.getByRole('button', { name: 'Ведомость деталей', exact: true }).count(), 0);
  console.log(JSON.stringify({ scenario: 'cad-production-sheet', status: 'passed', project: project.id, first: first.id,
    current: current.id, areaMm2: firstResult.sheet.totals.areaMm2, panels: currentResult.sheet.totals.panelCount,
    previewWithoutProduction: true, guestDenied: true, width: mobile.viewport.width }));
} catch (failure) {
  let message = failure instanceof Error ? failure.message : String(failure);
  for (const value of [invite, guestToken].filter(Boolean)) message = message.replaceAll(value, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  if (reviewUrl) await owner.request.delete(reviewUrl).catch(() => undefined);
  await browser.close();
}
