import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { revealDesktopSection, revealPartTree } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
  planner: { type: 'boolean', default: false },
  'expected-drawers': { type: 'string' },
} });
assert.ok(values['base-url'] && Boolean(values.file) !== values.planner, 'Укажите адрес и один из параметров --file или --planner.');
const target = new URL(values['base-url']);
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) && target.protocol === 'http:';
const staging = target.hostname === 'cad-staging.peromebel.by' && target.protocol === 'https:' && !target.port;
assert.ok((local || staging) && !target.username && !target.password, 'Используйте HTTPS staging или локальный стенд.');
const base = target.origin;
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8')
  : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const source = values.planner ? 'planner' : /\.skp$/iu.test(values.file) ? 'skp' : 'b3d';
const ready = '[data-model-phase="ready"]';
const api = base + '/api/web/cad';
const commentText = 'Уточнить положение открытой детали';
let ownerContext;
let shareUrl;
let token;

const awaitModel = page => page.locator(ready).waitFor({ timeout: 90_000 });
const motionCount = (page, open, total) => page.getByRole('status').filter({ hasText: 'Открыто ' + open + ' из ' + total })
  .waitFor({ state: 'attached' });

async function menu(page, part) {
  const options = await revealPartTree(page);
  await options.getByRole('textbox', { name: 'Поиск деталей', exact: true }).fill(part.name);
  const selector = '[data-value=' + JSON.stringify('part:' + part.id) + ']';
  await options.getByRole('treeitem').and(page.locator(selector)).getByRole('button', { name: part.name, exact: true }).click();
  const actions = page.getByRole('menu', { name: 'Действия с деталью ' + part.name, exact: true });
  await actions.waitFor();
  return actions;
}

async function switchMotion(page, part, action) {
  const actions = await menu(page, part);
  await actions.getByRole('menuitem', { name: action, exact: true }).click();
}

async function checkPaint(canvas, baseline, options) {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (!baseline.equals(await canvas.screenshot(options))) return;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.fail('Изменение позы не отобразилось в 3D.');
}

try {
  ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const session = await ownerContext.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 });
  assert.equal(session.status(), 200, 'Вход сотрудника');
  const owner = await ownerContext.newPage();
  let projectId;
  if (values.planner) {
    const request = await ownerContext.request.post(api + '/planner/projects', {
      headers: { 'Idempotency-Key': randomUUID() },
      data: {
        name: 'Приёмка открывания мебели',
        room: { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] },
        blocks: [
          { id: 'cabinet', templateId: 'base-door', templateVersion: 1, dimensions: { widthMm: 800, heightMm: 900, depthMm: 620 },
            wall: 'back', offsetMm: 300, elevationMm: 0 },
          { id: 'drawer', templateId: 'base-drawers', templateVersion: 1, dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 },
            wall: 'back', offsetMm: 1100, elevationMm: 0 },
        ],
      },
    });
    assert.equal(request.status(), 201);
    projectId = (await request.json()).project.id;
    await owner.goto(base + '/?planner=' + projectId);
    const tab = owner.getByRole('tab', { name: '3D', exact: true });
    await owner.locator(ready).or(tab).first().waitFor();
    if (await tab.isVisible()) await tab.click();
  } else {
    await owner.goto(base);
    await owner.getByRole('button', { name: 'Загрузить модель', exact: true }).click();
    await owner.getByLabel('Файл B3D').setInputFiles(values.file);
    await owner.getByRole('button', { name: 'Загрузить ' + source.toUpperCase(), exact: true }).click();
  }
  await awaitModel(owner);
  projectId ??= new URL(owner.url()).searchParams.get('cad');
  const projectUrl = api + (values.planner ? '/planner/projects/' : '/projects/') + projectId;
  const revisionId = await owner.locator(ready).getAttribute('data-model-revision');
  assert.ok(projectId && revisionId);
  const response = await ownerContext.request.get(projectUrl + '/revisions/' + revisionId + '/scene');
  assert.equal(response.status(), 200);
  const scene = await response.json();
  const parts = [...scene.panels, ...(scene.solids ?? []), ...(scene.previewParts ?? [])];
  const motions = scene.motions;
  assert.ok(motions?.length, 'В сохранённой сцене есть готовые движения.');
  const drawers = motions.filter(motion => motion.kind === 'drawer');
  const canvasOnly = { style: '.viewport > :not(.viewport-host) { visibility: hidden !important; }' };
  if (values['expected-drawers']) {
    assert.equal(drawers.length, Number(values['expected-drawers']));
    assert.equal(scene.estimatedMotionIds?.length ?? 0, drawers.length);
    for (const drawer of drawers) {
      assert.equal(Math.max(...drawer.tracks.map(track => Math.hypot(...track.offset))), 300);
      assert.ok(drawer.tracks.some(track => Math.hypot(...track.offset) === 150));
    }
  }
  const movingPart = motion => {
    const ids = new Set(motion.tracks.filter(track => track.type !== 'slide' || track.offset.some(value => value !== 0))
      .flatMap(track => track.partIds));
    const member = parts.find(part => ids.has(part.id) && /фасад/u.test(part.name.toLowerCase())) ??
      parts.find(part => ids.has(part.id));
    assert.ok(member);
    return member;
  };

  const writes = [];
  const watch = request => {
    if (request.url().startsWith(api + '/') && request.method() !== 'GET' && request.method() !== 'HEAD') writes.push(request.method());
  };
  owner.on('request', watch);
  const canvas = owner.locator(ready + ' canvas').first();
  if (values['expected-drawers'] && drawers.length) {
    const drawer = drawers[0];
    const intermediate = drawer.tracks.find(track => Math.hypot(...track.offset) === 150);
    const targetPart = parts.find(part => part.id === intermediate.partIds[0]);
    const prefix = 'import-motion-';
    assert.ok(targetPart && drawer.id.startsWith(prefix));
    const drawerGroup = scene.groups.find(group => group.id === drawer.id.slice(prefix.length));
    const runnerGroup = scene.groups.find(group => group.id === targetPart.groupId);
    assert.ok(drawerGroup && runnerGroup && drawerGroup.id !== runnerGroup.id && drawerGroup.parentId === runnerGroup.parentId);

    await menu(owner, targetPart);
    await owner.keyboard.press('Escape');
    const card = owner.locator('.selected-part');
    const closed = await canvas.screenshot(canvasOnly);
    await card.getByRole('button', { name: 'Открыть', exact: true }).click();
    await motionCount(owner, 1, motions.length);
    await checkPaint(canvas, closed, canvasOnly);
    await card.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await motionCount(owner, 0, motions.length);
  }

  const door = motions.find(motion => motion.kind === 'door');
  const first = values.planner ? door : door ?? drawers[0];
  const second = drawers.find(motion => motion.id !== first?.id) ?? motions.find(motion => motion.id !== first?.id);
  assert.ok(first && (!values.planner || second?.kind === 'drawer'));
  const firstPart = movingPart(first);
  const secondPart = second && movingPart(second);
  await menu(owner, firstPart);
  await owner.keyboard.press('Escape');
  const closed = await canvas.screenshot(canvasOnly);
  await switchMotion(owner, firstPart, 'Открыть');
  await motionCount(owner, 1, motions.length);
  await checkPaint(canvas, closed, canvasOnly);
  if (secondPart) {
    await switchMotion(owner, secondPart, 'Открыть');
    await motionCount(owner, 2, motions.length);
    await switchMotion(owner, firstPart, 'Закрыть');
    await motionCount(owner, 1, motions.length);
    await switchMotion(owner, secondPart, 'Закрыть');
  } else await switchMotion(owner, firstPart, 'Закрыть');
  await motionCount(owner, 0, motions.length);
  owner.off('request', watch);
  assert.deepEqual(writes, [], 'Проигрывание движений не меняет редакцию.');
  const projectReply = await ownerContext.request.get(projectUrl);
  assert.equal(projectReply.status(), 200);
  const { project: saved } = await projectReply.json();
  const latest = values.planner ? saved.revision : saved.revisions[0];
  assert.equal(latest.id, revisionId);
  assert.equal(await owner.locator(ready).getAttribute('data-model-revision'), revisionId);

  shareUrl = api + '/projects/' + projectId + '/review';
  const approvalButton = owner.getByRole('button', { name: 'Согласование', exact: true });
  const approval = owner.getByRole('dialog', { name: 'Согласование', exact: true });
  const sharing = values.planner ? approval : owner;
  if (values.planner) await approvalButton.click();
  else await revealDesktopSection(owner, 'Проект');
  await sharing.getByRole('checkbox', { name: 'Разрешить комментарии' }).check();
  await sharing.getByRole('button', { name: 'Опубликовать обзор', exact: true }).click();
  const linkField = sharing.getByRole('textbox', { name: 'Ссылка на обзор' });
  await linkField.waitFor();
  const link = new URL(await linkField.inputValue());
  token = new URLSearchParams(link.hash.slice(1)).get('review');
  assert.equal(link.origin, base);
  if (values.planner) await approval.getByRole('button', { name: 'Закрыть', exact: true }).click();
  const actor = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' })).newPage();
  const observer = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    reducedMotion: 'reduce' })).newPage();
  await Promise.all([actor.goto(link.href), observer.goto(link.href)]);
  await Promise.all([awaitModel(actor), awaitModel(observer)]);
  await switchMotion(actor, firstPart, 'Открыть');
  await motionCount(actor, 1, motions.length);
  await motionCount(observer, 0, motions.length);
  if (secondPart) {
    const guestCanvas = actor.locator(ready + ' canvas').first();
    await menu(actor, secondPart);
    await actor.keyboard.press('Escape');
    const oneOpen = await guestCanvas.screenshot(canvasOnly);
    await switchMotion(actor, secondPart, 'Открыть');
    await motionCount(actor, 2, motions.length);
    await checkPaint(guestCanvas, oneOpen, canvasOnly);
    await motionCount(observer, 0, motions.length);
    await switchMotion(actor, secondPart, 'Закрыть');
    await motionCount(actor, 1, motions.length);
    await switchMotion(actor, secondPart, 'Открыть');
    await motionCount(actor, 2, motions.length);
  }
  await motionCount(observer, 0, motions.length);
  const actorMenu = await menu(actor, firstPart);
  await actorMenu.getByRole('menuitem', { name: 'Комментировать…' }).click();
  const comments = actor.getByRole('dialog', { name: 'Комментарии' });
  await comments.getByRole('textbox', { name: 'Комментарий к детали' }).fill(commentText);
  const sending = actor.waitForResponse(response => response.url() === api + '/review/comments' &&
    response.request().method() === 'POST');
  await comments.getByRole('button', { name: 'Отправить комментарий' }).click();
  const sent = await sending;
  assert.equal(sent.status(), 200);
  const recordedPose = sent.request().postDataJSON().view.openMotionIds;
  const expectedPose = second ? [first.id, second.id] : [first.id];
  assert.ok(Array.isArray(recordedPose), 'Комментарий содержит открытые механизмы');
  assert.deepEqual(recordedPose.toSorted(), expectedPose.toSorted());
  await observer.getByRole('button', { name: 'Комментарии', exact: true }).click();
  await observer.getByRole('dialog', { name: 'Комментарии' }).getByRole('button', { name: commentText, exact: true }).click();
  await motionCount(observer, expectedPose.length, motions.length);
  await observer.locator('.selected-part').getByText(firstPart.name, { exact: true }).waitFor();
  if (secondPart) {
    for (const opened of [firstPart, secondPart]) {
      const actions = await menu(observer, opened);
      await actions.getByRole('menuitem', { name: 'Закрыть', exact: true }).waitFor();
      await observer.keyboard.press('Escape');
    }
  }
  if (values.planner) await approvalButton.click();
  await sharing.getByRole('button', { name: 'Отключить обзор', exact: true }).click();
  await Promise.all([actor.locator(ready).waitFor({ state: 'detached' }), observer.locator(ready).waitFor({ state: 'detached' })]);
  console.log(JSON.stringify({ scenario: 'cad-motions', base, source, project: projectId, revision: revisionId,
    doors: motions.filter(motion => motion.kind === 'door').length, drawers: motions.filter(motion => motion.kind === 'drawer').length,
    capturedPose: first.id, capturedPoseIds: recordedPose, guestSecondMotion: second?.id,
    independent: true, replayedComment: true, revoked: true, status: 'passed' }));
} catch (error) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [invite, token].filter(Boolean)) message = message.replaceAll(secret, '[скрыто]');
  console.error(message);
  process.exitCode = 1;
} finally {
  if (shareUrl && ownerContext) {
    const active = await ownerContext.request.get(shareUrl).catch(() => undefined);
    const review = active?.ok() ? (await active.json()).review : null;
    if (review?.id) await ownerContext.request.delete(shareUrl + '/' + review.id).catch(() => undefined);
  }
  await browser.close();
}
