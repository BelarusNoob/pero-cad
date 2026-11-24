import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countFixtureDoors, decodePng, designPrompt, sketchName, wardrobeSketch } from './fixtures.mjs';
import { inspectB3d, inspectGlb, inspectStudioPng } from './artifacts.mjs';
import { releaseProbeHeaders, upstreamUnavailable, verifyReceipt } from './browser/driver.mjs';

test('the rendered sketches differ in the leaf count and carry no textual answer', () => {
  const a = wardrobeSketch(2), b = wardrobeSketch(3);
  assert.equal(countFixtureDoors(a), 2);
  assert.equal(countFixtureDoors(b), 3);
  assert.equal(sketchName, 'эскиз.png');
  assert.doesNotMatch(designPrompt, /(?:два|две|три|[23])\s+(?:фасад|створк)/u);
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
  assert.throws(() => inspectStudioPng(a), /output size/u);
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

test('the release probe is scoped to the exact production HTTPS origin', () => {
  assert.deepEqual(releaseProbeHeaders('https://cad.peromebel.by/api/web/session', 'test'), { 'X-Pero-Release-Probe': 'test' });
  for (const url of ['http://cad.peromebel.by/', 'https://cad.peromebel.by:444/',
    'https://cad.peromebel.by.external.invalid/', 'https://external.invalid/redirect'])
    assert.deepEqual(releaseProbeHeaders(url, 'test'), {});
});

test('the free model can only be retried after an explicit final upstream failure', () => {
  const attempt = (status, lastStatus, errorCode) => ({ create: { activity: { status },
    providerCalls: [{ status: 'failed', errorCode: 'PROVIDER_RATE_LIMIT' }, { status: lastStatus, errorCode }] } });
  assert.equal(upstreamUnavailable(attempt('error', 'failed', 'PROVIDER_RATE_LIMIT')), 'PROVIDER_RATE_LIMIT');
  assert.equal(upstreamUnavailable(attempt('error', 'failed', 'MODEL_UNAVAILABLE')), 'MODEL_UNAVAILABLE');
  assert.equal(upstreamUnavailable(attempt('error', 'completed')), undefined);
  assert.equal(upstreamUnavailable(attempt('ready', 'failed', 'PROVIDER_RATE_LIMIT')), undefined);
  assert.equal(upstreamUnavailable(attempt('error', 'failed', 'MODEL_INVALID')), undefined);
});
