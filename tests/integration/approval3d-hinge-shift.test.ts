import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readTree } from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import { field } from '../../packages/web-model/src/approval-b3d-assembly-layout.js';
import { nativeChild, nativeProperties, nativeValue } from '../../packages/web-model/src/native-artifact.js';
import {
  envelopeSample, makeEnvelopeFixture, manualEnvelope,
} from '../../packages/web-model/tests/approval-b3d-assembly-envelope-fixture.js';
import type { ApprovalScene } from '../../scripts/approval3d/geometry.mjs';
import { cadWebEnabled, useCadWebFixture } from './cad-web-fixture.js';

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const reference = makeEnvelopeFixture(18);
const kit = {
  id: 'example-18', label: 'Учебный узел', indexSha256: 'a'.repeat(64), thicknessMm: 18,
  reference, referenceSha256: hash(reference), sample: envelopeSample,
  offsets: { startMm: 55, endMm: 45 }, envelope: manualEnvelope,
};
const importSpec = {
  name: 'Шкаф с двумя дверями', size: [720, 1280, 450],
  cabinets: [{ id: 'box', thickness: 18, handle: 'bar', sections: [
    { rows: [{ kind: 'drawer', count: 2 }] },
    { rows: [{ kind: 'door', hinge: 'pair', angle: Math.PI / 3, handle: 'none' }] },
  ] }],
};

function checkMotions(bytes: Buffer, scene: ApprovalScene) {
  const { document, tags } = readTree(bytes);
  const groups = field(field(document, 'Model').children[0], 'Objs').children;
  expect(groups.filter(group => nativeChild(group, 'Anim'))).toHaveLength(4);
  for (const motion of scene.motions) {
    const group = groups.find(g => nativeProperties(g).get('PERO_GROUP_ID') === 'motion.' + motion.id)!;
    const anim = field(group, 'Anim');
    const fields = anim.children.map(child => [child.name, tags.get(child)]);
    const common = [['AnimType', 3], ['AxisStart', 0], ['AxisEnd', 0]];
    const axis = (name: string) => field(anim, name).children.map(c => Number(c.value));
    const start = axis('AxisStart'), end = axis('AxisEnd');
    if (motion.kind === 'slide') {
      expect(fields).toEqual(common);
      expect(nativeValue(anim, 'AnimType')).toBe(2);
      expect(end).toEqual(start.map((v, i) => v + motion.delta[i]));
    } else {
      expect(fields).toEqual([...common, ['Limit', 5], ['Shift', 5]]);
      expect(nativeValue(anim, 'AnimType')).toBe(1);
      expect(nativeValue(anim, 'Shift')).toBe(0);
      expect(nativeValue(anim, 'Limit')).toBeCloseTo(60, 10);
      for (const [x, , z] of [start, end]) expect([x, z]).toEqual([motion.pivot[0], motion.pivot[2]]);
      expect(Math.sign(end[1] - start[1])).toBe(Math.sign(motion.angle));
    }
  }
}

describe.skipIf(!cadWebEnabled)('Открывание дверей в B3D через HTTP и PostgreSQL', () => {
  const { resources, callPlannerModel } = useCadWebFixture({
    allowed: owner => owner === 'employee:alice', read: async () => kit,
  });

  it('выдаёт эскиз и проверочную сборку с нулевым сдвигом обеих дверей и прежним ходом ящиков', async () => {
    const { httpOrigin, alice } = resources();
    const root = httpOrigin + '/api/web/approval3d';
    const headers = { cookie: alice };
    async function request(url: string, body?: object) {
      const response = await fetch(url, body ? {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify(body),
      } : { headers });
      expect(response.status).toBe(200);
      return response;
    }
    const { project } = await (await request(root + '/turn', { importSpec })).json();
    const path = root + '/projects/' + project.id + '/revisions/' + project.currentId;
    const scene: ApprovalScene = project.revision.scene;
    expect(scene.motions.filter(m => m.kind === 'hinge').map(m => m.angle).sort((a, b) => a - b))
      .toEqual([-Math.PI / 3, Math.PI / 3]);
    const sketch = Buffer.from(await (await request(path + '/sketch.b3d')).arrayBuffer());
    const report = await (await request(path + '/production/prepare', { version: 1 })).json();
    expect(report).toMatchObject({ status: 'review', releaseAllowed: false, drawers: 2, doors: 2 });
    const copy = await request(path + '/production/copy.b3d', {
      version: 1, planSha256: report.planSha256, candidateSha256: report.candidateSha256,
      kitId: kit.id, confirmed: true, materialConfirmed: true,
    });
    const assembly = Buffer.from(await copy.arrayBuffer());
    expect(hash(assembly)).toBe(report.candidateSha256);
    checkMotions(sketch, scene);
    checkMotions(assembly, scene);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });
});
