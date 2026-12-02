import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadB3dMatrix, parseB3dMatrix, runB3dMatrix, verifyB3dCaseScene } from './cad-b3d-matrix.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const bytes = Buffer.from('Контрольный образец BZ85');
const privateName = 'Частное имя заказа.b3d';
const frame = [[0, 0], [1, 0], [1, 1], [0, 1]];
const profile = {
  path: frame.map((start, index) => ({ type: 'line', start, end: frame[(index + 1) % frame.length] })),
  profile: [[0, 0], [1, 0], [1, 3.9648], [0, 3.9648]],
};
const fixture = {
  id: 'shelf-native', file: privateName, bytes: bytes.length, sha256: hash(bytes),
  provenance: { kind: 'native', appVersion: '25.17' },
  expected: {
    parts: 1, boundsMm: [799.871, 380.282, 19], panels: 1, solids: 0, groups: 2, nestedGroups: 1,
    bentPanels: 0, holes: 1, milling: 1, motions: { door: 0, drawer: 1, estimated: 1 },
    warnings: { UNSUPPORTED_B3D_EDGE_TREATMENTS: 2 },
    details: [{ partId: 'b3d-1', kind: 'panel', holes: 1, edges: 1, milling: 1, millingDepthMm: 3.9648, closedPathSegments: 4 }],
  },
};
const scene = {
  units: 'mm', bounds: { min: [3, 5, 1], max: [802.88, 385.282, 20] },
  panels: [{ id: 'b3d-1', name: 'Частное название панели', holes: [{}], edges: [{}], milling: [profile] }],
  solids: [], groups: [{ id: 'outer' }, { id: 'inner', parentId: 'outer' }],
  motions: [{ id: 'drawer', kind: 'drawer' }], estimatedMotionIds: ['drawer'],
  importWarnings: [{ partId: 'b3d-1', code: 'UNSUPPORTED_B3D_EDGE_TREATMENTS', count: 2 }],
};

test('проверяет версию, безопасные идентификаторы, хеш и определённые проверки', () => {
  const manifest = { version: 1, cases: [fixture] };
  assert.equal(parseB3dMatrix(manifest).cases[0].id, fixture.id);
  assert.throws(() => parseB3dMatrix({ ...manifest, version: 2 }), /верси/iu);
  assert.throws(() => parseB3dMatrix({ ...manifest, cases: [fixture, fixture] }), /повтор/iu);
  for (const patch of [
    { file: '../fixture.b3d' }, { file: 'C:/fixtures/model.b3d' }, { sha256: 'abc' },
    { id: 'Имя клиента' }, { expected: { ...fixture.expected, bogus: true } },
    { expected: { ...fixture.expected, boundsMm: [1, 0, 1] } },
  ]) assert.throws(() => parseB3dMatrix({ ...manifest, cases: [{ ...fixture, ...patch }] }), /образ|проверк/iu);
});

async function localMatrix(t, testCase, observation = { sourceSha256: fixture.sha256, version: '25.17' }) {
  const directory = await mkdtemp(join(tmpdir(), 'pero-b3d-matrix-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, privateName);
  await writeFile(file, bytes);
  const sourceProof = Buffer.from(JSON.stringify(observation));
  await writeFile(join(directory, 'native-proof.json'), sourceProof);
  const manifest = join(directory, 'fixtures.json');
  await writeFile(manifest, JSON.stringify({
    version: 1,
    cases: [{ ...testCase, provenance: { ...testCase.provenance, proof: { file: 'native-proof.json', sha256: hash(sourceProof) } } }],
  }));
  return { manifest, file };
}

test('проверяет байты файла и связывает нативное наблюдение с тем же SHA', async t => {
  const { manifest, file } = await localMatrix(t, fixture);
  const loaded = await loadB3dMatrix(manifest);
  assert.equal(loaded.cases[0].provenance.proofVerified, true);
  assert.equal(loaded.cases[0].path, await realpath(file));
  await writeFile(file, Buffer.alloc(bytes.length, 0x7f));
  await assert.rejects(loadB3dMatrix(manifest), /SHA-256/u);
});

test('записывает версию формата нативного исходника без версии приложения', async t => {
  const native = { ...fixture, provenance: { kind: 'native', documentVersion: '25.17' } };
  assert.equal(parseB3dMatrix({ version: 1, cases: [native] }).cases[0].provenance.appVersion, undefined);
  assert.throws(() => parseB3dMatrix({ version: 1, cases: [{ ...native,
    provenance: { ...native.provenance, kind: 'native-resave' },
  }] }), /верси/iu);
  const { manifest } = await localMatrix(t, native);
  const { cases } = await loadB3dMatrix(manifest);
  assert.equal(cases[0].provenance.documentVersion, '25.17');
  assert.equal(cases[0].provenance.appVersion, undefined);
  assert.equal(cases[0].provenance.proofVerified, true);
});

const resaved = { ...fixture, provenance: { kind: 'native-resave', appVersion: '10.6.2.25670' } };
const resaveObservation = { editedSha256: fixture.sha256, version: resaved.provenance.appVersion };

test('пересохранённому образцу нужен явный непротиворечивый успех нативного прогона', async t => {
  for (const outcome of [
    { status: 'BLOCKED_EXTERNAL' }, { status: 'not-run' }, {}, { ok: false }, { status: 'passed', ok: false },
    { status: 'not-run', ok: true }, { status: null, ok: true },
  ]) {
    const { manifest } = await localMatrix(t, resaved, { ...resaveObservation, ...outcome });
    await assert.rejects(loadB3dMatrix(manifest), /протокол.*успех/iu);
  }
  for (const outcome of [{ status: 'passed' }, { ok: true }, { status: 'passed', ok: true }]) {
    const { manifest } = await localMatrix(t, resaved, { ...resaveObservation, ...outcome });
    assert.equal((await loadB3dMatrix(manifest)).cases[0].provenance.proofVerified, true);
  }
});

test('протокол пересохранения связывает именно проверяемую копию и версию БАЗИС', async t => {
  for (const observation of [
    { status: 'passed', editedSha256: '0'.repeat(64), originalSha256: fixture.sha256, version: resaved.provenance.appVersion },
    { status: 'passed', originalSha256: fixture.sha256, version: resaved.provenance.appVersion },
    { ...resaveObservation, status: 'passed', version: '10.6.2.25671' },
  ]) {
    const { manifest } = await localMatrix(t, resaved, observation);
    await assert.rejects(loadB3dMatrix(manifest), /протокол.*SHA-256.*верси/iu);
  }
  const { manifest } = await localMatrix(t, resaved, {
    ok: true, sourceSha256: fixture.sha256, appVersion: resaved.provenance.appVersion,
  });
  assert.equal((await loadB3dMatrix(manifest)).cases[0].provenance.proofVerified, true);
});

test('проверяет число деталей, габариты, группы, движения и свойства выбранной панели', () => {
  assert.deepEqual(verifyB3dCaseScene(scene, fixture.expected).warnings, { UNSUPPORTED_B3D_EDGE_TREATMENTS: 2 });
  assert.throws(() => verifyB3dCaseScene({ ...scene, bounds: { min: [3, 5, 1], max: [803, 385.282, 20] } }, fixture.expected), /габарит/iu);
  assert.throws(() => verifyB3dCaseScene({ ...scene, importWarnings: [] }, fixture.expected), /предупреждени/iu);
  assert.throws(() => verifyB3dCaseScene({ ...scene, panels: [{ ...scene.panels[0], edges: [] }] }, fixture.expected), /кром/iu);
  assert.throws(() => verifyB3dCaseScene({ ...scene, motions: [] }, fixture.expected), /движени/iu);
  assert.throws(() => verifyB3dCaseScene(scene, { ...fixture.expected, details: [{ partId: 'wrong', kind: 'panel', milling: 1 }] }),
    /детал/iu);
  const openPath = structuredClone(scene);
  openPath.panels[0].milling[0].path[0].end = [1.01, 0];
  assert.throws(() => verifyB3dCaseScene(openPath, fixture.expected), /замкну/iu);
});

test('использует контрольное имя и сохраняет отчёт без приватного пути или ошибки браузера', async t => {
  const { manifest } = await localMatrix(t, fixture);
  const matrix = await loadB3dMatrix(manifest);
  await assert.rejects(runB3dMatrix({ matrix, baseUrl: 'https://cad.peromebel.by' }), /стенд|staging/u);
  let received;
  const value = await runB3dMatrix({ matrix, baseUrl: 'http://127.0.0.1:8787', runImport: async options => {
    received = options;
    throw new Error('Внутренняя ошибка ' + privateName);
  } });
  assert.equal(received.fixtureId, fixture.id);
  assert.equal(received.file.endsWith('/' + fixture.id + '.b3d') || received.file.endsWith('\\' + fixture.id + '.b3d'), true);
  assert.equal(received.sha256, fixture.sha256);
  assert.equal(value.status, 'failed');
  assert.equal(value.cases[0].id, fixture.id);
  assert.equal(JSON.stringify(value).includes(privateName), false);
});
