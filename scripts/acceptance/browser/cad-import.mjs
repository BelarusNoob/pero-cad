import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { pixelDifference } from './viewer-pixels.mjs';

export function cadAcceptanceOrigin(value) {
  let target;
  try { target = new URL(value); } catch { throw new Error('Укажите адрес стенда.'); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) && target.protocol === 'http:';
  const staging = target.origin === 'https://cad-staging.peromebel.by';
  assert.ok((local || staging) && !target.username && !target.password && target.pathname === '/' && !target.search && !target.hash,
    'Используйте HTTPS staging или локальный стенд.');
  return target.origin;
}

export async function selectViewerTab(tools, name) {
  const tab = tools.getByRole('tab', { name, exact: true });
  if (await tab.isVisible() && await tab.getAttribute('aria-selected') !== 'true') await tab.click();
}

export async function revealPartTree(page) {
  const trigger = page.locator('.details-button');
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
  const tree = page.locator('.part-options');
  await tree.waitFor();
  return tree;
}

export async function revealDesktopSection(page, name) {
  const aside = page.getByRole('complementary', { name: 'Инструменты модели', exact: true });
  const tab = aside.getByRole('tab', { name, exact: true });
  if (!await tab.isVisible()) return undefined;
  await selectViewerTab(aside, name);
  const panel = aside.getByRole('tabpanel', { name, exact: true });
  await panel.waitFor();
  return panel;
}

async function revealCompactSection(page, panel, name) {
  const tools = page.getByRole('button', { name: /^(Инструменты 3D|Меню инструментов 3D)$/u });
  if (await tools.getAttribute('aria-expanded') !== 'true') await tools.click();
  await panel.waitFor();
  await selectViewerTab(panel, name);
}

export async function revealViewButton(page, name, section = 'Вид') {
  const desktop = await revealDesktopSection(page, section);
  const desktopControl = desktop?.getByRole('button', { name, exact: true });
  if (desktopControl && await desktopControl.isVisible()) return desktopControl;
  const panel = page.getByRole('dialog', { name: 'Инструменты 3D', exact: true });
  const control = page.getByRole('button', { name, exact: true });
  if (await panel.isVisible() || !await control.isVisible()) {
    await revealCompactSection(page, panel, section);
    return panel.getByRole('button', { name, exact: true });
  }
  return control;
}

async function dismissViewTools(page) {
  const tools = page.getByRole('dialog', { name: 'Инструменты 3D', exact: true });
  if (await tools.isVisible()) {
    await page.keyboard.press('Escape');
    await tools.waitFor({ state: 'hidden' });
  }
}

async function checkSurfaceOption(page, model, name) {
  const panel = page.getByRole('dialog', { name: 'Инструменты 3D', exact: true });
  const option = panel.getByRole('region', { name: 'Отображение', exact: true }).getByRole('switch', { name, exact: true });
  const canvas = model.locator('canvas').first();
  const original = await canvas.elementHandle();
  const reloads = [];
  const observe = request => {
    if (new URL(request.url()).pathname.endsWith('/glb')) reloads.push(request.url());
  };
  const frame = async () => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return canvas.screenshot({ animations: 'disabled' });
  };
  const setEnabled = async enabled => {
    await revealCompactSection(page, panel, 'Вид');
    assert.equal(await option.isChecked(), !enabled);
    await option.press('Space');
    assert.equal(await option.isChecked(), enabled);
    await dismissViewTools(page);
  };

  page.on('request', observe);
  try {
    await dismissViewTools(page);
    const initial = await frame();
    await setEnabled(false);
    const changed = await pixelDifference(page, initial, await frame());
    assert.ok(changed.changed > 16, `«${name}» меняет кадр 3D (${JSON.stringify(changed)}).`);
    await setEnabled(true);
    const restored = await pixelDifference(page, initial, await frame());
    assert.ok(restored.changed <= restored.pixels * .001 && restored.meanRgbDelta <= .015 && restored.alpha === 0,
      `«${name}» восстанавливает кадр 3D (${JSON.stringify(restored)}).`);
    assert.ok(await canvas.evaluate((current, initialCanvas) => current === initialCanvas, original));
    assert.deepEqual(reloads, []);
    return { changed, restored };
  } finally { page.off('request', observe); }
}

export async function fingerprintFile(file) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function checkAssemblyWarningContrast(page, screenshots) {
  const ratios = {};
  const actions = page.getByRole('button', { name: 'Действия модели', exact: true });
  await actions.waitFor();
  const mainMenu = page.getByRole('button', { name: 'Меню PERO CAD', exact: true });
  const themeMenu = page.getByRole('button', { name: 'Тема оформления', exact: true });
  for (const [scheme, name] of [['dark', 'Тёмная'], ['light', 'Светлая']]) {
    await (await mainMenu.isVisible() ? mainMenu : themeMenu).click();
    await page.getByRole('menuitemradio', { name, exact: true }).click();
    await page.locator(`html[data-theme="${scheme}"]`).waitFor();
    await actions.click();
    await page.getByRole('dialog', { name: 'Действия модели', exact: true })
      .getByRole('button', { name: 'Сборочные виды', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Сборочные виды', exact: true });
    const title = dialog.getByText('Неполная геометрия B3D', { exact: true });
    await title.waitFor();
    ratios[scheme] = await title.evaluate(element => {
      const sample = document.createElement('canvas').getContext('2d');
      const layers = [];
      for (let ancestor = element; ancestor; ancestor = ancestor.parentElement)
        layers.unshift(getComputedStyle(ancestor).backgroundColor);
      function luminance() {
        const channels = [...sample.getImageData(0, 0, 1, 1).data].slice(0, 3).map(value => {
          const channel = value / 255;
          return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
        });
        return .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2];
      }
      for (const color of layers) {
        sample.fillStyle = color;
        sample.fillRect(0, 0, 1, 1);
      }
      const background = luminance();
      sample.fillStyle = getComputedStyle(element).color;
      sample.fillRect(0, 0, 1, 1);
      const foreground = luminance();
      return (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05);
    });
    await dialog.getByRole('img', { name: 'Сборочный вид', exact: true }).waitFor();
    if (screenshots) await page.screenshot({ path: join(screenshots, `cad-assembly-warning-${scheme}-390.png`), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  }
  const measured = Object.fromEntries(Object.entries(ratios).map(([scheme, ratio]) => [scheme, Number(ratio.toFixed(2))]));
  assert.ok(Object.values(ratios).every(ratio => ratio >= 4.5),
    `Контраст заголовка предупреждения должен быть не ниже 4,5:1 (${JSON.stringify(measured)}).`);
  return measured;
}

function checkSectionPlane(plane, expected, toleranceMm) {
  assert.ok(plane, 'В API сцены отсутствует ожидаемая плоскость сечения SKP.');
  assert.ok(Array.isArray(plane.normal) && plane.normal.length === expected.normal.length &&
    expected.normal.every((axis, i) => Number.isFinite(plane.normal[i]) && Math.abs(plane.normal[i] - axis) <= 1e-8),
    'Нормаль плоскости сечения SKP по данным сцены.');
  assert.ok(Number.isFinite(plane.constantMm) && Math.abs(plane.constantMm - expected.constantMm) <= toleranceMm,
    'Константа плоскости сечения SKP по данным сцены.');
  assert.equal(plane.lineColor, expected.lineColor, 'Цвет линии сечения SKP');
  assert.equal(plane.lineWidthPx, expected.lineWidthPx, 'Ширина линии сечения SKP');
  return plane;
}

function capContains(triangles, [x, y, z]) {
  return triangles.some(triangle => {
    if (triangle.some(point => Math.abs(point[2] - z) > .001)) return false;
    const signs = triangle.map(([u, v], i) => {
      const [a, b] = triangle[(i + 1) % 3];
      return (a - u) * (y - v) - (b - v) * (x - u);
    });
    return signs.every(sign => sign >= 0) || signs.every(sign => sign <= 0);
  });
}

function sectionTriangles(asset, binary, node) {
  assert.equal(node.matrix, undefined);
  assert.deepEqual(node.rotation ?? [0, 0, 0, 1], [0, 0, 0, 1]);
  assert.deepEqual(node.scale ?? [1, 1, 1], [1, 1, 1]);
  const translation = node.translation ?? [0, 0, 0];
  assert.ok(translation.length === 3 && translation.every(Number.isFinite));
  const triangles = [];
  for (const primitive of asset.meshes[node.mesh].primitives) {
    assert.equal(primitive.mode ?? 4, 4);
    assert.equal(primitive.indices, undefined);
    const positions = asset.accessors[primitive.attributes.POSITION];
    assert.equal(positions.type, 'VEC3');
    assert.equal(positions.componentType, 5126);
    assert.ok(Number.isSafeInteger(positions.count) && positions.count > 0 && positions.count % 3 === 0);
    const view = asset.bufferViews[positions.bufferView];
    assert.equal(view.buffer, 0);
    assert.equal(view.byteStride ?? 12, 12);
    const viewOffset = view.byteOffset ?? 0, offset = positions.byteOffset ?? 0;
    assert.ok([viewOffset, offset, view.byteLength].every(value => Number.isSafeInteger(value) && value >= 0));
    assert.ok(offset + positions.count * 12 <= view.byteLength && viewOffset + view.byteLength <= binary.length);
    for (let vertex = 0; vertex < positions.count; vertex += 3) {
      const triangle = [0, 1, 2].map(point => translation.map((shift, axis) =>
        (binary.readFloatLE(viewOffset + offset + (vertex + point) * 12 + axis * 4) + shift) * 1000));
      assert.ok(triangle.every(point => point.every(Number.isFinite)));
      triangles.push(triangle);
    }
  }
  return triangles;
}

export async function runCadImport({ baseUrl, file, fixtureId = basename(file), partCount, dimensions, toleranceMm = .02,
  sha256, bytes: expectedBytes, nativeDetails, embeddedPng, profiledCount, profiledDepth, inspectScene, expectedGroupChain,
  b3dPreviewMesh, b3dCatalogMesh, b3dEdgeTreatment, b3dExtrusion, b3dBendReference, b3dReferenceCurves, skpImageTextureSha,
  expectedSectionPlane, screenshots }) {
  const base = cadAcceptanceOrigin(baseUrl);
  const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE
    ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8')
    : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
  assert.ok(invite, 'Укажите приглашение стенда через PERO_ACCEPTANCE_INVITE_FILE или PERO_ACCEPTANCE_INVITE.');
  const source = await fingerprintFile(file);
  if (sha256 !== undefined) assert.equal(source.sha256, sha256, 'SHA-256 файла перед загрузкой');
  if (expectedBytes !== undefined) assert.equal(source.bytes, expectedBytes, 'Размер файла перед загрузкой');
  const sourceFormat = /\.skp$/iu.test(file) ? 'skp' : 'b3d';
  const displayFormat = sourceFormat.toUpperCase();
  const { chromium } = await import('playwright');

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    const session = await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 });
    assert.equal(session.status(), 200, 'Вход сотрудника');
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    assert.equal(new URL(page.url()).origin, base, 'Загружен тот же стенд');
    await page.getByRole('button', { name: 'Загрузить модель', exact: true }).click();
    await page.getByRole('button', { name: 'На главную', exact: true }).waitFor();
    await page.getByLabel('Файл B3D').setInputFiles(file);
    await page.getByRole('button', { name: `Загрузить ${displayFormat}`, exact: true }).click();
    const model = page.locator('[data-model-phase="ready"]');
    await model.waitFor({ timeout: 90_000 });
    assert.equal(Number(await model.getAttribute('data-rendered-parts')), partCount, 'Детали в 3D');
    const revision = await model.getAttribute('data-model-revision');
    const project = new URL(page.url()).searchParams.get('cad');
    assert.ok(project && revision, 'Кабинет открыл сохранённую редакцию');
    const sceneReply = await context.request.get(base + `/api/web/cad/projects/${project}/revisions/${revision}/scene`, { maxRedirects: 0 });
    assert.equal(sceneReply.status(), 200);
    const scene = await sceneReply.json();
    if (scene.materials.some(material => material.appearanceEstimate)) {
      if (!await revealDesktopSection(page, 'Проверка модели')) await revealDesktopSection(page, 'Вид');
      await page.getByText('Материалы без исходных данных о цвете или текстуре показаны в приблизительных цветах.').waitFor();
    }
    const actual = scene.bounds.max.map((value, i) => value - scene.bounds.min[i]);
    let millingEvidence;
    let glbSha256;
    for (const [i, expected] of dimensions.entries()) assert.ok(Math.abs(actual[i] - expected) <= toleranceMm, 'Размеры по данным модели');
    const sectionPlane = expectedSectionPlane === undefined
      ? undefined
      : checkSectionPlane(scene.sectionPlane, expectedSectionPlane, toleranceMm);
    const observed = inspectScene?.(scene);
    let nativeMesh;
    let catalogue;
    let edgeTreatment;
    let b3dBodies;
    let b3dLines;
    let warningContrast;
    let skpImage;
    if (b3dPreviewMesh || b3dCatalogMesh) {
      assert.equal(scene.panels.length + (scene.solids?.length ?? 0), 0, 'Контрольная сетка относится к визуальным объектам.');
      assert.equal(scene.previewParts.length, b3dCatalogMesh ? 2 : 1);
      assert.ok(scene.previewParts.every(part => part.source === 'b3d'));
      const response = await context.request.get(base + `/api/web/cad/projects/${project}/revisions/${revision}/glb`);
      assert.equal(response.status(), 200);
      const bytes = await response.body();
      assert.equal(bytes.subarray(0, 4).toString('ascii'), 'glTF');
      const jsonEnd = 20 + bytes.readUInt32LE(12);
      assert.ok(jsonEnd <= bytes.length && bytes.subarray(16, 20).toString('ascii') === 'JSON');
      const document = JSON.parse(bytes.subarray(20, jsonEnd).toString('utf8'));
      const entries = scene.previewParts.map(part => document.nodes.find(node => node.extras?.partId === part.id));
      assert.ok(entries.every(entry => entry && Number.isSafeInteger(entry.mesh)));
      const [entry, second] = entries;
      const primitives = document.meshes[entry.mesh].primitives;
      assert.equal(primitives.length, 2);
      assert.ok(primitives.every(primitive => (primitive.mode ?? 4) === 4));
      const edgeAccessor = document.accessors[entry.extras.peroNativeEdges];
      assert.equal(edgeAccessor.componentType, 5126);
      assert.equal(edgeAccessor.type, 'VEC3');
      assert.equal(edgeAccessor.count, 6);
      if (b3dPreviewMesh) nativeMesh = { id: scene.previewParts[0].id, groups: primitives.length, edges: edgeAccessor.count / 2 };
      if (b3dCatalogMesh) {
        assert.ok(scene.previewParts.every(part => part.role === 'fastener'));
        assert.deepEqual(scene.previewParts.map(part => part.groupId), ['b3d-700', 'b3d-704']);
        assert.equal(second.mesh, entry.mesh);
        assert.equal(second.extras.peroNativeEdges, entry.extras.peroNativeEdges);
        assert.notDeepEqual(second.translation, entry.translation);
        assert.equal(scene.unresolvedB3dFasteners, 1);
        const highlight = await revealViewButton(page, 'Подсветить крепёж');
        await highlight.click();
        assert.equal(await highlight.getAttribute('aria-pressed'), 'true');
        const view = await revealDesktopSection(page, 'Вид');
        assert.ok(view, 'Открыта панель настроек отображения.');
        const visibility = view.getByRole('switch', { name: 'Крепёж и фурнитура', exact: true });
        await visibility.waitFor({ timeout: 5000 });
        assert.equal(await visibility.isChecked(), true);
        const canvas = model.locator('canvas').first();
        const originalCanvas = await canvas.elementHandle();
        const withFasteners = await canvas.screenshot({ animations: 'disabled' });
        const reloads = [];
        const observe = request => {
          if (new URL(request.url()).pathname.endsWith('/glb')) reloads.push(request.url());
        };
        page.on('request', observe);
        try {
          await visibility.press('Space');
          await model.and(page.locator('[data-filter-visible-parts="0"]')).waitFor();
          const withoutFasteners = await canvas.screenshot({ animations: 'disabled' });
          assert.ok((await pixelDifference(page, withFasteners, withoutFasteners)).changed > 16,
            'Отключение крепежа меняет изображение на холсте.');
          await visibility.press('Space');
          await model.and(page.locator('[data-filter-visible-parts="2"]')).waitFor();
          const restored = await pixelDifference(page, withFasteners, await canvas.screenshot({ animations: 'disabled' }));
          assert.ok(restored.changed <= restored.pixels * .001 && restored.meanRgbDelta <= .015,
            'Крепёж и его подсветка видны снова.');
          assert.equal(await highlight.getAttribute('aria-pressed'), 'true');
          assert.ok(await canvas.evaluate((current, initial) => current === initial, originalCanvas));
          assert.deepEqual(reloads, []);
        } finally { page.off('request', observe); }
        await dismissViewTools(page);
        catalogue = { instances: entries.length, sharedMesh: true, unresolved: scene.unresolvedB3dFasteners, highlight: true };
      }
    }
    if (expectedGroupChain) {
      const parts = b3dPreviewMesh ? scene.previewParts : scene.panels;
      assert.equal(parts.length, 1, 'У контрольного дерева одна видимая деталь.');
      assert.equal(scene.groups.length, expectedGroupChain.length, 'Все уровни группы сохранены.');
      const byId = new Map(scene.groups.map(group => [group.id, group]));
      let id = parts[0].groupId;
      for (const expected of [...expectedGroupChain].reverse()) {
        assert.equal(id, expected, 'Панель осталась в исходной вложенной группе.');
        id = byId.get(id)?.parentId;
      }
      assert.equal(id, undefined, 'Верхняя группа является корневой.');
    }
    if (b3dEdgeTreatment) {
      assert.equal(scene.panels.length, 1);
      const { id, edges } = scene.panels[0];
      assert.deepEqual(edges.map(edge => edge.allowanceMm).sort((a, b) => a - b), [1, 1, 3, 4]);
      const common = edges.filter(edge => edge.cutIndex === 0);
      assert.equal(common.length, 2);
      assert.ok(common.every(edge => edge.overhangMm === .5));
      const path = base + `/api/web/cad/projects/${project}/revisions/${revision}`;
      const layout = await context.request.get(path + '/cutting');
      assert.equal(layout.status(), 200);
      const { source } = await layout.json();
      assert.equal(source.parts.length, 1);
      assert.equal(source.parts[0].widthMm, 505);
      assert.equal(source.parts[0].heightMm, 304);
      const drawing = await context.request.get(path + `/drawings/${encodeURIComponent(id)}?view=face-a`);
      assert.equal(drawing.status(), 200);
      assert.match(await drawing.text(), /Отрез B3D с индексом 0/u);
      edgeTreatment = { confirmedEdges: edges.length, cutIndex: 0, segmentsInCut: common.length, blankMm: [505, 304] };
    }
    if (b3dExtrusion) {
      assert.equal(scene.solids.length, 2);
      assert.deepEqual(scene.solids[0].frame.origin, [0, 0, -20]);
      const { b3dExtrusionCaps: caps } = scene.solids[1];
      assert.ok(Math.abs(caps.lower.slope[0] - 1) < 1e-6 && Math.abs(caps.upper.slope[0] + 1) < 1e-6);
      assert.ok(Math.abs(caps.upper.offset - 30) < 1e-6);
      b3dBodies = { signed: true, clipped: true };
    }
    if (b3dBendReference) {
      assert.equal(scene.panels.length, 0);
      assert.equal(scene.previewParts.length, 1);
      assert.equal(scene.unresolvedB3dBendThickness, 1);
      assert.ok(scene.materials.some(material => material.doubleSided === true));
      b3dBodies = { bendSurface: true, thicknessUnconfirmed: true };
    }
    if (b3dReferenceCurves) {
      assert.deepEqual(scene.previewParts.map(({ id, primitive }) => [id, primitive]), [['b3d-906', 'lines']]);
      assert.equal(scene.panels.length, 1);
      assert.equal(scene.solids.length, 1);
      assert.equal(scene.unresolvedB3dSectionFill ?? 0, 0);
      const [section] = scene.solids, [reference] = scene.previewParts;
      assert.equal(section.id, 'b3d-907');
      assert.equal(section.geometry.kind, 'extrusion');
      assert.equal(section.geometry.height, 2);
      assert.deepEqual(section.geometry.componentStarts, [0, 2]);
      assert.deepEqual(section.min, [30, 15, -5]);
      assert.deepEqual(section.max, [80, 65, -3]);
      assert.equal(scene.materials.find(material => material.id === section.materialId)?.name, 'Контрольный материал');
      assert.equal(section.groupId, 'b3d-908');
      assert.equal(reference.groupId, section.groupId);
      assert.equal(scene.panels[0].groupId, section.groupId);
      assert.equal(scene.groups.find(group => group.id === section.groupId)?.name, 'Контрольный блок');
      assert.ok(reference.min[2] < scene.bounds.min[2], 'Опорная линия не меняет габарит изделия.');
      const path = base + `/api/web/cad/projects/${project}/revisions/${revision}`;
      const response = await context.request.get(path + '/glb');
      assert.equal(response.status(), 200);
      const bytes = await response.body();
      assert.ok(bytes.length >= 28 && bytes.toString('ascii', 0, 4) === 'glTF');
      assert.equal(bytes.readUInt32LE(4), 2);
      assert.equal(bytes.readUInt32LE(8), bytes.length);
      const jsonEnd = 20 + bytes.readUInt32LE(12);
      assert.ok(jsonEnd + 8 <= bytes.length && bytes.toString('ascii', 16, 20) === 'JSON');
      assert.equal(bytes.toString('latin1', jsonEnd + 4, jsonEnd + 8), 'BIN\0');
      const binary = bytes.subarray(jsonEnd + 8);
      assert.equal(bytes.readUInt32LE(jsonEnd), binary.length);
      const asset = JSON.parse(bytes.toString('utf8', 20, jsonEnd));
      assert.equal(asset.buffers.length, 1);
      assert.ok(asset.buffers[0].byteLength <= binary.length);
      const parts = asset.nodes.filter(node => node.mesh !== undefined);
      assert.ok(asset.nodes.filter(node => node.children?.length).every(node =>
        !node.matrix && !node.translation && !node.rotation && !node.scale), 'Группы контрольной GLB сохраняют мировые координаты.');
      const linePart = parts.find(node => node.extras?.partId === reference.id);
      assert.ok(linePart, 'В GLB сохранён опорный контур.');
      const [primitive] = asset.meshes[linePart.mesh].primitives;
      assert.equal(primitive.mode, 1);
      assert.equal(asset.accessors[primitive.attributes.POSITION].count % 2, 0);
      const sections = parts.filter(node => node.extras?.partId === section.id);
      assert.equal(sections.length, 1, 'Обе компоненты сечения сохранены под одним ID.');
      const [filled] = sections;
      assert.equal(filled.extras.materialId, section.materialId);
      assert.ok(asset.meshes[filled.mesh].primitives.every(primitive => asset.materials[primitive.material].extras?.materialId === section.materialId));
      const triangles = sectionTriangles(asset, binary, filled);
      const capDepths = [section.min[2], section.max[2]];
      for (const z of capDepths) {
        assert.ok(capContains(triangles, [79.5, 40, z]), 'На торце заполнено внешнее кольцо.');
        assert.ok(!capContains(triangles, [78.5, 40, z]), 'На торце открыт зазор между кольцом и островом.');
        assert.ok(capContains(triangles, [55.2, 40.3, z]), 'На торце заполнен внутренний остров.');
      }
      const reply = await context.request.get(path + '/assembly-documents');
      assert.equal(reply.status(), 200);
      const { plan } = await reply.json();
      assert.deepEqual(plan.scopes[0].partIds, [scene.panels[0].id, section.id]);
      assert.deepEqual(plan.geometryNotes ?? [], []);
      assert.equal(await page.getByText('Сечения тел показаны контурами', { exact: true }).count(), 0);
      b3dLines = { curves: 1, displayedParts: partCount, assemblyParts: plan.scopes[0].partIds.length,
        partialSection: false, filledSection: { id: section.id, materialId: section.materialId, capDepths } };
    }
    if (nativeDetails) {
      assert.ok(scene.groups.some(group => group.parentId), 'Сохранились вложенные группы');
      assert.ok(scene.panels.some(panel => panel.bend?.arcDegrees > 0), 'Сохранилась гнутая панель');
      assert.ok(scene.panels.some(panel => panel.holes?.length), 'Сохранились отверстия');
    }
    if (profiledCount !== undefined) {
      const cuts = scene.panels.flatMap(panel => (panel.milling ?? []).map(cut => ({ partId: panel.id, ...cut })));
      assert.equal(cuts.length, profiledCount, 'Профильные выборки в сцене');
      assert.ok(scene.groups.some(group => group.parentId), 'Сохранились вложенные группы');
      assert.equal(scene.importWarnings?.length ?? 0, 0, 'Обработки контрольной модели отображены полностью');
      for (const cut of cuts) {
        assert.equal(cut.path.length, 4, 'Выборка проходит по четырём сторонам рамки');
        for (const [index, segment] of cut.path.entries()) {
          const next = cut.path[(index + 1) % cut.path.length];
          assert.ok(segment.type === 'line' && next.type === 'line' &&
            Math.hypot(segment.end[0] - next.start[0], segment.end[1] - next.start[1]) < 0.00001,
          'Траектория профильной выборки замкнута');
        }
        if (profiledDepth !== undefined)
          assert.ok(Math.abs(Math.max(...cut.profile.map(([, depth]) => depth)) - profiledDepth) < 0.001,
            'Глубина профильной выборки');
      }
      millingEvidence = { operations: cuts.length, affectedParts: [...new Set(cuts.map(cut => cut.partId))], depth: profiledDepth };
    }
    if (profiledCount !== undefined || inspectScene) {
      const artifact = await context.request.get(base + `/api/web/cad/projects/${project}/revisions/${revision}/glb`, { maxRedirects: 0 });
      assert.equal(artifact.status(), 200);
      const bytes = await artifact.body();
      const { verifyGlbParts } = await import('../../../packages/web-model/src/verify-glb.ts');
      verifyGlbParts(bytes, scene, { includePreviewParts: sourceFormat === 'b3d' && inspectScene !== undefined });
      glbSha256 = createHash('sha256').update(bytes).digest('hex');
    }
    if (embeddedPng || skpImageTextureSha) {
      const glb = await context.request.get(base + `/api/web/cad/projects/${project}/revisions/${revision}/glb`, { maxRedirects: 0 });
      assert.equal(glb.status(), 200);
      const bytes = await glb.body();
      assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
      const jsonLength = bytes.readUInt32LE(12);
      const stored = JSON.parse(bytes.toString('utf8', 20, 20 + jsonLength));
      const png = stored.images?.findIndex(image => image.mimeType === 'image/png' && Number.isInteger(image.bufferView));
      assert.ok(png >= 0, 'GLB содержит PNG исходной модели');
      const view = stored.bufferViews[stored.images[png].bufferView];
      const start = 28 + jsonLength + (view.byteOffset ?? 0);
      assert.equal(bytes.subarray(start, start + 8).toString('hex'), '89504e470d0a1a0a', 'Сохранены данные PNG');
      const texture = stored.textures?.findIndex(texture => texture.source === png);
      assert.ok(texture >= 0, 'PNG используется текстурой модели');
      assert.ok(stored.materials?.some(material => material.pbrMetallicRoughness?.baseColorTexture?.index === texture),
        'PNG назначен материалу модели');
      if (skpImageTextureSha) {
        const textureSha256 = createHash('sha256').update(bytes.subarray(start, start + view.byteLength)).digest('hex');
        assert.equal(textureSha256, skpImageTextureSha, 'Байты рисунка сохранены побайтно.');
        assert.equal(scene.panels.length, 0, 'Рисунок отсутствует в списке панелей.');
        assert.equal(scene.previewParts?.length, 1, 'Рисунок доступен как один объект просмотра.');
        assert.equal(scene.previewParts[0].appearanceEditable, false);
        const production = await context.request.get(base + `/api/web/cad/projects/${project}/revisions/${revision}/production-sheet`);
        assert.equal(production.status(), 200);
        assert.equal((await production.json()).sheet.totals.panelCount, 0);
        const sampler = stored.samplers[stored.textures[texture].sampler];
        assert.deepEqual([sampler.wrapS, sampler.wrapT], [33071, 33071], 'Края рисунка зажаты по двум осям.');
        const uvCorners = new Set();
        for (const mesh of stored.meshes) for (const part of mesh.primitives) {
          const material = stored.materials[part.material];
          assert.equal(material.pbrMetallicRoughness.baseColorTexture.index, texture);
          assert.equal(material.alphaMode, 'BLEND', 'Прозрачность рисунка сохранена.');
          const uv = stored.accessors[part.attributes.TEXCOORD_0];
          assert.ok(uv.count >= 4 && uv.type === 'VEC2' && uv.componentType === 5126);
          const span = stored.bufferViews[uv.bufferView];
          const offset = 28 + jsonLength + (span.byteOffset ?? 0) + (uv.byteOffset ?? 0);
          const stride = span.byteStride ?? 8;
          for (let i = 0; i < uv.count; i++) {
            const at = offset + i * stride;
            uvCorners.add(`${bytes.readFloatLE(at)},${bytes.readFloatLE(at + 4)}`);
          }
        }
        assert.deepEqual([...uvCorners].sort(), ['0,0', '0,1', '1,0', '1,1']);
        skpImage = { textureSha256, uvCorners: uvCorners.size, panelCount: 0 };
      }
    }

    if (screenshots || skpImageTextureSha || b3dPreviewMesh) {
      await page.setViewportSize({ width: 390, height: 844 });
      await model.locator('canvas').first().waitFor({ state: 'visible' });
      if (screenshots) {
        await mkdir(screenshots, { recursive: true });
        await page.screenshot({ path: join(screenshots, 'cad-view-390.png'), animations: 'disabled' });
      }
      if (skpImageTextureSha) {
        await page.setViewportSize({ width: 320, height: 780 });
        await (await revealViewButton(page, 'Сверху')).click();
        skpImage.textures = await checkSurfaceOption(page, model, 'Текстуры');
        if (screenshots) await page.screenshot({ path: join(screenshots, 'cad-image-320.png'), animations: 'disabled' });
      }
      if (b3dPreviewMesh) {
        nativeMesh.outlines = await checkSurfaceOption(page, model, 'Контуры деталей');
        if (screenshots) await page.screenshot({ path: join(screenshots, 'cad-edges-390.png'), animations: 'disabled' });
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    if (b3dReferenceCurves) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('button', { name: 'Действия модели', exact: true }).click();
      await page.getByRole('dialog', { name: 'Действия модели', exact: true })
        .getByRole('button', { name: 'Сборочные виды', exact: true }).click();
      const assembly = page.getByRole('dialog', { name: 'Сборочные виды', exact: true });
      await assembly.getByRole('img', { name: 'Сборочный вид', exact: true }).waitFor();
      assert.equal(await assembly.getByText('Неполная геометрия B3D', { exact: true }).count(), 0);
      if (screenshots) await page.screenshot({ path: join(screenshots, 'cad-assembly-section-390.png'), animations: 'disabled' });
      await page.keyboard.press('Escape');
      await assembly.waitFor({ state: 'hidden' });
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    if (b3dBendReference) {
      await page.setViewportSize({ width: 390, height: 844 });
      warningContrast = await checkAssemblyWarningContrast(page, screenshots);
      await page.setViewportSize({ width: 1440, height: 900 });
    }

    const desktopTree = page.getByRole('group', { name: 'Детали редакции', exact: true });
    await desktopTree.locator('[data-part-select]:enabled').first().click();
    await page.locator('.selected-part').waitFor();
    await revealDesktopSection(page, 'Проект');
    const downloading = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Скачать исходник' }).click();
    const saved = await downloading;
    assert.equal(new URL(saved.url()).origin, base, 'Исходник скачан с того же стенда');
    const downloaded = await fingerprintFile(await saved.path());
    assert.deepEqual(downloaded, source, 'Скачивание исходного файла побайтно');

    await page.getByRole('button', { name: 'Загрузить редакцию' }).click();
    await page.getByLabel('Файл B3D').setInputFiles({
      name: `corrupted-fixture.${sourceFormat}`,
      mimeType: 'application/octet-stream',
      buffer: Buffer.from(sourceFormat === 'skp' ? 'invalid SketchUp fixture' : 'BZ85\0\0\0\0\0'),
    });
    await page.getByRole('button', { name: `Загрузить ${displayFormat}`, exact: true }).click();
    await page.getByRole('alert').filter({ hasText: /B3D|BZ85|SKP|SketchUp/u }).waitFor({ timeout: 90_000 });
    assert.equal(await model.getAttribute('data-model-revision'), revision, 'Последняя удачная редакция после ошибки');

    await page.reload();
    await model.waitFor({ timeout: 30_000 });
    assert.equal(await model.getAttribute('data-model-revision'), revision, '3D открывается после перезагрузки');
    await page.setViewportSize({ width: 390, height: 844 });
    const actions = page.getByRole('button', { name: 'Действия модели', exact: true });
    await actions.waitFor();
    const canvas = await model.locator('canvas').boundingBox();
    assert.ok(canvas && canvas.height >= 400, 'Основную площадь мобильного просмотра занимает 3D');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth),
      'На телефоне нет горизонтальной прокрутки');
    const estimatedMaterials = scene.materials.some(material => material.appearanceEstimate);
    if (scene.importWarnings?.length || estimatedMaterials) {
      const notice = page.getByRole('button', { name: 'Предупреждения модели', exact: true });
      await notice.click();
      const warnings = page.getByRole('dialog', { name: 'Предупреждения модели', exact: true });
      if (scene.importWarnings?.length) await warnings.getByText('Пропущенные обработки в 3D').waitFor();
      if (estimatedMaterials) await warnings.getByText(/Материалы .* показаны в приблизительных цветах/u).waitFor();
      await page.keyboard.press('Escape');
      await warnings.waitFor({ state: 'hidden' });
      await notice.and(page.locator(':focus')).waitFor();
    }
    await actions.click();
    const tools = page.getByRole('dialog', { name: 'Действия модели', exact: true });
    await tools.getByRole('link', { name: 'Скачать исходник', exact: true }).waitFor();
    await tools.getByRole('checkbox', { name: 'Разрешить комментарии' }).check();
    await page.keyboard.press('Escape');
    await tools.waitFor({ state: 'hidden' });
    await actions.and(page.locator(':focus')).waitFor();
    await page.setViewportSize({ width: 844, height: 390 });
    const sidebar = page.getByRole('complementary', { name: 'Инструменты модели', exact: true });
    await sidebar.getByRole('tab', { name: 'Проект', exact: true }).waitFor();
    await selectViewerTab(sidebar, 'Проект');
    const comments = sidebar.getByRole('checkbox', { name: 'Разрешить комментарии' });
    await comments.waitFor();
    assert.equal(await comments.isChecked(), true, 'Поворот экрана сохраняет настройки публикации');
    await page.setViewportSize({ width: 390, height: 844 });
    await actions.waitFor();
    await page.locator('.details-button').click();
    const details = page.getByRole('dialog', { name: 'Детали редакции', exact: true });
    if (b3dReferenceCurves) await details.getByRole('button', { name: /Опорный контур/u }).click();
    else await details.locator('[data-part-select]:enabled').first().click();
    await details.waitFor({ state: 'hidden' });
    await page.locator('.selected-part').waitFor();
    if (b3dReferenceCurves) await model.and(page.locator('[data-selected-part="b3d-906"]')).waitFor();
    assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
    return {
      scenario: `owner-${sourceFormat}-import`, base, fixture: fixtureId, project, revision, partCount, dimensions: actual,
      sourceSha256: source.sha256, sourceBytes: source.bytes, downloadedSha256: downloaded.sha256, downloadedBytes: downloaded.bytes,
      milling: millingEvidence, observed, glbSha256, groupChain: expectedGroupChain, nativeMesh, catalogue, edgeTreatment, b3dBodies, b3dLines, warningContrast, skpImage,
      ...(sectionPlane && { sectionPlane }),
      status: 'passed',
    };
  } finally {
    await browser.close();
  }
}

function readExpectedSectionPlane(values) {
  const normalValue = values['skp-section-normal'];
  const constantValue = values['skp-section-constant-mm'];
  const colorValue = values['skp-section-line-color'];
  const widthValue = values['skp-section-line-width-px'];
  const supplied = [normalValue, constantValue, colorValue, widthValue];
  if (supplied.every(value => value === undefined)) return undefined;
  assert.ok(/\.skp$/iu.test(values.file) && supplied.every(value => value?.trim()),
    'Для проверки сечения укажите SKP, нормаль, константу, цвет и ширину линии.');
  const components = normalValue.split(',').map(value => value.trim());
  const normal = components.map(Number);
  const constantMm = Number(constantValue);
  const lineWidthPx = Number(widthValue);
  assert.ok(components.length === 3 && components.every(Boolean) && Math.abs(Math.hypot(...normal) - 1) <= 1e-6,
    'Нормаль сечения SKP должна быть единичным вектором из трёх координат.');
  assert.ok(Number.isFinite(constantMm), 'Константа плоскости сечения SKP должна быть числом.');
  assert.ok(/^#[0-9a-f]{6}$/iu.test(colorValue), 'Для линии сечения SKP укажите цвет вида #000000.');
  assert.ok(Number.isInteger(lineWidthPx) && lineWidthPx >= 0 && lineWidthPx <= 0xffffffff,
    'Для линии сечения SKP укажите целую ширину в пикселях.');
  return { normal, constantMm, lineColor: colorValue.toLowerCase(), lineWidthPx };
}

async function main() {
  const { values } = parseArgs({ options: {
    'base-url': { type: 'string' },
    file: { type: 'string' },
    parts: { type: 'string' },
    width: { type: 'string' },
    height: { type: 'string' },
    depth: { type: 'string' },
    'native-details': { type: 'boolean' },
    'b3d-group-chain': { type: 'string' },
    'b3d-preview-mesh': { type: 'boolean' },
    'b3d-catalog-mesh': { type: 'boolean' },
    'b3d-edge-treatment': { type: 'boolean' },
    'b3d-extrusion': { type: 'boolean' },
    'b3d-bend-reference': { type: 'boolean' },
    'b3d-reference-curves': { type: 'boolean' },
    'screenshots-dir': { type: 'string' },
    'embedded-png': { type: 'boolean' },
    'skp-image-texture-sha': { type: 'string' },
    'skp-section-normal': { type: 'string' },
    'skp-section-constant-mm': { type: 'string' },
    'skp-section-line-color': { type: 'string' },
    'skp-section-line-width-px': { type: 'string' },
    'profiled-cuts': { type: 'string' },
    'profiled-depth': { type: 'string' },
    sha256: { type: 'string' },
  } });
  const { file } = values;
  const skpImageTextureSha = values['skp-image-texture-sha'];
  const partCount = Number(values.parts);
  const dimensions = [Number(values.width), Number(values.height), ...(values.depth ? [Number(values.depth)] : [])];
  if (!values['base-url'] || !file || !Number.isSafeInteger(partCount) || partCount < 1 ||
      dimensions.some(value => !Number.isFinite(value) || (skpImageTextureSha ? value < 0 : value <= 0)))
    throw new Error('Укажите --base-url, --file, --parts, --width и --height.');
  assert.ok(skpImageTextureSha === undefined || /\.skp$/iu.test(file) && /^[a-f0-9]{64}$/u.test(skpImageTextureSha),
    'Для вставленного изображения укажите SKP и SHA-256 исходного PNG.');
  const expectedSectionPlane = readExpectedSectionPlane(values);
  const profiledCount = values['profiled-cuts'] === undefined ? undefined : Number(values['profiled-cuts']);
  const profiledDepth = values['profiled-depth'] === undefined ? undefined : Number(values['profiled-depth']);
  assert.ok(profiledCount === undefined || Number.isSafeInteger(profiledCount) && profiledCount > 0, 'Укажите число профильных выборок.');
  assert.ok(profiledDepth === undefined || profiledCount !== undefined && Number.isFinite(profiledDepth) && profiledDepth > 0,
    'Для проверки глубины укажите число профильных выборок.');
  const expectedGroupChain = values['b3d-group-chain']?.split(',');
  assert.ok(expectedGroupChain === undefined || expectedGroupChain.length <= 16 && expectedGroupChain.every(id => /^b3d-[0-9]+$/u.test(id)),
    'Для проверки дерева укажите идентификаторы групп B3D через запятую.');
  assert.ok(!(values['b3d-preview-mesh'] && values['b3d-catalog-mesh']), 'Укажите один контрольный сценарий для сеток.');
  const result = await runCadImport({ baseUrl: values['base-url'], file, partCount, dimensions, sha256: values.sha256,
    nativeDetails: values['native-details'], embeddedPng: values['embedded-png'], profiledCount, profiledDepth, expectedGroupChain,
    b3dPreviewMesh: values['b3d-preview-mesh'], b3dCatalogMesh: values['b3d-catalog-mesh'],
    b3dEdgeTreatment: values['b3d-edge-treatment'], b3dExtrusion: values['b3d-extrusion'],
    b3dBendReference: values['b3d-bend-reference'], b3dReferenceCurves: values['b3d-reference-curves'], skpImageTextureSha,
    expectedSectionPlane, screenshots: values['screenshots-dir'] });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
