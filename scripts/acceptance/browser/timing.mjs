import assert from 'node:assert/strict';

export const acceptanceSchema = 3;
export const referenceTimingTargets = { medianMs: 60_000, p95Ms: 120_000 };
export const localEditLimitMs = 5_000;

const count = value => Number.isSafeInteger(value) && value >= 0;
const realGlm = call => call.providerId === 'opencode-go' && (call.modelId ?? call.model) === 'glm-5.3-flash';
const fatal = new Set(['PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT', 'PROVIDER_MODEL_MISMATCH', 'RECEIPT_UNAVAILABLE']);

function milliseconds(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value)) return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : NaN;
}

export function provenMaxObservation(call) {
  return realGlm(call) && call.reasoningEffort === 'max' && call.status === 'completed' &&
    call.validation === 'command-validated' && typeof call.operation === 'string' &&
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(call.operation) && call.errorCode == null;
}

/** The monotonic provider duration ends before local validation. Charge the
 * union of evidenced request windows inside this browser action only. */
export function measureTurnTime(wallMs, startedAt, calls, { real = true } = {}) {
  const start = milliseconds(startedAt);
  assert.ok(count(wallMs) && Number.isFinite(start) && Array.isArray(calls), 'Missing browser timing or provider ledger.');
  const end = start + wallMs;
  const intervals = [];
  const ids = new Set();
  for (const call of real ? calls : []) {
    assert.ok(call && realGlm(call) && call.reasoningEffort === 'max', 'Every live GLM attempt must report effective max reasoning.');
    assert.ok(typeof call.id === 'string' && call.id && !ids.has(call.id), 'Missing or repeated provider attempt identity.');
    ids.add(call.id);
    assert.ok(call.status === 'completed' && call.errorCode == null ||
      call.status === 'failed' && typeof call.errorCode === 'string' && call.errorCode && !fatal.has(call.errorCode),
    'The provider ledger contains an unfinished or fatal attempt.');
    const registered = milliseconds(call.startedAt), finished = milliseconds(call.finishedAt);
    assert.ok(Number.isFinite(registered) && count(call.durationMs) && finished >= registered &&
      call.durationMs <= finished - registered + 1, 'Missing or inconsistent provider transport timing.');
    const left = Math.max(start, finished - call.durationMs), right = Math.min(end, finished);
    if (right > left) intervals.push([left, right]);
  }
  intervals.sort(([a], [b]) => a - b);
  let glmWaitMs = 0, last = start;
  for (const [left, right] of intervals) {
    glmWaitMs += Math.max(0, right - Math.max(last, left));
    last = Math.max(last, right);
  }
  return { startedAt, wallMs, glmWaitMs, applicationMs: wallMs - glmWaitMs };
}

export function measureBuildTime(turns) {
  assert.ok(turns.length, 'No measured construction turns.');
  const timings = turns.map(turn => turn.timing);
  const starts = timings.map(timing => milliseconds(timing.startedAt));
  const wallMs = starts.at(-1) - starts[0] + timings.at(-1).wallMs;
  const activeMs = timings.reduce((sum, timing) => sum + timing.wallMs, 0);
  const glmWaitMs = timings.reduce((sum, timing) => sum + timing.glmWaitMs, 0);
  assert.ok(count(wallMs) && activeMs > 0 && wallMs + 1 >= activeMs &&
    starts.slice(1).every((start, i) => starts[i] + timings[i].wallMs <= start + 1), 'The construction timing windows overlap.');
  return { wallMs, activeMs, glmWaitMs, applicationMs: activeMs - glmWaitMs };
}

export function buildTimePercentiles(cases) {
  const summarize = field => {
    const sorted = cases.map(item => item[field]).sort((a, b) => a - b);
    return { medianMs: sorted[Math.ceil(sorted.length / 2) - 1] ?? null, p95Ms: sorted[Math.ceil(95 * sorted.length / 100) - 1] ?? null };
  };
  return { wall: summarize('wallMs'), active: summarize('activeMs'), glmWait: summarize('glmWaitMs'),
    application: summarize('applicationMs'), targets: referenceTimingTargets };
}

export function checkBuildTime(entry, limit) {
  if (limit == null) return;
  assert.ok(count(limit) && entry.applicationMs < limit,
    `Application took ${entry.applicationMs} ms (${entry.activeMs} ms active, ${entry.glmWaitMs} ms waiting for max GLM). Expected under ${limit} ms.`);
}

export function checkSuiteTime(timing) {
  assert.ok(timing.application.medianMs !== null && timing.application.p95Ms !== null &&
    timing.application.medianMs <= referenceTimingTargets.medianMs && timing.application.p95Ms <= referenceTimingTargets.p95Ms,
  'The reference suite exceeded its application-time budget after deducting measured max GLM waiting.');
}
