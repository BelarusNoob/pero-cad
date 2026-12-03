import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  'base-url': { type: 'string' }, file: { type: 'string' }, version: { type: 'string' }, kind: { type: 'string' },
  'screenshots-dir': { type: 'string' },
} });
const base = cadAcceptanceOrigin(values['base-url']);
const fixtures = {
  'pin-one': { uv: [-.0744818684, 1 - .4540414696], hashes: {
    2017: 'b4f605b33422d65c3c19cf481a8c77fde142c5a51a86ae38e9cfc392b62b62c6',
    2026: '4e0d9746784057c43ceecb060da7d9e7238fc949ed9058e49f2c0f8b371a4e09',
  } },
  'pin-fixed-distort': { uv: [-.1291428571, 1 - .1291428571], hashes: {
    2017: 'c5beabd473d2c00d652ebadc21197cc6b915ac38694923beb155e6ee7be14605',
    2026: '6bf2a8940b0ec3fa2020c21c43421d086724fed63f5f1704941737965426679b',
  } },
};
assert.ok(Object.hasOwn(fixtures, values.kind) && Object.hasOwn(fixtures[values.kind].hashes, values.version) && values.file,
  'Укажите один из двух контрольных SKP и его версию.');
const fixture = fixtures[values.kind];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const source = await readFile(values.file);
const sourceSha256 = sha(source);
assert.equal(sourceSha256, fixture.hashes[values.version]);
const textureSha256 = '11344278721752b123ad00365222cbd6fb7c43971ee31f575e5b6c1917ac7c60';
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const screenshots = values['screenshots-dir'];
if (screenshots) await mkdir(screenshots, { recursive: true });

function parseGlb(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
  assert.equal(bytes.readUInt32LE(4), 2);
  const end = 20 + bytes.readUInt32LE(12);
  return { doc: JSON.parse(bytes.toString('utf8', 20, end)), binary: Buffer.from(bytes.subarray(end + 8)) };
}

function colorControl(bytes, constantUv) {
  const { doc, binary } = parseGlb(bytes);
  for (const mesh of doc.meshes) for (const primitive of mesh.primitives) {
    if (!Object.hasOwn(primitive.attributes, '_PERO_Q')) continue;
    delete primitive.attributes._PERO_Q;
    if (!constantUv) continue;
    const uv = doc.accessors[primitive.attributes.TEXCOORD_0];
    const view = doc.bufferViews[uv.bufferView];
    const start = (view.byteOffset ?? 0) + (uv.byteOffset ?? 0);
    const stride = view.byteStride ?? 8;
    for (let i = 0; i < uv.count; i++) {
      binary.writeFloatLE(constantUv[0], start + i * stride);
      binary.writeFloatLE(constantUv[1], start + i * stride + 4);
    }
  }
  const json = Buffer.from(JSON.stringify(doc));
  const aligned = Math.ceil(json.length / 4) * 4;
  const header = Buffer.alloc(20);
  header.write('glTF');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + aligned + binary.length, 8);
  header.writeUInt32LE(aligned, 12);
  header.write('JSON', 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binary.length);
  binHeader.write('BIN\0', 4);
  return Buffer.concat([header, json, Buffer.alloc(aligned - json.length, 32), binHeader, binary]);
}

async function json(response, status) {
  assert.equal(response.status(), status);
  return response.json();
}

async function topFrame(page, url) {
  await page.goto(url);
  const view = page.locator('[data-model-phase="ready"]');
  await view.waitFor({ timeout: 45_000 });
  const top = page.getByRole('button', { name: 'Сверху', exact: true });
  await top.tap();
  await top.and(page.locator('[aria-pressed="true"]')).waitFor();
  await page.evaluate(() => new Promise(ready => requestAnimationFrame(() => requestAnimationFrame(ready))));
  return view.locator('canvas').first().screenshot({ animations: 'disabled' });
}

async function compareFrames(page, projected, affine, reference) {
  return page.evaluate(async images => {
    async function read(data) {
      const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(image.width, image.height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      image.close();
      return ctx.getImageData(0, 0, canvas.width, canvas.height);
    }
    const [actual, fallback, expected] = await Promise.all(images.map(read));
    const { width, height } = actual;
    if (![fallback, expected].every(frame => frame.width === width && frame.height === height)) throw new Error('Габариты кадра изменились.');
    const colorDelta = (a, b, offset) => (Math.abs(a.data[offset]-b.data[offset]) +
      Math.abs(a.data[offset+1]-b.data[offset+1]) + Math.abs(a.data[offset+2]-b.data[offset+2])) / 3;
    const centerX = Math.floor(width / 2), centerY = Math.floor(height / 2);
    const actualOffsets = [];
    const affineOffsets = [];
    for (let y = centerY - 1; y <= centerY + 1; y++) for (let x = centerX - 1; x <= centerX + 1; x++) {
      const offset = (y * width + x) * 4;
      actualOffsets.push(colorDelta(actual, expected, offset));
      affineOffsets.push(colorDelta(fallback, expected, offset));
    }
    let differentPixels = 0;
    for (let i = 0; i < actual.data.length; i += 4) if (colorDelta(actual, fallback, i) > 12) differentPixels++;
    const average = values => values.reduce((sum, value) => sum + value, 0) / values.length;
    return { centerError: average(actualOffsets), affineCenterError: average(affineOffsets), differentPixels, pixels: width * height };
  }, [projected, affine, reference].map(image => image.toString('base64')));
}

const browser = await chromium.launch({
  headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const width = values.version === '2017' ? 320 : 390;
  const context = await browser.newContext({ viewport: { width, height: width === 320 ? 780 : 844 },
    isMobile: true, hasTouch: true, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const api = base + '/api/web/cad';
  await json(await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
  const { project: submitted } = await json(await context.request.post(api + '/imports', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: `${values.kind}.skp`, mimeType: 'application/octet-stream', buffer: source } },
  }), 202);
  const projectPath = api + '/projects/' + submitted.id;
  let project;
  for (let attempt = 0; attempt < 160; attempt++) {
    ({ project } = await json(await context.request.get(projectPath), 200));
    if (project.status === 'ready' || project.status === 'failed') break;
    await pause(250);
  }
  assert.equal(project.status, 'ready', project.error || 'Модель с проективной текстурой должна открыться.');
  const revision = project.revisions[0].id;
  const revisionPath = projectPath + '/revisions/' + revision;
  const scene = await json(await context.request.get(revisionPath + '/scene'), 200);
  assert.ok(scene.bounds.max.every((value, i) => Math.abs(value - scene.bounds.min[i] - [1000, 0, 1000][i]) < .02));
  const response = await context.request.get(revisionPath + '/glb');
  assert.equal(response.status(), 200);
  const glb = await response.body();
  const { doc, binary } = parseGlb(glb);
  assert.ok(doc.meshes.some(mesh => mesh.primitives.some(part => Number.isInteger(part.attributes._PERO_Q))));
  assert.ok(doc.images.some(image => {
    const span = doc.bufferViews[image.bufferView], offset = span.byteOffset ?? 0;
    return image.mimeType === 'image/jpeg' && sha(binary.subarray(offset, offset + span.byteLength)) === textureSha256;
  }));
  const original = await context.request.get(revisionPath + '/source');
  assert.equal(original.status(), 200);
  assert.equal(sha(await original.body()), sourceSha256);

  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (/THREE\.WebGLProgram.*Shader Error/u.test(message.text())) errors.push('Ошибка шейдера Three.js'); });
  const url = base + '/?cad=' + project.id;
  const projected = await topFrame(page, url);
  if (screenshots) await page.screenshot({ path: join(screenshots, `skp-projective-${width}.png`), animations: 'disabled' });
  let substituted = colorControl(glb);
  await page.route(revisionPath + '/glb', route => route.fulfill({ contentType: 'model/gltf-binary', body: substituted }));
  const affine = await topFrame(page, url + '&control=affine');
  substituted = colorControl(glb, fixture.uv);
  const reference = await topFrame(page, url + '&control=reference');
  const metrics = await compareFrames(page, projected, affine, reference);
  if (screenshots) await Promise.all([
    writeFile(join(screenshots, 'projected.png'), projected), writeFile(join(screenshots, 'affine.png'), affine),
    writeFile(join(screenshots, 'reference.png'), reference),
  ]);
  assert.ok(metrics.centerError <= 3 && metrics.differentPixels > metrics.pixels * .015,
    `Проекция совпадает с нативным UV внутри грани (${JSON.stringify(metrics)}).`);
  assert.deepEqual(errors, [], 'Исключения браузера или шейдера');
  console.log(JSON.stringify({ scenario: 'cad-skp-projective', status: 'passed', version: values.version, width, kind: values.kind,
    project: project.id, revision, sourceSha256, textureSha256, metrics }));
} catch (error) {
  console.error((error instanceof Error ? error.message : String(error)).replaceAll(invite, '[скрыто]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
