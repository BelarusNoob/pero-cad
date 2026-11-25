import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countFixtureDoors, decodePng, designPrompt, sketchName, wardrobeReferences, wardrobeSketch } from './fixtures.mjs';
import { inspectB3d, inspectGlb, inspectStudioPng } from './artifacts.mjs';
import { acceptanceModel, aggregateProviderUsage, releaseProbeHeaders, verifyReceipt } from './browser/driver.mjs';

test('the rendered sketches differ in the leaf count and carry no textual answer', () => {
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
