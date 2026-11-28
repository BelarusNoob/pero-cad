import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { countFixtureDoors, decodePng, designPrompt, sketchName, wardrobeReferences, wardrobeSketch } from './fixtures.mjs';
import { inspectB3d, inspectGlb, verifyScene } from './artifacts.mjs';
import { acceptanceModel, aggregateProviderUsage, collectAcceptanceCases, get, releaseProbeHeaders, safeReceiptDiagnostics, verifyReceipt, waitForTurn } from './browser/driver.mjs';
import { buildTimePercentiles, checkBuildTime, checkSuiteTime, measureBuildTime, measureTurnTime,
  provenMaxObservation } from './browser/timing.mjs';

const idleMessage = 'No new turn activity was received within the configured idle period.';
const goMax = { providerId: 'opencode-go', modelId: 'glm-5.3-flash', reasoningEffort: 'max' };

function quietTurn(t, readReceipt, idleMs = 300_000) {
  const started = Date.parse('2026-11-27T11:44:58.130Z'), turnId = 'active-turn', path = '/api/web/projects/one';
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: started });
  let status = 'pending', closed = false, receiptReads = 0;
  const listeners = new Map();
  const eventSource = { addEventListener: (type, listener) => listeners.set(type, listener), close: () => { closed = true; } };
  const response = data => ({ status: 200, ok: true, json: async () => data });
  const page = { evaluate: (callback, args) => runInNewContext(`(${callback})(args)`, {
    args, Date, setTimeout, clearTimeout, setInterval, clearInterval, performance: { now: () => Date.now() - started }, AbortController,
    EventSource: class { constructor(address) { assert.equal(address, path + '/turns/' + turnId + '/activity'); return eventSource; } },
    fetch: async (address, options) => {
      if (address === path) return response({ project: { status, messages: [{ id: turnId, role: 'user' }] } });
      assert.equal(address, path + '/turns/' + turnId + '/receipt');
      receiptReads++;
      return response(await readReceipt({ turnId, signal: options.signal }));
    },
  }) };
  const outcome = waitForTurn(page, path, turnId, idleMs).catch(error => ({ error: error.message }));
  const event = (type, data) => listeners.get(type)?.({ data: JSON.stringify({ turnId, ...data }) });
  const activity = sequence => event('activity', { sequence, steps: [{ stage: 'review' }] });
  const advance = async duration => { t.mock.timers.tick(duration); await new Promise(setImmediate); };
  return { outcome, advance, activity, event, get closed() { return closed; }, get receiptReads() { return receiptReads; },
    complete: final => { status = final; event('done'); } };
}

for (const state of ['running', 'just-timed-out']) {
  test(`lets a max stream publish its timeout recovery and keeps the real terminal status (${state})`, async t => {
    const browser = quietTurn(t, ({ turnId }) => ({ turnId, status: 'running', calls: [{ ...goMax,
      ...(state === 'running' ? { status: 'running' } : { status: 'failed', errorCode: 'PROVIDER_TIMEOUT',
        finishedAt: '2026-11-27T11:49:58.837Z' }),
    }] }));
    browser.activity(29);
    await browser.advance(300_000);
    assert.equal(browser.receiptReads, 1);
    assert.equal(browser.closed, false);
    await browser.advance(711);
    browser.activity(31);
    await browser.advance(60_000);
    assert.equal(browser.closed, false);
    browser.complete('error');
    const finished = await browser.outcome;
    assert.equal(finished.status, 'error');
    assert.equal(finished.activityEvents, 2);
    assert.equal(browser.receiptReads, 1);
  });
}

test('stale running receipts and repeated SSE snapshots cannot keep an abandoned turn alive', async t => {
  const browser = quietTurn(t, ({ turnId }) => ({ turnId, status: 'running', calls: [{ ...goMax, status: 'running' }] }));
  browser.activity(29);
  await browser.advance(300_000);
  browser.activity(29);
  browser.event('error');
  await browser.advance(24_999);
  assert.equal(browser.closed, false);
  await browser.advance(1);
  assert.deepEqual(await browser.outcome, { error: idleMessage });
  assert.equal(browser.receiptReads, 1);
});

test('a parked turn or an intentionally shorter idle setting gets no recovery window', async t => {
  const browser = quietTurn(t, ({ turnId }) => ({ turnId, status: 'queued', calls: [{ ...goMax, status: 'running' }] }));
  browser.activity(29);
  await browser.advance(300_000);
  assert.deepEqual(await browser.outcome, { error: idleMessage });
  assert.equal(browser.receiptReads, 1);
  t.mock.timers.reset();
  const short = quietTurn(t, () => { throw Error('No probe for a short timer.'); }, 60_000);
  short.activity(29);
  await short.advance(60_000);
  assert.deepEqual(await short.outcome, { error: idleMessage });
  assert.equal(short.receiptReads, 0);
});

test('a blocked receipt cannot defer the inactivity failure', async t => {
  const browser = quietTurn(t, ({ signal }) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  browser.activity(29);
  await browser.advance(300_000);
  assert.equal(browser.closed, false);
  await browser.advance(5_000);
  assert.deepEqual(await browser.outcome, { error: idleMessage });
  assert.equal(browser.receiptReads, 1);
});

test('the input sketches differ in the leaf count and carry no textual answer', () => {
  const a = wardrobeSketch(2), b = wardrobeSketch(3);
  assert.equal(countFixtureDoors(a), 2);
  assert.equal(countFixtureDoors(b), 3);
  assert.equal(sketchName, 'эскиз.png');
  assert.doesNotMatch(designPrompt, /(?:два|две|три|[23])\s+(?:фасад|створк)/u);
  assert.doesNotMatch(designPrompt, /антрацит|полк/iu);
  const references = wardrobeReferences(2);
  assert.deepEqual(references.map(file => file.mimeType), ['image/png', 'image/jpeg', 'image/png']);
  assert.ok(references[0].buffer.equals(a) && !references[0].buffer.equals(references[2].buffer));
  const twenty = wardrobeReferences(3, 20);
  assert.equal(new Set(twenty.map(file => file.buffer.toString('base64'))).size, 20);
  assert.ok(twenty.at(-1).buffer.equals(references[2].buffer));
  for (const image of [a, b]) {
    let offset = 8;
    const fields = [];
    while (offset < image.length) {
      fields.push(image.toString('ascii', offset + 4, offset + 8));
      offset += image.readUInt32BE(offset) + 12;
    }
    assert.deepEqual(fields, ['IHDR', 'IDAT', 'IEND']);
  }
  assert.throws(() => decodePng(a.subarray(0, a.length - 5)));
});

test('the receipt gate requires the chosen provider and a validated planning command', () => {
  const model = { id: 'opencode/qa-vision', provider: 'opencode' };
  const call = { id: 'call', modelId: 'qa-vision', providerId: 'opencode', stage: 'planning', status: 'completed',
    validation: 'command-validated', startedAt: '2026-01-01T01:00:00.000Z', finishedAt: '2026-01-01T01:00:01.000Z',
    forbiddenDebugInformation: 'must not be copied' };
  const result = { turnId: 'turn', status: 'ready', calls: [call] };
  assert.equal(verifyReceipt(result, 'turn', model).length, 1);
  assert.doesNotMatch(JSON.stringify(verifyReceipt(result, 'turn', model)), /forbidden|copied/u);
  assert.throws(() => verifyReceipt({ ...result, calls: [] }, 'turn', model), /invocation/u);
  assert.throws(() => verifyReceipt({ ...result, calls: [{ ...call, modelId: 'other' }] }, 'turn', model), /different model/u);
  assert.throws(() => verifyReceipt({ ...result, calls: [{ ...call, stage: 'reference' }] }, 'turn', model), /planning call/u);
  assert.throws(() => verifyReceipt({ ...result, calls: [{ ...call, validation: 'response-completed' }] }, 'turn', model), /planning call/u);
});

test('file magic without a real document does not pass an artifact gate', () => {
  assert.throws(() => inspectB3d(Buffer.from('BZ85'), {}), /signature/u);
  assert.throws(() => inspectGlb(Buffer.from('glTF'), {}), /header/u);
});

function cabinetProof(width, doors, shelves) {
  const panel = (id, role, plane, min, max, materialId = 'board-white') => ({ id, role, plane, min, max, materialId });
  const panels = [
    panel('left', 'side-l', 'yz', [0, 0, 18], [16, 720, 397]),
    panel('right', 'side-r', 'yz', [width - 16, 0, 18], [width, 720, 397]),
    panel('top', 'top', 'xz', [16, 704, 18], [width - 16, 720, 397]),
    panel('bottom', 'bottom', 'xz', [16, 0, 18], [width - 16, 16, 397]),
    panel('back', 'back', 'xy', [0, 0, 397], [width, 720, 400], 'back-white'),
    ...Array.from({ length: shelves }, (_, i) => panel(`shelf-${i}`, 'shelf', 'xz', [16, (i + 1) * 160, 18], [width - 16, (i + 1) * 160 + 16, 397])),
    ...Array.from({ length: doors }, (_, i) => panel(`door-${i}`, 'front', 'xy', [i * width / doors + 2, 2, 0],
      [(i + 1) * width / doors - 2, 718, 18], 'front-graphite')),
  ];
  const scene = { units: 'mm', modules: [{ id: 'cabinet' }], bounds: { min: [0, 0, 0], max: [width, 720, 400] }, panels,
    motions: Array.from({ length: doors }, () => ({ kind: 'door' })),
    materials: [
      { id: 'board-white', kind: 'board', color: '#e7e3da', thickness: 16 },
      { id: 'board-oak', kind: 'board', color: '#bc9974', thickness: 16 },
      { id: 'back-white', kind: 'back', color: '#eeebe2', thickness: 3 },
      { id: 'back-hdf', kind: 'back', color: '#b29879', thickness: 3 },
      { id: 'front-graphite', kind: 'front', color: '#515756', thickness: 18 },
    ] };
  const estimate = { currency: 'BYN', partCount: panels.length, boardAreaM2: 2,
    groups: ['board', 'edge', 'fastener', 'hardware'].map(id => ({ id, items: id === 'board' ? [{ quantity: 2 }] : [] })) };
  return { scene, estimate, expected: { width, doors, shelves } };
}

test('both reference cabinet shapes pass only with white carcass, white back and all anthracite doors', () => {
  for (const doors of [2, 3]) for (const [width, shelves] of [[600, 1], [800, 2]]) {
    const { scene, estimate, expected } = cabinetProof(width, doors, shelves);
    assert.deepEqual(verifyScene(scene, estimate, expected).dimensions, [width, 720, 400]);
  }
});

test('the cabinet gate rejects stock substitutions, altered colors and false physical thickness', () => {
  const change = (id, patch) => scene => Object.assign(scene.panels.find(part => part.id === id), patch);
  for (const [mutate, error] of [
    [change('right', { materialId: 'board-oak' }), /16 mm white laminated particleboard/u],
    [change('shelf-0', { materialId: 'board-oak' }), /16 mm white laminated particleboard/u],
    [change('shelf-0', { max: [584, 178, 397] }), /physical thickness 18 mm/u],
    [change('back', { materialId: 'back-hdf' }), /3 mm white HDF/u],
    [change('back', { min: [0, 0, 396] }), /physical thickness 4 mm/u],
    [change('door-2', { materialId: 'board-white' }), /18 mm anthracite MDF/u],
    [change('door-2', { max: [598, 718, 16] }), /physical thickness 16 mm/u],
    [scene => { scene.materials.at(-1).color = '#e7e3da'; }, /18 mm anthracite MDF/u],
  ]) {
    const { scene, estimate, expected } = cabinetProof(600, 3, 1);
    mutate(scene);
    assert.throws(() => verifyScene(scene, estimate, expected), error);
  }
});

test('the measured global bounds include every physical part, including projecting hardware', () => {
  const { scene, estimate, expected } = cabinetProof(600, 2, 1);
  scene.solids = [{ id: 'pull', min: [250, 300, -22], max: [275, 360, 0] }];
  estimate.partCount++;
  assert.throws(() => verifyScene(scene, estimate, expected), /declared global cabinet bounds/u);
  scene.bounds.min[2] = -22;
  assert.throws(() => verifyScene(scene, estimate, expected), /Wrong cabinet dimensions/u);
});

test('fast creation requires a single named validated perception for the exact selected model', () => {
  const model = { id: 'opencode-go/glm-5.3-flash', provider: 'opencode-go' };
  const call = { id: 'perception', providerId: 'opencode-go', modelId: 'glm-5.3-flash', stage: 'reference',
    status: 'completed', validation: 'command-validated', operation: 'furniture_perceive_casework', durationMs: 1620,
    usage: { promptTokens: 3800, completionTokens: 460, reasoningTokens: 100, cachedTokens: 0, internal: 'private' },
    startedAt: '2026-01-01T01:00:00.000Z', finishedAt: '2026-01-01T01:00:01.620Z' };
  const receipt = { turnId: 'turn', status: 'ready', calls: [call] };
  const paths = verifyReceipt(receipt, 'turn', model, 'create');
  assert.deepEqual(paths[0].usage, { promptTokens: 3800, completionTokens: 460, reasoningTokens: 100, cachedTokens: 0 });
  assert.equal(paths[0].operation, call.operation);
  for (const invalid of [{ ...call, modelId: 'other' }, { ...call, stage: 'planning' },
    { ...call, validation: 'response-completed' }, { ...call, operation: 'different_operation' },
    { ...call, usage: {} }, { ...call, durationMs: undefined }]) {
    assert.throws(() => verifyReceipt({ ...receipt, calls: [invalid] }, 'turn', model, 'create'));
  }
  assert.throws(() => verifyReceipt({ ...receipt, calls: [call, call] }, 'turn', model, 'create'), /exactly one/u);
});

const recoveryModel = { id: 'opencode-go/glm-5.3-flash', provider: 'opencode-go' };

function recoveredReceipt() {
  const model = { providerId: recoveryModel.provider, modelId: 'glm-5.3-flash', stage: 'reference' };
  return { turnId: 'turn', status: 'ready', calls: [
    { ...model, id: 'initial', status: 'failed', errorCode: 'MODEL_INVALID', durationMs: 3056,
      startedAt: '2026-11-27T01:14:11.886Z', finishedAt: '2026-11-27T01:14:14.944Z',
      usage: { promptTokens: 454, completionTokens: 321, reasoningTokens: 225, cachedTokens: 0 }, memory: 'discarded' },
    { ...model, id: 'retry', status: 'completed', validation: 'command-validated', operation: 'furniture_perceive_casework', durationMs: 3224,
      startedAt: '2026-11-27T01:14:14.948Z', finishedAt: '2026-11-27T01:14:18.175Z',
      usage: { promptTokens: 751, completionTokens: 379, reasoningTokens: 325, cachedTokens: 0 } },
  ] };
}

test('fast creation preserves the accounting of one failed reference attempt and its validated recovery', () => {
  const receipt = recoveredReceipt();
  const paths = verifyReceipt(receipt, 'turn', recoveryModel, 'create');
  assert.equal(paths.length, 2);
  assert.equal(paths[0].errorCode, 'MODEL_INVALID');
  assert.deepEqual(paths.map(call => call.durationMs), [3056, 3224]);
  assert.deepEqual(paths.map(call => call.usage), receipt.calls.map(call => call.usage));
  assert.doesNotMatch(JSON.stringify(paths), /memory|discarded/u);
  assert.deepEqual(aggregateProviderUsage(paths),
    { calls: 2, callsWithUsage: 2, promptTokens: 1205, completionTokens: 700, reasoningTokens: 550, cachedTokens: 0 });
});

test('reports optional observation diagnostics without changing the receipt gate', () => {
  const receipt = recoveredReceipt(), [failed, completed] = receipt.calls;
  const diagnostics = { reasoningEffort: 'high', attemptedOperation: 'furniture_perceive_casework',
    rejectionKind: 'count-mismatch', schemaPath: 'doors' };
  Object.assign(failed, diagnostics);
  Object.assign(completed, { ...diagnostics, reasoningEffort: 'low' });
  const [failedOutput, completedOutput] = verifyReceipt(receipt, 'turn', recoveryModel, 'create');
  assert.deepEqual(safeReceiptDiagnostics(failedOutput), diagnostics);
  assert.equal(failedOutput.operation, undefined);
  assert.deepEqual(safeReceiptDiagnostics(completedOutput), { reasoningEffort: 'low' });
  assert.equal(completedOutput.operation, diagnostics.attemptedOperation);
  assert.deepEqual(safeReceiptDiagnostics({ ...failed, schemaPath: '/private/debug.txt' }),
    { reasoningEffort: 'high', attemptedOperation: diagnostics.attemptedOperation, rejectionKind: diagnostics.rejectionKind });
  assert.deepEqual(safeReceiptDiagnostics({ ...failed, providerId: 'opencode', errorCode: 'PROVIDER_AUTH' }), {});
});

test('fast recovery rejects other failures, extra attempts, bad timing and missing accounting', () => {
  const receipt = recoveredReceipt(), [failed, completed] = receipt.calls;
  const verify = calls => verifyReceipt({ ...receipt, calls }, 'turn', recoveryModel, 'create');
  for (const errorCode of ['PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE', 'PROVIDER_OUTPUT_LIMIT']) {
    assert.throws(() => verify([{ ...failed, errorCode }, completed]), /preceding MODEL_INVALID/u);
  }
  for (const item of [{ ...failed, stage: 'planning' }, { ...failed, stage: 'detail' }, { ...failed, status: 'running' },
    { ...failed, validation: 'response-completed' }, { ...failed, operation: 'plan_furniture' }, { ...completed, validation: 'response-completed' }]) {
    assert.throws(() => verify([item, completed]), /preceding MODEL_INVALID/u);
  }
  for (const item of [{ ...failed, providerId: 'opencode' }, { ...failed, modelId: 'other' }])
    assert.throws(() => verify([item, completed]), /different model/u);
  for (const calls of [[failed, failed, completed], [completed, failed], [failed], [completed, completed],
    [failed, { ...completed, errorCode: 'PROVIDER_AUTH' }]]) {
    assert.throws(() => verify(calls), /exactly one final validated/u);
  }
  assert.throws(() => verify([{ ...failed, id: completed.id }, completed]), /recovery sequence/u);
  assert.throws(() => verify([{ ...failed, finishedAt: completed.finishedAt }, completed]), /recovery sequence/u);
  assert.throws(() => verify([{ ...failed, startedAt: completed.finishedAt }, completed]), /Invalid provider timing/u);
  for (const item of [{ ...failed, usage: undefined }, { ...failed, usage: { promptTokens: 454 } },
    { ...failed, usage: { ...failed.usage, reasoningTokens: -1 } }]) {
    assert.throws(() => verify([item, completed]), /token counts/u);
  }
  assert.throws(() => verify([{ ...failed, durationMs: undefined }, completed]), /provider duration/u);
});

test('a failed synthetic cabinet leaves the run red after recording the other fixture and all original cases', async () => {
  const report = { cases: [] }, writes = [], ran = [];
  const config = { mode: 'public', record: async () => { writes.push(structuredClone(report)); } };
  const originalCases = Array.from({ length: 13 }, (_, i) => 'reference-' + (i + 1));
  await assert.rejects(() => collectAcceptanceCases(config, report, recoveryModel, async entry => {
    ran.push(entry.key);
    entry.create = { providerCalls: verifyReceipt(recoveredReceipt(), 'turn', recoveryModel, 'create') };
    if (entry.expectedLeaves === 2) throw new Error('Wrong cabinet dimensions for dummy-secret.\ninternal locator details');
    entry.edit = { providerCalls: [] };
  }, async () => {
    assert.deepEqual(writes.at(-1).cases.map(entry => entry.status), ['failed', 'passed']);
    report.references = { cases: [] };
    for (const key of originalCases) {
      ran.push(key);
      report.references.cases.push({ key, status: 'passed' });
    }
    await config.record();
  }, ['dummy-secret']), /synthetic cabinet cases failed/u);
  assert.deepEqual(ran, ['case-01', 'case-02', ...originalCases]);
  assert.equal(writes.at(-1).references.cases.length, 13);
  assert.equal(report.cases[0].failure, 'Wrong cabinet dimensions for [redacted].');
  assert.equal(report.cases[0].tokenUsage.completionTokens, 700);
  assert.equal(report.tokenUsage.promptTokens, 2410);
});

test('passing synthetic cabinets still fail the run if original reference verification fails', async () => {
  const report = { cases: [] };
  await assert.rejects(() => collectAcceptanceCases({ mode: 'public', record: async () => {} }, report, recoveryModel,
    async () => {}, async () => { throw Error('An original reference has incorrect geometry.'); }), /incorrect geometry/u);
  assert.ok(report.cases.every(entry => entry.status === 'passed'));
});

test('local edit requires an empty invocation ledger and the exact local execution marker', () => {
  const model = { id: 'opencode/qa-vision', provider: 'opencode' };
  const receipt = { turnId: 'turn', status: 'ready', execution: 'local-parameters', calls: [] };
  assert.deepEqual(verifyReceipt(receipt, 'turn', model, 'edit'), []);
  assert.throws(() => verifyReceipt({ ...receipt, execution: undefined }, 'turn', model, 'edit'), /local parameter/u);
  assert.throws(() => verifyReceipt({ ...receipt, calls: [{ providerId: 'opencode' }] }, 'turn', model, 'edit'), /never invoke/u);
});

test('aggregate counters reflect all actual receipts with complete accounting', () => {
  const first = { usage: { promptTokens: 17, completionTokens: 2, cachedTokens: 0 } };
  const second = { usage: { promptTokens: 6, completionTokens: 4, reasoningTokens: 3, cachedTokens: 5 } };
  assert.deepEqual(aggregateProviderUsage([first, second]),
    { calls: 2, callsWithUsage: 2, promptTokens: 23, completionTokens: 6, cachedTokens: 5 });
  assert.deepEqual(aggregateProviderUsage([first, {}]), { calls: 2, callsWithUsage: 1 });
  assert.deepEqual(aggregateProviderUsage([]),
    { calls: 0, callsWithUsage: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0 });
});

test('the release probe is scoped to the exact production HTTPS origin', () => {
  assert.deepEqual(releaseProbeHeaders('https://cad.peromebel.by/api/web/session', 'test'), { 'X-Pero-Release-Probe': 'test' });
  for (const url of ['http://cad.peromebel.by/', 'https://cad.peromebel.by:444/',
    'https://cad.peromebel.by.external.invalid/', 'https://external.invalid/redirect'])
    assert.deepEqual(releaseProbeHeaders(url, 'test'), {});
});

test('reopens an artifact read once in Chromium with ordinary TLS and redirect checks', async () => {
  const base = new URL('https://cad.peromebel.by/'), address = base.origin + '/api/web/projects';
  const attempts = [];
  let deliver;
  const response = { ok: () => true, status: () => 200, url: () => address, request: () => ({
    redirectedFrom: () => null, method: () => 'GET', headers: () => ({ 'x-pero-qa-read': attempts[1].headers['X-Pero-QA-Read'] }),
  }) };
  const page = {
    request: { get: async (url, options) => {
      attempts.push({ url, options });
      throw Error('apiRequestContext.get: certificate has expired');
    } },
    waitForResponse: predicate => new Promise(resolve => {
      deliver = reply => { assert.ok(predicate(reply)); resolve(reply); };
    }),
    evaluate: (callback, input) => runInNewContext(`(${callback})(input)`, {
      input, AbortSignal, fetch: async (url, options) => {
        attempts.push({ url, headers: options.headers });
        assert.equal(options.credentials, 'same-origin');
        assert.equal(options.redirect, 'error');
        assert.equal(options.cache, 'no-store');
        deliver(response);
        return { arrayBuffer: async () => new ArrayBuffer(0) };
      },
    }),
  };
  assert.equal(await get(page, base, '/api/web/projects'), response);
  assert.equal(attempts.length, 2);
  assert.ok(attempts.every(attempt => attempt.url === address));
  const expired = { ...page, evaluate: async () => { throw Error('Chromium could not verify the certificate.'); } };
  await assert.rejects(get(expired, base, '/api/web/projects'), /could not verify the certificate/u);
  assert.equal(attempts.length, 3);
});

test('live uses the exact default Go model and isolated CI uses only its deterministic model', () => {
  const go = { id: 'opencode-go/glm-5.3-flash', provider: 'opencode-go', available: true, vision: true };
  const fake = { ...go, id: 'opencode/qa-vision', provider: 'opencode' };
  const other = { ...go, id: 'opencode-go/other' };
  const catalogue = { defaultId: go.id, models: [other, fake, go] };
  for (const mode of ['public', 'mini']) {
    assert.equal(acceptanceModel(mode, catalogue), go);
    assert.throws(() => acceptanceModel(mode, { ...catalogue, defaultId: other.id }), /default live model/u);
    assert.throws(() => acceptanceModel(mode, { ...catalogue, models: [other, fake, { ...go, available: false }] }), /unavailable/u);
    assert.throws(() => acceptanceModel(mode, { ...catalogue, models: [other, fake, { ...go, provider: 'opencode' }] }), /unavailable/u);
  }
  assert.equal(acceptanceModel('ci', catalogue), fake);
  assert.throws(() => acceptanceModel('ci', { ...catalogue, models: [go] }), /unavailable/u);
});

const epoch = Date.parse('2026-11-27T00:00:00.000Z');
const time = offset => new Date(epoch + offset).toISOString();
const maxAttempt = (id, start, end, extra = {}) => ({ id, providerId: 'opencode-go', model: 'glm-5.3-flash',
  reasoningEffort: 'max', startedAt: time(start - 5), finishedAt: time(end), durationMs: end - start,
  status: 'completed', validation: 'command-validated', operation: 'furniture_perceive_photo_dimensions', ...extra });

test('long validated max rounds pass the application budget and display the original latency', () => {
  const first = maxAttempt('initial', -10_000, 91_000, { status: 'failed', errorCode: 'MODEL_INVALID', operation: undefined });
  const second = maxAttempt('retry', 70_000, 151_000);
  const timing = measureTurnTime(160_000, time(0), [second, first]);
  assert.deepEqual(timing, { startedAt: time(0), wallMs: 160_000, glmWaitMs: 151_000, applicationMs: 9_000 });
  assert.ok(provenMaxObservation(second));
  assert.ok(!provenMaxObservation(first));
  const aggregate = measureBuildTime([{ timing }, { timing: measureTurnTime(2_000, time(167_000), []) }]);
  assert.deepEqual(aggregate, { wallMs: 169_000, activeMs: 162_000, glmWaitMs: 151_000, applicationMs: 11_000 });
  assert.doesNotThrow(() => checkBuildTime(aggregate, 25_000));
  const stats = buildTimePercentiles([aggregate]);
  assert.equal(stats.wall.p95Ms, 169_000);
  assert.equal(stats.active.p95Ms, 162_000);
  assert.equal(stats.glmWait.p95Ms, 151_000);
  assert.equal(stats.application.p95Ms, 11_000);
  assert.doesNotThrow(() => checkSuiteTime(stats));
});

test('missing or false max receipts cannot waive time spent by the application', () => {
  const long = maxAttempt('actual', 10, 151_010);
  for (const patch of [{ reasoningEffort: undefined }, { reasoningEffort: 'low' }, { providerId: 'opencode' }]) {
    assert.throws(() => measureTurnTime(160_000, time(0), [{ ...long, ...patch }]), /effective max/u);
  }
  for (const patch of [{ finishedAt: undefined }, { durationMs: 170_000 }, { startedAt: '2026-02-30T00:00:00.000Z' }]) {
    assert.throws(() => measureTurnTime(160_000, time(0), [{ ...long, ...patch }]), /transport timing/u);
  }
  assert.throws(() => measureTurnTime(160_000, time(0), [long, long]), /repeated/u);
  assert.throws(() => measureTurnTime(160_000, time(0), [{ ...long, status: 'failed', errorCode: 'PROVIDER_RATE_LIMIT' }]), /fatal/u);
  assert.throws(() => measureTurnTime(160_000, time(0), undefined), /ledger/u);
  const fake = measureTurnTime(160_000, time(0), [{ ...long, providerId: 'opencode' }], { real: false });
  assert.equal(fake.glmWaitMs, 0);
  const app = measureBuildTime([{ timing: measureTurnTime(160_000, time(0), [maxAttempt('short', 800, 10_800)]) }]);
  assert.throws(() => checkBuildTime(app, 120_000), /Application took 150000/u);
  assert.throws(() => checkSuiteTime(buildTimePercentiles([app])), /application-time/u);
});
