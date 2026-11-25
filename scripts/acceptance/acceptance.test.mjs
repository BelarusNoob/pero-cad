import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countFixtureDoors, decodePng, designPrompt, sketchName, wardrobeReferences, wardrobeSketch } from './fixtures.mjs';
import { inspectB3d, inspectGlb, inspectStudioPng, verifyScene } from './artifacts.mjs';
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
