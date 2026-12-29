import assert from 'node:assert/strict';
import { it } from 'vitest';
import { sketchGeometry } from '../../../apps/api/src/web/approval3d-sketch-geometry.js';
import { makeAssemblyFixture } from '../../../scripts/acceptance/fixtures/approval-assembly.mjs';
import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import { writeJointAssembly, type JointMount } from '../src/approval-b3d-assembly.js';
import { encodeTree, readTree, type AssemblyTree } from '../src/approval-b3d-assembly-codec.js';
import { field } from '../src/approval-b3d-assembly-layout.js';
import { importB3d } from '../src/b3d-import.js';
import {
  attachApprovalMotions, isApprovalAnimation, recoverApprovalSketch, verifyApprovalMotions,
} from '../src/approval-b3d-motion.js';
import { nativeChild, nativeProperties, nativeValue, type NativeNode } from '../src/native-artifact.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const rust = hasB3dExporter ? it : it.skip;
function cabinet(): ApprovalScene {
  return {
    name: 'Шкаф', size: [400, 600, 300], materials: { base: { color: '#887766' } },
    assumptions: [], questions: [], dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'confirmed' },
    parts: [
      { id: 'back', name: 'Спинка', material: 'base', center: [200, 300, 9], size: [400, 600, 18] },
      { id: 'shelf', motion: 'side', name: 'Полка', material: 'base', center: [200, 100, 150], size: [360, 18, 200] },
      { id: 'left', motion: 'l', name: 'Дверь', material: 'base', center: [100, 400, 291], size: [190, 390, 18] },
      { id: 'right', motion: 'r', name: 'Дверь', material: 'base', center: [300, 400, 291], size: [190, 390, 18] },
      { id: 'pull', motion: 'l', role: 'handle', name: 'Ручка', material: 'base', center: [175, 400, 310], size: [10, 70, 20] },
    ],
    motions: [
      { id: 'r', name: 'Дверь', kind: 'hinge', pivot: [395, 400, 300], angle: Math.PI / 2 },
      { id: 'side', name: 'Полка', kind: 'slide', delta: [-120.25, 4, 17] },
      { id: 'l', name: 'Дверь', kind: 'hinge', pivot: [5, 400, 300], angle: -Math.PI / 3 },
    ],
  };
}
const sketch = (source: ApprovalScene) => exportB3dBytesForTest(sketchGeometry(source).scene);
const root = (tree: AssemblyTree) => field(tree.document, 'Model').children[0];
const group = (tree: AssemblyTree, key: string) => field(root(tree), 'Objs').children.find(
  node => nativeProperties(node).get('PERO_GROUP_ID') === key)!;

rust('передаёт разнонаправленные оси, произвольный угол и наклонный ход по ключу группы', () => {
  const source = cabinet(), original = sketch(source);
  const candidate = attachApprovalMotions(original, source, 'sketch');
  const tree = readTree(candidate);
  for (const node of [root(tree), ...field(root(tree), 'Objs').children]) {
    assert.equal(nativeValue(node, 'Type'), 1005);
    assert.equal(nativeValue(node, 'JointLength'), 0);
    assert.equal(tree.tags.get(field(node, 'JointLength')), 5);
  }
  assert.equal(nativeChild(root(tree), 'Anim'), undefined);
  assert.equal(nativeChild(group(tree, 'fixed'), 'Anim'), undefined);
  function check(id: string, start: number[], end: number[], degrees?: number) {
    const node = group(tree, 'motion.' + id), anim = field(node, 'Anim');
    assert.ok(isApprovalAnimation(node, tree.tags));
    assert.deepEqual(node.children.slice(-3).map(n => n.name), ['Anim', 'JointLength', 'Objs']);
    assert.deepEqual(anim.children.map(c => c.name), ['AnimType', 'AxisStart', 'AxisEnd', ...(degrees ? ['Limit', 'Shift'] : [])]);
    assert.deepEqual(anim.children.map(c => tree.tags.get(c)), degrees ? [3, 0, 0, 5, 5] : [3, 0, 0]);
    assert.equal(nativeValue(anim, 'Shift'), degrees ? 0 : undefined);
    assert.equal(nativeValue(anim, 'AnimType'), degrees ? 1 : 2);
    if (degrees) assert.ok(Math.abs(Number(nativeValue(anim, 'Limit')) - degrees) < 1e-10);
    for (const [point, expected] of [['AxisStart', start], ['AxisEnd', end]] as const) {
      const axis = field(anim, point);
      assert.deepEqual(axis.children.map(n => [n.name, tree.tags.get(n)]), [['x', 5], ['y', 5], ['z', 5]]);
      axis.children.forEach((v, i) => assert.ok(Math.abs(Number(v.value) - expected[i]) < 1e-9));
    }
  }
  check('l', [5, 595, 300], [5, 205, 300], 60);
  check('r', [395, 205, 300], [395, 595, 300], 90);
  check('side', [200, 100, 250], [79.75, 104, 267]);
  assert.equal(verifyApprovalMotions(candidate, original, source, 'sketch'), 3);
  assert.deepEqual(recoverApprovalSketch(candidate, source), encodeTree(readTree(original)));
  assert.deepEqual(attachApprovalMotions(original, source, 'sketch'), candidate);
  assert.deepEqual(recoverApprovalSketch(original, source), original);
});

rust('отличает прежние эскизы и сборки без Shift от точного поворота, не переписывает их при чтении', () => {
  const source = cabinet(), original = sketch(source);
  for (const kind of ['sketch', 'assembly'] as const) {
    const base = kind === 'sketch' ? original : writeJointAssembly(original, makeAssemblyFixture(), [
      { ownerUid: 120, fastId: 1122, frame: { origin: [52, 40, 18], rotation: [0, 0, 0, 1] } },
    ]);
    const bytes = attachApprovalMotions(base, source, kind), tree = readTree(bytes);
    const current = importB3d(bytes, 'Шкаф');
    assert.equal(current.estimatedMotionIds, undefined);
    for (const key of ['motion.l', 'motion.r']) {
      const door = group(tree, key), anim = field(door, 'Anim');
      const shift = anim.children.pop()!;
      assert.equal(shift.name, 'Shift');
      assert.equal(tree.tags.get(shift), 5);
      assert.equal(shift.value, 0);
      assert.ok(!isApprovalAnimation(door, tree.tags));
      const changed = encodeTree(tree);
      assert.throws(() => verifyApprovalMotions(changed, base, source, kind));
      assert.throws(() => attachApprovalMotions(changed, source, kind));
      if (kind === 'sketch') assert.throws(() => recoverApprovalSketch(changed, source));
      if (key === 'motion.l') assert.throws(() => importB3d(changed, 'Шкаф'), /B3D/u);
    }
    const previous = encodeTree(tree);
    const hinges = current.motions!.filter(m => m.tracks[0].type === 'hinge').map(m => m.id);
    assert.equal(hinges.length, 2);
    assert.deepEqual(importB3d(previous, 'Шкаф'), { ...current, estimatedMotionIds: hinges });
    assert.deepEqual(previous, encodeTree(tree));
    field(field(field(group(tree, 'motion.l'), 'Anim'), 'AxisStart'), 'x').value = 6;
    assert.throws(() => importB3d(encodeTree(tree), 'Шкаф'), /B3D/u);
  }
});

rust('сохраняет статический эскиз без перекодирования, обрабатывает и модель без неподвижной группы', () => {
  const source = cabinet();
  source.parts.shift();
  const moving = sketch(source);
  assert.equal(verifyApprovalMotions(attachApprovalMotions(moving, source, 'sketch'), moving, source, 'sketch'), 3);
  source.motions = [];
  source.parts.forEach(p => delete p.motion);
  const original = sketch(source);
  assert.deepEqual(attachApprovalMotions(original, source, 'sketch'), original);
  assert.equal(verifyApprovalMotions(original, original, source, 'sketch'), 0);
});

rust('в готовой сборке дополняет блоки 1005 и сохраняет владельца крепежа и каталог', () => {
  const source = cabinet();
  const mount: JointMount = {
    ownerUid: 120, fastId: 1122, frame: { origin: [52, 40, 18], rotation: [0, 0, 0, 1] },
  };
  const original = writeJointAssembly(sketch(source), makeAssemblyFixture(), [mount]);
  const bytes = attachApprovalMotions(original, source, 'assembly'), tree = readTree(bytes);
  assert.equal(verifyApprovalMotions(bytes, original, source, 'assembly'), 3);
  assert.deepEqual(attachApprovalMotions(original, source, 'assembly'), bytes);
  assert.throws(() => attachApprovalMotions(bytes, source, 'assembly'));
  assert.throws(() => recoverApprovalSketch(bytes, source));
  const owner = field(tree.document, 'Model').children[1];
  assert.equal(nativeValue(owner, 'ID'), mount.ownerUid);
  assert.equal(nativeChild(owner, 'Anim'), undefined);
  const changed = field(field(owner, 'Trans'), 'Z');
  changed.value = 19;
  assert.throws(() => verifyApprovalMotions(encodeTree(tree), original, source, 'assembly'));
  changed.value = 18;
  tree.tags.set(field(field(tree.document, 'FurnList').children[0], 'FastID'), 5);
  assert.throws(() => verifyApprovalMotions(encodeTree(tree), original, source, 'assembly'));
});

rust('отвергает подмену осей, типа записи, владельца или значений с тем же JS-типом', () => {
  const source = cabinet(), original = sketch(source), bytes = attachApprovalMotions(original, source, 'sketch');
  const mutations: ((tree: AssemblyTree, node: NativeNode, anim: NativeNode) => void)[] = [
    (t, g, a) => { t.tags.set(field(a, 'AnimType'), 4); },
    (t, g, a) => { t.tags.set(field(a, 'Limit'), 4); },
    (t, g, a) => { t.tags.set(field(a, 'Shift'), 4); },
    (t, g, a) => { field(a, 'Shift').value = -0; },
    (t, g, a) => { field(a, 'Shift').value = Number.MIN_VALUE; },
    (t, g, a) => { a.children.push(field(a, 'Shift')); },
    (t, g, a) => { a.children.splice(3, 0, a.children.pop()!); },
    (t, g, a) => { field(a, 'Shift').children.push(field(a, 'Limit')); },
    (t, g, a) => { field(a, 'Shift').name = 'Duration'; },
    (t, g, a) => { field(group(t, 'motion.side'), 'Anim').children.push(field(a, 'Shift')); },
    (t, g, a) => { t.tags.set(field(field(a, 'AxisStart'), 'x'), 4); },
    (t, g, a) => { field(field(a, 'AxisEnd'), 'y').value = 205; },
    (t, g, a) => { field(field(a, 'AxisEnd'), 'z').value = 300.00000001; },
    (t, g, a) => { field(a, 'Limit').value = -90; },
    (t, g, a) => { field(a, 'Limit').name = 'Shift'; },
    (t, g, a) => { a.children.push(field(a, 'Limit')); },
    (t, g, a) => { g.children.splice(-2, 0, a); },
    (t, g, a) => { group(t, 'fixed').children.splice(-2, 0, a); },
    (t, g, a) => { field(g, 'Objs').children[0].children.push(a); },
    (t, g) => { t.tags.set(field(g, 'JointLength'), 3); },
    (t, g) => { g.children.splice(-3, 1); },
    t => { field(field(field(group(t, 'motion.side'), 'Anim'), 'AxisEnd'), 'x').value = 320.25; },
  ];
  for (const change of mutations) {
    const tree = readTree(bytes), node = group(tree, 'motion.r');
    change(tree, node, field(node, 'Anim'));
    const corrupt = encodeTree(tree);
    assert.throws(() => verifyApprovalMotions(corrupt, original, source, 'sketch'));
    assert.throws(() => recoverApprovalSketch(corrupt, source));
    assert.throws(() => importB3d(corrupt, 'Шкаф'), /B3D/u);
  }
  assert.throws(() => attachApprovalMotions(bytes, source, 'sketch'));
  assert.throws(() => verifyApprovalMotions(original, original, source, 'sketch'));
  const copy = readTree(bytes);
  field(group(copy, 'motion.r'), 'ID').value = 199;
  assert.throws(() => verifyApprovalMotions(encodeTree(copy), original, source, 'sketch'));
  source.parts.find(part => part.id === 'pull')!.motion = 'r';
  assert.throws(() => attachApprovalMotions(original, source, 'sketch'));
});

rust('не принимает сдвинутое начало координат, неверное движение редакции и чужую анимацию', () => {
  const source = cabinet(), original = sketch(source);
  const pose = readTree(original);
  field(field(group(pose, 'motion.side'), 'Trans'), 'X').value = 1;
  assert.throws(() => attachApprovalMotions(encodeTree(pose), source, 'sketch'));
  const foreign = readTree(original);
  const scale = field(field(foreign.document, 'Camera'), 'Scale');
  const hidden = { name: 'Anim', value: undefined, children: [] };
  scale.value = undefined;
  scale.children.push(hidden);
  foreign.tags.set(scale, 0).set(hidden, 0);
  assert.throws(() => attachApprovalMotions(encodeTree(foreign), source, 'sketch'));
  const bytes = attachApprovalMotions(original, source, 'sketch');
  const slide = source.motions[1];
  assert.ok(slide.kind === 'slide');
  for (const delta of [[120.25, 4, 17], [0, 0, 0], [NaN, 0, 0]]) {
    slide.delta = [delta[0], delta[1], delta[2]];
    assert.throws(() => recoverApprovalSketch(bytes, source));
    assert.throws(() => attachApprovalMotions(original, source, 'sketch'));
  }
});

rust('не обрезает список движений до лимита просмотра и сохраняет длинные ключи деталей и контрольные размеры', () => {
  const source = cabinet();
  source.parts = [];
  source.motions = [];
  source.size = [300, 2020, 300];
  for (let i = 0; i < 101; i++) {
    const id = ('Полка_' + i).padEnd(120, 'ф');
    const motion = ('Сдвиг_' + i).padEnd(120, 'д');
    source.parts.push({ id, name: 'Полка', motion, center: [150, 10 + i * 20, 150], size: [300, 20, 300], material: 'base' });
    source.motions.push({ id: motion, name: 'Сдвиг', kind: 'slide', delta: [0, 0, 100 + i] });
  }
  const part = source.parts[0].id;
  source.controlDimensions = [{ id: 'check', label: 'Ширина', source: 'confirmed', axis: 'x',
    from: { part, edge: 'min' }, to: { part, edge: 'max' }, mm: 300 }];
  const original = sketch(source), bytes = attachApprovalMotions(original, source, 'sketch');
  assert.equal(verifyApprovalMotions(bytes, original, source, 'sketch'), 101);
  const last = group(readTree(bytes), 'motion.' + source.motions[100].id);
  assert.equal(nativeValue(field(field(last, 'Anim'), 'AxisEnd'), 'z'), 500);
});

rust('принимает допустимые символы Юникода и нулевую координату оси из JSON', () => {
  const source = cabinet();
  const motion = source.motions[2];
  assert.ok(motion.kind === 'hinge');
  motion.id = '𐐀'.repeat(120);
  motion.pivot[0] = -0;
  source.parts.forEach(p => { if (p.motion === 'l') p.motion = motion.id; });
  const original = sketch(source), bytes = attachApprovalMotions(original, source, 'sketch');
  assert.equal(verifyApprovalMotions(bytes, original, source, 'sketch'), 3);
});
