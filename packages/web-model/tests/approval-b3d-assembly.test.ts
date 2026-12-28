import { it } from 'vitest';
import assert from 'node:assert/strict';
import { makeAssemblyFixture, assemblySample } from '../../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { jointJob } from '../../../scripts/acceptance/fixtures/approval-joints.mjs';
import { compareApprovalJoints } from '../src/approval-b3d-joints.js';
import { readJointModel } from '../src/approval-b3d-joint-model.js';
import { nativeValue } from '../src/native-artifact.js';

it('проверяет сетку выступающей головки и обе схемы осей с локальным смещением', () => {
  for (const thickness of [16, 18] as const) for (const secondaryStart of ['face', 'edge'] as const) {
    const bytes = makeAssemblyFixture({ thickness, secondaryStart, originZ: 2 });
    const job = jointJob(bytes);
    job.placements[0].entry = [52, 40, thickness];
    assert.deepEqual(job.placements[0].sample, assemblySample);
    const model = readJointModel(bytes, 1);
    assert.ok(model.meshes.has(1122));
    assert.equal(nativeValue(model.catalog.get(1122), 'MaxZ'), 2.5);
    const result = compareApprovalJoints(bytes, bytes, job);
    assert.equal(result.status, 'matched', JSON.stringify(result));
  }
});
