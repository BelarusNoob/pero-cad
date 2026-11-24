import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { designPrompt, editPrompt, sketchName, wardrobeSketch } from '../fixtures.mjs';
import { inspectB3d, inspectGlb, inspectStudioPng, verifyScene } from '../artifacts.mjs';

const visible = locator => locator.waitFor({ state: 'visible' });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const stages = ['queue', 'context', 'reference', 'detail', 'planning', 'validation', 'review', 'compile', 'export', 'save'];
const production = 'https://cad.peromebel.by';
const probeByPage = new WeakMap();

export function releaseProbeHeaders(url, probe) {
  return probe && new URL(url).origin === production ? { 'X-Pero-Release-Probe': probe } : {};
}

async function installProbe(context, page, base, probe) {
  if (!probe) return;
  assert.equal(base.origin, production);
  const cdp = await context.newCDPSession(page);
  probeByPage.set(page, probe);
  cdp.on('Fetch.requestPaused', ({ requestId, request }) => {
    const inject = releaseProbeHeaders(request.url, probe);
    const headers = Object.entries(request.headers).filter(([name]) => name.toLowerCase() !== 'x-pero-release-probe')
      .concat(Object.entries(inject)).map(([name, value]) => ({ name, value }));
    // CDP header overrides apply to this request only and do not propagate to redirect hops.
    void cdp.send('Fetch.continueRequest', { requestId, ...(Object.keys(inject).length ? { headers } : {}) }).catch(() => {});
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: production + '/*', requestStage: 'Request' }] });
}

function safePath(base, value) {
  const url = new URL(value, base);
  assert.ok(url.origin === base.origin && url.pathname.startsWith('/api/web/') && !url.username && !url.password,
    'An artifact URL leaves the configured site.');
  return url;
}

async function get(page, base, path) {
  const url = safePath(base, path).href;
  const response = await page.request.get(url, { maxRedirects: 0, headers: releaseProbeHeaders(url, probeByPage.get(page)) });
  assert.ok(response.ok(), 'The API returned HTTP ' + response.status() + '.');
  return response;
}

const responseFor = (page, base, path, method) => page.waitForResponse(response => {
  const url = new URL(response.url());
  return url.origin === base.origin && url.pathname === path && response.request().method() === method;
}, { timeout: 30_000 });

export async function login(page, base, invite) {
  await page.goto(base.href, { waitUntil: 'domcontentloaded' });
  assert.equal(new URL(page.url()).origin, base.origin, 'The site redirected the browser before login.');
  const open = page.getByRole('button', { name: 'Войти', exact: true }).first();
  let form = page.getByRole('region', { name: 'Вход в PERO' });
  await visible(form.getByLabel('Код приглашения').or(open).first());
  if (!await form.getByLabel('Код приглашения').isVisible()) {
    await open.click();
    form = page.getByRole('dialog', { name: 'Вход в PERO' });
  }
  assert.equal(new URL(page.url()).origin, base.origin, 'The login origin changed.');
  const invitation = form.getByLabel('Код приглашения');
  await invitation.fill(invite);
  const [response] = await Promise.all([responseFor(page, base, '/api/web/session', 'POST'),
    form.getByRole('button', { name: 'Войти', exact: true }).click()]);
  assert.ok(response.ok(), 'Invitation login failed with HTTP ' + response.status() + '.');
  await invitation.waitFor({ state: 'hidden' });
}

async function createProject(page, base) {
  const name = 'Проверка эскиза · ' + randomUUID().slice(0, 8);
  await page.getByRole('button', { name: 'Новый проект', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Новый проект' });
  await dialog.getByLabel('Название проекта').fill(name);
  const [response] = await Promise.all([responseFor(page, base, '/api/web/projects', 'POST'),
    dialog.getByRole('button', { name: 'Создать проект', exact: true }).click()]);
  assert.equal(response.status(), 201);
  const { project } = await response.json();
  assert.ok(idPattern.test(project.id) && project.name === name && !project.messages.length && !project.revisions.length,
    'The test requires a fresh project.');
  await visible(page.getByRole('heading', { name, exact: true }).first());
  return project.id;
}

async function selectModel(page, model) {
  const field = page.getByRole('combobox', { name: /^Модель помощника/iu });
  await field.click();
  const option = page.getByRole('option', { name: model.name, exact: true });
  await visible(option);
  assert.notEqual(await option.getAttribute('aria-disabled'), 'true', 'The selected vision model is unavailable.');
  await option.click();
  assert.equal(await field.getAttribute('title'), model.name);
}

const safeCalls = calls => (calls ?? []).map(({ id, stage, providerId, modelId, status, validation, startedAt, finishedAt, errorCode }) =>
  ({ id, stage, providerId, modelId, status, validation, startedAt, finishedAt, errorCode }));

export function verifyReceipt(receipt, turnId, model) {
  assert.equal(receipt.turnId, turnId);
  assert.equal(receipt.status, 'ready', 'The receipt has no completed revision.');
  assert.ok(Array.isArray(receipt.calls) && receipt.calls.length, 'No provider invocation was recorded.');
  const modelId = model.id.slice(model.provider.length + 1);
  assert.ok(receipt.calls.every(call => call.providerId === model.provider && call.modelId === modelId),
    'The provider receipt identifies a different model.');
  const validated = receipt.calls.filter(call => call.stage === 'planning' && call.status === 'completed' &&
    call.validation === 'command-validated');
  assert.ok(validated.length > 0, 'No planning call completed with a validated CAD command.');
  for (const call of validated) assert.ok(Number.isFinite(Date.parse(call.startedAt)) &&
    Date.parse(call.finishedAt) >= Date.parse(call.startedAt), 'Invalid provider timing.');
  return safeCalls(receipt.calls);
}

async function waitForTurn(page, apiProject, turnId, idleMs) {
  return page.evaluate(({ apiProject, turnId, idleMs, stages }) => new Promise((resolve, reject) => {
    const stream = new EventSource(apiProject + '/turns/' + turnId + '/activity');
    let lastSequence = -1, activityEvents = 0, done = false, retries = 0;
    let timeout, check, settled = false, reading = false;
    const observedStages = new Set();
    const controller = new AbortController();
    const start = performance.now();
    const finish = (outcome, failure) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearInterval(check);
      stream.close();
      controller.abort();
      if (failure) reject(new Error(failure));
      else resolve({ status: outcome, activityEvents, stages: [...observedStages], streamedCompletion: done,
        reconnects: retries, elapsedMs: Math.round(performance.now() - start) });
    };
    const arm = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => finish(null, 'No new turn activity was received within the configured idle period.'), idleMs);
    };
    async function snapshot() {
      if (settled || reading) return;
      reading = true;
      try {
        const response = await fetch(apiProject, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
        if (response.status === 401 || response.status === 403) return finish(null, 'The browser session expired.');
        if (!response.ok) return;
        const { project } = await response.json();
        const requested = project.messages?.some(message => message.id === turnId && message.role === 'user');
        const lastUser = project.messages?.filter(message => message.role === 'user').at(-1)?.id;
        if (requested && lastUser === turnId && ['ready', 'clarify', 'error'].includes(project.status)) finish(project.status);
      } catch {
        // EventSource reconnects as the site's regular client does. The idle limit still applies.
      } finally {
        reading = false;
      }
    }
    arm();
    check = setInterval(snapshot, 2800);
    stream.addEventListener('activity', event => {
      try {
        const data = JSON.parse(event.data);
        if (data.turnId !== turnId || !Number.isSafeInteger(data.sequence) || data.sequence <= lastSequence) return;
        lastSequence = data.sequence; activityEvents++;
        for (const entry of data.steps ?? []) if (stages.includes(entry.stage)) observedStages.add(entry.stage);
        arm();
      } catch {}
    });
    stream.addEventListener('done', event => {
      try {
        if (JSON.parse(event.data).turnId !== turnId) return;
        done = true;
        void snapshot();
      } catch {}
    });
    stream.addEventListener('error', () => { retries++; void snapshot(); });
    void snapshot();
  }), { apiProject, turnId, idleMs, stages });
}

async function submit(page, config, projectId, model, text, image, progress) {
  assert.equal(new URL(page.url()).origin, config.base.origin, 'The chat origin changed.');
  const apiProject = '/api/web/projects/' + projectId, path = apiProject + '/messages';
  const postRequests = [];
  const observe = request => {
    const url = new URL(request.url(), config.base);
    if (request.method() === 'POST' && url.origin === config.base.origin && url.pathname === path) postRequests.push(request);
  };
  page.on('request', observe);
  try {
    if (image) {
      const choose = page.getByRole('button', { name: 'Прикрепить фото', exact: true });
      const [dialog] = await Promise.all([page.waitForEvent('filechooser'), choose.click()]);
      await dialog.setFiles({ name: sketchName, mimeType: 'image/png', buffer: image });
    }
    await page.getByRole('textbox', { name: 'Сообщение' }).fill(text);
    const [response] = await Promise.all([responseFor(page, config.base, path, 'POST'),
      page.getByRole('button', { name: 'Отправить сообщение', exact: true }).click()]);
    assert.ok(response.ok(), 'The browser send returned HTTP ' + response.status() + '.');
    const accepted = await response.json();
    const turnId = accepted.turn?.id;
    assert.ok(idPattern.test(turnId), 'No accepted turn ID.');
    progress.turnId = turnId;
    await config.record();
    const inProgress = page.getByRole('region', { name: 'Ход работы' }).waitFor({ state: 'visible', timeout: 8000 })
      .then(() => true, () => false);
    const activity = await waitForTurn(page, apiProject, turnId, config.idleMs);
    progress.activity = activity;
    assert.equal(postRequests.length, 1, 'One user action must send exactly one message.');
    const receipt = await (await get(page, config.base, apiProject + '/turns/' + turnId + '/receipt')).json();
    progress.providerCalls = safeCalls(receipt.calls);
    assert.equal(activity.status, 'ready', 'The model did not publish a revision.');
    const { project } = await (await get(page, config.base, apiProject)).json();
    const responseMessage = project.messages.find(message => message.id === turnId + '-reply');
    const requestMessage = project.messages.find(message => message.id === turnId);
    assert.equal(requestMessage?.text, text);
    assert.deepEqual((requestMessage?.images ?? []).map(file => file.name), image ? [sketchName] : []);
    if (image) {
      const saved = await (await get(page, config.base, requestMessage.images[0].url)).body();
      assert.ok(saved.equals(image), 'The browser upload differs from the original image.');
    }
    assert.equal(responseMessage?.modelId, model.id, 'The published reply has a different model.');
    assert.ok(idPattern.test(responseMessage?.revisionId) && responseMessage.revisionId === project.activeRevisionId,
      'The accepted turn is missing its own published revision.');
    progress.providerCalls = verifyReceipt(receipt, turnId, model);
    assert.ok(activity.activityEvents > 0 && activity.stages.includes('planning'), 'No live planning activity was received.');
    assert.ok(await inProgress, 'No live activity panel appeared in the browser.');
    await page.getByRole('region', { name: 'Ход работы' }).waitFor({ state: 'hidden' });
    const revision = project.revisions.find(item => item.id === responseMessage.revisionId);
    assert.ok(revision, 'Revision data is absent.');
    progress.revision = { id: revision.id, number: revision.number };
    return revision;
  } finally {
    page.off('request', observe);
  }
}

const revisionPicker = page => page.getByRole('combobox', { name: 'Выбрать редакцию' }).first();
const tab = (page, name) => page.getByRole('tab', { name, exact: true }).click();

async function waitRevision(page, revision) {
  const select = revisionPicker(page);
  await visible(select);
  await page.waitForFunction(({ id }) => [...document.querySelectorAll('select[aria-label="Выбрать редакцию"]')]
    .some(select => select.getClientRects().length && select.value === id), { id: revision.id });
}

async function download(page, control, suffix) {
  const [file] = await Promise.all([page.waitForEvent('download', { timeout: 45_000 }), control.click()]);
  assert.ok(file.suggestedFilename().toLowerCase().endsWith(suffix), 'Wrong downloaded file extension.');
  const path = await file.path();
  assert.ok(path, 'The download did not write a file.');
  return readFile(path);
}

async function captureRevision(page, config, revision, expected, directory, name) {
  await waitRevision(page, revision);
  const scene = revision.scene ?? await (await get(page, config.base, revision.sceneUrl)).json();
  const estimate = revision.estimate ?? await (await get(page, config.base, revision.estimateUrl)).json();
  const data = verifyScene(scene, estimate, expected);
  const response = await get(page, config.base, revision.glb.url);
  const glb = await response.body();
  data.glb = inspectGlb(glb, scene);
  await tab(page, 'В Базис');
  const native = await download(page, page.getByRole('link', { name: 'Скачать B3D', exact: true }), '.b3d');
  data.b3d = inspectB3d(native, scene);
  await writeFile(join(directory, name + '.glb'), glb);
  await writeFile(join(directory, name + '.b3d'), native);
  return { native, scene, data };
}

async function verifyViewer(page, base, revision, scene, directory) {
  const url = safePath(base, revision.glb.url);
  const [asset] = await Promise.all([responseFor(page, base, url.pathname, 'GET'), tab(page, '3D')]);
  assert.ok(asset.ok(), 'The browser did not load the published GLB.');
  const canvas = page.locator('.viewport-host canvas');
  await visible(canvas);
  await page.getByRole('button', { name: 'Спереди', exact: true }).click();
  assert.ok(await canvas.boundingBox());
  const { x, y, width, height } = await canvas.boundingBox();
  const doors = new Set(scene.motions.filter(motion => motion.kind === 'door')
    .flatMap(motion => motion.tracks.flatMap(track => track.partIds)));
  const partNames = new Set(scene.panels.filter(part => doors.has(part.id)).map(part => part.name));
  const menu = page.getByRole('menu', { name: /^Действия с деталью/u });
  let picked;
  for (const [u, v] of [[.46,.52],[.57,.52],[.43,.4],[.65,.48],[.36,.58],[.51,.68]]) {
    await page.keyboard.press('Escape');
    await page.mouse.click(x + u * width, y + v * height);
    await delay(120);
    if (!await menu.isVisible()) continue;
    const name = (await menu.getAttribute('aria-label'))?.slice('Действия с деталью '.length);
    if (partNames.has(name) && await menu.getByRole('menuitem', { name: 'Открыть', exact: true }).isVisible()) {
      picked = name;
      break;
    }
  }
  assert.ok(picked, 'A real pointer click did not open a door context menu.');
  await menu.getByRole('menuitem', { name: 'Открыть', exact: true }).click();
  const expected = scene.motions.length;
  const status = '.model-commands [role="status"]';
  const verifyCount = opened => page.waitForFunction(({ status, opened, expected }) =>
    document.querySelector(status)?.textContent === 'Открыто ' + opened + ' из ' + expected, { status, opened, expected });
  await verifyCount(1);
  await delay(430);
  await page.getByRole('button', { name: 'Открыть всё', exact: true }).click();
  await verifyCount(expected);
  await delay(430);
  await page.getByRole('button', { name: 'Закрыть всё', exact: true }).click();
  await verifyCount(0);
  await page.getByRole('button', { name: 'Изометрия', exact: true }).click();
  await delay(500);
  await page.locator('.model-body').screenshot({ path: join(directory, 'viewer.png') });
  return { pointerSelectedPart: picked, individualOpened: 1, totalMechanisms: expected, allOpenedAndClosed: true };
}

async function verifyEstimate(page) {
  await page.getByRole('tab', { name: /^Смета/u }).click();
  for (const name of ['Плита', 'Кромка и погонаж', 'Фурнитура', 'Крепёж и петли'])
    await visible(page.getByRole('heading', { name, exact: true }));
  assert.match(await page.locator('.estimate-amount').innerText(), /BYN/u);
}

async function verifyRender(page, directory) {
  await tab(page, 'Рендер');
  await page.getByRole('button', { name: 'Создать PNG', exact: true }).click();
  const image = page.getByRole('img', { name: /^Рендер редакции /u });
  await image.waitFor({ state: 'visible', timeout: 50_000 });
  await image.evaluate(node => node.decode());
  await page.getByRole('button', { name: 'Увеличить рендер', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await visible(dialog);
  const png = await download(page, dialog.getByRole('link', { name: 'Скачать PNG', exact: true }), '.png');
  await writeFile(join(directory, 'render.png'), png);
  const result = inspectStudioPng(png);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  return result;
}

async function exerciseCase(page, config, entry, model, directory) {
  await mkdir(directory, { recursive: true });
  const project = await createProject(page, config.base);
  entry.projectId = project;
  await config.record();
  await selectModel(page, model);
  const original = entry.create = {};
  const first = await submit(page, config, project, model, designPrompt, wardrobeSketch(entry.expectedLeaves), original);
  assert.equal(first.number, 1);
  const before = await captureRevision(page, config, first, { width: 600, shelves: 1, doors: entry.expectedLeaves }, directory, 'initial');
  original.artifacts = before.data;
  if (!entry.editRequested) return;
  const update = entry.edit = {};
  const updated = await submit(page, config, project, model, editPrompt, undefined, update);
  assert.equal(updated.number, 2);
  assert.notEqual(updated.id, first.id);
  const after = await captureRevision(page, config, updated, { width: 800, shelves: 2, doors: entry.expectedLeaves }, directory, 'changed');
  update.artifacts = after.data;
  assert.deepEqual(after.data.materials, before.data.materials, 'The edit changed the cabinet materials.');
  const nextMaterials = new Map(after.scene.panels.map(panel => [panel.id, panel.materialId]));
  assert.ok(before.scene.panels.every(panel => nextMaterials.get(panel.id) === panel.materialId),
    'The edit rebuilt existing parts or reassigned their materials.');
  assert.ok(after.data.estimate.boardAreaM2 > before.data.estimate.boardAreaM2, 'The increased cabinet has no updated board quantity.');
  const oldFile = await get(page, config.base, first.bazis.url);
  assert.ok((await oldFile.body()).equals(before.native), 'The initial native revision changed after the edit.');
  await revisionPicker(page).selectOption(first.id);
  await waitRevision(page, first);
  await visible(page.getByText('Архивная редакция', { exact: true }));
  const archived = await download(page, page.getByRole('link', { name: 'Скачать B3D', exact: true }), '.b3d');
  assert.ok(archived.equals(before.native), 'Archive download is not byte-for-byte identical.');
  await page.getByRole('button', { name: 'К текущей редакции', exact: true }).click();
  await waitRevision(page, updated);
  entry.firstRevisionPreserved = true;
  entry.viewer = await verifyViewer(page, config.base, updated, after.scene, directory);
  await verifyEstimate(page);
  entry.estimateVisible = true;
  entry.png = await verifyRender(page, directory);
}

export function upstreamUnavailable(entry) {
  if (entry.create?.activity?.status !== 'error') return undefined;
  const lastCall = entry.create.providerCalls?.at(-1);
  return lastCall?.status === 'failed' && ['PROVIDER_RATE_LIMIT', 'MODEL_UNAVAILABLE'].includes(lastCall.errorCode)
    ? lastCall.errorCode : undefined;
}

async function runCase(page, config, report, model, leaves, edit, allowUnavailable = false) {
  const key = 'case-' + String(report.cases.length + 1).padStart(2, '0');
  const entry = { key, expectedLeaves: leaves, modelId: model.id, editRequested: edit, status: 'running' };
  report.cases.push(entry);
  try {
    await exerciseCase(page, config, entry, model, join(config.output, key));
  } catch (error) {
    const reason = allowUnavailable && upstreamUnavailable(entry);
    if (!reason) throw error;
    entry.status = 'unavailable';
    entry.providerErrorCode = reason;
    await config.record();
    console.log(key + ' unavailable (' + model.id + ', ' + reason + ').');
    return false;
  }
  entry.status = 'passed';
  await config.record();
  console.log(key + ' passed (' + model.id + ').');
  return true;
}

export async function runBrowserAcceptance(config, invite, report) {
  const browser = await chromium.launch({ headless: true, executablePath: config.chrome || undefined,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(16_000);
      let pageErrors = 0;
      page.on('pageerror', () => pageErrors++);
      await installProbe(context, page, config.base, config.probe);
      await login(page, config.base, invite);
      const catalogue = await (await get(page, config.base, '/api/web/models')).json();
      const available = catalogue.models.filter(model => model.available && model.vision && model.chat !== false);
      const chosenId = config.model ?? (config.mode === 'ci' ? 'opencode/qa-vision' : catalogue.defaultId);
      const chosen = available.find(model => model.id === chosenId);
      assert.ok(chosen, 'The requested primary vision model is not available.');
      if (config.mode !== 'ci') assert.equal(chosen.provider, 'opencode-go', 'Primary live acceptance uses OpenCode Go.');
      const isVl = model => /(?:^|[^a-z0-9])(?:vl|vision)(?:$|[^a-z0-9])/iu.test(model.id + ' ' + model.name);
      const free = config.mode === 'public' ? available.filter(model => model.free && model.provider === 'opencode' &&
        (!config.freeModel || model.id === config.freeModel)).sort((a, b) => Number(isVl(b)) - Number(isVl(a))) : [];
      if (config.mode === 'public') assert.ok(free.length, 'No available free vision model for initial acceptance.');
      const fixtures = config.mode === 'mini' ? [config.miniLeaves] : [2, 3];
      for (const leaves of fixtures) await runCase(page, config, report, chosen, leaves, true);
      let verifiedFree = false;
      for (const model of free) {
        verifiedFree = await runCase(page, config, report, model, 2, false, !config.freeModel);
        if (verifiedFree) break;
      }
      if (config.mode === 'public') assert.ok(verifiedFree, 'No available free model completed a valid vision case.');
      assert.equal(pageErrors, 0, 'A browser page error interrupted the acceptance run.');
      report.pageErrors = pageErrors;
    } finally {
      const session = safePath(config.base, '/api/web/session').href;
      await context.request.delete(session, { maxRedirects: 0, timeout: 5000, headers: releaseProbeHeaders(session, config.probe) }).catch(() => {});
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
