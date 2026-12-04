import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { revealDesktopSection } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
  'part-name': { type: 'string' },
  planner: { type: 'boolean', default: false },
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
const sourceFormat = values.planner ? 'planner' : /\.skp$/iu.test(values.file) ? 'skp' : 'b3d';
const originalBytes = values.file && await readFile(values.file);
const ready = '[data-model-phase="ready"]';
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
let ownerContext;
let reviewUrl;
let token;
let secondToken;

async function openModel(page) {
  if (values.planner) {
    const tab = page.getByRole('tab', { name: '3D', exact: true });
    await page.locator(ready).or(tab).first().waitFor();
    if (await tab.isVisible() && await tab.getAttribute('aria-selected') !== 'true') await tab.click();
  }
  await page.locator(ready).waitFor({ timeout: 90_000 });
}

async function selectPart(page, name) {
  await page.locator('.details-button').click();
  await page.locator('.part-options').getByRole('button', { name, exact: true }).first().click();
}

async function waitForComparison(canvas, baseline, equal) {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (baseline.equals(await canvas.screenshot()) === equal) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.fail(equal ? 'После сброса не вернулся замороженный декор владельца.' : 'Гостевой декор не отобразился у зрителя.');
}

try {
  ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const session = await ownerContext.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 });
  assert.equal(session.status(), 200, 'Вход сотрудника');
  const owner = await ownerContext.newPage();
  let projectId;
  if (values.planner) {
    const created = await ownerContext.request.post(base + '/api/web/cad/planner/projects', {
      headers: { 'Idempotency-Key': randomUUID() },
      data: {
        name: 'Приёмка декора владельца',
        room: { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] },
        blocks: [{ id: 'cabinet', templateId: 'base-door', templateVersion: 1, dimensions: { widthMm: 800, heightMm: 900, depthMm: 620 },
          wall: 'back', offsetMm: 400, elevationMm: 0 }],
      },
    });
    assert.equal(created.status(), 201);
    projectId = (await created.json()).project.id;
    await owner.goto(base + '/?planner=' + projectId);
  } else {
    await owner.goto(base);
    await owner.getByRole('button', { name: 'Загрузить модель', exact: true }).click();
    await owner.getByLabel('Файл B3D').setInputFiles(values.file);
    await owner.getByRole('button', { name: 'Загрузить ' + sourceFormat.toUpperCase(), exact: true }).click();
  }
  await openModel(owner);
  projectId ??= new URL(owner.url()).searchParams.get('cad');
  const originalRevision = await owner.locator(ready).getAttribute('data-model-revision');
  assert.ok(projectId && originalRevision);
  const apiPath = values.planner ? '/api/web/cad/planner/projects/' : '/api/web/cad/projects/';
  const projectUrl = base + apiPath + projectId;
  const revisionUrl = revisionId => projectUrl + '/revisions/' + revisionId;
  async function scene(revisionId) {
    const reply = await ownerContext.request.get(revisionUrl(revisionId) + '/scene');
    assert.equal(reply.status(), 200);
    return reply.json();
  }
  const originalScene = await scene(originalRevision);
  const selected = values.planner
    ? originalScene.panels.find(part => originalScene.materials.find(material => material.id === part.materialId)?.kind === 'front')
    : [...originalScene.panels, ...(originalScene.previewParts ?? [])].find(part => part.name === values['part-name']);
  assert.ok(selected, 'Выберите контрольную деталь через --part-name.');

  const chooseMaterial = async (page = owner) => {
    await selectPart(page, selected.name);
    await page.getByRole('menuitem', { name: 'Материал…', exact: true }).click();
    const editor = page.getByRole('dialog', { name: 'Декор детали' });
    await editor.waitFor();
    return editor;
  };
  const waitSave = () => owner.waitForResponse(response => response.url() === projectUrl + '/appearance' &&
    response.request().method() === 'POST');
  const editor = await chooseMaterial();
  const previewRequest = owner.waitForResponse(response => response.ok() &&
    /^\/api\/web\/decors\/[^/]+\/texture$/u.test(new URL(response.url()).pathname));
  await editor.locator('.decor-tile').first().click();
  assert.ok((await previewRequest).headers()['x-pero-repeat-x-mm'], 'Предпросмотр использует раппорт модели');
  assert.equal(await owner.locator(ready).getAttribute('data-model-revision'), originalRevision, 'Предпросмотр сохраняет исходную редакцию');

  const storing = waitSave();
  await editor.getByRole('button', { name: 'Сохранить декоры', exact: true }).click();
  const saved = await storing;
  assert.equal(saved.status(), 201);
  const { changes: [{ partId, decorId }] } = saved.request().postDataJSON();
  assert.equal(partId, selected.id, 'Сохранилась выбранная деталь');
  const savedProject = (await saved.json()).project;
  const latest = values.planner ? savedProject.revision.id : savedProject.revisions[0].id;
  assert.notEqual(latest, originalRevision);
  await owner.locator(ready + '[data-model-revision="' + latest + '"]').waitFor({ timeout: 45_000 });
  await owner.reload();
  await openModel(owner);
  assert.equal(await owner.locator(ready).getAttribute('data-model-revision'), latest);

  let imageSha256;
  if (values.planner) {
    const latestScene = await scene(latest);
    const part = latestScene.panels.find(part => part.id === selected.id);
    assert.deepEqual({ ...part, materialId: selected.materialId }, selected);
    assert.equal(latestScene.materials.find(candidate => candidate.id === part.materialId)?.texture?.image, decorId);
  } else {
    const result = await ownerContext.request.get(revisionUrl(latest) + '/appearance');
    assert.equal(result.status(), 200);
    const { overrides } = await result.json();
    assert.equal(overrides.length, 1);
    assert.equal(overrides[0].partId, partId);
    assert.equal(overrides[0].decorId, decorId);
    imageSha256 = overrides[0].imageSha256;
    const bytes = await (await ownerContext.request.get(revisionUrl(latest) + '/source')).body();
    assert.ok(originalBytes.equals(bytes), 'Источник сохранён побайтно');
  }

  reviewUrl = base + '/api/web/cad/projects/' + projectId + '/review';
  const approval = owner.getByRole('dialog', { name: 'Согласование', exact: true });
  const sharing = values.planner ? approval : owner;
  if (values.planner) await owner.getByRole('button', { name: 'Согласование', exact: true }).click();
  else await revealDesktopSection(owner, 'Проект');
  await sharing.getByRole('button', { name: 'Опубликовать обзор', exact: true }).click();
  const linkField = sharing.getByRole('textbox', { name: 'Ссылка на обзор' });
  await linkField.waitFor();
  const link = new URL(await linkField.inputValue());
  token = new URLSearchParams(link.hash.slice(1)).get('review');
  assert.equal(link.origin, base);
  if (values.planner) await approval.getByRole('button', { name: 'Закрыть', exact: true }).click();
  const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const guest = await guestContext.newPage();
  const image = !imageSha256 ? null : guest.waitForResponse(response => response.url() ===
    base + '/api/web/cad/review/base-appearance/images/' + imageSha256 && response.ok());
  await guest.goto(link.href);
  await guest.locator(ready + '[data-model-revision="' + latest + '"]').waitFor({ timeout: 45_000 });
  if (image) assert.equal(createHash('sha256').update(await (await image).body()).digest('hex'), imageSha256);
  await selectPart(guest, selected.name);
  assert.equal(await guest.getByRole('menuitem', { name: 'Материал…', exact: true }).count(), 0, 'У гостя только просмотр');

  const reset = await chooseMaterial();
  await reset.getByRole('button', { name: 'Вернуть исходный материал', exact: true }).click();
  const resetting = waitSave();
  await reset.getByRole('button', { name: 'Сохранить декоры', exact: true }).click();
  const resetResponse = await resetting;
  assert.equal(resetResponse.status(), 201);
  assert.equal(resetResponse.request().postDataJSON().changes[0].decorId, null);
  assert.equal(await guest.locator(ready).getAttribute('data-model-revision'), latest);
  let guestReset;
  if (sourceFormat === 'b3d') {
    await revealDesktopSection(owner, 'Проект');
    await owner.getByRole('button', { name: 'Отключить обзор', exact: true }).click();
    await guest.locator(ready).waitFor({ state: 'detached' });
    const editable = await ownerContext.request.post(reviewUrl, {
      data: { revisionId: latest, allowAppearance: true },
    });
    assert.equal(editable.status(), 201);
    secondToken = (await editable.json()).token;
    const address = base + '/#review=' + secondToken;
    const observerContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const observer = await observerContext.newPage();
    const imageUrl = base + '/api/web/cad/review/base-appearance/images/' + imageSha256;
    const { promise: waitForModel, resolve: releaseImage } = Promise.withResolvers();
    await observer.route(imageUrl, async route => { await waitForModel; await route.continue(); });
    const frozenImage = observer.waitForResponse(response => response.url() === imageUrl && response.ok());
    const canvas = observer.locator(ready + ' canvas').first();
    let beforeImage;
    try {
      await Promise.all([guest.goto(address), observer.goto(address, { waitUntil: 'domcontentloaded' })]);
      await Promise.all([guest.locator(ready).waitFor(), observer.locator(ready).waitFor()]);
      beforeImage = await canvas.screenshot();
    } finally {
      releaseImage();
    }
    await (await frozenImage).finished();
    await waitForComparison(canvas, beforeImage, false);
    const baseline = await canvas.screenshot();
    const guestEditor = await chooseMaterial(guest);
    const waitGuestSave = () => guest.waitForResponse(response => response.request().method() === 'POST' &&
      response.url() === base + '/api/web/cad/review/appearance');
    const replacing = waitGuestSave();
    await guestEditor.locator('.decor-tile').nth(1).click();
    const changed = await replacing;
    assert.equal(changed.status(), 200);
    assert.notEqual(changed.request().postDataJSON().decorId, decorId);
    await waitForComparison(canvas, baseline, false);
    const clearing = waitGuestSave();
    await guestEditor.getByRole('button', { name: 'Вернуть исходный материал', exact: true }).click();
    const cleared = await clearing;
    assert.equal(cleared.status(), 200);
    assert.equal((await cleared.json()).overrides.length, 0);
    await waitForComparison(canvas, baseline, true);
    guestReset = true;
  }
  console.log(JSON.stringify({ scenario: 'owner-cad-appearance', base, sourceFormat,
    fixture: values.file && basename(values.file), project: projectId, previous: originalRevision, latest, partId,
    decorId, imageSha256, preview: true, reset: true, pinnedGuest: true, guestReset, status: 'passed' }));
} catch (error) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [invite, token, secondToken].filter(Boolean)) message = message.replaceAll(secret, '[скрыто]');
  console.error(message);
  process.exitCode = 1;
} finally {
  if (reviewUrl && ownerContext) {
    const active = await ownerContext.request.get(reviewUrl).catch(() => undefined);
    const review = active?.ok() ? (await active.json()).review : null;
    if (review?.id) await ownerContext.request.delete(reviewUrl + '/' + review.id).catch(() => undefined);
  }
  await browser.close();
}
