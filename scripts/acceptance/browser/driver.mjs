import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { designPrompt, editPrompt, wardrobeReferences } from '../fixtures.mjs';
import { hashBytes, inspectB3d, inspectGlb, verifyScene } from '../artifacts.mjs';
import { acceptanceSchema, buildTimePercentiles, checkSuiteTime, localEditLimitMs, measureTurnTime } from './timing.mjs';

const visible = locator => locator.waitFor({ state: 'visible' });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const stages = ['queue', 'context', 'reference', 'detail', 'planning', 'validation', 'review', 'compile', 'export', 'save'];
const production = 'https://cad.peromebel.by';
const probeByPage = new WeakMap();

export function archiveUrl(base) {
  const url = new URL('/', base);
  url.searchParams.set('archive', '1');
  return url;
}

export function releaseProbeHeaders(url, probe) {
  return probe && new URL(url).origin === production ? { 'X-Pero-Release-Probe': probe } : {};
}

export async function installProbe(context, page, base, probe) {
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

export async function get(page, base, path) {
  const url = safePath(base, path).href;
  const headers = releaseProbeHeaders(url, probeByPage.get(page));
  let response;
  try {
    response = await page.request.get(url, { maxRedirects: 0, headers });
  } catch (error) {
    if (!(error instanceof Error) || !/certificate has expired|ECONNRESET|socket hang up/iu.test(error.message)) throw error;
    // Reopen the same read with Chromium's authenticated connection and its normal TLS verification.
    const marker = randomUUID();
    const observed = page.waitForResponse(reply => reply.url() === url && !reply.request().redirectedFrom() &&
      reply.request().method() === 'GET' && reply.request().headers()['x-pero-qa-read'] === marker, { timeout: 25_000 });
    [response] = await Promise.all([observed, page.evaluate(async ({ url, headers }) => {
      const reply = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers,
        signal: AbortSignal.timeout(20_000) });
      await reply.arrayBuffer();
    }, { url, headers: { ...headers, 'X-Pero-QA-Read': marker } })]);
  }
  assert.ok(response.ok(), 'The API returned HTTP ' + response.status() + '.');
  return response;
}

const responseFor = (page, base, path, method) => page.waitForResponse(response => {
  const url = new URL(response.url());
  return url.origin === base.origin && url.pathname === path && response.request().method() === method;
}, { timeout: 30_000 });

const loginError = (code, retryable = false) => Object.assign(new Error(`Browser login failed [${code}].`), { code, retryable });
const employee = session => session?.authenticated === true && session.demoSession === false;

async function invitationForm(page, base, timeout, diagnostics) {
  const deadline = Date.now() + timeout;
  const remaining = () => Math.max(1, deadline - Date.now());
  diagnostics.phase = 'navigation';
  let document;
  try { document = await page.goto(base.href, { waitUntil: 'domcontentloaded', timeout: remaining() }); }
  catch { throw loginError('LOGIN_FRONTEND_NAVIGATION', true); }
  if (new URL(page.url()).origin !== base.origin) throw loginError('LOGIN_ORIGIN_CHANGED');
  const status = document?.status();
  if (status !== undefined && status !== 200) {
    diagnostics.documentStatus = status;
    throw loginError('LOGIN_FRONTEND_HTTP', [408, 502, 503, 504].includes(status));
  }
  delete diagnostics.documentStatus;

  const fieldIn = form => form.getByLabel('Код приглашения', { exact: true }).filter({ visible: true });
  const fallbackIn = form => form.getByRole('button', { name: 'Вход по приглашению', exact: true }).filter({ visible: true });
  const entryIn = form => fieldIn(form).or(fallbackIn(form)).first();
  const openForm = async form => {
    const field = fieldIn(form);
    await entryIn(form).waitFor({ state: 'visible', timeout: remaining() });
    if (!await field.isVisible()) await fallbackIn(form).click({ timeout: remaining() });
    await field.waitFor({ state: 'visible', timeout: remaining() });
    return form;
  };
  diagnostics.phase = 'entry';
  const inline = page.getByRole('region', { name: 'Вход в PERO', exact: true });
  const inlineEntry = entryIn(inline);
  const launcher = page.getByRole('button', { name: 'Войти', exact: true })
    .and(page.locator('button[type="button"]')).filter({ visible: true }).first();
  try {
    await inlineEntry.or(launcher).first().waitFor({ state: 'visible', timeout: remaining() });
    if (await inlineEntry.isVisible()) return await openForm(inline);
  } catch { throw loginError('LOGIN_ENTRY_UNAVAILABLE', true); }

  diagnostics.phase = 'dialog';
  const dialog = page.getByRole('dialog', { name: 'Вход в PERO', exact: true });
  try {
    await launcher.click({ timeout: remaining() });
    return await openForm(dialog);
  } catch { throw loginError('LOGIN_DIALOG_UNAVAILABLE', true); }
}

export async function login(page, base, invite, diagnostics = {}) {
  let form;
  try {
    diagnostics.attempts = 1;
    try { form = await invitationForm(page, base, 18_000, diagnostics); }
    catch (error) {
      if (!error.retryable) throw error;
      diagnostics.retried = error.code;
      diagnostics.attempts = 2;
      form = await invitationForm(page, base, 25_000, diagnostics);
    }

    diagnostics.phase = 'input';
    if (new URL(page.url()).origin !== base.origin) throw loginError('LOGIN_ORIGIN_CHANGED');
    const invitation = form.getByLabel('Код приглашения', { exact: true });
    try { await invitation.fill(invite, { timeout: 8_000 }); }
    catch { throw loginError('LOGIN_INPUT_UNAVAILABLE'); }

    diagnostics.phase = 'submit';
    if (new URL(page.url()).origin !== base.origin) throw loginError('LOGIN_ORIGIN_CHANGED');
    diagnostics.submitted = true;
    let response;
    try {
      [response] = await Promise.all([responseFor(page, base, '/api/web/session', 'POST'),
        form.getByRole('button', { name: 'Войти', exact: true }).click({ timeout: 10_000 })]);
    } catch { throw loginError('LOGIN_SUBMIT_UNCONFIRMED'); }
    diagnostics.submitStatus = response.status();
    if (!response.ok()) throw loginError('LOGIN_SUBMIT_HTTP');

    diagnostics.phase = 'session';
    const address = safePath(base, '/api/web/session').href;
    try {
      if (!employee(await response.json())) throw loginError('LOGIN_EMPLOYEE_SESSION_REQUIRED');
      // Prove that the authenticated employee is visible to the same browser
      // which submitted the invitation. Only the read-only check is retried.
      let proof = await page.evaluate(async url => {
        try {
          const result = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12_000) });
          const data = result.ok ? await result.json() : undefined;
          return { status: result.status, authenticated: data?.authenticated, demoSession: data?.demoSession };
        } catch { return { status: 0 }; }
      }, address).catch(() => ({ status: 0 }));
      if (!proof.status || proof.status >= 500) {
        diagnostics.sessionReadRetried = true;
        const checked = await page.request.get(address, { maxRedirects: 0, timeout: 20_000, headers: releaseProbeHeaders(address, probeByPage.get(page)) });
        proof = { status: checked.status(), ...(checked.ok() ? await checked.json() : {}) };
      }
      diagnostics.sessionStatus = proof.status;
      if (proof.status !== 200 || !employee(proof)) throw loginError('LOGIN_EMPLOYEE_SESSION_REQUIRED');
    } catch (error) { throw error.code === 'LOGIN_EMPLOYEE_SESSION_REQUIRED' ? error : loginError('LOGIN_SESSION_UNVERIFIED'); }

    diagnostics.phase = 'workspace';
    try {
      await invitation.waitFor({ state: 'hidden', timeout: 18_000 });
      await page.getByRole('button', { name: 'Выйти', exact: true }).filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 8_000 });
    } catch { throw loginError('LOGIN_WORKSPACE_UNAVAILABLE'); }
    diagnostics.phase = 'ready';
  } catch (error) {
    // Never include Playwright call logs here: those can contain the filled invitation.
    diagnostics.code = typeof error?.code === 'string' && /^LOGIN_[A-Z_]+$/u.test(error.code) ? error.code : 'LOGIN_UNEXPECTED';
    throw loginError(diagnostics.code);
  }
}

const projectOpenError = code => Object.assign(new Error(`Browser project creation failed [${code}].`), { code });

export async function createProject(page, base, entry, record, name = 'Проверка эскиза · ' + randomUUID().slice(0, 8)) {
  const open = entry.projectOpen = { phase: 'dialog' };
  const dialog = page.getByRole('dialog', { name: 'Новый проект', exact: true });
  const elapsed = since => Math.round(performance.now() - since);
  try {
    try {
      await page.getByRole('button', { name: 'Новый проект', exact: true }).filter({ visible: true }).click();
      await dialog.getByLabel('Название проекта', { exact: true }).fill(name);
    } catch { throw projectOpenError('PROJECT_CREATE_DIALOG'); }

    open.phase = 'submit';
    const submitted = performance.now();
    let response;
    try {
      [response] = await Promise.all([responseFor(page, base, '/api/web/projects', 'POST'),
        dialog.getByRole('button', { name: 'Создать проект', exact: true }).click()]);
    } catch { throw projectOpenError('PROJECT_CREATE_POST_UNCONFIRMED'); }
    open.postStatus = response.status();
    open.postMs = elapsed(submitted);
    if (open.postStatus !== 201) throw projectOpenError('PROJECT_CREATE_POST_HTTP');
    open.phase = 'acknowledgement';
    const project = (await response.json().catch(() => undefined))?.project;
    if (typeof project?.id !== 'string' || !idPattern.test(project.id) || project.name !== name ||
        !Array.isArray(project.messages) || project.messages.length || !Array.isArray(project.revisions) || project.revisions.length)
      throw projectOpenError('PROJECT_CREATE_INVALID_RESPONSE');

    const acknowledged = performance.now();
    entry.projectId = project.id;
    entry.projectName = project.name;
    const sameProject = url => url.origin === base.origin && url.searchParams.get('project') === project.id;
    const chat = page.getByRole('complementary', { name: 'Переписка', exact: true });
    const heading = chat.getByRole('heading', { name, exact: true });
    const waitForWorkspace = timeout => Promise.all([
      page.waitForURL(sameProject, { waitUntil: 'domcontentloaded', timeout }),
      heading.waitFor({ state: 'visible', timeout }),
    ]);
    open.phase = 'workspace';
    await record();
    try {
      await waitForWorkspace(2_000);
      open.openedBy = 'ui';
    } catch {
      if (new URL(page.url()).origin !== base.origin) throw projectOpenError('PROJECT_CREATE_ORIGIN_CHANGED');
      open.initialWorkspaceMs = elapsed(acknowledged);
      open.initialRouteMatched = sameProject(new URL(page.url()));
      open.initialDialogVisible = await dialog.isVisible().catch(() => false);
      open.phase = 'recovery';
      const href = new URL(base.href);
      href.searchParams.set('project', project.id);
      href.searchParams.delete('revision');
      await record();
      const recovering = performance.now();
      try {
        const document = await page.goto(href.href, { waitUntil: 'domcontentloaded', timeout: 16_000 });
        open.recoveryStatus = document?.status();
        if (!document?.ok() || !sameProject(new URL(page.url()))) throw projectOpenError('PROJECT_CREATE_RECOVERY_NAVIGATION');
        await waitForWorkspace(16_000);
      } catch (error) {
        throw /^PROJECT_CREATE_/u.test(error?.code ?? '') ? error : projectOpenError('PROJECT_CREATE_RECOVERY_WORKSPACE');
      }
      open.recoveryMs = elapsed(recovering);
      open.openedBy = 'confirmed-link';
    }
    open.phase = 'ready';
    open.workspaceMs = elapsed(acknowledged);
    await record();
    return project.id;
  } catch (error) {
    open.code = /^PROJECT_CREATE_[A-Z_]+$/u.test(error?.code ?? '') ? error.code : 'PROJECT_CREATE_UNEXPECTED';
    throw projectOpenError(open.code);
  }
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

const tokenFields = ['promptTokens', 'completionTokens', 'reasoningTokens', 'cachedTokens'];
const caseworkPerception = 'furniture_perceive_casework';
const count = value => Number.isSafeInteger(value) && value >= 0;
const safeUsage = value => Object.fromEntries(tokenFields.filter(field => count(value?.[field])).map(field => [field, value[field]]));
const operationName = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;

export function safeReceiptDiagnostics({ providerId, status, errorCode, reasoningEffort, attemptedOperation, rejectionKind, schemaPath }) {
  const effort = providerId === 'opencode-go' && ['max', 'high', 'low'].includes(reasoningEffort) ? { reasoningEffort } : {};
  if (status !== 'failed' || errorCode !== 'MODEL_INVALID' || typeof attemptedOperation !== 'string' || !operationName.test(attemptedOperation) ||
      !['invalid-json', 'invalid-field', 'count-mismatch', 'unmatched-source', 'invalid-observation'].includes(rejectionKind)) return effort;
  const path = typeof schemaPath === 'string' && schemaPath.length <= 150 &&
    /^[A-Za-z_][A-Za-z0-9_]{0,39}(?:\.(?:[A-Za-z_][A-Za-z0-9_]{0,39}|[0-9]{1,4})){0,15}$/u.test(schemaPath);
  return { ...effort, attemptedOperation, rejectionKind, ...(path && { schemaPath }) };
}

export const safeCalls = calls => (Array.isArray(calls) ? calls : []).map(call => {
  const { id, stage, providerId, modelId, status, validation, startedAt, finishedAt, errorCode, operation, durationMs, usage } = call;
  const tokens = safeUsage(usage);
  return { id, stage, providerId, modelId, status, validation, startedAt, finishedAt, errorCode,
    ...(typeof operation === 'string' && operationName.test(operation) && { operation }), ...safeReceiptDiagnostics(call),
    ...(count(durationMs) && { durationMs }), ...(Object.keys(tokens).length && { usage: tokens }) };
});

export function aggregateProviderUsage(calls) {
  const measured = { calls: calls.length, callsWithUsage: calls.filter(call => Object.keys(safeUsage(call.usage)).length).length };
  for (const field of tokenFields) {
    if (!calls.every(call => count(call.usage?.[field]))) continue;
    const total = calls.reduce((sum, call) => sum + call.usage[field], 0);
    if (count(total)) measured[field] = total;
  }
  return measured;
}

export function verifyReceipt(receipt, turnId, model, phase = 'legacy') {
  assert.equal(receipt.turnId, turnId);
  assert.equal(receipt.status, 'ready', 'The receipt has no completed revision.');
  assert.ok(Array.isArray(receipt.calls), 'No provider invocation ledger was returned.');
  if (phase === 'edit') {
    assert.equal(receipt.execution, 'local-parameters', 'The edit was not confirmed as an exact local parameter change.');
    assert.deepEqual(receipt.calls, [], 'A local parameter edit must never invoke a model.');
    return [];
  }
  assert.ok(receipt.calls.length, 'No provider invocation was recorded.');
  const modelId = model.id.slice(model.provider.length + 1);
  assert.ok(receipt.calls.every(call => call.providerId === model.provider && call.modelId === modelId),
    'The provider receipt identifies a different model.');
  const fast = phase === 'create';
  const validated = receipt.calls.filter(call => call.status === 'completed' && call.validation === 'command-validated' &&
    (fast ? call.stage === 'reference' && call.operation === caseworkPerception && call.errorCode == null : call.stage === 'planning'));
  let timed = validated;
  if (fast) {
    assert.ok(receipt.calls.length <= 2 && validated.length === 1 && receipt.calls.at(-1) === validated[0],
      'Fast construction requires exactly one final validated furniture perception.');
    timed = receipt.calls;
    if (timed.length === 2) {
      const [failed, completed] = timed;
      assert.ok(failed.status === 'failed' && failed.stage === 'reference' && failed.errorCode === 'MODEL_INVALID' &&
        failed.validation == null && (failed.operation == null || failed.operation === caseworkPerception),
        'Fast construction permits only one preceding MODEL_INVALID reference attempt.');
      assert.ok(typeof failed.id === 'string' && failed.id && typeof completed.id === 'string' && completed.id && failed.id !== completed.id &&
        Date.parse(failed.finishedAt) <= Date.parse(completed.startedAt), 'Invalid provider recovery sequence.');
    }
    for (const call of timed) {
      assert.ok(count(call.durationMs), 'No measured provider duration.');
      if (model.provider === 'opencode-go')
        assert.ok(count(call.usage?.promptTokens) && call.usage.promptTokens > 0 && count(call.usage?.completionTokens) &&
          (call.status === 'failed' || call.usage.completionTokens > 0) &&
          tokenFields.every(field => !(field in call.usage) || count(call.usage[field])),
        'OpenCode Go did not report valid input and output token counts for each attempt.');
    }
  } else assert.ok(validated.length > 0, 'No planning call completed with a validated CAD command.');
  for (const call of timed) assert.ok(Number.isFinite(Date.parse(call.startedAt)) &&
    Date.parse(call.finishedAt) >= Date.parse(call.startedAt), 'Invalid provider timing.');
  return safeCalls(receipt.calls);
}

export async function waitForTurn(page, apiProject, turnId, idleMs) {
  // The Go watchdog sees transport data that may not enter the coalesced public stream for up to 15 seconds.
  const goIdleMs = 300_000, recoveryMs = idleMs >= goIdleMs ? Math.max(0, goIdleMs + 25_000 - idleMs) : 0;
  return page.evaluate(({ apiProject, turnId, idleMs, recoveryMs, stages }) => new Promise((resolve, reject) => {
    const apiTurn = apiProject + '/turns/' + turnId;
    const stream = new EventSource(apiTurn + '/activity');
    let lastSequence = -1, activityEvents = 0, done = false, retries = 0;
    let timeout, check, idleProbe, settled = false, reading = false;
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
      idleProbe?.abort();
      if (failure) reject(new Error(failure));
      else resolve({ status: outcome, activityEvents, stages: [...observedStages], streamedCompletion: done,
        reconnects: retries, elapsedMs: Math.round(performance.now() - start) });
    };
    const inactive = () => finish(null, 'No new turn activity was received within the configured idle period.');
    const arm = () => {
      clearTimeout(timeout);
      idleProbe?.abort();
      const expires = performance.now() + idleMs + recoveryMs;
      timeout = setTimeout(() => void onIdle(expires), idleMs);
    };
    async function onIdle(expires) {
      const remaining = expires - performance.now();
      if (!recoveryMs || !activityEvents || remaining <= 0) return inactive();
      const probe = idleProbe = new AbortController();
      timeout = setTimeout(inactive, Math.min(remaining, 5_000));
      try {
        const response = await fetch(apiTurn + '/receipt', {
          credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: probe.signal,
        });
        if (probe.signal.aborted) return;
        if (response.status === 401 || response.status === 403) return finish(null, 'The browser session expired.');
        if (!response.ok) return inactive();
        const receipt = await response.json();
        if (probe.signal.aborted) return;
        if (receipt.turnId !== turnId) return inactive();
        if (['ready', 'clarify', 'failed'].includes(receipt.status)) return void snapshot();
        const call = Array.isArray(receipt.calls) ? receipt.calls.at(-1) : undefined;
        const sinceTimeout = Date.now() - Date.parse(call?.finishedAt ?? '');
        const timedOut = call?.status === 'failed' && call.errorCode === 'PROVIDER_TIMEOUT' && sinceTimeout >= -2_000 && sinceTimeout <= 25_000;
        if (receipt.status !== 'running' || call?.providerId !== 'opencode-go' || call.modelId !== 'glm-5.3-flash' ||
            call.reasoningEffort !== 'max' || !(call.status === 'running' || timedOut)) return inactive();
        // A running receipt may be stale. Give the worker one fixed interval to publish recovery or a result.
        // Only a new activity snapshot re-arms the original idle timer.
        clearTimeout(timeout);
        timeout = setTimeout(inactive, Math.max(0, expires - performance.now()));
      } catch {
        if (!probe.signal.aborted) inactive();
      } finally {
        if (idleProbe === probe) idleProbe = undefined;
      }
    }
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
        if (requested && lastUser === turnId && ['ready', 'answered', 'clarify', 'error'].includes(project.status)) finish(project.status);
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
  }), { apiProject, turnId, idleMs, recoveryMs, stages });
}

async function submit(page, config, projectId, model, text, files, progress, phase) {
  assert.equal(new URL(page.url()).origin, config.base.origin, 'The chat origin changed.');
  const apiProject = '/api/web/projects/' + projectId, path = apiProject + '/messages';
  const postRequests = [];
  const observe = request => {
    const url = new URL(request.url(), config.base);
    if (request.method() === 'POST' && url.origin === config.base.origin && url.pathname === path) postRequests.push(request);
  };
  page.on('request', observe);
  try {
    if (files.length) {
      const choose = page.getByRole('button', { name: 'Прикрепить фото', exact: true });
      const [dialog] = await Promise.all([page.waitForEvent('filechooser'), choose.click()]);
      await dialog.setFiles(files);
    }
    await page.getByRole('textbox', { name: 'Сообщение' }).fill(text);
    const startedAt = new Date().toISOString(), started = performance.now();
    const [response] = await Promise.all([responseFor(page, config.base, path, 'POST'),
      page.getByRole('button', { name: 'Отправить сообщение', exact: true }).click()]);
    assert.ok(response.ok(), 'The browser send returned HTTP ' + response.status() + '.');
    const accepted = await response.json();
    const turnId = accepted.turn?.id;
    assert.ok(idPattern.test(turnId), 'No accepted turn ID.');
    progress.turnId = turnId;
    await config.record();
    const inProgress = phase === 'create' && page.getByRole('region', { name: 'Ход работы' }).waitFor({ state: 'visible', timeout: 8000 })
      .then(() => true, () => false);
    const activity = await waitForTurn(page, apiProject, turnId, config.idleMs);
    progress.activity = activity;
    assert.equal(postRequests.length, 1, 'One user action must send exactly one message.');
    const { project } = await (await get(page, config.base, apiProject)).json();
    const responseMessage = project.messages.find(message => message.id === turnId + '-reply');
    const revision = project.revisions.find(item => item.id === responseMessage?.revisionId && item.id === project.activeRevisionId);
    if (activity.status === 'ready' && revision?.bazis?.status === 'ready') {
      assert.equal(safePath(config.base, revision.bazis.url).pathname, `${apiProject}/revisions/${revision.id}/bazis`,
        'The download does not belong to the accepted project and revision.');
      const native = await (await get(page, config.base, revision.bazis.url)).body();
      progress.elapsedToB3dMs = Math.round(performance.now() - started);
      assert.ok(native.length > 12 && native.subarray(0, 4).toString('ascii') === 'BZ85', 'The published download is not native B3D.');
      progress.downloadableB3d = { bytes: native.length, sha256: hashBytes(native) };
    }
    const receipt = await (await get(page, config.base, apiProject + '/turns/' + turnId + '/receipt')).json();
    progress.providerCalls = safeCalls(receipt.calls);
    progress.tokenUsage = aggregateProviderUsage(progress.providerCalls);
    if (phase === 'edit' && receipt.execution === 'local-parameters') progress.execution = receipt.execution;
    progress.wallMs = progress.elapsedToB3dMs ?? Math.round(performance.now() - started);
    assert.equal(activity.status, 'ready', 'The model did not publish a revision. ' +
      String(project.error ?? project.clarifications?.[0] ?? activity.status).slice(0, 280));
    assert.ok(progress.downloadableB3d, 'The accepted turn never published a downloadable B3D.');
    const requestMessage = project.messages.find(message => message.id === turnId);
    assert.equal(requestMessage?.text, text);
    const attachments = requestMessage?.images ?? [];
    assert.deepEqual(attachments.map(file => file.name), files.map(file => file.name));
    for (const [index, file] of files.entries()) {
      assert.ok(safePath(config.base, attachments[index].url).pathname.startsWith(apiProject + '/attachments/'),
        'The attachment URL does not belong to the accepted project.');
      const saved = await (await get(page, config.base, attachments[index].url)).body();
      assert.ok(saved.equals(file.buffer), 'The stored attachment differs from ' + file.name);
    }
    progress.attachments = attachments.map(file => file.name);
    if (phase === 'create') assert.equal(responseMessage?.modelId, model.id, 'The published reply has a different model.');
    assert.ok(idPattern.test(responseMessage?.revisionId) && responseMessage.revisionId === project.activeRevisionId,
      'The accepted turn is missing its own published revision.');
    verifyReceipt(receipt, turnId, model, phase);
    progress.timing = measureTurnTime(progress.wallMs, startedAt, progress.providerCalls, { real: config.mode !== 'ci' });
    if (phase === 'edit') assert.ok(progress.wallMs > 0 && progress.wallMs <= localEditLimitMs,
      `Local parameter edit took ${progress.wallMs} ms.`);
    if (phase === 'create') {
      assert.ok(activity.activityEvents > 0 && activity.stages.includes('reference'), 'No live reference activity was received.');
      assert.ok(await inProgress, 'No live activity panel appeared in the browser.');
    }
    await page.getByRole('region', { name: 'Ход работы' }).waitFor({ state: 'hidden' });
    assert.ok(revision, 'Revision data is absent.');
    progress.revision = { id: revision.id, number: revision.number };
    return revision;
  } finally {
    page.off('request', observe);
  }
}

const revisionPicker = page => page.getByRole('combobox', { name: 'Выбрать редакцию' }).first();
const tab = (page, name) => page.getByRole('tab', { name, exact: true }).click();

export async function waitRevision(page, revision) {
  const select = revisionPicker(page);
  await visible(select);
  await page.waitForFunction(({ id }) => [...document.querySelectorAll('select[aria-label="Выбрать редакцию"]')]
    .some(select => select.getClientRects().length && select.value === id), { id: revision.id });
}

export async function download(page, control, suffix) {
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

export async function waitForViewerModel(page, scene, revision) {
  const ids = [...scene.panels, ...(scene.solids ?? [])].map(part => part.id);
  const expected = new Set(ids);
  assert.ok(expected.size > 0 && expected.size === ids.length, 'The 3D scene needs unique physical part IDs.');
  const host = page.locator('.viewport-host');
  const ready = host.and(page.locator('[data-model-phase="ready"]'));
  const canvas = ready.locator('canvas').first();
  const retry = page.getByRole('button', { name: 'Повторить загрузку', exact: true });
  const failed = page.getByRole('heading', { name: /^(?:3D-модель не загрузилась|3D недоступно в браузере)$/u });
  const settled = canvas.or(retry).or(failed).first();
  const stillLoading = host.and(page.locator('[data-model-phase="loading"], [data-model-phase="preview"]'));
  const loadError = async () => {
    const observed = await page.evaluate(() => {
      const viewport = document.querySelector('.viewport-host');
      return viewport ? `${viewport.dataset.modelPhase}/${viewport.dataset.renderedParts}` : 'no viewport';
    });
    return Error(`The full 3D model did not load (expected ready/${expected.size}, observed ${observed}).`);
  };
  try {
    await settled.waitFor({ state: 'visible', timeout: 25_000 });
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    if (await stillLoading.isVisible()) {
      // A working preview can be displayed while a large GLB is downloading.
      await settled.waitFor({ state: 'visible', timeout: 35_000 }).catch(async failure => {
        throw failure.name === 'TimeoutError' ? await loadError() : failure;
      });
    }
  }
  if (!await canvas.isVisible()) {
    if (revision) await waitRevision(page, revision);
    if (await retry.isVisible()) await retry.click();
    else if (revision) {
      // Remount the viewer of the already accepted revision. No turn can be sent here.
      await tab(page, 'В Базис');
      await tab(page, '3D');
    }
    try {
      await canvas.waitFor({ state: 'visible', timeout: 30_000 });
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      throw await loadError();
    }
  }
  const installed = await ready.getAttribute('data-rendered-parts');
  assert.equal(installed, String(expected.size), `The viewport did not install every physical part (${installed}/${expected.size}).`);
  if (revision) assert.equal(await ready.getAttribute('data-model-revision'), revision.id, 'The viewport does not show the accepted revision.');
  return canvas;
}

export async function verifyViewer(page, base, revision, scene) {
  const url = safePath(base, revision.glb.url);
  const downloaded = page.waitForResponse(response => {
    const address = new URL(response.url());
    return response.ok() && response.request().method() === 'GET' &&
      address.origin === base.origin && address.pathname === url.pathname;
  }, { timeout: 60_000 });
  const [, canvas] = await Promise.all([downloaded, tab(page, '3D').then(() => waitForViewerModel(page, scene, revision))]);
  await page.getByRole('button', { name: 'Спереди', exact: true }).click();
  const box = await canvas.boundingBox();
  assert.ok(box, 'The 3D canvas has no visible bounds.');
  const { x, y, width, height } = box;
  const doors = new Set(scene.motions.filter(motion => motion.kind === 'door')
    .flatMap(motion => motion.tracks.flatMap(track => track.partIds)));
  const partNames = new Set(scene.panels.filter(part => doors.has(part.id)).map(part => part.name));
  const menu = page.getByRole('menu', { name: /^Действия с деталью/u });
  let picked, pointer;
  for (const [u, v] of [[.46,.52],[.57,.52],[.43,.4],[.65,.48],[.36,.58],[.51,.68],[.73,.48],[.28,.52]]) {
    await page.keyboard.press('Escape');
    await page.mouse.click(x + u * width, y + v * height);
    await delay(120);
    if (!await menu.isVisible()) continue;
    const name = (await menu.getAttribute('aria-label'))?.slice('Действия с деталью '.length);
    if (partNames.has(name) && await menu.getByRole('menuitem', { name: 'Открыть', exact: true }).isVisible()) {
      picked = name;
      pointer = { x: x + u * width, y: y + v * height };
      break;
    }
  }
  assert.ok(picked, 'A real pointer click did not open a door context menu.');
  await menu.getByRole('menuitem', { name: 'Скрыть', exact: true }).click();
  await page.getByRole('button', { name: 'Вернуть скрытые (1)', exact: true }).click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.mouse.click(pointer.x, pointer.y);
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
  const isometry = page.getByRole('button', { name: 'Изометрия', exact: true });
  await isometry.click();
  await visible(isometry.and(page.locator('[aria-pressed="true"]')));
  return { pointerSelectedPart: picked, individualOpened: 1, totalMechanisms: expected, allOpenedAndClosed: true, hiddenAndRestored: true };
}

async function verifyEstimate(page) {
  await page.getByRole('tab', { name: /^Смета/u }).click();
  for (const name of ['Плита', 'Кромка и погонаж', 'Фурнитура', 'Крепёж и петли'])
    await visible(page.getByRole('heading', { name, exact: true }));
  assert.match(await page.locator('.estimate-amount').innerText(), /BYN/u);
}

async function exerciseCase(page, config, entry, model, directory) {
  await mkdir(directory, { recursive: true });
  const project = await createProject(page, config.base, entry, config.record);
  await selectModel(page, model);
  const original = entry.create = {};
  const first = await submit(page, config, project, model, designPrompt, wardrobeReferences(entry.expectedLeaves, entry.referenceCount), original, 'create');
  assert.equal(first.number, 1);
  const before = await captureRevision(page, config, first, { width: 600, shelves: 1, doors: entry.expectedLeaves }, directory, 'initial');
  original.artifacts = before.data;
  assert.equal(before.data.b3d.sha256, original.downloadableB3d.sha256, 'The first UI download changed after publication.');
  const update = entry.edit = {};
  const updated = await submit(page, config, project, model, editPrompt, [], update, 'edit');
  assert.equal(updated.number, 2);
  assert.notEqual(updated.id, first.id);
  const after = await captureRevision(page, config, updated, { width: 800, shelves: 2, doors: entry.expectedLeaves }, directory, 'changed');
  update.artifacts = after.data;
  assert.equal(after.data.b3d.sha256, update.downloadableB3d.sha256, 'The edited UI download changed after publication.');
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
  entry.viewer = await verifyViewer(page, config.base, updated, after.scene);
  await verifyEstimate(page);
  entry.estimateVisible = true;
}

export function acceptanceModel(mode, catalogue) {
  const ci = mode === 'ci';
  const provider = ci ? 'opencode' : 'opencode-go';
  const id = ci ? 'opencode/qa-vision' : 'opencode-go/glm-5.3-flash';
  if (!ci) assert.equal(catalogue.defaultId, id, 'The default live model must be OpenCode Go GLM-5.3-Flash.');
  const model = catalogue.models.find(model => model.id === id && model.provider === provider &&
    model.available && model.vision && model.chat !== false);
  assert.ok(model, `The required vision model (${id}) is unavailable.`);
  return model;
}

const recordedCalls = entry => [...(entry.create?.providerCalls ?? []), ...(entry.edit?.providerCalls ?? [])];

function caseFailure(error, confidential) {
  const first = (error instanceof Error ? error.message : 'Acceptance case failed.').split(/\r?\n/u, 1)[0];
  return confidential.filter(Boolean).reduce((message, value) => message.replaceAll(value, '[redacted]'), first)
    .replace(/(?:authorization|cookie|token|invite|x-pero-release-probe)\s*[:=]\s*[^,\s;]+/giu, '[redacted]').slice(0, 350);
}

export async function collectAcceptanceCases(config, report, model, exercise, collectReferences, confidential = []) {
  const fixtures = config.mode === 'mini' ? [config.miniLeaves] : [2, 3];
  for (const leaves of fixtures) {
    const key = 'case-' + String(report.cases.length + 1).padStart(2, '0');
    const referenceCount = config.referenceCount ?? (config.mode === 'ci' && leaves === 3 ? 20 : 3);
    const entry = { key, expectedLeaves: leaves, referenceCount, modelId: model.id, editRequested: true, status: 'running' };
    report.cases.push(entry);
    await config.record();
    try {
      await exercise(entry);
      entry.status = 'passed';
      console.log(key + ' passed (' + model.id + ').');
    } catch (error) {
      entry.status = 'failed';
      entry.failure = caseFailure(error, confidential);
    }
    if (entry.create?.providerCalls || entry.edit?.providerCalls) entry.tokenUsage = aggregateProviderUsage(recordedCalls(entry));
    await config.record();
  }
  report.tokenUsage = aggregateProviderUsage(report.cases.flatMap(recordedCalls));
  await config.record();
  await collectReferences?.();
  assert.ok(report.cases.every(entry => entry.status === 'passed'), 'One or more synthetic cabinet cases failed.');
}

export async function runBrowserAcceptance(config, invite, report) {
  report.schema = acceptanceSchema;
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
      report.login = {};
      await login(page, archiveUrl(config.base), invite, report.login);
      const catalogue = await (await get(page, config.base, '/api/web/models')).json();
      const chosen = acceptanceModel(config.mode, catalogue);
      const confidential = [invite, config.probe];
      const references = config.referenceDir ? async () => {
        const {readReferenceSuite,exerciseReference}=await import('./reference-suite.mjs');
        const suite=await readReferenceSuite(config.referenceDir);
        report.references={manifestSha256:hashBytes(await readFile(join(config.referenceDir,'manifest.json'))),cases:[]};
        for(const fixture of suite.cases){
          const entry={key:fixture.key,status:'running',sourceHashes:fixture.files.map(f=>f.sha256),turns:[]};
          report.references.cases.push(entry);await config.record();
          try{await exerciseReference(page,{...config,root:config.referenceDir},fixture,entry);}
          catch(error){entry.status='failed';entry.failure=caseFailure(error,confidential);await config.record();}
        }
        const completed=report.references.cases.filter(c=>c.status==='passed');
        const timing=buildTimePercentiles(completed);
        const firstTurns=report.references.cases.map(c=>c.turns[0]);
        report.references.outcomes={
          total:suite.cases.length,verified:completed.length,firstRevision:completed.filter(c=>c.requestsToVerified===1).length,
          publishedOnFirstMessage:firstTurns.filter(t=>t?.status==='ready'&&t.revisionId).length,
          clarifiedOnFirstMessage:firstTurns.filter(t=>t?.status==='clarify').length,
          noRevisionSeen:report.references.cases.filter(c=>!c.turns.some(t=>t.revisionId)).length,
          clarifications:report.references.cases.filter(c=>c.turns.some(t=>t.status==='clarify')).length,
          errors:report.references.cases.filter(c=>c.status!=='passed').length,
          ...timing.active,timing,
        };
        await config.record();
        assert.equal(completed.length,suite.cases.length,'One or more original reference cases failed.');
        checkSuiteTime(timing);
      } : undefined;
      await collectAcceptanceCases(config, report, chosen,
        entry => exerciseCase(page, config, entry, chosen, join(config.output, entry.key)), references, confidential);
      assert.equal(pageErrors, 0, 'A browser page error interrupted the acceptance run.');
      report.pageErrors = pageErrors;
    } finally {
      const session = safePath(config.base, '/api/web/session').href;
      if (report.login?.submitted) await context.request.delete(session, { maxRedirects: 0, timeout: 5000, headers: releaseProbeHeaders(session, config.probe) }).catch(() => {});
      await context.close();
    }
    if (config.mode === 'ci') {
      const { verifyChatResilience } = await import('./chat-resilience.mjs');
      report.chatResilience = await verifyChatResilience(browser, config.base);
      const { verifyProjectNavigation } = await import('./project-navigation.mjs');
      report.projectNavigation = await verifyProjectNavigation(browser, config.base);
      const { verifyDimensionReview } = await import('./dimension-review.mjs');
      report.dimensionReview = await verifyDimensionReview(browser, config.base);
      const { verifyProgressiveViewer } = await import('./viewer-paint.mjs');
      report.viewerFirstFrame = await verifyProgressiveViewer(browser, config.base);
    }
  } finally {
    await browser.close();
  }
}
