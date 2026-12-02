import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' },
  file: { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
assert.ok(values.file?.toLowerCase().endsWith('.b3d'), 'Укажите контрольный B3D.');
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const prefix = base + '/api/web/cad';
const fixture = await readFile(values.file);
const texture = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAfUlEQVRoge2SAQkAURSDFs0c19GOF2M8/sAAOhY/TpO6gQugvqK7EHdJ3cAFUF/RXYi7pG7gAqiv6C7EXVI3cAHUV3QX4i6pG7gA6iu6C3GX1A1cAPUV3YW4S+oGLoD6iu5C3CV1AxdAfUV3Ie6SuoELoL6iuxB3Sd3AxwN+YZNU4l/TsVoAAAAASUVORK5CYII=',
  'base64',
);
const hash = data => createHash('sha256').update(data).digest('hex');
const modelSha256 = hash(fixture);
const textureSha256 = hash(texture);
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
  const script = await owner.request.get(prefix + '/bazis/open-model-script', { maxRedirects: 0 });
  assert.equal(script.status(), 200);
  assert.match(script.headers()['content-disposition'], /pero-bazis-export\.js/u);
  assert.match(await script.text(), /Action\.SaveModel/u);
  const { project: submitted } = await json(await owner.request.post(prefix + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'Проверка текстур.b3d', mimeType: 'application/octet-stream', buffer: fixture } },
  }), 202);
  const projectPath = prefix + '/projects/' + submitted.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await owner.request.get(projectPath), 200));
    if (project.status === 'ready' || project.status === 'failed') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready');
  const prior = project.revisions[0];
  const priorPath = projectPath + '/revisions/' + prior.id;
  const scene = await json(await owner.request.get(priorPath + '/scene'), 200);
  const selected = scene.materials.find(material => ['board', 'front'].includes(material.kind) && material.unit === 'м²' &&
    !/стекл|зеркал|\bglass\b|\bmirror\b/iu.test(material.name) && scene.panels.some(part => part.materialId === material.id));
  assert.ok(selected);
  const partIds = scene.panels.filter(part => part.materialId === selected.id).map(part => part.id).sort();
  const glbBefore = await owner.request.get(priorPath + '/glb');
  assert.equal(glbBefore.status(), 200);
  const request = {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: {
      baseRevisionId: prior.id, modelSha256,
      mappings: JSON.stringify([{ materialId: selected.id, fileId: 'oak', scaleMm: 450, scaleMmY: 300, rotationDeg: 90 }]),
      'texture:oak': { name: 'дуб.png', mimeType: 'image/png', buffer: texture },
    },
  };
  const changed = await json(await owner.request.post(projectPath + '/texture-folder', request), 201);
  const derived = changed.project.revisions[0];
  assert.equal(derived.number, prior.number + 1);
  const derivedPath = projectPath + '/revisions/' + derived.id;
  const source = await owner.request.get(derivedPath + '/source');
  assert.equal(source.status(), 200);
  assert.equal(hash(await source.body()), modelSha256);
  const nextGlb = await owner.request.get(derivedPath + '/glb');
  assert.equal(nextGlb.status(), 200);
  assert.equal(hash(await nextGlb.body()), hash(await glbBefore.body()));
  assert.deepEqual(await json(await owner.request.get(derivedPath + '/scene'), 200), scene);
  const appearance = await json(await owner.request.get(derivedPath + '/appearance'), 200);
  assert.deepEqual(appearance.overrides.map(item => item.partId).sort(), partIds);
  assert.ok(appearance.overrides.every(item => item.imageSha256 === textureSha256 && item.scaleMm === 450 &&
    item.scaleMmY === 300 && item.rotationDeg === 90));

  const { token, review } = await json(await owner.request.post(projectPath + '/review', {
    data: { revisionId: derived.id },
  }), 201);
  guestToken = token;
  try {
    const guest = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const imagePath = prefix + '/review/base-appearance/images/' + textureSha256;
    const frozen = await guest.request.get(imagePath, {
      headers: { Authorization: 'Bearer ' + token, 'X-PERO-Review-Id': review.id }, maxRedirects: 0,
    });
    assert.equal(frozen.status(), 200);
    assert.equal(frozen.headers()['x-robots-tag'], 'noindex, nofollow');
    assert.equal(hash(await frozen.body()), textureSha256);
    assert.equal((await guest.request.get(imagePath, { maxRedirects: 0 })).status(), 404);
    const page = await guest.newPage();
    await page.goto(base + '/#review=' + token);
    await page.locator('[data-rendered-parts="80"]').waitFor({ timeout: 40_000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    console.log(JSON.stringify({ scenario: 'cad-texture-folder', status: 'passed', project: submitted.id,
      prior: prior.id, current: derived.id, sourceSha256: modelSha256, textureSha256,
      texturedParts: partIds.length, unchangedGlb: true, width: 390 }));
  } finally {
    await owner.request.delete(projectPath + '/review/' + review.id);
  }
} catch (failure) {
  const message = failure instanceof Error ? failure.message : String(failure);
  const safe = message.replaceAll(invite, '[скрыто]');
  console.error((guestToken ? safe.replaceAll(guestToken, '[скрыто]') : safe).split(/\r?\n/u, 1)[0]);
  process.exitCode = 1;
} finally {
  await browser.close();
}
