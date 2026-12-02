import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { parseAcceptanceEvidence, referenceInventory, verifyAcceptance, verifyReferenceSuite } from './watch-acceptance.mjs';

const iso = offset => new Date(Date.UTC(2026, 10, 27) + offset).toISOString();
const sha = number => number.toString(16).padStart(64, '0');
const identity = number => `00000000-0000-4000-8000-${number.toString(16).padStart(12, '0')}`;
const digest = value => createHash('sha256').update(value).digest('hex');
const clone = structuredClone;
const release = { web: `ghcr.io/belarusnoob/pero-cad-web@sha256:${sha(610)}` };
const usage = { promptTokens: 4100, completionTokens: 600, reasoningTokens: 150, cachedTokens: 0 };

function totals(calls) {
  return { calls, callsWithUsage: calls, ...Object.fromEntries(Object.entries(usage).map(([field, count]) => [field, calls * count])) };
}

function browserReport(mode = 'public', schema = 1) {
  const cases = (mode === 'mini' ? [2] : [2, 3]).map(expectedLeaves => {
    function phase(number, width, shelves) {
      const create = number === 1;
      const proof = {
        revision: { id: `revision-${number}`, number },
        artifacts: { dimensions: [width, 720, 400], leaves: expectedLeaves, shelves },
        providerCalls: [{ providerId: 'opencode-go', modelId: 'glm-5.3-flash', stage: 'planning',
          status: 'completed', validation: 'command-validated' }],
      };
      if (schema >= 2) {
        proof.elapsedToB3dMs = create ? 4800 : 350;
        proof.tokenUsage = totals(create ? 1 : 0);
        proof.downloadableB3d = { bytes: 2500, sha256: sha(number) };
        proof.artifacts.b3d = { ...proof.downloadableB3d };
        if (create) Object.assign(proof.providerCalls[0], {
          stage: 'reference', operation: 'furniture_perceive_casework', durationMs: 3500, usage: { ...usage },
        });
        else Object.assign(proof, { providerCalls: [], execution: 'local-parameters' });
      }
      if (schema === 3) {
        const wallMs = proof.elapsedToB3dMs;
        const glmWaitMs = create ? 3500 : 0;
        proof.wallMs = wallMs;
        proof.timing = { startedAt: iso(create ? 0 : 60000), wallMs, glmWaitMs, applicationMs: wallMs - glmWaitMs };
        if (create) Object.assign(proof.providerCalls[0], {
          id: 'actual', reasoningEffort: 'max', startedAt: iso(99), finishedAt: iso(3600),
        });
      }
      return proof;
    }
    const result = {
      status: 'passed', editRequested: true, expectedLeaves, firstRevisionPreserved: true,
      modelId: 'opencode-go/glm-5.3-flash', create: phase(1, 600, 1), edit: phase(2, 800, 2),
    };
    if (schema >= 2) result.tokenUsage = totals(1);
    return result;
  });
  const report = {
    schema, origin: 'https://cad.peromebel.by', status: 'passed', mode, releaseDigest: release.web.split('@')[1], cases,
  };
  if (schema >= 2) report.tokenUsage = totals(cases.length);
  return report;
}

function recoveredReport(mode = 'public') {
  const report = browserReport(mode, 2);
  const cabinet = report.cases.at(-1);
  const proof = cabinet.create;
  const success = proof.providerCalls[0];
  Object.assign(success, {
    id: 'retry', startedAt: iso(7000), finishedAt: iso(10227), durationMs: 3224,
    usage: { promptTokens: 751, completionTokens: 379, reasoningTokens: 325, cachedTokens: 0 },
  });
  proof.providerCalls.unshift({
    id: 'initial', providerId: success.providerId, modelId: success.modelId, stage: 'reference', status: 'failed',
    errorCode: 'MODEL_INVALID', durationMs: 3056, startedAt: iso(3938), finishedAt: iso(6996),
    usage: { promptTokens: 454, completionTokens: 321, reasoningTokens: 225, cachedTokens: 0 },
  });
  proof.elapsedToB3dMs = 8577;
  proof.tokenUsage = { calls: 2, callsWithUsage: 2, promptTokens: 1205, completionTokens: 700, reasoningTokens: 550, cachedTokens: 0 };
  cabinet.tokenUsage = { ...proof.tokenUsage };
  report.tokenUsage = Object.fromEntries(Object.keys(proof.tokenUsage).map(field => [
    field, report.cases.reduce((count, item) => count + item.tokenUsage[field], 0),
  ]));
  return report;
}

test('Принимает исторические отчёты двух режимов, привязанные к digest кандидата', () => {
  for (const mode of ['mini', 'public']) for (const schema of [1, 2, 3]) {
    const report = browserReport(mode, schema);
    verifyAcceptance(report, release, mode);
    for (const cabinet of report.cases) cabinet.png = { bytes: 0 };
    verifyAcceptance(report, release, mode);
  }
  assert.throws(() => verifyAcceptance(browserReport(), { web: `image@sha256:${sha(1)}` }, 'public'), /expected release/u);
});

test('Кандидат требует схему 3 и квитанцию max для каждой попытки', () => {
  verifyAcceptance(browserReport('mini', 2), release, 'mini');
  assert.throws(() => verifyAcceptance(browserReport('mini', 2), release, 'mini', { requireCurrent: true }), /schema 3/u);
  for (const reasoningEffort of [undefined, 'low', 'high']) {
    const report = browserReport('mini', 3);
    report.cases[0].create.providerCalls[0].reasoningEffort = reasoningEffort;
    assert.throws(() => verifyAcceptance(report, release, 'mini', { requireCurrent: true }), /effective max/u);
  }
  const report = browserReport('mini', 3);
  report.cases[0].create.providerCalls = [];
  assert.throws(() => verifyAcceptance(report, release, 'mini', { requireCurrent: true }), /final validated/u);
});

for (const [name, part, changed] of [
  ['схемы с десятичной точкой', '"schema":3', '"schema":3.0'],
  ['счётчика токенов с экспонентой, округляющейся до нуля', '"cachedTokens":0', '"cachedTokens":1e-1000'],
]) {
  test(`Отклоняет исходный JSON ${name}`, () => {
    const json = JSON.stringify(browserReport('mini', 3));
    verifyAcceptance(parseAcceptanceEvidence(Buffer.from(json), 'summary'), release, 'mini', { requireCurrent: true });
    assert.ok(json.includes(part));
    assert.throws(() => parseAcceptanceEvidence(Buffer.from(json.replace(part, changed)), 'summary'), SyntaxError);
  });
}

test('Сохраняет вещественные координаты и исторические числовые поля без требования целого токена', () => {
  const json = JSON.stringify(browserReport('mini', 3));
  const adjusted = json.replace('"dimensions":[600,720,400]', '"dimensions":[600.05,720.0,4e2]')
    .replace('"number":1', '"number":1.0').replace('"b3d":{"bytes":2500,', '"b3d":{"bytes":2500.0,');
  const parsed = parseAcceptanceEvidence(adjusted, 'summary');
  assert.equal(parsed.cases[0].create.artifacts.dimensions[0], 600.05);
  verifyAcceptance(parsed, release, 'mini', { requireCurrent: true });
  assert.equal(parseAcceptanceEvidence('{"schema":2.0,"results":[]}', 'geometry').schema, 2);
});

test('Учитывает долгое сетевое ожидание и ограничивает локальную правку пятью секундами', () => {
  const report = browserReport('mini', 3);
  const { create, edit } = report.cases[0];
  Object.assign(create, { elapsedToB3dMs: 160000, wallMs: 160000 });
  Object.assign(create.timing, { wallMs: 160000, glmWaitMs: 155000, applicationMs: 5000 });
  Object.assign(create.providerCalls[0], { finishedAt: iso(155100), durationMs: 155000 });
  verifyAcceptance(report, release, 'mini', { requireCurrent: true });
  Object.assign(edit, { elapsedToB3dMs: 5001, wallMs: 5001 });
  Object.assign(edit.timing, { wallMs: 5001, applicationMs: 5001 });
  assert.throws(() => verifyAcceptance(report, release, 'mini', { requireCurrent: true }), /exceeded five/u);
});

test('Требует точный вызов распознавания с наблюдаемым временем и токенами', () => {
  for (const [field, value, message] of [
    ['operation', 'other', /validated furniture perception/u], ['stage', 'planning', /validated furniture perception/u],
    ['validation', 'response-completed', /validated furniture perception/u], ['durationMs', '1', /provider duration or tokens/u],
    ['usage', { promptTokens: 19, completionTokens: 0 }, /provider duration or tokens/u],
  ]) {
    const report = browserReport('mini', 2);
    report.cases[0].create.providerCalls[0][field] = value;
    assert.throws(() => verifyAcceptance(report, release, 'mini'), message);
  }
});

test('Разрешает одну MODEL_INVALID перед успешным распознаванием с полным учётом', () => {
  for (const mode of ['mini', 'public']) verifyAcceptance(recoveredReport(mode), release, mode);
  for (const [field, value] of [
    ...['PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT', 'PROVIDER_TIMEOUT', 'PROVIDER_ERROR'].map(code => ['errorCode', code]),
    ['stage', 'planning'], ['operation', 'plan_furniture'], ['status', 'completed'], ['validation', 'response-completed'],
    ['modelId', 'other'], ['providerId', 'opencode'],
  ]) {
    const report = recoveredReport();
    report.cases.at(-1).create.providerCalls[0][field] = value;
    assert.throws(() => verifyAcceptance(report, release, 'public'), /MODEL_INVALID reference attempt|exact OpenCode Go/u);
  }
  for (const change of [calls => calls.unshift({ ...calls[0] }), calls => calls.reverse(), calls => { calls[0] = { ...calls[1] }; }]) {
    const report = recoveredReport();
    change(report.cases.at(-1).create.providerCalls);
    assert.throws(() => verifyAcceptance(report, release, 'public'), /final validated furniture perception|MODEL_INVALID reference attempt/u);
  }
});

test('Сверяет хронологию, учёт попыток и общий срок загрузки', () => {
  for (const [field, value, message] of [
    ['usage', null, /duration or tokens/u], ['usage', { promptTokens: 454 }, /duration or tokens/u],
    ['durationMs', null, /duration or tokens/u], ['id', 'retry', /recovery sequence/u],
    ['startedAt', '', /recovery sequence/u], ['finishedAt', iso(7001), /recovery sequence/u],
  ]) {
    const report = recoveredReport('mini');
    report.cases[0].create.providerCalls[0][field] = value;
    assert.throws(() => verifyAcceptance(report, release, 'mini'), message);
  }
  const report = recoveredReport('mini');
  report.cases[0].create.elapsedToB3dMs = 5000;
  assert.throws(() => verifyAcceptance(report, release, 'mini'), /timed published B3D download/u);
  report.cases[0].create.elapsedToB3dMs = 8577;
  report.cases[0].create.tokenUsage.completionTokens = 379;
  assert.throws(() => verifyAcceptance(report, release, 'mini'), /token totals differ/u);
});

test('Сверяет результаты двух ревизий, исходные изображения и скачанные B3D', () => {
  for (const [mutate, message] of [
    [report => { report.tokenUsage.promptTokens += 1; }, /token totals differ/u],
    [report => { report.cases[0].edit.downloadableB3d.sha256 = sha(999); }, /timed published B3D download/u],
    [report => { report.cases[0].create.elapsedToB3dMs = 200; }, /timed published B3D download/u],
    [report => { report.cases[1].expectedLeaves = 2; }, /required source images/u],
    [report => report.cases.push({ status: 'passed' }), /required source images/u],
    [report => { report.cases[1].modelId = 'opencode-go/alternate'; }, /cabinet case/u],
    [report => { delete report.cases[1].edit; }, /Missing browser QA edit/u],
    [report => { report.cases[1].edit.artifacts.shelves = 1; }, /requested width, leaves and shelves/u],
    [report => { report.cases[1].firstRevisionPreserved = false; }, /preserve the original/u],
    [report => { report.cases[0].edit.execution = 'remote'; }, /local parameter change/u],
    [report => { report.cases[0].edit.providerCalls = report.cases[0].create.providerCalls; }, /zero model calls/u],
  ]) {
    const report = browserReport('public', 2);
    mutate(report);
    assert.throws(() => verifyAcceptance(report, release, 'public'), message);
  }
  for (const mode of ['mini', 'public']) for (const phase of ['create', 'edit']) {
    const report = browserReport(mode);
    const calls = report.cases[0][phase].providerCalls;
    calls.push({ ...calls[0], modelId: 'glm-other', status: 'failed' });
    assert.throws(() => verifyAcceptance(report, release, mode), new RegExp(`${phase}.*receipts`, 'u'));
    calls.length = 0;
    assert.throws(() => verifyAcceptance(report, release, mode), new RegExp(`${phase}.*receipts`, 'u'));
  }
});

function corpus() {
  const fixtures = [], recorded = [], inspected = [];
  for (let ordinal = 0; ordinal < 13; ordinal += 1) {
    const n = ordinal * 20 + 1;
    const key = `furniture-${ordinal}`;
    const files = [0, 1].map(i => ({ path: `source-${ordinal}-${i}.png`, name: `Вид ${i}.png`, sha256: sha(n + i) }));
    const attachments = files.map(({ name, sha256 }, i) => ({ id: identity(n + i), name, sha256 }));
    const firstTurn = identity(n + 2);
    const card = { id: identity(n + 3), version: 2, groupsSha256: sha(n + 3) };
    const confirmed = { ...card, sourceAttachmentIds: attachments.map(item => item.id) };
    const fixture = { key, files, prompt: 'Размер, материал и схема', expected: { rules: [{ label: 'Shape' }] } };
    if (ordinal === 0) Object.assign(fixture, { frozenProjection: 'mask.json', frozenProjectionSha256: sha(n + 6), maxBuildMs: 55000 });
    if (ordinal === 1) fixture.edits = [{ text: 'Еще одна полка', local: true }];
    if (ordinal === 2) Object.assign(fixture, { visibleProof: 'visible.json', visibleProofSha256: sha(n + 6) });
    if (ordinal === 3) fixture.openDrawers = true;
    const measured = { size: [600, 720, 400], checks: [{ label: 'Shape', parts: 8 }] };
    const capture = { revisionId: identity(n + 4), number: 1, b3dSha256: sha(n + 4), glbSha256: sha(n + 5),
      sceneSha256: sha(n + 6), parts: 8, khronosErrors: 0, approvedSha256: sha(n + 7) };
    const physical = { ...capture, measured, nativeVerified: true, glbVerified: true };
    if (ordinal === 0) physical.photo = { pass: true, silhouetteIoU: .98, boundaryFraction: .007,
      sourceSha256: attachments[1].sha256, fixtureSha256: fixture.frozenProjectionSha256 };
    if (ordinal === 2) physical.visible = { pass: true, kind: 'partition', maxVertical: .003, maxHorizontal: .008,
      sourceSha256: attachments[1].sha256, fixtureSha256: fixture.visibleProofSha256,
      b3dSha256: capture.b3dSha256, glbSha256: capture.glbSha256 };
    const turns = [
      { turnId: firstTurn, action: 'message', status: 'clarify', ms: 50000, submissions: 1,
        sourceAttachments: clone(attachments), pendingCard: card, calls: [{ providerId: 'opencode-go', model: 'glm-5.3-flash',
          status: 'completed', operation: 'furniture_perceive_photo_dimensions' }] },
      { turnId: identity(n + 5), action: 'button', button: 'Да, построить', status: 'ready', ms: 500, submissions: 1,
        sourceAttachments: clone(attachments), confirmation: confirmed, calls: [], preservedRevisions: [],
        revisionId: capture.revisionId, number: 1, sha256: capture.b3dSha256, capture: { ...capture } },
    ];
    const captures = [physical];
    if (ordinal === 1) {
      const edit = { revisionId: identity(n + 8), number: 2, b3dSha256: sha(n + 8), glbSha256: sha(n + 9),
        sceneSha256: sha(n + 10), parts: 9, khronosErrors: 0 };
      const { revisionId, number, b3dSha256, glbSha256, sceneSha256 } = capture;
      const scope = { altered: 0, added: 1, preserved: 8 };
      const checks = { checks: [{ label: 'Added shelf', parts: 1 }] };
      turns.push({ turnId: identity(n + 11), action: 'message', status: 'ready', ms: 400, submissions: 1,
        sourceAttachments: clone(attachments), calls: [], revisionId: edit.revisionId, number: 2,
        sha256: edit.b3dSha256, capture: { ...edit }, preservedRevisions: [{ revisionId, number, b3dSha256, glbSha256, sceneSha256 }],
        scope: { ...scope }, edit: clone(checks) });
      captures.push({ ...edit, nativeVerified: true, glbVerified: true, scope, edit: checks });
    }
    const run = { key, projectId: identity(n + 12), status: 'passed', sourceTurnId: firstTurn,
      sourceHashes: attachments.map(item => item.sha256), sourceAttachments: attachments,
      requestsToVerified: 2, activeMs: 50500, turns, measured: clone(measured),
      artifacts: { b3d: { sha256: capture.b3dSha256, parts: 8 }, glb: { sha256: capture.glbSha256, parts: 8, standardErrors: 0 } } };
    if (fixture.openDrawers) run.individuallyOpened = ['drawer-front-1/panel', 'drawer-front-2/panel'];
    recorded.push(run);
    inspected.push({ key, pass: true, errors: [], captures });
    fixtures.push(fixture);
  }
  const manifest = Buffer.from(JSON.stringify({ version: 1, cases: fixtures }));
  const manifestSha256 = digest(manifest);
  const releaseDigest = release.web.split('@')[1];
  return [{ releaseDigest, references: { manifestSha256, cases: recorded } }, manifest,
    { pass: true, digest: releaseDigest, manifestSha256, results: inspected, errors: [] }];
}

function currentCorpus(waiting = 155000, application = 5000) {
  const [summary, manifest, geometry] = corpus();
  summary.schema = 3;
  for (const [index, run] of summary.references.cases.entries()) {
    const start = index * 400000;
    const [first, ...next] = run.turns;
    first.ms = waiting + application;
    Object.assign(first.calls[0], {
      id: identity(1000 + index), reasoningEffort: 'max', validation: 'command-validated',
      startedAt: iso(start + 800), finishedAt: iso(start + 1000 + waiting), durationMs: waiting,
    });
    first.timing = { startedAt: iso(start), wallMs: first.ms, glmWaitMs: waiting, applicationMs: application };
    let elapsed = start + first.ms;
    for (const turn of next) {
      elapsed += 900;
      turn.timing = { startedAt: iso(elapsed), wallMs: turn.ms, glmWaitMs: 0, applicationMs: turn.ms };
      elapsed += turn.ms;
    }
    Object.assign(run, { wallMs: first.ms + 1400, activeMs: first.ms + 500, glmWaitMs: waiting, applicationMs: application + 500 });
  }
  const stats = Object.fromEntries(Object.entries({ wall: waiting + application + 1400,
    active: waiting + application + 500, glmWait: waiting, application: application + 500 }).map(([field, value]) => [
    field, { medianMs: value, p95Ms: value },
  ]));
  summary.references.outcomes = { ...stats.active, timing: { ...stats, targets: { medianMs: 60000, p95Ms: 120000 } } };
  return [summary, manifest, geometry];
}

function bindManifest(summary, geometry, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  summary.references.manifestSha256 = geometry.manifestSha256 = digest(bytes);
  return bytes;
}

test('Принимает полный корпус с независимой геометрией и измеренным ожиданием GLM', () => {
  verifyReferenceSuite(...corpus());
  const records = currentCorpus();
  verifyReferenceSuite(...records);
  assert.ok(records[0].references.outcomes.p95Ms > 120000);
  assert.throws(() => verifyReferenceSuite(...currentCorpus(155000, 130000)), /configured build time/u);
});

test('Пересчитывает объединение интервалов и отклоняет завышенное ожидание', () => {
  const records = currentCorpus();
  const first = records[0].references.cases[0].turns[0];
  const complete = first.calls[0];
  first.calls.unshift({ ...complete, id: identity(999), status: 'failed', validation: null, errorCode: 'MODEL_INVALID',
    finishedAt: iso(101000), durationMs: 100000 });
  Object.assign(complete, { startedAt: iso(85950), durationMs: 70000 });
  verifyReferenceSuite(...records);
  Object.assign(first.timing, { glmWaitMs: first.ms, applicationMs: 0 });
  assert.throws(() => verifyReferenceSuite(...records), /provider interval union/u);
});

test('Отклоняет слабый или отсутствующий ledger и слишком медленную локальную правку', () => {
  const records = currentCorpus();
  const first = records[0].references.cases[0].turns[0];
  first.calls[0].reasoningEffort = 'low';
  assert.throws(() => verifyReferenceSuite(...records), /effective max/u);
  first.calls = [];
  Object.assign(first.timing, { glmWaitMs: 0, applicationMs: first.ms });
  assert.throws(() => verifyReferenceSuite(...records), /No real vision observation/u);
  const fresh = currentCorpus();
  const edit = fresh[0].references.cases[1].turns[2];
  edit.ms = 5001;
  Object.assign(edit.timing, { wallMs: 5001, applicationMs: 5001 });
  assert.throws(() => verifyReferenceSuite(...fresh), /Slow local edit/u);
});

test('Отклоняет повторные идентификаторы, фатальные ответы и невозможные даты в ledger', () => {
  for (const [change, message] of [
    [calls => calls.push({ ...calls[0] }), /repeated provider identity/u],
    [calls => Object.assign(calls[0], { status: 'failed', errorCode: 'RECEIPT_UNAVAILABLE' }), /fatal provider attempt/u],
    [calls => { calls[0].startedAt = '2026-02-30T00:00:00.000Z'; }, /provider transport timing/u],
    [calls => { calls[0].modelId = null; }, /effective max/u],
    [calls => { calls[0].operation += '\n'; }, /No real vision observation/u],
  ]) {
    const records = currentCorpus();
    change(records[0].references.cases[0].turns[0].calls);
    assert.throws(() => verifyReferenceSuite(...records), message);
  }
});

test('Сохраняет историю исходных запросов и относительный порядок вложений', () => {
  const [, original] = corpus();
  const previous = referenceInventory(original, {});
  const expanded = JSON.parse(original);
  expanded.cases[0].files.push({ sha256: sha(900) });
  assert.equal(Object.keys(referenceInventory(JSON.stringify(expanded), previous)).length, 13);
  expanded.cases[0].files.reverse();
  assert.throws(() => referenceInventory(JSON.stringify(expanded), previous), /original attachment/u);
  const rewritten = JSON.parse(original);
  rewritten.cases[0].prompt = 'New prompt with more dimensions';
  assert.throws(() => referenceInventory(JSON.stringify(rewritten), previous), /rewritten/u);
  rewritten.cases.shift();
  assert.throws(() => referenceInventory(JSON.stringify(rewritten), previous), /missing/u);
});

test('Режим construction сверяет местную геометрию даже при перекрытом силуэте', () => {
  const records = corpus();
  const geometry = records[2];
  Object.assign(geometry, { schema: 2, policy: 'construction' });
  Object.assign(geometry.results[0].captures[0].photo, { silhouetteIoU: .45, boundaryFraction: .08, construction: { pass: true } });
  const visible = geometry.results[2].captures[0].visible;
  Object.assign(visible, { maxHorizontal: .22, maxVertical: .34, construction: { pass: true } });
  verifyReferenceSuite(...records);
  visible.construction.pass = false;
  assert.throws(() => verifyReferenceSuite(...records), /visible-feature audit/u);
});

test('Старые сведения о PNG не заменяют два независимых управления ящиками', () => {
  const records = corpus();
  const drawers = records[0].references.cases[3];
  verifyReferenceSuite(...records);
  for (const png of [{ bytes: 5000, sha256: sha(650) }, { bytes: 0 }, null]) {
    drawers.png = png;
    verifyReferenceSuite(...records);
  }
  const [left, right] = drawers.individuallyOpened;
  for (const value of [undefined, [left], [left, left], [left, right, left], [left, {}], [left, ' '], { [left]: true, [right]: true }]) {
    drawers.individuallyOpened = value;
    assert.throws(() => verifyReferenceSuite(...records), /individual drawer controls failed for furniture-3/u);
  }
});

test('Отклоняет неполные отчёты и сверяет прочитанную нативную ревизию с опубликованными байтами', () => {
  for (const [mutate, message] of [
    [summary => summary.references.cases.pop(), /complete configured/u],
    [(_summary, geometry) => geometry.results.pop(), /Independent CAD verification/u],
    [(_summary, geometry) => geometry.results[1].captures.pop(), /native and GLB readback/u],
  ]) {
    const records = corpus();
    mutate(records[0], records[2]);
    assert.throws(() => verifyReferenceSuite(...records), message);
  }
  for (const [field, value] of [['glbSha256', sha(9001)], ['sceneSha256', sha(9002)], ['khronosErrors', 1], ['nativeVerified', false]]) {
    const records = corpus();
    records[2].results[1].captures[1][field] = value;
    assert.throws(() => verifyReferenceSuite(...records), /published revision bytes/u);
  }
  const [summary, manifest, geometry] = corpus();
  assert.throws(() => verifyReferenceSuite(summary, Buffer.concat([manifest, Buffer.from('\n')]), geometry), /complete configured/u);
  geometry.digest = `sha256:${sha(999)}`;
  assert.throws(() => verifyReferenceSuite(summary, manifest, geometry), /Independent CAD verification/u);
});

test('Отклоняет дробные токены счётчиков в тайминге, нативном отчёте и манифесте', () => {
  const [summary, manifest, geometry] = currentCorpus();
  const badTiming = JSON.stringify(summary).replace('"requestsToVerified":2', '"requestsToVerified":2.0');
  assert.throws(() => parseAcceptanceEvidence(badTiming, 'summary'), SyntaxError);
  const badGeometry = JSON.stringify(geometry).replace('"khronosErrors":0', '"khronosErrors":0.0');
  assert.throws(() => parseAcceptanceEvidence(badGeometry, 'geometry'), SyntaxError);
  const badManifest = manifest.toString('utf8').replace('"maxBuildMs":55000', '"maxBuildMs":55000.0');
  assert.throws(() => referenceInventory(Buffer.from(badManifest), {}), SyntaxError);
});

test('Сверяет порядок и уникальность вложений и утверждённые размеры', () => {
  for (const [mutate, message] of [
    [run => run.turns[1].sourceAttachments.reverse(), /per-turn source/u],
    [run => { run.sourceAttachments[1].id = run.sourceAttachments[0].id; }, /owner-project verification/u],
    [run => { run.turns[1].confirmation.version += 1; }, /different dimension card/u],
  ]) {
    const records = corpus();
    mutate(records[0].references.cases[0]);
    assert.throws(() => verifyReferenceSuite(...records), message);
  }
});

test('Требует имя исходного вложения в манифесте и доказательстве публикации', () => {
  const [summary, original, geometry] = corpus();
  const parsed = JSON.parse(original);
  const run = summary.references.cases[0];
  delete parsed.cases[0].files[0].name;
  delete run.sourceAttachments[0].name;
  for (const turn of run.turns) delete turn.sourceAttachments[0].name;
  const manifest = bindManifest(summary, geometry, parsed);
  assert.throws(() => verifyReferenceSuite(summary, manifest, geometry), /owner-project verification/u);
});

test('Отклоняет ложную оптику, подмену истории, превышение лимита и неверную область правки', () => {
  for (const [mutate, message] of [
    [(_summary, geometry) => { geometry.results[2].captures[0].visible.maxHorizontal = .03; }, /visible-feature audit/u],
    [summary => { summary.references.cases[1].turns[2].preservedRevisions[0].glbSha256 = sha(9998); }, /previous revisions/u],
    [summary => { summary.references.cases[0].turns[0].ms = 60000; summary.references.cases[0].activeMs = 60500; }, /configured build time/u],
    [(_summary, geometry) => { geometry.results[1].captures[1].scope.added = 0; }, /scoped edit/u],
    [summary => { summary.references.cases[1].turns[2].calls = [{ model: 'glm-5.3-flash', status: 'completed' }]; }, /Slow local edit/u],
  ]) {
    const records = corpus();
    mutate(records[0], records[2]);
    assert.throws(() => verifyReferenceSuite(...records), message);
  }
});

test('Перепроверяет каждую подписанную область, даже если итоговая отметка положительная', () => {
  const [summary, original, geometry] = corpus();
  const parsed = JSON.parse(original);
  const fixture = parsed.cases[2];
  const [first, second] = fixture.files.map(item => item.sha256);
  const declared = [
    { id: 'outline', sourceSha256: first, required: true, measurement: 'projection' },
    { id: 'joint', sourceSha256: second, required: true, measurement: 'horizontal-line' },
    { id: 'occluded-top', sourceSha256: second, required: false, measurement: 'projection' },
  ];
  fixture.visibleProofRegions = declared;
  const manifest = bindManifest(summary, geometry, parsed);
  Object.assign(geometry.results[2].captures[0].visible, {
    kind: 'multi-region', sourceHashes: [first, second], silhouetteIoU: .98, boundaryFraction: .009,
    regions: [
      { ...declared[0], pass: true, silhouetteIoU: .98, boundaryFraction: .007,
        heldOut: [{ boundaryFraction: .004 }], axes: [{ boundaryFraction: .008 }] },
      { ...declared[1], pass: true, boundaryFraction: .009, samples: [{ boundaryFraction: .003 }, { boundaryFraction: .009 }] },
      { ...declared[2], pass: false, silhouetteIoU: .90, boundaryFraction: .03 },
    ],
  });
  verifyReferenceSuite(summary, manifest, geometry);
  for (const change of [
    proof => proof.regions.splice(1, 1), proof => { proof.regions[1].required = false; },
    proof => { proof.regions[1].measurement = 'projection'; }, proof => { proof.regions[1].sourceSha256 = first; },
    proof => { proof.regions[1].samples[0].boundaryFraction = .02; }, proof => { proof.regions[0].axes[0].boundaryFraction = .02; },
    proof => { proof.regions[0].silhouetteIoU = .94; }, proof => { proof.silhouetteIoU = .99; }, proof => proof.sourceHashes.reverse(),
  ]) {
    const altered = clone(geometry);
    change(altered.results[2].captures[0].visible);
    assert.throws(() => verifyReferenceSuite(summary, manifest, altered), /visible-feature audit/u);
  }
});

test('Связывает инженерную и оптическую проверки с общей подписанной калибровкой', () => {
  const [summary, original, geometry] = corpus();
  const parsed = JSON.parse(original);
  const fixture = parsed.cases[2];
  const physical = geometry.results[2].captures[0];
  const [first, second] = fixture.files.map(item => item.sha256);
  const sourceDatum = { version: 1, sourceSha256: first, frontQuad: [[0, 0], [200, 0], [200, 100], [0, 100]],
    legacyQuad: [[0, 0], [200, 0], [200, 100], [0, 100]], markersPx: [[60, 51], [140, 54]] };
  const datumSha256 = digest(JSON.stringify(Object.values(sourceDatum)));
  fixture.expected.features = [{ type: 'seams', label: 'Glass joints', sourceDatum, datumSha256, fractions: [.3, .7], tolerance: .02 }];
  fixture.visibleProofRegions = [
    { id: 'glass', sourceSha256: first, required: true, measurement: 'projection' },
    { id: 'low', sourceSha256: second, required: true, measurement: 'projection' },
  ];
  const measurement = { pass: true, method: 'registered-mullions', sourceSha256: first, datumSha256, tolerance: .02, marks: [
    { referencePx: [60, 51], imagePx: [60.2, 51], expected: .3, observed: .301, legacyDirect: .24 },
    { referencePx: [140, 54], imagePx: [139.8, 54], expected: .7, observed: .699, legacyDirect: .68 },
  ] };
  physical.measured.checks.push({ label: 'Glass joints', checked: clone(measurement) });
  summary.references.cases[2].measured = clone(physical.measured);
  const shape = { pass: true, silhouetteIoU: .98, boundaryFraction: .006, heldOut: [{ boundaryFraction: .004 }], axes: [] };
  Object.assign(physical.visible, { kind: 'multi-region', sourceHashes: [first, second], silhouetteIoU: .98, boundaryFraction: .006,
    regions: [{ ...fixture.visibleProofRegions[0], ...shape, mullions: measurement }, { ...fixture.visibleProofRegions[1], ...shape }] });
  const manifest = bindManifest(summary, geometry, parsed);
  verifyReferenceSuite(summary, manifest, geometry);
  for (const change of [
    proof => { proof.method = 'legacy-direct'; }, proof => { proof.datumSha256 = sha(444); },
    proof => { proof.sourceSha256 = second; }, proof => { proof.marks[0].observed = .31; },
  ]) {
    const altered = clone(geometry);
    change(altered.results[2].captures[0].visible.regions[0].mullions);
    assert.throws(() => verifyReferenceSuite(summary, manifest, altered), /optical mullion datums/u);
  }
});

test('Сверяет нативный пакет, полки, отделку, несколько видов и состав изделия с независимым отчётом', () => {
  const [summary, original, geometry] = corpus();
  const parsed = JSON.parse(original);
  const fixture = parsed.cases[0], run = summary.references.cases[0];
  const physical = geometry.results[0].captures[0];
  const hashes = fixture.files.map(item => item.sha256);
  Object.assign(geometry, { schema: 2, policy: 'construction' });
  Object.assign(fixture, {
    finishScan: { x: [100], y: [200], swatches: [[1, 2], [3, 4]] },
    shelfProof: 'shelf.json', shelfProofSha256: sha(701), nativeMaterials: true,
    stereoProof: 'views.json', stereoProofSha256: sha(702),
    compoundProof: 'compound.json', compoundProofSha256: sha(703), compoundConstruction: [{ id: 'brace', type: 'panel' }],
  });
  geometry.results[2].captures[0].visible.construction = { pass: true };
  physical.photo.construction = { pass: true };
  physical.photo.finish = {
    pass: true, sourceSha256: physical.photo.sourceSha256, glbSha256: physical.glbSha256, palette: [0, 1],
    lines: [{ axis: 'x', cross: 100, pass: true, boundaryFraction: .004 }, { axis: 'y', cross: 200, pass: true, boundaryFraction: .009 }],
  };
  const packageStamp = { revisionId: physical.revisionId, bytes: 1900, sha256: sha(704) };
  run.materialPackage = { ...packageStamp };
  physical.materialPackage = { ...packageStamp, modelSha256: physical.b3dSha256, assignedParts: physical.parts };
  physical.shelf = { pass: true, sourceSha256: hashes[0], fixtureSha256: fixture.shelfProofSha256,
    perRow: [2, 3], expectedRows: [2, 3], maxBoundaryFraction: .005 };
  physical.stereo = { pass: true, report: { physical: true }, fixtureSha256: fixture.stereoProofSha256,
    nativeSha256: physical.b3dSha256, glbSha256: physical.glbSha256,
    views: hashes.map(sourceSha256 => ({ pass: true, sourceSha256, construction: { pass: true } })) };
  physical.compound = { pass: true, policy: 'construction', physical: { pass: true }, fixtureSha256: fixture.compoundProofSha256,
    constructionChecks: [{ id: 'brace', type: 'panel', pass: true }] };
  const manifest = bindManifest(summary, geometry, parsed);
  verifyReferenceSuite(summary, manifest, geometry);
  for (const [change, message] of [
    [proof => { proof.materialPackage.modelSha256 = sha(705); }, /Native appearance package/u],
    [proof => { proof.photo.finish.lines[0].cross = 101; }, /Visible material bands/u],
    [proof => { proof.shelf.perRow[1] = 4; }, /Shelf rows/u],
    [proof => { proof.stereo.views[1].sourceSha256 = hashes[0]; }, /registered source views/u],
    [proof => { proof.compound.constructionChecks[0].pass = false; }, /signed component checks/u],
  ]) {
    const altered = clone(geometry);
    change(altered.results[0].captures[0]);
    assert.throws(() => verifyReferenceSuite(summary, manifest, altered), message);
  }
  const recorded = referenceInventory(manifest, {});
  fixture.compoundConstruction[0].type = 'fastener';
  assert.throws(() => referenceInventory(JSON.stringify(parsed), recorded), /signed component checks/u);
});

test('Сверяет уточнение детали с вложением, подтверждением пользователя и нативной правкой', () => {
  const [summary, original, geometry] = corpus();
  const parsed = JSON.parse(original);
  const fixture = parsed.cases[0], run = summary.references.cases[0];
  const physical = geometry.results[0].captures[0];
  const [first, publication] = run.turns;
  const file = { id: identity(11111), name: 'Шпон.png', sha256: sha(711) };
  const text = '  Добавить шпон\r\nСверить торцы  ';
  fixture.refinements = [{ text, files: [{ name: file.name, sha256: file.sha256 }] }];
  const scope = { altered: 1, preserved: 7 };
  const turn = { turnId: identity(11112), action: 'message', status: 'clarify', ms: 250, submissions: 1,
    sourceAttachments: clone(run.sourceAttachments), calls: [], pendingCard: clone(first.pendingCard),
    refinement: { index: 0, attachments: [file], textSha256: digest('Добавить шпон\nСверить торцы'),
      result: { revisionId: publication.revisionId, scope: { ...scope } } } };
  run.turns.splice(1, 0, turn);
  run.requestsToVerified += 1;
  run.activeMs += turn.ms;
  publication.confirmation.sourceAttachmentIds.push(file.id);
  physical.refinement = { turnId: turn.turnId, index: 0, scope };
  const manifest = bindManifest(summary, geometry, parsed);
  verifyReferenceSuite(summary, manifest, geometry);
  const namelessSummary = clone(summary), namelessGeometry = clone(geometry), namelessFixture = JSON.parse(manifest);
  delete namelessFixture.cases[0].refinements[0].files[0].name;
  delete namelessSummary.references.cases[0].turns[1].refinement.attachments[0].name;
  const nameless = bindManifest(namelessSummary, namelessGeometry, namelessFixture);
  assert.throws(() => verifyReferenceSuite(namelessSummary, nameless, namelessGeometry), /component reference photo/u);
  const recorded = referenceInventory(manifest, {});
  fixture.refinements[0].text = 'Новый запрос';
  assert.throws(() => referenceInventory(JSON.stringify(parsed), recorded), /earlier component request/u);
  delete physical.refinement;
  assert.throws(() => verifyReferenceSuite(summary, manifest, geometry), /Missing scoped component edit/u);
});
