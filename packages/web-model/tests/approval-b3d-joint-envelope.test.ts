import assert from 'node:assert/strict';
import { it } from 'vitest';
import { projectEnvelopeGeometry } from '../src/approval-b3d-joint-envelope.js';
import { checkJointGeometry } from '../src/approval-b3d-joint-geometry.js';
import { readJointModel } from '../src/approval-b3d-joint-model.js';
import { envelopeSample as sample, makeEnvelopeFixture, manualEnvelope as envelope } from './approval-b3d-assembly-envelope-fixture.js';

it('проверяет проникновение в торец и не подменяет длину крепежа глубиной канала', () => {
  const model = readJointModel(makeEnvelopeFixture(), 1);
  for (const insertionMm of [16, 16 + 1e-10, 40.5 + 1e-10, 40.501])
    assert.throws(() => projectEnvelopeGeometry(model, { sample, envelope: { ...envelope, insertionMm } }), /глубин/iu);
  for (const insertionMm of [16.5, 40.5]) {
    const { localEnvelope, projection } = projectEnvelopeGeometry(model, {
      sample, envelope: { ...envelope, insertionMm, diameterMm: 4.5 },
    });
    assert.deepEqual(localEnvelope.entered, { min: [0, -2.25, -2.25], max: [insertionMm, 2.25, 2.25] });
    assert.deepEqual(localEnvelope.combined, localEnvelope.catalog);
    assert.deepEqual(projection.envelopes.get(sample.ownerUid), localEnvelope.combined);
  }
});

it('ограничивает габарит только выбранным образцом и проверяет обе границы по толщине', () => {
  const model = readJointModel(makeEnvelopeFixture(), 1);
  const original = structuredClone(model.projection.envelopes);
  const { projection } = projectEnvelopeGeometry(model, { sample, envelope });
  assert.equal(projection.envelopes.get(sample.ownerUid)!.max[1], 5.25);
  const other = sample.ownerUid + 1;
  assert.deepEqual(projection.envelopes.get(other), original.get(other));
  assert.deepEqual(model.projection.envelopes, original);
  assert.throws(() => projectEnvelopeGeometry(model, { sample, envelope: { ...envelope, diameterMm: 16 } }), /торца/u);
  assert.throws(() => projectEnvelopeGeometry(model, { sample, envelope: { ...envelope, projectionMm: 1_000_000 } }));
});

it('в образце блокирует касание скругления и удалённую помеху только в расширенном проходе', () => {
  const model = readJointModel(makeEnvelopeFixture(), 1);
  model.projection.obstacles.push({ uid: 55, min: [40.25, 39, 700], max: [41, 41, 701] });
  assert.equal(checkJointGeometry(model.projection, sample).status, 'matched');
  assert.throws(() => projectEnvelopeGeometry(model, { sample, envelope }), /тела 55/u);
  model.projection.obstacles.length = 0;
  model.projection.panels.find(p => p.uid === sample.faceUid)!.min = [28, 33, 0];
  model.projection.corners.set(sample.faceUid, 7);
  assert.equal(checkJointGeometry(model.projection, sample).status, 'matched');
  assert.throws(() => projectEnvelopeGeometry(model, { sample, envelope }), /пласти/u);
});
