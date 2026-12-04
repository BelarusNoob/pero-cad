import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { revealDesktopSection } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
  planner: { type: 'boolean', default: false },
  'manual-door': { type: 'string' },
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
const motionCount = (page, open, total) => page.getByText('Открыто ' + open + ' из ' + total, { exact: true })
  .waitFor({ state: 'attached' });

async function menu(page, partName, partId) {
  await page.locator('.details-button').click();
  const options = page.locator('.part-options');
  if (partId) {
    await options.getByRole('textbox', { name: 'Поиск деталей', exact: true }).fill(partName);
    const selector = '[data-value=' + JSON.stringify('part:' + partId) + ']';
    await options.getByRole('treeitem').and(page.locator(selector)).getByRole('button', { name: partName, exact: true }).click();
  } else await options.getByRole('button', { name: partName, exact: true }).first().click();
}

async function switchMotion(page, partName, action) {
  await menu(page, partName);
  await page.getByRole('menuitem', { name: action, exact: true }).click();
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
  let revisionId = await owner.locator(ready).getAttribute('data-model-revision');
  assert.ok(projectId && revisionId);
  const currentScene = async () => {
    const response = await ownerContext.request.get(projectUrl + '/revisions/' + revisionId + '/scene');
    assert.equal(response.status(), 200);
    return response.json();
  };
  let scene = await currentScene();
  const parts = () => [...scene.panels, ...(scene.solids ?? []), ...(scene.previewParts ?? [])];
  const drawings = scene.motions?.filter(motion => motion.kind === 'drawer') ?? [];
  const canvasOnly = { style: '.viewport > :not(.viewport-host) { visibility: hidden !important; }' };
  if (values['expected-drawers']) {
    assert.equal(drawings.length, Number(values['expected-drawers']));
    assert.equal(scene.estimatedMotionIds.length, drawings.length);
    for (const drawer of drawings) {
      assert.equal(Math.max(...drawer.tracks.map(track => Math.hypot(...track.offset))), 300);
      assert.ok(drawer.tracks.some(track => Math.hypot(...track.offset) === 150));
    }
  }
  const partName = motion => {
    const ids = new Set(motion.tracks.flatMap(track => track.partIds));
    const member = parts().find(part => ids.has(part.id) && /фасад/u.test(part.name.toLowerCase())) ??
      parts().find(part => ids.has(part.id));
    assert.ok(member);
    return member.name;
  };

  if (!values.planner) {
    const intermediate = values['expected-drawers'] ? drawings[0].tracks.find(track => Math.hypot(...track.offset) === 150) : undefined;
    const targetPart = values['manual-door']
      ? parts().find(part => part.name === values['manual-door'])
      : intermediate ? parts().find(part => part.id === intermediate.partIds[0])
        : parts().find(part => drawings[0]?.tracks[0].partIds.includes(part.id) && /фасад/u.test(part.name.toLowerCase()));
    assert.ok(targetPart, 'В контрольной модели есть выбранный элемент движения.');
    let drawerTargetId;
    if (intermediate) {
      const prefix = 'import-motion-';
      assert.ok(drawings[0].id.startsWith(prefix));
      drawerTargetId = drawings[0].id.slice(prefix.length);
      const drawerGroup = scene.groups.find(group => group.id === drawerTargetId);
      const runnerGroup = scene.groups.find(group => group.id === targetPart.groupId);
      assert.ok(drawerGroup && runnerGroup && drawerGroup.id !== runnerGroup.id && drawerGroup.parentId === runnerGroup.parentId);

      await menu(owner, targetPart.name, targetPart.id);
      await owner.keyboard.press('Escape');
      const card = owner.locator('.selected-part');
      const canvas = owner.locator(ready + ' canvas').first();
      const closed = await canvas.screenshot(canvasOnly);
      const writes = [];
      const watch = request => {
        if (request.url().startsWith(projectUrl + '/') && request.method() !== 'GET' && request.method() !== 'HEAD') writes.push(request.method());
      };
      owner.on('request', watch);
      try {
        await card.getByRole('button', { name: 'Открыть', exact: true }).click();
        await motionCount(owner, 1, scene.motions.length);
        await checkPaint(canvas, closed, canvasOnly);
        await card.getByRole('button', { name: 'Закрыть', exact: true }).click();
        await motionCount(owner, 0, scene.motions.length);
        const projectReply = await ownerContext.request.get(projectUrl);
        assert.equal(projectReply.status(), 200);
        assert.equal((await projectReply.json()).project.revisions[0].id, revisionId);
        assert.deepEqual(writes, []);
      } finally { owner.off('request', watch); }
    }
    const setup = owner.getByRole('dialog', { name: 'Настроить движение' });
    async function showSettings() {
      await menu(owner, targetPart.name, intermediate ? targetPart.id : undefined);
      await owner.getByRole('menuitem', { name: 'Настроить движение…', exact: true }).click();
      await setup.waitFor();
    }
    await showSettings();
    if (values['manual-door']) {
      await setup.getByRole('combobox', { name: 'Объект движения' }).selectOption(targetPart.id);
      await setup.getByRole('combobox', { name: 'Тип движения' }).selectOption('door');
      for (let axis = 0; axis < 3; axis++)
        await setup.getByLabel('Точка петли ' + 'XYZ'[axis], { exact: true }).fill(String(targetPart.min[axis]));
      await setup.getByLabel('Угол открывания', { exact: true }).fill('90');
    } else {
      const stroke = setup.getByLabel('Ход выдвижения', { exact: true });
      if (drawerTargetId) {
        assert.equal(await setup.getByRole('combobox', { name: 'Объект движения' }).inputValue(), drawerTargetId);
        assert.equal(await stroke.inputValue(), '300');
        await owner.keyboard.press('Escape');
        await setup.waitFor({ state: 'hidden' });
        await owner.locator(ready).and(owner.locator(':focus')).waitFor();
        await showSettings();
      }
      await stroke.fill('250');
    }
    const replacing = owner.waitForResponse(response => response.url() === projectUrl + '/motions' &&
      response.request().method() === 'POST');
    await setup.getByRole('button', { name: 'Сохранить движение', exact: true }).click();
    const changed = await replacing;
    assert.equal(changed.status(), 201);
    if (drawerTargetId) assert.equal(changed.request().postDataJSON().targetId, drawerTargetId);
    const updated = (await changed.json()).project.revisions[0].id;
    assert.notEqual(updated, revisionId);
    revisionId = updated;
    await owner.locator(ready + '[data-model-revision="' + revisionId + '"]').waitFor({ timeout: 45_000 });
    scene = await currentScene();
    if (values['expected-drawers']) {
      const edited = scene.motions.find(motion => motion.id === drawings[0].id);
      assert.equal(Math.hypot(...edited.tracks[0].offset), 250);
      assert.ok(edited.tracks.some(track => Math.hypot(...track.offset) === 125));
      assert.deepEqual(edited.tracks.map(track => track.partIds), drawings[0].tracks.map(track => track.partIds));
      assert.deepEqual(scene.motions.find(motion => motion.id === drawings[1].id), drawings[1]);
    }
  }

  const motions = scene.motions;
  assert.ok(motions?.length);
  const first = motions.find(motion => motion.kind === (values['manual-door'] || values.planner ? 'door' : 'drawer'));
  const second = motions.find(motion => motion.kind === 'drawer' && motion.id !== first?.id);
  assert.ok(first);
  const name = partName(first);
  const secondName = second && partName(second);
  await menu(owner, name);
  await owner.keyboard.press('Escape');
  const canvas = owner.locator(ready + ' canvas').first();
  const closed = await canvas.screenshot();
  await switchMotion(owner, name, 'Открыть');
  await motionCount(owner, 1, motions.length);
  await checkPaint(canvas, closed);
  if (second) {
    await switchMotion(owner, secondName, 'Открыть');
    await motionCount(owner, 2, motions.length);
    await switchMotion(owner, name, 'Закрыть');
    await motionCount(owner, 1, motions.length);
    await switchMotion(owner, secondName, 'Закрыть');
  } else await switchMotion(owner, name, 'Закрыть');
  await motionCount(owner, 0, motions.length);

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
  await switchMotion(actor, name, 'Открыть');
  await motionCount(actor, 1, motions.length);
  await motionCount(observer, 0, motions.length);
  if (second) {
    const guestCanvas = actor.locator(ready + ' canvas').first();
    await menu(actor, secondName);
    await actor.keyboard.press('Escape');
    const oneOpen = await guestCanvas.screenshot(canvasOnly);
    await switchMotion(actor, secondName, 'Открыть');
    await motionCount(actor, 2, motions.length);
    await checkPaint(guestCanvas, oneOpen, canvasOnly);
    await motionCount(observer, 0, motions.length);
    await switchMotion(actor, secondName, 'Закрыть');
    await motionCount(actor, 1, motions.length);
    await switchMotion(actor, secondName, 'Открыть');
    await motionCount(actor, 2, motions.length);
  }
  await motionCount(observer, 0, motions.length);
  await menu(actor, name);
  await actor.getByRole('menuitem', { name: 'Комментировать…' }).click();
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
  await observer.locator('.selected-part').getByText(name, { exact: true }).waitFor();
  if (second) {
    for (const opened of [name, secondName]) {
      await menu(observer, opened);
      await observer.getByRole('menuitem', { name: 'Закрыть', exact: true }).waitFor();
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
