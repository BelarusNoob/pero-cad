import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin, selectViewerTab } from './cad-import.mjs';
import { pixelDifference } from './viewer-pixels.mjs';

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
  const trigger = page.getByRole('button', { name: /^(Инструменты 3D|Меню инструментов 3D)$/u });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: toolsName, exact: true });
  await dialog.waitFor();
  return dialog;
}

async function renderedFrames(page, frames) {
  await page.waitForFunction(count => new Promise(resolve => {
    function advance() {
      if (--count === 0) resolve(true);
      else requestAnimationFrame(advance);
    }
    requestAnimationFrame(advance);
  }), frames, { timeout: 45_000 });
}

async function openModel(page, url, glbUrl) {
  const asset = page.waitForResponse(response => response.url() === glbUrl && response.ok(), { timeout: 45_000 });
  await page.goto(url);
  await modelOf(page).waitFor({ timeout: 45_000 });
  const glb = await (await asset).body();
  assert.equal(glb.subarray(0, 4).toString('ascii'), 'glTF');
  const manifest = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
  const meshes = manifest.nodes.reduce((count, node) => count + (manifest.meshes[node.mesh]?.primitives.length ?? 0), 0);
  assert.ok(meshes > 0);
  // После установки GLB просмотрщик строит контур как минимум одного примитива за кадр.
  await renderedFrames(page, meshes + 1);
}

async function snapshot(page, dialog) {
  const [previousTab] = await dialog.getByRole('tab', { selected: true }).allTextContents();
  await selectViewerTab(dialog, 'Вид');
  await renderedFrames(page, 2);
  const expectedSize = await modelOf(page).locator('canvas').first().evaluate(canvas => [canvas.width, canvas.height]);
  assert.ok(expectedSize.every(size => size > 1), 'В браузере измерена область 3D');
  const taking = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Сохранить снимок PNG', exact: true }).click();
  const download = await taking;
  assert.match(download.url(), /^blob:/u, 'Снимок создаётся из текущей сцены в браузере');
  assert.equal(download.suggestedFilename(), 'PERO-CAD.png');
  const png = await readFile(await download.path());
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], expectedSize, 'Снимок содержит всю видимую сцену');
  if (previousTab && previousTab.trim() !== 'Вид') await selectViewerTab(dialog, previousTab.trim());
  return png;
}

function visiblyChanged(diff, message) {
  assert.ok(diff.strong >= diff.pixels * .01, `${message} (${JSON.stringify(diff)})`);
}

async function checkXray(page, normalFrame) {
  const width = page.viewportSize().width;
  const group = page.getByRole('group', { name: 'Отображение панелей', exact: true });
  const xray = group.getByRole('button', { name: 'Рентген', exact: true });
  const revision = await modelOf(page).getAttribute('data-model-revision');
  const insideTools = !await group.isVisible();
  const alreadyOpen = insideTools ? await toolsPanel(page) : undefined;
  await xray.press('Enter');
  assert.equal(await xray.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  const tools = alreadyOpen ?? await toolsPanel(page);
  await selectViewerTab(tools, 'Линейка');
  assert.equal(await tools.getByRole('button', { name: 'Линейка', exact: true }).isEnabled(), true);
  await selectViewerTab(tools, 'Вид');
  const transparentFrame = await snapshot(page, tools);
  const changed = await pixelDifference(page, normalFrame, transparentFrame);
  visiblyChanged(changed, 'Рентген должен заметно изменить изображение модели');
  await page.keyboard.press('Escape');
  await tools.waitFor({ state: 'hidden' });
  const reopened = insideTools ? await toolsPanel(page) : undefined;
  const opaque = group.getByRole('button', { name: 'Закрашенные панели', exact: true });
  await opaque.click();
  assert.equal(await opaque.getAttribute('aria-pressed'), 'true');
  assert.equal(await xray.getAttribute('aria-pressed'), 'false');
  const after = reopened ?? await toolsPanel(page);
  const restored = await pixelDifference(page, normalFrame, await snapshot(page, after));
  assert.ok(restored.changed <= restored.pixels * .001 && restored.meanRgbDelta <= .015 && restored.alpha === 0,
    `Переключение восстанавливает прежнее оформление (${JSON.stringify(restored)})`);
  await page.keyboard.press('Escape');
  await after.waitFor({ state: 'hidden' });
  assert.equal(await modelOf(page).getAttribute('data-model-revision'), revision);
  return { changed, transparentFrame };
}

async function checkPresentation(page, normalFrame) {
  const scene = modelOf(page);
  const canvas = scene.locator('canvas').first();
  const original = await canvas.elementHandle();
  const reloads = [];
  const observe = request => {
    if (new URL(request.url()).pathname.endsWith('/glb')) reloads.push(request.url());
  };
  page.on('request', observe);
  try {
    const numbers = page.getByRole('group', { name: 'Быстрые действия 3D', exact: true })
      .getByRole('button', { name: 'Номера деталей', exact: true });
    assert.equal(await numbers.getAttribute('aria-pressed'), 'false');
    await numbers.press('Space');
    assert.equal(await numbers.getAttribute('aria-pressed'), 'true');
    const numbersTools = await toolsPanel(page);
    const numbersDiff = await pixelDifference(page, normalFrame, await snapshot(page, numbersTools));
    assert.ok(numbersDiff.changed > 16, `Номера деталей меняют кадр 3D (${JSON.stringify(numbersDiff)}).`);
    await page.keyboard.press('Escape');
    await numbersTools.waitFor({ state: 'hidden' });
    await numbers.press('Space');
    assert.equal(await numbers.getAttribute('aria-pressed'), 'false');

    const tools = await toolsPanel(page);
    await selectViewerTab(tools, 'Вид');
    const changed = { 'Номера деталей': numbersDiff.changed };
    for (const [label, enabled] of [['Контуры деталей', true], ['Сетка основания', true], ['Тени', false]]) {
      const option = tools.getByRole('switch', { name: label, exact: true });
      assert.equal(await option.isChecked(), enabled);
      await option.press('Space');
      assert.equal(await option.isChecked(), !enabled);
      const diff = await pixelDifference(page, normalFrame, await snapshot(page, tools));
      assert.ok(diff.changed > 16, `Настройка «${label}» меняет кадр 3D (${JSON.stringify(diff)}).`);
      changed[label] = diff.changed;
      await option.press('Space');
    }
    const restored = await pixelDifference(page, normalFrame, await snapshot(page, tools));
    assert.ok(restored.changed <= restored.pixels * .001 && restored.meanRgbDelta <= .015,
      'Возврат настроек восстанавливает прежнее изображение.');
    await page.keyboard.press('Escape');
    await tools.waitFor({ state: 'hidden' });
    assert.ok(await canvas.evaluate((current, initial) => current === initial, original));
    assert.deepEqual(reloads, []);
    return changed;
  } finally { page.off('request', observe); }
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
  await openModel(page, base + '/?cad=' + project.id, projectPath + '/revisions/' + revision + '/glb');
  const tools = await toolsPanel(page);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  const closed = await snapshot(page, tools);
  await selectViewerTab(tools, 'Анимации');
  await tools.getByRole('button', { name: 'Открыть ' + motion.label, exact: true }).click();
  const openMechanism = tools.getByRole('button', { name: 'Закрыть ' + motion.label, exact: true });
  await openMechanism.waitFor();
  const opened = await snapshot(page, tools);
  const openingDiff = await pixelDifference(page, closed, opened);
  visiblyChanged(openingDiff, 'Открывание заданной группы существенно меняет кадр');
  const slider = tools.getByRole('slider', { name: 'Разнесение деталей', exact: true });
  await slider.press('End');
  await page.locator('[data-explosion-percent="100"]').waitFor();
  const spread = await snapshot(page, tools);
  const spreadDiff = await pixelDifference(page, opened, spread);
  visiblyChanged(spreadDiff, 'Разнесение существенно меняет кадр');
  await tools.getByRole('button', { name: 'Сбросить разнесение', exact: true }).click();
  await page.locator('[data-explosion-percent="0"]').waitFor();
  await openMechanism.waitFor();
  const restored = await snapshot(page, tools);
  const restoreDiff = await pixelDifference(page, opened, restored);
  // В контрольном Linux SwiftShader изменились 71 из 109744 пикселей при неизменной альфе.
  assert.ok(restoreDiff.changed <= restoreDiff.pixels * .001 && restoreDiff.meanRgbDelta <= .015 &&
    restoreDiff.max <= 64 && restoreDiff.alpha === 0,
  `Сброс восстанавливает кадр с открытым механизмом (${JSON.stringify(restoreDiff)})`);
  const repeatedDiff = await pixelDifference(page, restored, await snapshot(page, tools));
  assert.ok(repeatedDiff.changed === 0 && repeatedDiff.alpha === 0,
    `Кадр после сброса стабилен (${JSON.stringify(repeatedDiff)})`);
  await page.keyboard.press('Escape');
  await tools.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^(Инструменты 3D|Меню инструментов 3D)$/u }).and(page.locator(':focus')).waitFor();
  const unchanged = (await json(await owner.request.get(projectPath), 200)).project;
  assert.equal(unchanged.revisions[0].id, revision, 'Инструменты просмотра не создают новую редакцию');
  const ownerXray = await checkXray(page, restored);
  const presentation = await checkPresentation(page, restored);

  const published = await json(await owner.request.post(projectPath + '/review', { data: { revisionId: revision } }), 201);
  token = published.token;
  reviewUrl = projectPath + '/review/' + published.review.id;
  const guest = await browser.newContext({ ...mobile, viewport: { width: 390, height: 844 } });
  const guestPage = await guest.newPage();
  guestPage.setDefaultTimeout(12_000);
  const link = new URL(base);
  link.hash = new URLSearchParams({ review: token }).toString();
  await openModel(guestPage, link.toString(), api + '/review/glb');
  assert.equal(await modelOf(guestPage).getAttribute('data-model-revision'), revision);
  const guestTools = await toolsPanel(guestPage);
  const guestClosed = await snapshot(guestPage, guestTools);
  await selectViewerTab(guestTools, 'Анимации');
  await guestTools.getByRole('slider', { name: 'Разнесение деталей', exact: true }).press('End');
  const guestSpread = await snapshot(guestPage, guestTools);
  const guestDiff = await pixelDifference(guestPage, guestClosed, guestSpread);
  visiblyChanged(guestDiff, 'Разнесение по гостевой ссылке существенно меняет кадр');
  assert.equal(await guestPage.getByRole('link', { name: 'Скачать исходник', exact: true }).count(), 0);
  const source = await guest.request.get(api + '/review/source', {
    headers: { Authorization: 'Bearer ' + token, 'X-Pero-Review-Id': published.review.id },
  });
  assert.equal(source.status(), 403, 'Снимок не расширяет доступ к исходнику');
  const screenshots = values['screenshots-dir'];
  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    await guestPage.screenshot({ path: join(screenshots, 'guest-tools-390.png'), animations: 'disabled' });
  }
  await guestPage.keyboard.press('Escape');
  await guestTools.waitFor({ state: 'hidden' });
  const guestXray = await checkXray(guestPage, guestSpread);

  if (screenshots) {
    await Promise.all([
      writeFile(join(screenshots, 'owner-open.png'), opened),
      writeFile(join(screenshots, 'owner-exploded.png'), spread),
      writeFile(join(screenshots, 'guest-exploded.png'), guestSpread),
      writeFile(join(screenshots, 'owner-xray.png'), ownerXray.transparentFrame),
      writeFile(join(screenshots, 'guest-xray.png'), guestXray.transparentFrame),
    ]);
  }
  const revoked = await owner.request.delete(reviewUrl);
  assert.equal(revoked.status(), 204);
  reviewUrl = undefined;
  await modelOf(guestPage).waitFor({ state: 'detached' });
  const movingParts = block.parts.length;
  console.log(JSON.stringify({ scenario: 'cad-view-tools', status: 'passed', project: project.id, revision,
    movingParts, stationaryParts: totalParts - movingParts, reversible: true, originalStayedPrivate: true,
    xray: { owner: ownerXray.changed, guest: guestXray.changed }, presentation,
    pixelDifferences: { opening: openingDiff, spread: spreadDiff, restored: restoreDiff, repeated: repeatedDiff, guest: guestDiff },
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
