import { it } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sketchGeometry } from '../../../apps/api/src/web/approval3d-sketch-geometry.js';
import { makeAssemblyFixture } from '../../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { writeJointAssembly } from '../src/approval-b3d-assembly.js';
import { encodeTree, readTree, type Tags } from '../src/approval-b3d-assembly-codec.js';
import { field } from '../src/approval-b3d-assembly-layout.js';
import { attachApprovalMotions } from '../src/approval-b3d-motion.js';
import { installRunnerAssembly, verifyRunnerAssembly, type RunnerAssemblyInput } from '../src/approval-b3d-runner.js';
import { readRunnerSample } from '../src/approval-b3d-runner-sample.js';
import type { Measurement } from '../src/approval-b3d-runner-types.js';
import { nativeChild, nativeFrame, nativeProperties, nativeValue, readNativeApprovalModel, type NativeNode } from '../src/native-artifact.js';
import type { Vec3 } from '../src/spec.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';
import { sampleFixture } from './studio-runner-native-fixture.js';

const sqrt = Math.SQRT1_2;
const rust = hasB3dExporter ? it : it.skip;
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function fixture(): RunnerAssemblyInput {
  const scene: RunnerAssemblyInput['scene'] = { name: 'Комод', size: [600, 500, 450], materials: { base: { color: '#887766' } },
    assumptions: [], questions: [], dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'confirmed' },
    parts: [], motions: [] };
  const measurements: Measurement[] = [];
  function panel(id: string, center: Vec3, size: Vec3, motion?: string) {
    scene.parts.push({ id, name: 'Панель', center, size, motion, material: 'base' });
  }
  panel('c.left', [9, 250, 203], [18, 500, 394]);
  panel('c.right', [591, 250, 203], [18, 500, 394]);
  panel('c.back', [300, 250, 3], [600, 500, 6]);
  panel('c.base', [300, 9, 203], [564, 18, 394]);
  panel('c.top', [300, 491, 203], [564, 18, 394]);
  for (const i of [1, 2]) {
    const id = 'c.s1.r' + i, y = 55 + (i - 1) * 210;
    scene.motions.push({ id, name: 'Ящик ' + i, kind: 'slide', delta: [0, 0, 240] });
    panel(id + '.face', [300, y + 80, 413], [594, 200, 18], id);
    panel(id + '.left', [35, y + 70, 264], [14, 140, 280], id);
    panel(id + '.right', [565, y + 70, 264], [14, 140, 280], id);
    panel(id + '.back', [300, y + 75, 131], [516, 130, 14], id);
    panel(id + '.bottom', [300, y + 16, 271], [516, 12, 266], id);
    scene.parts.push({ id: id + '.handle', name: 'Ручка', center: [300, y + 80, 432], size: [20, 20, 20],
      motion: id, role: 'handle', material: 'base', shape: i === 1 ? 'sphere' : 'box' });
    measurements.push({ motionId: id, leftSupportId: 'c.left', rightSupportId: 'c.right', rearId: 'c.back',
      facadeId: id + '.face', widthMm: 564, depthMm: 394, wallHeightMm: 140, origin: [18, y, 400],
      workingBottomMm: y - 15, workingTopMm: y + 160, supportThicknessMm: [18, 18], proposedClipOffsetZMm: 4 });
  }
  scene.motions.push({ id: 'door', name: 'Створка', kind: 'hinge', pivot: [610, 250, 400], angle: Math.PI / 2 });
  panel('door.face', [710, 250, 401], [200, 470, 18], 'door');
  const sketch = exportB3dBytesForTest(sketchGeometry(scene).scene);
  const raw = writeJointAssembly(sketch, makeAssemblyFixture(), [
    { ownerUid: 800, fastId: 1122, frame: { origin: [0, 9, 50], rotation: [0, -sqrt, 0, sqrt] } },
  ]);
  return { ...sampleFixture(), scene, measurements, base: attachApprovalMotions(raw, scene, 'assembly') };
}

function parts(root: NativeNode): NativeNode[] {
  return [root, ...(nativeChild(root, 'Objs')?.children ?? []).flatMap(parts)];
}
const byName = (list: NativeNode[], name: string) => list.find(n => nativeValue(n, 'Name') === name)!;

it('отклоняет контейнеры вместо скалярных полей нового образца даже с обновлённым паспортом', () => {
  const accepted: string[] = [];
  for (const key of ['Mat', 'Name', 'Rw', 'Color', 'SalonType', 'Anim']) {
    const input = sampleFixture();
    assert.equal(readRunnerSample(input).entries.size, 4);
    const tags: Tags = new WeakMap(), sections: NativeNode[] = [];
    const { model } = readNativeApprovalModel(input.sample, s => sections.push(s), true, tags);
    const list = parts(model.children[0]);
    const mesh = byName(list, 'left fixedRail'), mount = byName(list, 'left supportNear');
    const target = key === 'Rw' ? field(field(mesh, 'Trans'), 'Rw') :
      key === 'Anim' ? field(mesh, 'Mat') : field(['Color', 'SalonType'].includes(key) ? mount : mesh, key);
    target.value = undefined;
    tags.set(target, 0);
    if (key === 'Anim') target.children.push(field(byName(list, 'drawer'), 'Anim'));
    input.sample = encodeTree({ header: sections[0], document: sections[1], tags });
    input.ref.bytes = input.sample.length;
    input.ref.sha256 = sha(input.sample);
    try { readRunnerSample(input); accepted.push(key); } catch { /* Ожидаемый отказ. */ }
  }
  assert.deepEqual(accepted, []);
});

rust('прикрепляет обе стороны ко всем ящикам, выдвигает ступени раздельно и компенсирует позу короба', () => {
  const input = fixture(), before = [sha(input.base), sha(input.sample)];
  const result = installRunnerAssembly(input);
  assert.deepEqual(result, installRunnerAssembly(input));
  const { closed, open, ...counts } = result;
  assert.deepEqual(counts, { drawers: 2, meshes: 36, runnerAxes: 12, carcassAxes: 2 });
  for (const pose of ['closed', 'open'] as const) {
    const bytes = result[pose], tree = readTree(bytes), list = field(tree.document, 'Model').children.flatMap(parts);
    const opened = pose === 'open';
    verifyRunnerAssembly(input, pose, bytes);
    assert.throws(() => verifyRunnerAssembly(input, opened ? 'closed' : 'open', bytes));
    assert.deepEqual(encodeTree(tree), bytes);
    assert.equal(new Set(list.map(n => nativeValue(n, 'ID'))).size, list.length);
    const hinges = list.filter(n => nativeChild(n, 'Anim'));
    assert.equal(hinges.length, 1);
    assert.equal(nativeProperties(hinges[0]).get('PERO_GROUP_ID'), 'motion.door');
    assert.equal(nativeValue(field(hinges[0], 'Anim'), 'Limit'), 90);
    const shift = field(field(hinges[0], 'Anim'), 'Shift');
    assert.equal(tree.tags.get(shift), 5);
    assert.equal(shift.value, 0);
    assert.equal(list.filter(n => nativeValue(n, 'Type') === 8100).length, 8);
    assert.equal(field(tree.document, 'FurnList').children.length, 9);
    assert.equal(nativeFrame(byName(list, 'middle')).origin[2], opened ? 125 : 0);
    assert.equal(nativeFrame(byName(list, 'drawer')).origin[2], opened ? 115 : 0);
    assert.deepEqual(nativeFrame(byName(list, 'right clip')).origin, [555, 8, -76]);
    assert.deepEqual(nativeFrame(byName(list, 'left clip')).origin, [6, 8, -76]);
    assert.deepEqual(nativeFrame(byName(list, 'left rearHook')).origin, [35.5, 23.5, -276.5]);
    const attached = field(byName(list, 'drawer'), 'Objs').children.at(-1)!;
    assert.deepEqual(nativeFrame(attached).origin, [-18, -55, -400]);
    assert.equal(nativeProperties(attached).get('PERO_GROUP_ID'), 'motion.c.s1.r1');
    assert.equal(field(attached, 'Objs').children.length, 6);
  }
  assert.deepEqual([sha(input.base), sha(input.sample)], before);
});

rust('требует явного нуля двери и на входе, и в обеих позах с направляющими', () => {
  const input = fixture(), result = installRunnerAssembly(input);
  function withoutShift(bytes: Buffer) {
    const tree = readTree(bytes);
    const door = field(tree.document, 'Model').children.flatMap(parts)
      .find(n => nativeProperties(n).get('PERO_GROUP_ID') === 'motion.door')!;
    const anim = field(door, 'Anim');
    anim.children = anim.children.filter(c => c.name !== 'Shift');
    return encodeTree(tree);
  }
  const old = { ...input, base: withoutShift(input.base) };
  assert.throws(() => installRunnerAssembly(old));
  for (const pose of ['closed', 'open'] as const) {
    const altered = withoutShift(result[pose]);
    assert.throws(() => verifyRunnerAssembly(input, pose, altered));
    assert.throws(() => verifyRunnerAssembly(old, pose, altered));
  }
});

rust('отклоняет изменения обеих поз, включая прежние крепления, отделку, ссылки и типы', () => {
  const input = fixture(), result = installRunnerAssembly(input);
  for (const pose of ['closed', 'open'] as const) {
    for (const change of ['shift', 'axis', 'link', 'old', 'finish', 'motion', 'tag', 'mesh', 'catalog', 'handle', 'id', 'hinge', 'tiny', 'replay', 'owner']) {
      const tree = readTree(result[pose]), model = field(tree.document, 'Model'), list = model.children.flatMap(parts);
      const n = (name: string) => byName(list, name);
      const mount = n('left supportFar');
      const panel = list.find(v => nativeValue(v, 'Type') === 4002)!;
      const entries = field(tree.document, 'FurnList').children;
      switch (change) {
        case 'shift': field(field(n('right damper'), 'Trans'), 'X').value = 1; break;
        case 'axis': field(field(mount, 'Trans'), 'Y').value = 3; break;
        case 'link': field(mount, 'FastID').value = nativeValue(n('right supportFar'), 'FastID'); break;
        case 'old': model.children.pop(); break;
        case 'finish': field(panel, 'Mat').value = 'Плита'; break;
        case 'motion': field(field(n('middle'), 'Trans'), 'Z').value = 240; break;
        case 'tag': tree.tags.set(field(mount, 'Color'), 4); break;
        case 'mesh': field(n('right insert'), 'TriData').value = Buffer.alloc(7); break;
        case 'catalog': field(field(entries[1], 'Holes').children[0], 'Depth').value = 3; break;
        case 'handle': field(field(n('drawer'), 'Objs').children.at(-1)!, 'Objs').children.pop(); break;
        case 'id': field(mount, 'ID').value = 800; break;
        case 'owner': field(field(entries[0], 'Holes').children[0], 'Radius').value = 0.1; break;
        case 'hinge': field(field(list.find(v => nativeChild(v, 'Anim'))!, 'Anim'), 'Limit').value = 65; break;
        case 'replay': n('drawer').children.splice(5, 0, field(list.find(v => nativeChild(v, 'Anim'))!, 'Anim')); break;
        case 'tiny': field(field(n('middle'), 'Trans'), 'X').value = 1e-10; break;
      }
      const changed = encodeTree(tree);
      assert.throws(() => verifyRunnerAssembly(input, pose, changed), change);
    }
  }
});

rust('не выходит за бюджет узлов, объём файла и диапазон свободных идентификаторов', () => {
  const input = fixture();
  const many = Array.from({ length: 400 }, (_, i) => ({ ...input.measurements[0], motionId: 'c.s1.r' + (i + 1) }));
  const motions = many.map(({ motionId: id }) => ({ ...input.scene.motions[0], id }));
  assert.throws(() => installRunnerAssembly({ ...input, measurements: many, scene: { ...input.scene, motions } }));
  assert.throws(() => installRunnerAssembly({ ...input, sample: Buffer.alloc(2 * 1024 * 1024 + 1) }));
  const tree = readTree(input.base);
  field(field(tree.document, 'Model').children.at(-1)!, 'ID').value = 0x7fff_ffff;
  assert.throws(() => installRunnerAssembly({ ...input, base: encodeTree(tree) }));
});

rust('не принимает ось вне габарита зацепа своей стороны, даже если канал целиком в задней стенке', () => {
  const input = fixture();
  for (const change of ['swap', 'height', 'depth']) {
    const altered = sampleFixture(leaves => {
      const [left, right] = leaves.filter(n => n.type === 3001 && n.role === 'rearAxis');
      assert.ok(left.type === 3001 && right.type === 3001);
      if (change === 'swap') {
        const x = left.entry[0];
        left.entry[0] = left.end[0] = right.entry[0];
        right.entry[0] = right.end[0] = x;
      } else {
        const hook = leaves.find(n => n.role === 'rearHook' && n.side === 'left');
        assert.ok(hook?.type === 10000);
        const k = change === 'height' ? 1 : 2;
        hook.origin[k] -= 4;
        hook.bounds.max[k] -= 4;
      }
    });
    assert.equal(readRunnerSample(altered).entries.size, 4);
    assert.throws(() => installRunnerAssembly({ ...input, ...altered }), change);
  }
});

rust('сверяет геометрию даже при совпадающем хеше, отказывает при наложении каналов и несовместимых опорах', () => {
  const input = fixture();
  for (const change of ['edges', 'normal', 'depth', 'duplicate', 'miss', 'overlap', 'hardware', 'neighbor', 'neighborChannel']) {
    const altered = sampleFixture((leaves, tri, edges) => {
      const near = leaves.find(n => n.role === 'supportNear')!, far = leaves.find(n => n.role === 'supportFar')!;
      assert.ok(near.type === 3001 && far.type === 3001);
      if (change === 'edges') edges.writeUInt32LE(2);
      if (change === 'normal') tri.writeFloatLE(NaN, 185);
      if (change === 'depth') near.depth = 6;
      if (change === 'duplicate') near.id = far.id;
      if (change === 'miss') {
        near.entry[0] = 15;
        near.end[0] = 10;
      }
      if (change === 'overlap') far.entry[2] = far.end[2] = near.entry[2];
      if (change.startsWith('neighbor')) {
        const mesh = leaves.find(n => n.role === 'drawerRail')!;
        assert.ok(mesh.type === 10000);
        const point: Vec3 = change === 'neighbor' ? [6, 213, -155] : [32.5, 235, -276];
        mesh.origin = mesh.bounds.min = point;
        mesh.bounds.max = [point[0] + 3, point[1] + 3, point[2] + 1];
      }
      if (change === 'hardware') {
        near.entry[2] = near.end[2] = -350;
        near.entry[1] = near.end[1] = -46;
      }
    });
    assert.throws(() => installRunnerAssembly({ ...input, ...altered }), change);
  }
  assert.throws(() => installRunnerAssembly({ ...input, measurements: [input.measurements[0]] }));
  const first = input.measurements[0], second = input.measurements[1];
  for (const delta of [{ widthMm: 565 }, { proposedClipOffsetZMm: 0 }, { leftSupportId: 'c.right' },
    { origin: [18, 54, 400] as Vec3 }, { motionId: second.motionId }]) {
    assert.throws(() => installRunnerAssembly({ ...input, measurements: [{ ...first, ...delta }, second] }));
  }
});
