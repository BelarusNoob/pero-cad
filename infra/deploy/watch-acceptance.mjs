import { ok as check } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';

const schemaCurrent = 3;
const timeTargets = { medianMs: 60_000, p95Ms: 120_000 };
const localEditLimitMs = 5_000;
const timingFields = ['wallMs', 'glmWaitMs', 'applicationMs'];
const fatalProviderErrors = new Set(['PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT', 'PROVIDER_MODEL_MISMATCH', 'RECEIPT_UNAVAILABLE']);
const usageFields = ['promptTokens', 'completionTokens', 'reasoningTokens', 'cachedTokens'];
const historyFields = ['revisionId', 'number', 'b3dSha256', 'glbSha256', 'sceneSha256'];
const captureFields = [...historyFields, 'parts', 'khronosErrors'];
const utf8 = new TextDecoder('utf-8', { fatal: true });

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.length > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;
const arrayOfObjects = value => Array.isArray(value) && value.every(object);
const empty = value => Array.isArray(value) && value.length === 0;
const fraction = (value, min, max) => typeof value === 'number' && value >= min && value <= max;
const plainHash = value => typeof value === 'string' && /^[a-f0-9]{64}(?![\s\S])/u.test(value);
const identifier = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/u.test(value);
const hexHash = bytes => createHash('sha256').update(bytes).digest('hex');
const textHash = text => hexHash(text.trim().replaceAll('\r\n', '\n'));
const fields = (value, names) => Object.fromEntries(names.map(name => [name, value[name]]));
const exactFields = (value, names) => object(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const unique = values => new Set(values).size === values.length;
const hasSourceName = file => typeof file?.name === 'string' && file.name.trim().length > 0;
const items = value => Array.isArray(value) ? value : [];
const integerToken = /^-?(?:0|[1-9][0-9]*)(?![\s\S])/u;

function verifySummaryIntegerTokens(summary, integers) {
  integers(summary, 'schema');
  const { schema } = summary ?? {};
  const timed = schema === schemaCurrent;
  if (schema === 2 || timed) {
    integers(summary.tokenUsage, ...Object.keys(summary.tokenUsage ?? {}));
    for (const cabinet of items(summary.cases)) {
      integers(cabinet?.tokenUsage, ...Object.keys(cabinet?.tokenUsage ?? {}));
      for (const phase of [cabinet?.create, cabinet?.edit]) {
        integers(phase, 'elapsedToB3dMs');
        integers(phase?.downloadableB3d, 'bytes');
        integers(phase?.tokenUsage, ...Object.keys(phase?.tokenUsage ?? {}));
        if (timed) integers(phase?.timing, ...timingFields);
      }
      for (const call of items(cabinet?.create?.providerCalls)) {
        integers(call, 'durationMs');
        integers(call?.usage, ...usageFields);
      }
    }
  }
  for (const run of items(summary?.references?.cases)) {
    integers(run, 'requestsToVerified');
    integers(run?.artifacts?.glb, 'standardErrors');
    if (timed) integers(run, 'activeMs', ...timingFields);
    const turns = items(run?.turns);
    for (const [index, turn] of turns.entries()) {
      integers(turn, 'submissions', 'ms');
      if (turn?.revisionId) integers(turn, 'number');
      if (turn?.confirmation != null || turn?.button === 'Да, построить') integers(turns[index - 1]?.pendingCard, 'version');
      if (timed) {
        integers(turn?.timing, ...timingFields);
        for (const call of items(turn?.calls)) integers(call, 'durationMs');
      }
    }
  }
}

function verifyGeometryIntegerTokens(geometry, integers) {
  for (const result of items(geometry?.results)) {
    for (const capture of items(result?.captures)) {
      integers(capture, 'khronosErrors', 'parts');
      integers(capture?.scope, 'altered', 'added');
    }
  }
}

function verifyManifestIntegerTokens(manifest, integers) {
  for (const furniture of items(manifest?.cases)) {
    integers(furniture, 'maxBuildMs');
    for (const feature of items(furniture?.expected?.features)) {
      if (feature?.type === 'seams') integers(feature.sourceDatum, 'version');
    }
  }
}

export function parseAcceptanceEvidence(raw, kind) {
  const nonIntegers = new WeakMap();
  // JSON.parse alone conflates integer tokens with decimal or exponent tokens that round to integers.
  const evidence = JSON.parse(typeof raw === 'string' ? raw : utf8.decode(raw), function (name, value, context) {
    if (typeof value === 'number' && !integerToken.test(context?.source)) {
      if (!nonIntegers.has(this)) nonIntegers.set(this, new Set());
      nonIntegers.get(this).add(name);
    }
    return value;
  });
  function integers(record, ...names) {
    const invalid = nonIntegers.get(record);
    for (const name of names) if (invalid?.has(name)) throw new SyntaxError(`Expected integer JSON token for ${name}.`);
  }
  if (kind === 'summary') verifySummaryIntegerTokens(evidence, integers);
  else if (kind === 'geometry') verifyGeometryIntegerTokens(evidence, integers);
  else if (kind === 'manifest') verifyManifestIntegerTokens(evidence, integers);
  else throw new TypeError('Unknown acceptance evidence kind.');
  return evidence;
}

function parseManifest(bytes) {
  const manifest = parseAcceptanceEvidence(bytes, 'manifest');
  check(object(manifest), 'Invalid configured furniture corpus.');
  return manifest;
}

function utcMilliseconds(value) {
  if (typeof value !== 'string' || value.startsWith('0000') ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z(?![\s\S])/u.test(value)) return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : NaN;
}

function historicalInstant(value) {
  if (typeof value !== 'string') return null;
  const parts = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d)(?::(\d\d)(?:[.,](\d+))?)?(Z|([+-])(\d\d)(?::?(\d\d))?)(?![\s\S])/u.exec(value);
  if (!parts) return null;
  const [, date, clock, second = '00', decimals = '', , sign, hour = '00', minute = '00'] = parts;
  const utc = utcMilliseconds(`${date}T${clock}:${second}.000Z`);
  if (!Number.isFinite(utc) || Number(hour) > 23 || Number(minute) > 59) return null;
  const offset = (Number(hour) * 60 + Number(minute)) * 60_000 * (sign === '-' ? -1 : 1);
  return BigInt(utc - offset) * 1000n + BigInt(decimals.slice(0, 6).padEnd(6, '0'));
}

function liveMaxCall(call) {
  return object(call) && call.providerId === 'opencode-go' && call.reasoningEffort === 'max' &&
    (Object.hasOwn(call, 'modelId') ? call.modelId : call.model) === 'glm-5.3-flash';
}

function provenMaxObservation(call) {
  return liveMaxCall(call) && call.status === 'completed' && call.validation === 'command-validated' &&
    call.errorCode == null && typeof call.operation === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}(?![\s\S])/u.test(call.operation);
}

// Recompute the covered transport intervals. Summing attempts would double-charge overlapping requests.
function verifyTurnTiming(timing, wallMs, calls, scope) {
  const start = utcMilliseconds(timing?.startedAt);
  check(Number.isFinite(start) && count(wallMs) && Array.isArray(calls), `Missing turn timing or provider ledger for ${scope}.`);
  const end = start + wallMs;
  const spans = [], seen = new Set();
  for (const call of calls) {
    check(liveMaxCall(call), `Every live GLM attempt must report effective max reasoning for ${scope}.`);
    const { id, status, errorCode, durationMs } = call;
    check(nonempty(id) && !seen.has(id), `Missing or repeated provider identity for ${scope}.`);
    seen.add(id);
    check(status === 'completed' && errorCode == null ||
      status === 'failed' && nonempty(errorCode) && !fatalProviderErrors.has(errorCode),
    `Unfinished or fatal provider attempt for ${scope}.`);
    const registered = utcMilliseconds(call.startedAt), finished = utcMilliseconds(call.finishedAt);
    check(Number.isFinite(registered) && finished >= registered && count(durationMs) && durationMs <= finished - registered + 1,
      `Missing or inconsistent provider transport timing for ${scope}.`);
    const left = Math.max(start, finished - durationMs), right = Math.min(end, finished);
    if (right > left) spans.push([left, right]);
  }
  let last = start, glmWaitMs = 0;
  for (const [left, right] of spans.sort(([a], [b]) => a - b)) {
    glmWaitMs += Math.max(0, right - Math.max(left, last));
    last = Math.max(last, right);
  }
  const measured = { startedAt: timing.startedAt, wallMs, glmWaitMs, applicationMs: wallMs - glmWaitMs };
  check(same(timing, measured) && [wallMs, glmWaitMs, measured.applicationMs].every(count),
    `Browser timing does not match the provider interval union for ${scope}.`);
}

function verifiedBuildTimings(turns, scope) {
  const timings = turns.map(turn => turn.timing);
  const starts = timings.map(timing => utcMilliseconds(timing.startedAt));
  const wallMs = starts.at(-1) - starts[0] + timings.at(-1).wallMs;
  const activeMs = timings.reduce((sum, timing) => sum + timing.wallMs, 0);
  const glmWaitMs = timings.reduce((sum, timing) => sum + timing.glmWaitMs, 0);
  check(count(wallMs) && activeMs > 0 && wallMs + 1 >= activeMs &&
    starts.slice(1).every((start, index) => starts[index] + timings[index].wallMs <= start + 1),
  `The construction timing windows overlap for ${scope}.`);
  return { wallMs, activeMs, glmWaitMs, applicationMs: activeMs - glmWaitMs };
}

function percentiles(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return { medianMs: sorted[Math.ceil(sorted.length / 2) - 1], p95Ms: sorted[Math.ceil(95 * sorted.length / 100) - 1] };
}

function buildTimePercentiles(timings) {
  return {
    wall: percentiles(timings.map(timing => timing.wallMs)),
    active: percentiles(timings.map(timing => timing.activeMs)),
    glmWait: percentiles(timings.map(timing => timing.glmWaitMs)),
    application: percentiles(timings.map(timing => timing.applicationMs)),
    targets: timeTargets,
  };
}

function verifyUsage(summary, calls, message) {
  const perCall = calls.map(call => object(call.usage) ? call.usage : {});
  const totals = { calls: calls.length, callsWithUsage: perCall.filter(item => usageFields.some(field => count(item[field]))).length };
  for (const field of usageFields) {
    if (!perCall.every(item => count(item[field]))) continue;
    const total = perCall.reduce((sum, item) => sum + item[field], 0);
    if (count(total)) totals[field] = total;
  }
  check(object(summary) && Object.values(summary).every(count) && same(summary, totals), message);
}

function verifyCreationCalls(calls) {
  const perception = 'furniture_perceive_casework';
  const completed = calls.at(-1);
  check(calls.length >= 1 && calls.length <= 2 && completed.stage === 'reference' && completed.status === 'completed' &&
    completed.validation === 'command-validated' && completed.operation === perception && completed.errorCode == null,
  'Browser QA create did not prove one final validated furniture perception call.');
  if (calls.length === 2) {
    const [failed] = calls;
    check(failed.status === 'failed' && failed.stage === 'reference' && failed.errorCode === 'MODEL_INVALID' &&
      failed.validation == null && (failed.operation == null || failed.operation === perception),
    'Browser QA create permits only one preceding MODEL_INVALID reference attempt.');
    const timeline = calls.flatMap(call => [historicalInstant(call.startedAt), historicalInstant(call.finishedAt)]);
    check(nonempty(failed.id) && nonempty(completed.id) && failed.id !== completed.id && timeline.every(value => value !== null) &&
      timeline.slice(1).every((value, index) => timeline[index] <= value), 'Invalid provider recovery sequence.');
  }
  for (const call of calls) {
    const { usage } = call;
    check(count(call.durationMs) && object(usage) && count(usage.promptTokens) && usage.promptTokens > 0 &&
      count(usage.completionTokens) && (call.status === 'failed' || usage.completionTokens > 0) &&
      Object.entries(usage).every(([key, value]) => usageFields.includes(key) && count(value)),
    'Browser QA create is missing measured provider duration or tokens for an attempt.');
  }
}

function verifyBrowserPhase(phase, schema, name, number, width, shelves, leaves) {
  check(object(phase), `Missing browser QA ${name} evidence.`);
  const { providerCalls: calls, revision, artifacts } = phase;
  check(arrayOfObjects(calls) && calls.every(call => call.providerId === 'opencode-go' && call.modelId === 'glm-5.3-flash'),
    `Browser QA ${name} did not use exact OpenCode Go GLM-5.3-Flash receipts.`);
  if (schema === 1) {
    check(calls.some(call => call.stage === 'planning' && call.status === 'completed' && call.validation === 'command-validated'),
      `Browser QA ${name} is missing validated OpenCode Go GLM-5.3-Flash receipts.`);
  } else if (name === 'edit') {
    check(empty(calls) && phase.execution === 'local-parameters',
      'Browser QA edit is missing a verified local parameter change with zero model calls.');
  } else {
    verifyCreationCalls(calls);
  }
  check(object(revision) && revision.number === number && nonempty(revision.id), `Browser QA ${name} is missing its published revision.`);
  const dimensions = artifacts?.dimensions;
  check(Array.isArray(dimensions) && dimensions.length === 3 && typeof dimensions[0] === 'number' &&
    Math.abs(dimensions[0] - width) <= .101 && artifacts.leaves === leaves && artifacts.shelves === shelves,
  `Browser QA ${name} did not verify the requested width, leaves and shelves.`);
  if (schema === 1) return;
  verifyUsage(phase.tokenUsage, calls, `Browser QA ${name} token totals differ from its receipts.`);
  const { elapsedToB3dMs: elapsed, downloadableB3d: published } = phase;
  const inspected = artifacts.b3d;
  check(count(elapsed) && elapsed > 0 && (schema >= schemaCurrent || elapsed >= calls.reduce((sum, call) => sum + call.durationMs, 0)) &&
    object(published) && object(inspected) && count(published.bytes) && published.bytes > 12 && published.bytes === inspected.bytes &&
    plainHash(published.sha256) && published.sha256 === inspected.sha256, `Browser QA ${name} is missing the timed published B3D download.`);
  if (schema === schemaCurrent) {
    check(phase.wallMs === elapsed, `Browser QA ${name} wall time differs from the B3D download.`);
    verifyTurnTiming(phase.timing, elapsed, calls, `browser QA ${name}`);
    if (name === 'edit') check(elapsed <= localEditLimitMs, 'Browser QA local edit exceeded five seconds.');
  }
}

export function verifyAcceptance(summary, release, mode, { requireCurrent = false } = {}) {
  check(object(summary), 'Invalid browser QA summary.');
  const { cases, schema } = summary;
  const releaseDigest = typeof release?.web === 'string' ? release.web.split('@')[1] : undefined;
  check(!requireCurrent || schema === schemaCurrent, 'The candidate must provide schema 3 max-GLM timing evidence.');
  check([1, 2, schemaCurrent].includes(schema) && summary.origin === 'https://cad.peromebel.by' &&
    summary.status === 'passed' && summary.mode === mode && nonempty(releaseDigest) && summary.releaseDigest === releaseDigest && arrayOfObjects(cases),
  'Browser QA did not accept the expected release and mode.');
  check(mode === 'mini' || mode === 'public', 'Invalid browser QA mode.');
  const leaves = cases.map(item => item.expectedLeaves);
  check(leaves.length === (mode === 'mini' ? 1 : 2) && leaves.every(value => value === 2 || value === 3) && unique(leaves),
    'Browser QA did not verify the required source images.');
  const allCalls = [];
  for (const cabinet of cases) {
    const { create, edit, expectedLeaves } = cabinet;
    check(cabinet.status === 'passed' && cabinet.editRequested === true && cabinet.modelId === 'opencode-go/glm-5.3-flash',
      'The OpenCode Go GLM-5.3-Flash cabinet case did not pass.');
    verifyBrowserPhase(create, schema, 'create', 1, 600, 1, expectedLeaves);
    verifyBrowserPhase(edit, schema, 'edit', 2, 800, 2, expectedLeaves);
    check(create.revision.id !== edit.revision.id && cabinet.firstRevisionPreserved === true,
      'Browser QA did not preserve the original cabinet revision.');
    if (schema >= 2) {
      check(create.downloadableB3d.sha256 !== edit.downloadableB3d.sha256, 'Browser QA edit published the unchanged B3D.');
      const calls = [...create.providerCalls, ...edit.providerCalls];
      verifyUsage(cabinet.tokenUsage, calls, 'Browser QA cabinet token totals differ from its receipts.');
      allCalls.push(...calls);
    }
  }
  if (schema >= 2) verifyUsage(summary.tokenUsage, allCalls, 'Browser QA token totals differ from the accepted cases.');
}

export function referenceInventory(manifestBytes, previous) {
  const cases = parseManifest(manifestBytes).cases ?? [];
  check(arrayOfObjects(cases) && object(previous), 'Invalid reference inventory.');
  const inventory = Object.fromEntries(cases.map(item => {
    const sourceHashes = (item.files ?? []).map(file => file?.sha256);
    check(typeof item.prompt === 'string' && item.prompt.trim() && sourceHashes.every(plainHash),
      'Incomplete source identity in the release corpus.');
    const refinements = (item.refinements ?? []).map(step => ({
      textSha256: textHash(step.text), sourceHashes: step.files.map(file => file.sha256),
    }));
    const record = { promptSha256: hexHash(item.prompt), sourceHashes, refinements };
    if (item.compoundProof) record.compoundProofSha256 = item.compoundProofSha256;
    if (item.compoundConstruction?.length) record.compoundConstruction = item.compoundConstruction;
    return [item.key, record];
  }));
  for (const [key, earlier] of Object.entries(previous)) {
    const current = Object.hasOwn(inventory, key) ? inventory[key] : undefined;
    check(current && current.promptSha256 === earlier.promptSha256, `The previous employee request is missing or was rewritten for ${key}.`);
    // A new view may be inserted. The original source sequence remains a subsequence.
    let offset = 0;
    check(earlier.sourceHashes.every(wanted => {
      const index = current.sourceHashes.indexOf(wanted, offset);
      offset = index + 1;
      return index >= 0;
    }), `An earlier original attachment is missing or reordered for ${key}.`);
    const steps = earlier.refinements ?? [];
    check(same(current.refinements.slice(0, steps.length), steps), `An earlier component request or reference is missing for ${key}.`);
    if (earlier.compoundProofSha256) check(current.compoundProofSha256 === earlier.compoundProofSha256,
      `The frozen compound checks are missing or changed for ${key}.`);
    if (earlier.compoundConstruction?.length) check(same(current.compoundConstruction, earlier.compoundConstruction),
      `The signed component checks are missing or changed for ${key}.`);
  }
  return inventory;
}

const photoOk = photo => photo?.pass === true && fraction(photo.silhouetteIoU, .95, 1) && fraction(photo.boundaryFraction, 0, .01);
const constructionOk = proof => proof?.pass === true && object(proof.construction) && proof.construction.pass === true;

function regionsOk(visible, declared, hashes, constructionMode) {
  const { regions } = visible;
  const names = ['id', 'sourceSha256', 'required', 'measurement'];
  if (!(visible.kind === 'multi-region' && arrayOfObjects(declared) && arrayOfObjects(regions) &&
      declared.length >= 2 && declared.length === regions.length && declared.every(stamp =>
        exactFields(stamp, names) && nonempty(stamp.id) && plainHash(stamp.sourceSha256) && hashes.includes(stamp.sourceSha256) &&
        typeof stamp.required === 'boolean' && ['projection', 'horizontal-line'].includes(stamp.measurement)) &&
      unique(declared.map(stamp => stamp.id)) && same(regions.map(region => fields(region, names)), declared) &&
      same(visible.sourceHashes, [...new Set(declared.map(stamp => stamp.sourceSha256))]))) return false;
  const required = regions.filter(region => region.required);
  if (constructionMode) return constructionOk(visible) && required.every(constructionOk);
  const projected = required.filter(region => region.measurement === 'projection');
  if (!projected.length) return false;
  for (const region of required) {
    if (region.pass !== true || !fraction(region.boundaryFraction, 0, .01)) return false;
    const projection = region.measurement === 'projection';
    const points = projection ? region.heldOut : region.samples;
    if (!arrayOfObjects(points) || points.length < (projection ? 1 : 2) || !points.every(point => fraction(point.boundaryFraction, 0, .01))) return false;
    if (projection && (!photoOk(region) || !arrayOfObjects(region.axes) || !region.axes.every(mark => fraction(mark.boundaryFraction, 0, .01)))) return false;
  }
  return photoOk(visible) && visible.silhouetteIoU === Math.min(...projected.map(region => region.silhouetteIoU)) &&
    visible.boundaryFraction === Math.max(...required.map(region => region.boundaryFraction));
}

function pointsOk(points, length) {
  return Array.isArray(points) && points.length === length && points.every(point =>
    Array.isArray(point) && point.length === 2 && point.every(value => fraction(value, 0, 40000)));
}

function registeredMarks(proof, datum, digest, tolerance, fractions) {
  if (!(object(proof) && proof.pass === true && proof.method === 'registered-mullions' && proof.sourceSha256 === datum.sourceSha256 &&
      proof.datumSha256 === digest && proof.tolerance === tolerance && arrayOfObjects(proof.marks) && proof.marks.length === 2)) return null;
  for (const [index, mark] of proof.marks.entries()) {
    const point = datum.markersPx[index], expected = fractions[index];
    if (!(same(mark.referencePx, point) && mark.expected === expected && pointsOk([mark.imagePx], 1) && mark.imagePx[1] === point[1] &&
      fraction(mark.observed, Math.max(0, expected - tolerance), Math.min(1, expected + tolerance)) && fraction(mark.legacyDirect, 0, 1))) return null;
  }
  return proof.marks.map(mark => mark.observed);
}

function mullionsOk(fixture, physical, hashes) {
  const features = (fixture.expected?.features ?? []).filter(feature => feature?.type === 'seams' && Object.hasOwn(feature, 'sourceDatum'));
  const calibrated = (physical.visible?.regions ?? []).filter(region => object(region) && Object.hasOwn(region, 'mullions'));
  if (calibrated.length !== features.length) return false;
  for (const [index, feature] of features.entries()) {
    const region = calibrated[index];
    const { sourceDatum: datum, datumSha256: digest, tolerance, fractions } = feature;
    const names = ['version', 'sourceSha256', 'frontQuad', 'legacyQuad', 'markersPx'];
    if (!(exactFields(datum, names) && datum.version === 1 && hashes.includes(datum.sourceSha256) && datum.sourceSha256 === region.sourceSha256 &&
        pointsOk(datum.frontQuad, 4) && pointsOk(datum.legacyQuad, 4) && pointsOk(datum.markersPx, 2) &&
        Array.isArray(fractions) && fractions.length === 2 && fractions.every(value => fraction(value, 0, 1)) &&
        region.required === true && region.measurement === 'projection' && plainHash(digest) && fraction(tolerance, 1e-9, .02) &&
        hexHash(JSON.stringify(names.map(name => datum[name]))) === digest)) return false;
    const matching = (physical.measured?.checks ?? []).filter(item => item?.label === feature.label);
    if (matching.length !== 1) return false;
    const scene = registeredMarks(matching[0].checked, datum, digest, tolerance, fractions);
    const mesh = registeredMarks(region.mullions, datum, digest, tolerance, fractions);
    if (!(scene && mesh && scene.every((mark, position) => Math.abs(mark - mesh[position]) <= .0001))) return false;
  }
  return true;
}

function verifyReferenceInputs(run, fixture, timed) {
  const { key, files } = fixture;
  const { turns, requestsToVerified, sourceAttachments: attachments } = run;
  const hashes = files.map(file => file.sha256);
  const edits = fixture.edits ?? [], refinements = fixture.refinements ?? [];
  check(run.status === 'passed' && Number.isInteger(requestsToVerified) && requestsToVerified >= 1 && requestsToVerified <= 3 &&
    arrayOfObjects(turns) && turns.length === requestsToVerified + edits.length && same(run.sourceHashes, hashes),
  `Missing verified furniture or source images for ${key}.`);
  check(arrayOfObjects(attachments) && attachments.length === files.length && attachments.every((item, index) =>
    identifier(item.id) && hasSourceName(item) && hasSourceName(files[index]) &&
    item.sha256 === files[index].sha256 && item.name === files[index].name) && unique(attachments.map(item => item.id)),
  `The original ordered attachments lack owner-project verification for ${key}.`);
  if (fixture.sourceTextSha256) {
    const expected = fixture.sourceTextSha256;
    check(plainHash(expected) && expected === textHash(fixture.prompt) && turns[0].sourceTextSha256 === expected,
      `The exact employee message was not submitted for ${key}.`);
  }
  if (fixture.projectName) check(run.projectName === fixture.projectName, `The named employee retest is missing for ${key}.`);
  const sourceIds = attachments.map(item => item.id);
  const turnIds = turns.map(turn => turn.turnId);
  check(turnIds.every(identifier) && unique(turnIds) && run.sourceTurnId === turnIds[0],
    `The first source turn or its timeline was substituted for ${key}.`);
  const amended = [];
  for (const [index, turn] of turns.entries()) {
    check(turn.submissions === 1 && same(turn.sourceAttachments, attachments) && Array.isArray(turn.calls) && count(turn.ms),
      `Missing per-turn source or timing evidence for ${key}.`);
    if (timed) {
      verifyTurnTiming(turn.timing, turn.ms, turn.calls, `${key} turn ${index + 1}`);
      if (turn.execution === 'local-parameters' || turn.button === 'Да, построить') check(empty(turn.calls), `A local turn called the model for ${key}.`);
    }
    if (Object.hasOwn(turn, 'refinement')) {
      const { refinement } = turn;
      const order = amended.length;
      check(object(refinement) && order < refinements.length && index > 0 && index < requestsToVerified &&
        turn.action === 'message' && refinement.index === order, `Unexpected component reference in ${key}.`);
      const extra = refinement.attachments ?? [];
      const original = refinements[order];
      check(arrayOfObjects(extra) && extra.every(hasSourceName) && arrayOfObjects(original.files) && original.files.every(hasSourceName) &&
        same(extra.map(file => [file.name, file.sha256]), original.files.map(file => [file.name, file.sha256])) &&
        refinement.textSha256 === textHash(original.text), `A component reference photo or request has changed in ${key}.`);
      for (const file of extra) {
        check(identifier(file.id) && !sourceIds.includes(file.id), `A component reference replaced a source in ${key}.`);
        sourceIds.push(file.id);
      }
      amended.push({ turnId: turn.turnId, refinement });
    }
    const previous = turns[index - 1]?.pendingCard;
    const { confirmation } = turn;
    if (confirmation != null || turn.button === 'Да, построить') {
      check(object(confirmation) && object(previous) && turn.action === 'button' && turn.button === 'Да, построить' && turn.revisionId &&
        identifier(previous.id) && Number.isInteger(previous.version) && previous.version > 0 && plainHash(previous.groupsSha256) &&
        same(confirmation, { ...previous, sourceAttachmentIds: sourceIds }), `A different dimension card or source set was confirmed for ${key}.`);
    }
  }
  check(amended.length === refinements.length, `A component reference was not supplied in ${key}.`);
  return { hashes, turns, requestsToVerified, edits, amended };
}

function verifyReadback(inspected, turns, key) {
  const { captures } = inspected;
  const ready = turns.filter(turn => turn.revisionId);
  check(inspected.pass === true && empty(inspected.errors) && arrayOfObjects(captures) && ready.length > 0 && captures.length === ready.length,
    `No independent native and GLB readback for ${key}.`);
  const history = [], physicalById = new Map();
  for (const [index, turn] of ready.entries()) {
    const revision = turn.revisionId, number = index + 1, capture = captures[index];
    check(identifier(revision) && !physicalById.has(revision) && turn.status === 'ready' && turn.number === number,
      `Invalid or repeated revision for ${key}.`);
    const stamp = fields(capture, captureFields);
    const hasApproved = Object.hasOwn(capture, 'approvedSha256');
    if (hasApproved) stamp.approvedSha256 = capture.approvedSha256;
    // The independently read revision must identify the same bytes as the browser download.
    check(capture.nativeVerified === true && capture.glbVerified === true && stamp.khronosErrors === 0 && count(stamp.parts) && stamp.parts > 0 &&
      stamp.revisionId === revision && stamp.number === number && [stamp.b3dSha256, stamp.glbSha256, stamp.sceneSha256].every(plainHash) &&
      (!hasApproved || plainHash(stamp.approvedSha256)) && (!turn.confirmation || hasApproved) &&
      stamp.b3dSha256 === turn.sha256 && same(stamp, turn.capture),
    `The independent capture does not match the published revision bytes for ${key}.`);
    check(same(turn.preservedRevisions, history), `The previous revisions were not rechecked after a write for ${key}.`);
    history.push(fields(stamp, historyFields));
    physicalById.set(revision, capture);
  }
  return physicalById;
}

function verifyRefinements(amended, physicalById, key) {
  for (const { turnId, refinement } of amended) {
    const changed = refinement.result;
    const proof = physicalById.get(changed?.revisionId)?.refinement;
    check(proof?.turnId === turnId && proof.index === refinement.index && object(changed.scope) && Object.keys(changed.scope).length > 0 &&
      same(proof.scope, changed.scope), `Missing scoped component edit in ${key}.`);
  }
}

function verifyProjectedFeatures(fixture, physical, hashes, constructionMode) {
  const { key } = fixture;
  if (fixture.frozenProjection) {
    const projected = physical.photo ?? {};
    const measured = constructionMode ? constructionOk(projected) : photoOk(projected);
    check(measured && hashes.includes(projected.sourceSha256) && plainHash(fixture.frozenProjectionSha256) &&
      projected.fixtureSha256 === fixture.frozenProjectionSha256, `Source projection differs for ${key}.`);
    if (fixture.finishScan) {
      const finish = projected.finish ?? {};
      const expected = ['x', 'y'].flatMap(axis => fixture.finishScan[axis].map(point => [axis, point]));
      check(finish.pass === true && finish.sourceSha256 === projected.sourceSha256 && finish.glbSha256 === physical.glbSha256 &&
        Array.isArray(finish.palette) && finish.palette.length === fixture.finishScan.swatches.length &&
        arrayOfObjects(finish.lines) && same(finish.lines.map(line => [line.axis, line.cross]), expected) &&
        finish.lines.every(line => line.pass === true && fraction(line.boundaryFraction, 0, .01)),
      `Visible material bands do not match the source drawing for ${key}.`);
    }
  }
  const declaredRegions = Object.hasOwn(fixture, 'visibleProofRegions');
  check(!declaredRegions || fixture.visibleProof, `Missing signed visible regions for ${key}.`);
  if (fixture.visibleProof) {
    const visible = physical.visible ?? {};
    const { kind } = visible;
    let measures;
    if (kind === 'multi-region' || declaredRegions) measures = regionsOk(visible, fixture.visibleProofRegions, hashes, constructionMode);
    else if (constructionMode) measures = constructionOk(visible);
    else if (kind === 'partition') measures = fraction(visible.maxHorizontal, 0, .01) && fraction(visible.maxVertical, 0, .01);
    else measures = photoOk(visible);
    if (kind === 'rounded-drawers') measures = measures && visible.grip?.pass === true;
    if (kind === 'seated-cabinet') measures = measures && fraction(visible.maxHookFraction, 0, .01);
    check(visible.pass === true && measures && hashes.includes(visible.sourceSha256) && plainHash(fixture.visibleProofSha256) &&
      visible.fixtureSha256 === fixture.visibleProofSha256 && visible.b3dSha256 === physical.b3dSha256 && visible.glbSha256 === physical.glbSha256,
    `The independent visible-feature audit failed for ${key}.`);
  }
  check(mullionsOk(fixture, physical, hashes), `The engineering and optical mullion datums differ for ${key}.`);
}

function verifyConstruction(fixture, run, build, physical, hashes, constructionMode) {
  const { key } = fixture;
  if (fixture.nativeMaterials) {
    const material = physical.materialPackage ?? {};
    check(plainHash(material.sha256) && material.revisionId === build.revisionId && material.modelSha256 === physical.b3dSha256 &&
      material.assignedParts === physical.parts && same(fields(material, ['revisionId', 'bytes', 'sha256']), run.materialPackage),
    `Native appearance package does not match ${key}.`);
  }
  if (fixture.shelfProof) {
    const shelf = physical.shelf ?? {};
    check(shelf.pass === true && hashes.includes(shelf.sourceSha256) && plainHash(fixture.shelfProofSha256) &&
      shelf.fixtureSha256 === fixture.shelfProofSha256 && Array.isArray(shelf.expectedRows) && shelf.expectedRows.length > 0 &&
      same(shelf.perRow, shelf.expectedRows) && fraction(shelf.maxBoundaryFraction, 0, .01),
    `Shelf rows, dividers or visible positions differ for ${key}.`);
  }
  if (fixture.stereoProof) {
    const stereo = physical.stereo ?? {};
    const { views } = stereo;
    check(stereo.pass === true && stereo.report?.physical === true && plainHash(fixture.stereoProofSha256) &&
      stereo.fixtureSha256 === fixture.stereoProofSha256 && stereo.nativeSha256 === physical.b3dSha256 && stereo.glbSha256 === physical.glbSha256 &&
      arrayOfObjects(views) && views.length >= 2 && unique(views.map(view => view.sourceSha256)) && views.every(view =>
        view.pass === true && hashes.includes(view.sourceSha256) && (constructionMode ? constructionOk(view) : photoOk(view.contour))),
    `The physical assembly does not match all registered source views for ${key}.`);
  }
  if (fixture.compoundProof) {
    const proof = physical.compound ?? {};
    check(constructionMode && proof.policy === 'construction' && proof.pass === true && proof.physical?.pass === true &&
      plainHash(fixture.compoundProofSha256) && proof.fixtureSha256 === fixture.compoundProofSha256,
    `The exported compound assembly does not match the frozen references for ${key}.`);
    if (fixture.compoundConstruction?.length) {
      const expected = fixture.compoundConstruction.map(item => ({ id: item.id, type: item.type, pass: true }));
      check(arrayOfObjects(proof.constructionChecks) &&
        same(proof.constructionChecks.map(item => fields(item, ['id', 'type', 'pass'])), expected),
      `The native assembly lacks the signed component checks for ${key}.`);
    }
  }
  const b3d = run.artifacts?.b3d ?? {}, glb = run.artifacts?.glb ?? {};
  const measured = physical.measured?.checks;
  check(build.status === 'ready' && build.sha256 === b3d.sha256 && glb.sha256 === physical.glbSha256 && glb.standardErrors === 0 &&
    b3d.parts === glb.parts && glb.parts === physical.parts && Array.isArray(measured) && measured.length > 0 && same(physical.measured, run.measured),
  `No verified GLB/B3D and dimensions for ${key}.`);
}

function verifyReferenceEdits(fixture, run, edits, editTurns, previousHash, physicalById) {
  const { key } = fixture;
  for (const [index, edit] of edits.entries()) {
    const turn = editTurns[index];
    const proof = physicalById.get(turn.revisionId) ?? {};
    const scope = proof.scope ?? {};
    const { altered, added = 0 } = scope;
    const checks = proof.edit?.checks;
    check(turn.status === 'ready' && count(altered) && count(added) && altered + added > 0 &&
      same(proof.edit, turn.edit) && Array.isArray(checks) && checks.length > 0 && same(scope, turn.scope) && turn.sha256 !== previousHash,
    `A scoped edit was not independently verified for ${key}.`);
    previousHash = turn.sha256;
    if (edit.local) check(empty(turn.calls) && turn.ms > 0 && turn.ms <= localEditLimitMs, `Slow local edit for ${key}.`);
  }
  if (fixture.openDrawers) {
    const opened = run.individuallyOpened;
    check(Array.isArray(opened) && opened.length === 2 && opened.every(item => nonempty(item) && item.trim()) && unique(opened),
      `The individual drawer controls failed for ${key}.`);
  }
}

function verifyReferenceCase(run, fixture, inspected, timed, constructionMode) {
  const { key } = fixture;
  const { hashes, turns, requestsToVerified, edits, amended } = verifyReferenceInputs(run, fixture, timed);
  const physicalById = verifyReadback(inspected, turns, key);
  const build = turns[requestsToVerified - 1];
  const physical = physicalById.get(build.revisionId);
  check(physical, `No verified GLB/B3D and dimensions for ${key}.`);
  verifyRefinements(amended, physicalById, key);
  verifyProjectedFeatures(fixture, physical, hashes, constructionMode);
  verifyConstruction(fixture, run, build, physical, hashes, constructionMode);
  const constructionTurns = turns.slice(0, requestsToVerified);
  if (Object.hasOwn(fixture, 'visionRequired') ? fixture.visionRequired : true) {
    check(constructionTurns.some(turn => turn.calls.some(call => timed ? provenMaxObservation(call) :
      object(call) && call.providerId === 'opencode-go' && call.model === 'glm-5.3-flash' && call.status === 'completed' && call.operation)),
    `No real vision observation for ${key}.`);
  }
  verifyReferenceEdits(fixture, run, edits, turns.slice(requestsToVerified), build.sha256, physicalById);
  const active = constructionTurns.reduce((sum, turn) => sum + turn.ms, 0);
  check(active === run.activeMs && active > 0, `Missing active-time measurements for ${key}.`);
  const timing = timed ? verifiedBuildTimings(constructionTurns, key) : undefined;
  if (timing) check(Object.entries(timing).every(([field, value]) => count(run[field]) && run[field] === value),
    `The construction timing summary does not match the verified turns for ${key}.`);
  const application = timing?.applicationMs ?? active;
  if (fixture.maxBuildMs != null) check(Number.isInteger(fixture.maxBuildMs) && application < fixture.maxBuildMs,
    `The configured build time was exceeded for ${key}.`);
  return { application, timing };
}

export function verifyReferenceSuite(summary, manifestBytes, geometry) {
  const manifest = parseManifest(manifestBytes);
  const reference = summary?.references ?? {};
  const expected = manifest.cases ?? [];
  const actual = reference.cases ?? [], inspected = geometry?.results ?? [];
  const timed = summary?.schema === schemaCurrent;
  const constructionMode = geometry?.schema === 2 && geometry.policy === 'construction';
  check(manifest.version === 1 && arrayOfObjects(expected) && expected.length >= 13 &&
    expected.every(item => typeof item.key === 'string' && Array.isArray(item.files)) && unique(expected.map(item => item.key)),
  'Invalid configured furniture corpus.');
  check(arrayOfObjects(actual) && arrayOfObjects(inspected), 'Invalid reference acceptance records.');
  const expectedKeys = expected.map(item => item.key);
  check(reference.manifestSha256 === hexHash(manifestBytes) && same(actual.map(item => item.key), expectedKeys),
    'The reference acceptance did not use the complete configured furniture corpus.');
  check(typeof summary.releaseDigest === 'string' && summary.releaseDigest.startsWith('sha256:') && plainHash(summary.releaseDigest.slice(7)) &&
    geometry?.digest === summary.releaseDigest && geometry.manifestSha256 === reference.manifestSha256 && geometry.pass === true &&
    empty(geometry.errors) && same(inspected.map(item => item.key), expectedKeys), 'Independent CAD verification is missing for this release.');
  const projectIds = new Set(), times = [], measured = [];
  for (const [index, fixture] of expected.entries()) {
    const run = actual[index];
    check(identifier(run.projectId) && !projectIds.has(run.projectId), `Missing or reused QA project for ${fixture.key}.`);
    projectIds.add(run.projectId);
    const { application, timing } = verifyReferenceCase(run, fixture, inspected[index], timed, constructionMode);
    times.push(application);
    if (timing) measured.push(timing);
  }
  if (timed) {
    const timing = buildTimePercentiles(measured);
    const outcomes = reference.outcomes ?? {};
    check(same(outcomes.timing, timing) && Object.entries(timing.active).every(([key, value]) => outcomes[key] === value),
      'The reported browser percentiles differ from the verified construction timings.');
  }
  const suite = percentiles(times);
  check(suite.medianMs <= timeTargets.medianMs && suite.p95Ms <= timeTargets.p95Ms,
    'The reference furniture corpus exceeded its median or 95th percentile.');
}
