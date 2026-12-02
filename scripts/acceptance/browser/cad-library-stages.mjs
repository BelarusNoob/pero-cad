import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
const prefix = base + '/api/web/cad';
const fixture = await readFile(values.file);
const screenshotDir = values['screenshots-dir'];
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const photo = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACgAAAAYCAIAAAAH5iiXAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAN0lEQVRIiWPoLAgfEMQwanHBaFB3jiau8NHsVDBagHSOFpnho5VEwWi1GD5aLRaMVoudQ71aBAD5rOw9aRo1QAAAAABJRU5ErkJggg==',
  'base64',
);
const hash = data => createHash('sha256').update(data).digest('hex');
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
let guestToken;

async function json(response, expected) {
  assert.equal(response.status(), expected);
  return response.json();
}

try {
  const owner = await browser.newContext();
  await json(await owner.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const submitted = await json(await owner.request.post(prefix + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Проверка библиотеки.b3d', mimeType: 'application/octet-stream', buffer: fixture } },
  }), 202);
  const projectId = submitted.project.id;
  const projectPath = prefix + '/projects/' + projectId;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await owner.request.get(projectPath), 200));
    if (project.status === 'ready' || project.status === 'failed') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready', 'Готовая модель для проверки библиотеки');

  const id = randomUUID().slice(0, 8);
  const orderNumber = 'ПЕРО_%_' + id;
  const { folder: parent } = await json(await owner.request.post(prefix + '/library/folders', {
    data: { name: 'Проверка ' + id },
  }), 201);
  const { folder } = await json(await owner.request.post(prefix + '/library/folders', {
    data: { name: 'Согласование', parentId: parent.id },
  }), 201);
  const priceByn = '1250.40';
  const updated = await json(await owner.request.post(prefix + '/library/projects/' + projectId, {
    data: { folderId: folder.id, orderNumber, priceByn },
  }), 200);
  assert.equal(updated.project.priceByn, priceByn, 'Сохранена точная сумма BYN');
  const filters = new URLSearchParams({ folder: folder.id, q: orderNumber.toLowerCase() });
  const library = await json(await owner.request.get(prefix + '/library?' + filters), 200);
  assert.deepEqual(library.projects.map(item => item.id), [projectId], 'Поиск по номеру заказа внутри папки');
  assert.equal(library.folders.find(item => item.id === folder.id)?.parentId, parent.id);

  const revision = project.revisions[0];
  const { token, review } = await json(await owner.request.post(projectPath + '/review', {
    data: { revisionId: revision.id },
  }), 201);
  guestToken = token;
  const publication = projectPath + '/review/' + review.id;
  try {
    const guest = await browser.newContext({ viewport: { width: 320, height: 780 }, isMobile: true, hasTouch: true });
    const page = await guest.newPage();
    let navigations = 0;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++ });
    await page.goto(base + '/#review=' + token);
    const model = page.locator('[data-rendered-parts="80"]');
    await model.waitFor({ timeout: 60_000 });
    const alreadyNavigated = navigations;
    assert.equal(await page.locator('.cad-review-stage-price').count(), 0, 'Сумма открывается публикацией этапа');

    const label = 'В производстве';
    const comment = 'Цвет фасада согласован.';
    const staged = await json(await owner.request.post(publication + '/stages', {
      headers: { 'Idempotency-Key': randomUUID() },
      multipart: { label, comment, priceByn, photo: { name: 'этап.png', mimeType: 'image/png', buffer: photo } },
    }), 200);
    assert.ok(staged.version > 0);
    const stage = staged.stages[0];
    assert.equal(stage.revisionId, revision.id);
    const trigger = page.getByRole('button', { name: label, exact: true });
    await trigger.waitFor({ timeout: 18_000 });
    const amount = (await page.locator('.cad-review-stage-price').innerText()).replace(/\s/gu, '');
    assert.equal(amount, '1250,40BYN');
    assert.equal(await model.getAttribute('data-model-revision'), revision.id);
    assert.equal(navigations, alreadyNavigated, 'Этап появился в той же вкладке без навигации');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);

    await trigger.click();
    const panel = page.getByRole('dialog', { name: 'Этапы согласования', exact: true });
    await panel.getByText(comment, { exact: true }).waitFor();
    await panel.getByRole('button', { name: 'Фото этапа', exact: true }).click();
    await panel.getByRole('img', { name: `Фото этапа «${label}»`, exact: true }).waitFor();
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'guest-stage-photo-320.png') });
    const downloaded = await guest.request.get(prefix + '/review/stages/' + stage.id + '/photo', {
      headers: { Authorization: 'Bearer ' + token, 'X-PERO-Review-Id': review.id }, maxRedirects: 0,
    });
    assert.equal(downloaded.status(), 200);
    assert.equal(downloaded.headers()['x-robots-tag'], 'noindex, nofollow');
    assert.equal(hash(await downloaded.body()), stage.photo.sha256, 'SHA-256 опубликованного фото');
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    await trigger.and(page.locator(':focus')).waitFor();
    const latestLabel = 'Готово';
    const latest = await json(await owner.request.post(publication + '/stages', {
      headers: { 'Idempotency-Key': randomUUID() },
      multipart: { label: latestLabel, comment: 'Этап завершён.', priceByn: '1500.25' },
    }), 200);
    assert.ok(latest.version > staged.version);
    const newest = page.getByRole('button', { name: latestLabel, exact: true });
    await newest.waitFor({ timeout: 15_000 });
    assert.equal((await page.locator('.cad-review-stage-price').innerText()).replace(/\s/gu, ''), '1500,25BYN');
    assert.equal(await model.getAttribute('data-model-revision'), revision.id);
    assert.equal(navigations, alreadyNavigated);
    assert.ok(await newest.evaluate(button => {
      const caption = button.querySelector('.cad-review-stage-caption')?.getBoundingClientRect();
      const icon = button.querySelector('svg')?.getBoundingClientRect();
      return caption && icon && Math.abs(caption.y + caption.height / 2 - icon.y - icon.height / 2) <= 2;
    }), 'Название текущего этапа выровнено с иконкой');
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'guest-current-stage-320.png') });
    console.log(JSON.stringify({ scenario: 'cad-library-stages', status: 'passed', projectId,
      revision: revision.id, stageVersion: latest.version, photoSha256: stage.photo.sha256, width: 320, stageNavigations: 0 }));
  } finally {
    await owner.request.delete(publication);
  }
} catch (failure) {
  const message = failure instanceof Error ? failure.message : String(failure);
  const safe = message.replaceAll(invite, '[скрыто]');
  console.error((guestToken ? safe.replaceAll(guestToken, '[скрыто]') : safe).split(/\r?\n/u, 1)[0]);
  process.exitCode = 1;
} finally {
  await browser.close();
}
