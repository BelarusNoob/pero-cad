import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
assert.ok(values.file?.toLowerCase().endsWith('.b3d'), 'Укажите контрольную модель B3D.');
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const fixture = await readFile(values.file);
const api = base + '/api/web/cad';
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const mobile = { viewport: { width: 320, height: 780 }, isMobile: true, hasTouch: true,
  reducedMotion: 'reduce', acceptDownloads: true };
const modelOf = page => page.locator('[data-model-phase="ready"]');
const toolsName = 'Инструменты 3D';
let owner;
let reviewUrl;
let token;

async function json(response, expected) {
  assert.equal(response.status(), expected);
  return response.json();
}

async function toolsPanel(page) {
  const trigger = page.getByRole('button', { name: toolsName, exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: toolsName, exact: true });
  await dialog.waitFor();
  return dialog;
}

async function snapshot(page, dialog) {
  const expectedSize = await modelOf(page).locator('canvas').first().evaluate(canvas => [canvas.width, canvas.height]);
  assert.ok(expectedSize.every(size => size > 1), 'В браузере измерена область 3D');
  const taking = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Сохранить снимок PNG', exact: true }).click();
  const download = await taking;
  assert.match(download.url(), /^blob:/u, 'Снимок создаётся из текущей сцены в браузере');
  assert.match(download.suggestedFilename(), /\.png$/iu);
  const png = await readFile(await download.path());
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], expectedSize, 'Снимок содержит всю видимую сцену');
  return png;
}

function members(scene, group) {
  const groupIds = new Set([group.id]);
  for (const _ of scene.groups) {
    const previousSize = groupIds.size;
    for (const child of scene.groups) if (groupIds.has(child.parentId)) groupIds.add(child.id);
    if (groupIds.size === previousSize) break;
  }
  return [...scene.panels, ...scene.solids ?? []].filter(part => groupIds.has(part.groupId));
}

try {
  owner = await browser.newContext(mobile);
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const submitted = await json(await owner.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Проверка инструментов 3D.b3d', mimeType: 'application/octet-stream', buffer: fixture } },
  }), 202);
  const projectPath = api + '/projects/' + submitted.project.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await owner.request.get(projectPath), 200));
    if (project.status === 'ready' || project.status === 'failed') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready');
  const baseRevisionId = project.revisions[0].id;
  const initialScene = await json(await owner.request.get(projectPath + '/revisions/' + baseRevisionId + '/scene'), 200);
  const totalParts = initialScene.panels.length + (initialScene.solids?.length ?? 0);
  const alreadyMoving = new Set((initialScene.motions ?? []).flatMap(motion => motion.tracks.flatMap(track => track.partIds)));
  const block = initialScene.groups.map(group => ({ group, parts: members(initialScene, group) }))
    .sort((left, right) => right.parts.length - left.parts.length)
    .find(({ parts }) => parts.length >= 2 && parts.length < totalParts && parts.every(part => !alreadyMoving.has(part.id)));
  assert.ok(block, 'В образце есть группа с несколькими деталями без ранее заданного движения');
  const edited = await json(await owner.request.post(projectPath + '/motions', {
    headers: { 'Idempotency-Key': randomUUID() },
    data: { baseRevisionId, targetId: block.group.id, motion: { kind: 'drawer', offset: [160, 0, 0] } },
  }), 201);
  const revision = edited.project.revisions[0].id;
  const scene = await json(await owner.request.get(projectPath + '/revisions/' + revision + '/scene'), 200);
  const motion = scene.motions.find(item => item.id === 'import-motion-' + block.group.id);
  assert.deepEqual(motion?.tracks.flatMap(track => track.partIds).toSorted(), block.parts.map(part => part.id).toSorted());

  const page = await owner.newPage();
  page.setDefaultTimeout(12_000);
  await page.goto(base + '/?cad=' + project.id);
  await modelOf(page).waitFor({ timeout: 45_000 });
  const tools = await toolsPanel(page);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  const closed = await snapshot(page, tools);
  await tools.getByRole('button', { name: 'Открыть ' + motion.label, exact: true }).click();
  await tools.getByRole('button', { name: 'Закрыть ' + motion.label, exact: true }).waitFor();
  const opened = await snapshot(page, tools);
  assert.ok(!closed.equals(opened), 'Все детали заданной группы переместились в снимке');
  const slider = tools.getByRole('slider', { name: 'Разнесение деталей', exact: true });
  await slider.press('End');
  await page.locator('[data-explosion-percent="100"]').waitFor();
  const spread = await snapshot(page, tools);
  assert.ok(!opened.equals(spread), 'Разнесение видно на отрисованной модели');
  await tools.getByRole('button', { name: 'Сбросить разнесение', exact: true }).click();
  await page.locator('[data-explosion-percent="0"]').waitFor();
  const restored = await snapshot(page, tools);
  assert.ok(opened.equals(restored), 'Сброс восстанавливает кадр с открытым механизмом');
  await page.keyboard.press('Escape');
  await tools.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: toolsName, exact: true }).and(page.locator(':focus')).waitFor();
  const unchanged = (await json(await owner.request.get(projectPath), 200)).project;
  assert.equal(unchanged.revisions[0].id, revision, 'Инструменты просмотра не создают новую редакцию');

  const published = await json(await owner.request.post(projectPath + '/review', { data: { revisionId: revision } }), 201);
  token = published.token;
  reviewUrl = projectPath + '/review/' + published.review.id;
  const guest = await browser.newContext({ ...mobile, viewport: { width: 390, height: 844 } });
  const guestPage = await guest.newPage();
  guestPage.setDefaultTimeout(12_000);
  const link = new URL(base);
  link.hash = new URLSearchParams({ review: token }).toString();
  await guestPage.goto(link.toString());
  await modelOf(guestPage).waitFor({ timeout: 45_000 });
  assert.equal(await modelOf(guestPage).getAttribute('data-model-revision'), revision);
  const guestTools = await toolsPanel(guestPage);
  const guestClosed = await snapshot(guestPage, guestTools);
  await guestTools.getByRole('slider', { name: 'Разнесение деталей', exact: true }).press('End');
  const guestSpread = await snapshot(guestPage, guestTools);
  assert.ok(!guestClosed.equals(guestSpread), 'Самостоятельное разнесение по гостевой ссылке');
  assert.equal(await guestPage.getByRole('link', { name: 'Скачать исходник', exact: true }).count(), 0);
  const source = await guest.request.get(api + '/review/source', {
    headers: { Authorization: 'Bearer ' + token, 'X-Pero-Review-Id': published.review.id },
  });
  assert.equal(source.status(), 403, 'Снимок не расширяет доступ к исходнику');

  const screenshots = values['screenshots-dir'];
  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    await Promise.all([
      writeFile(join(screenshots, 'owner-open.png'), opened),
      writeFile(join(screenshots, 'owner-exploded.png'), spread),
      writeFile(join(screenshots, 'guest-exploded.png'), guestSpread),
      guestPage.screenshot({ path: join(screenshots, 'guest-tools-390.png'), animations: 'disabled' }),
    ]);
  }
  const revoked = await owner.request.delete(reviewUrl);
  assert.equal(revoked.status(), 204);
  reviewUrl = undefined;
  await modelOf(guestPage).waitFor({ state: 'detached' });
  const movingParts = block.parts.length;
  console.log(JSON.stringify({ scenario: 'cad-view-tools', status: 'passed', project: project.id, revision,
    movingParts, stationaryParts: totalParts - movingParts, reversible: true, originalStayedPrivate: true,
    snapshotSha256: createHash('sha256').update(spread).digest('hex') }));
} catch (failure) {
  let message = failure instanceof Error ? failure.message : String(failure);
  for (const value of [invite, token].filter(Boolean)) message = message.replaceAll(value, '[скрыто]');
  console.error(message.split(/\r?\n/u).slice(0, 10).join('\n'));
  process.exitCode = 1;
} finally {
  if (reviewUrl) await owner.request.delete(reviewUrl).catch(() => undefined);
  await browser.close();
}
