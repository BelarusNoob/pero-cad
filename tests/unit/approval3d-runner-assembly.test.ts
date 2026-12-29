import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'vitest';
import { importApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { changeDrawerBoxes } from '../../apps/api/src/web/approval3d-drawer-box.js';
import { prepareRunnerAssembly, runnerCommand, runnerFingerprint } from '../../apps/api/src/web/approval3d-runner-assembly.js';
import { runnerIndex, runnerManifest, runnerTemplate } from '../../apps/api/src/web/approval3d-runner-manifest.js';
import { envelopeSample, makeEnvelopeFixture, manualEnvelope } from '../../packages/web-model/tests/approval-b3d-assembly-envelope-fixture.js';
import { hash, samples, items, manifest as example } from './approval3d-runner-assembly-fixture.js';

function bundle() {
  const data = Buffer.from(JSON.stringify(example));
  const manifest = runnerManifest(data);
  const bytes = Buffer.from(JSON.stringify({ version: 1, kind: 'drawer-runner-templates', releaseAllowed: false,
    manifestSha256: hash(data), items }));
  const index = runnerIndex(bytes);
  const assembly = { indexSha256: hash(bytes), index, manifest, samples: samples.map(s => Buffer.from(s.data)) };
  const templates = manifest.references.map(ref => runnerTemplate(index, manifest, ref));
  return { assembly, templates, async recheck() {} };
}

it('связывает оба образца с паспортом, индексом и карточками независимо от порядка подбора', () => {
  const library = bundle();
  const original = runnerFingerprint(library);
  library.templates.reverse();
  assert.equal(runnerFingerprint(library), original);
  assert.throws(() => runnerFingerprint({ ...library, assembly: undefined }));
  const { assembly } = library;
  assembly.indexSha256 = hash('Другой индекс');
  assert.notEqual(runnerFingerprint(library), original);
  assembly.samples[1][0] ^= 1;
  assert.throws(() => runnerFingerprint(library));
  assembly.samples[1][0] ^= 1;
  library.templates[0].box.depthMm++;
  assert.throws(() => runnerFingerprint(library));
});

it('при отказе экспортёра на подходящем коробе не раскрывает его ошибку и не возвращает отчёт', async () => {
  const library = bundle();
  const drawerBox = library.templates[0].box;
  const source = importApprovalRecipe({ kind: 'case', name: 'Тумба', size: [670, 790, 520], handle: 'knob',
    bands: [{ columns: [{ type: 'drawers', count: 2 }] }] });
  const { spec, scene, recipe } = changeDrawerBoxes(source, { drawerBox });
  const revision = JSON.parse(JSON.stringify({ spec, scene, recipe, requirements: { drawerBox } }));
  const context = { owner: 'employee:test', number: 2, projectId: randomUUID(), revisionId: randomUUID(),
    revision, decision: null };
  const reference = makeEnvelopeFixture(18);
  const kit = { id: 'example', label: 'Учебный узел', thicknessMm: 18, reference, referenceSha256: hash(reference),
    indexSha256: hash('kit'), sample: envelopeSample, offsets: { startMm: 55, endMm: 45 }, envelope: manualEnvelope };
  const provider = { allowed: () => true, async read() { return kit; } };
  const base = { version: 1, planSha256: hash('plan'), candidateSha256: hash('base'), kitId: kit.id,
    confirmed: true, materialConfirmed: true };
  const command = runnerCommand(JSON.stringify({ version: 1, ...items[0], base }), false);
  let attempts = 0;
  const fail = async () => { attempts++; throw new Error('private/example.b3d'); };
  await assert.rejects(prepareRunnerAssembly(context, provider, fail, library, command),
    { statusCode: 503, message: 'Экспортёр B3D временно недоступен. Повторите проверку позже.' });
  assert.equal(attempts, 1);
});
