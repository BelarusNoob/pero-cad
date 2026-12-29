import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { sketchGeometry } from '../../../apps/api/src/web/approval3d-sketch-geometry.js';
import { makeAssemblyFixture } from '../../../scripts/acceptance/fixtures/approval-assembly.mjs';
import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import { encodeTree, readTree } from '../src/approval-b3d-assembly-codec.js';
import { field } from '../src/approval-b3d-assembly-layout.js';
import { measureApprovalGeometry } from '../src/approval-b3d-bounds.js';
import { projectApprovalAxes } from '../src/approval-b3d-axes.js';
import { attachApprovalMotions } from '../src/approval-b3d-motion.js';
import { writeJointAssembly, type JointMount } from '../src/approval-b3d-assembly.js';
import { importB3d, importB3dFileWithNativeMeshes, importB3dWithNativeMeshes } from '../src/b3d-import.js';
import { nativeValue, type NativeNode } from '../src/native-artifact.js';
import { envelopeFastId, envelopeSample, makeEnvelopeFixture, manualEnvelope } from './approval-b3d-assembly-envelope-fixture.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const rust = hasB3dExporter ? it : it.skip;

// Независимый от штатного писателя образец. Ручки записаны как тела, в одной
// группе с фасадом. Направление сдвига отличается от положительного Z.
function cabinet(handles = true) {
  const source: ApprovalScene = {
    name: 'Тумба', size: [400, 400, 300], materials: { base: { color: '#887766' } },
    assumptions: [], questions: [], dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'confirmed' },
    parts: [
      { id: 'back', name: 'Спинка', material: 'base', center: [200, 200, 9], size: [400, 400, 18] },
      { id: 'front', name: 'Фасад', material: 'base', center: [200, 95, 291], size: [390, 180, 18], motion: 'box' },
      { id: 'bottom', name: 'Дно', material: 'base', center: [200, 25, 160], size: [360, 18, 240], motion: 'box' },
      { id: 'door', name: 'Дверь', material: 'base', center: [200, 300, 291], size: [390, 190, 18], motion: 'door' },
    ],
    motions: [
      { id: 'box', name: 'Ящик', kind: 'slide', delta: [-100, 4, 225.5] },
      { id: 'door', name: 'Дверь', kind: 'hinge', pivot: [5, 300, 300], angle: -Math.PI / 2 },
    ],
  };
  if (handles) for (const [motion, y] of [['box', 95], ['door', 300]] as const) {
    source.parts.push({ id: motion + 'Handle', name: 'Ручка', material: 'base', role: 'handle',
      center: [300, y, 310], size: [50, 10, 20], motion });
  }
  const original = exportB3dBytesForTest(sketchGeometry(source).scene);
  const tree = readTree(original);
  function node(name: string, value?: number, tag = value === undefined ? 0 : 5, children: NativeNode[] = []) {
    const n = { name, value, children };
    tree.tags.set(n, tag);
    return n;
  }
  const vector = (name: string, ...v: number[]) =>
    node(name, undefined, 0, v.map((value, i) => node('xyz'[i], value)));
  const root = field(tree.document, 'Model').children[0];
  const [fixed, drawer, door] = field(root, 'Objs').children;
  for (const group of [root, fixed, drawer, door]) {
    field(group, 'Type').value = 1005;
    group.children.splice(-1, 0, node('JointLength', 0));
  }
  const z = handles ? 320 : 300;
  drawer.children.splice(-2, 0, node('Anim', undefined, 0, [node('AnimType', 2, 3),
    vector('AxisStart', 200, 95, z), vector('AxisEnd', 100, 99, z + 225.5)]));
  door.children.splice(-2, 0, node('Anim', undefined, 0, [node('AnimType', 1, 3),
    vector('AxisStart', 5, 395, 300), vector('AxisEnd', 5, 205, 300), node('Limit', 90), node('Shift', 0)]));
  return { tree, original, source };
}

rust('читает оба движения 10.13 из буфера и файла с теми же UID, ручками, ходом и осью двери', async () => {
  const { tree, original, source } = cabinet();
  const bytes = encodeTree(tree);
  assert.deepEqual(attachApprovalMotions(original, source, 'sketch'), bytes);
  const scene = importB3d(bytes, 'Тумба');
  assert.equal(importB3d(original, 'Тумба').motions, undefined);
  assert.equal(scene.estimatedMotionIds, undefined);
  assert.deepEqual(scene.motions?.map(m => m.tracks), [
    [{ type: 'slide', partIds: ['b3d-102', 'b3d-103', 'b3d-105'], offset: [-100, 4, 225.5] }],
    [{ type: 'hinge', partIds: ['b3d-104', 'b3d-106'], axis: [0, -1, 0], pivot: [5, 395, 300], angleDegrees: 90 }],
  ]);
  assert.deepEqual(scene.solids?.map(s => s.sourcePartId), ['boxHandle', 'doorHandle']);
  assert.deepEqual(measureApprovalGeometry(bytes), measureApprovalGeometry(original));
  const folder = await mkdtemp(join(tmpdir(), 'approval-import-'));
  try {
    const path = join(folder, 'test.b3d');
    await writeFile(path, bytes);
    const imported = await importB3dFileWithNativeMeshes(path, join(folder, 'scratch'), 'Тумба');
    assert.deepEqual(imported.scene, scene);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

rust('сохраняет габариты и проекцию закрытой модели при добавлении штатного движения', () => {
  const { tree, original } = cabinet(false);
  const bytes = encodeTree(tree);
  const geometry = measureApprovalGeometry(bytes);
  assert.ok(geometry.physical);
  assert.deepEqual(geometry, measureApprovalGeometry(original));
  assert.deepEqual(projectApprovalAxes(bytes), projectApprovalAxes(original));
});

rust('отвергает подмену осей, типа, членства ветвей, лишние и пропущенные движения', () => {
  const { tree } = cabinet(false);
  const original = encodeTree(tree);
  type Edit = (drawer: NativeNode, door: NativeNode, fixed: NativeNode, root: NativeNode) => void;
  const edits: Edit[] = [
    d => { field(field(field(d, 'Anim'), 'AxisEnd'), 'x').value = 200; },
    d => { field(field(d, 'Anim'), 'AnimType').value = 1; },
    d => { d.children.splice(-2, 0, field(d, 'Anim')); },
    d => { d.children.splice(-3, 1); },
    (_, door) => { field(field(door, 'Anim'), 'Limit').name = 'Shift'; },
    (d, door) => { field(d, 'Objs').children.push(field(door, 'Objs').children.pop()!); },
    (d, _, fixed) => { field(fixed, 'Objs').children.push(field(d, 'Objs').children.pop()!); },
    d => { field(field(d, 'Objs').children[0], 'ID').value = 101; },
    d => { field(field(d, 'Objs').children[0], 'ID').value = 121; },
    (_, door) => { field(door, 'ID').value = 155; },
    (_, __, fixed) => { field(field(fixed, 'Objs').children[0], 'ArtPos').value = '2'; },
    (_, __, ___, root) => { field(field(root, 'Trans'), 'Z').value = 4; },
    (d, _, fixed) => { fixed.children.splice(-2, 0, field(d, 'Anim')); },
    (d, door, fixed, root) => {
      for (const n of [root, fixed, d, door]) field(n, 'Type').value = 4001;
    },
  ];
  for (const edit of edits) {
    const copy = readTree(original);
    const root = field(copy.document, 'Model').children[0];
    const [fixed, drawer, door] = field(root, 'Objs').children;
    edit(drawer, door, fixed, root);
    const bytes = encodeTree(copy);
    assert.throws(() => importB3d(bytes, 'Тумба'), /B3D/u, edit.toString());
    assert.equal(measureApprovalGeometry(bytes).physical, undefined, edit.toString());
  }
  const drawer = field(field(tree.document, 'Model').children[0], 'Objs').children[1];
  tree.tags.set(field(field(drawer, 'Anim'), 'AnimType'), 4);
  const altered = encodeTree(tree);
  assert.throws(() => importB3d(altered, 'Тумба'), /B3D/u);
  assert.equal(measureApprovalGeometry(altered).physical, undefined);
});

rust('проверяет свойства и скрытые поля, отклоняет неполное чтение движения', () => {
  const { tree } = cabinet(false);
  const bytes = encodeTree(tree);
  for (const edit of [
    (drawer: NativeNode) => {
      const vars = field(field(drawer, 'Params'), 'User').children;
      field(vars.find(row => nativeValue(row, 'Name') === 'PHOTO_PART_front')!, 'Value').value = '{';
    },
    (drawer: NativeNode) => {
      field(field(drawer, 'Objs').children[0], 'Mat').children.push(field(drawer, 'Anim'));
    },
    (drawer: NativeNode) => {
      const vars = field(field(drawer, 'Params'), 'User').children;
      const move = vars.find(row => nativeValue(row, 'Name') === 'PHOTO_MOTION_JSON')!;
      field(move, 'Value').value = JSON.stringify({ id: 'box', kind: 'slide', delta: [12001, 4, 225.5] });
      field(field(field(drawer, 'Anim'), 'AxisEnd'), 'x').value = 12201;
    },
  ]) {
    const copy = readTree(bytes);
    edit(field(field(copy.document, 'Model').children[0], 'Objs').children[1]);
    assert.throws(() => importB3d(encodeTree(copy), 'Тумба'), /B3D/u);
  }
});

rust('отвергает вторую модель и записи движения вне модели', () => {
  const { tree } = cabinet(false);
  for (const hidden of [tree.header, field(tree.document, 'Camera'), field(tree.document, 'FurnList')]) {
    const drawer = field(field(tree.document, 'Model').children[0], 'Objs').children[1];
    hidden.children.push(field(drawer, 'Anim'));
    const bytes = encodeTree(tree);
    assert.throws(() => importB3d(bytes, 'Тумба'), /B3D/u);
    assert.equal(measureApprovalGeometry(bytes).physical, undefined);
    hidden.children.pop();
  }
  tree.document.children.push(field(tree.document, 'Model'));
  assert.throws(() => importB3d(encodeTree(tree), 'Тумба'), /B3D/u);
});

rust('при повторном чтении сборок не включает в движение крепёж с сеткой или без неё', () => {
  const { source, original } = cabinet();
  const motions = importB3d(attachApprovalMotions(original, source, 'sketch'), 'Тумба').motions;
  for (const mesh of [true, false]) {
    const mount: JointMount = { ownerUid: 111, fastId: mesh ? 1122 : envelopeFastId,
      frame: { origin: [60, 200, 18], rotation: [0, 0, 0, 1] } };
    const reference = mesh ? makeAssemblyFixture() : makeEnvelopeFixture(18);
    const assembly = writeJointAssembly(original, reference, [mount],
      mesh ? undefined : { sample: envelopeSample, envelope: manualEnvelope });
    const bytes = attachApprovalMotions(assembly, source, 'assembly');
    const { scene, nativeMeshes } = importB3dWithNativeMeshes(bytes, 'Тумба');
    assert.equal(scene.unresolvedB3dFasteners, mesh ? undefined : 1);
    assert.deepEqual(nativeMeshes.map(item => item.id), mesh ? ['b3d-111'] : []);
    assert.deepEqual(scene.motions, motions);
    const tree = readTree(bytes);
    field(field(tree.document, 'Model').children[1], 'ID').value = 102;
    assert.throws(() => importB3d(encodeTree(tree), 'Тумба'), /B3D/u);
  }
});

rust('читает группу без неподвижного корпуса и отдельную статическую сборку без вымышленных треков', () => {
  const { source } = cabinet();
  source.parts.shift();
  const sketch = exportB3dBytesForTest(sketchGeometry(source).scene);
  const moving = importB3d(attachApprovalMotions(sketch, source, 'sketch'), 'Тумба');
  assert.equal(moving.motions?.length, 2);
  assert.equal(new Set(moving.motions.flatMap(m => m.tracks.flatMap(t => t.partIds))).size, source.parts.length);
  source.motions = [];
  source.parts.forEach(p => delete p.motion);
  const fixed = exportB3dBytesForTest(sketchGeometry(source).scene);
  const assembly = writeJointAssembly(fixed, makeAssemblyFixture(), [
    { ownerUid: 108, fastId: 1122, frame: { origin: [60, 200, 18], rotation: [0, 0, 0, 1] } },
  ]);
  assert.equal(importB3d(assembly, 'Тумба').motions, undefined);
});

rust('читает точный ход проверенной группы на обеих границах без округления или расширения допуска', () => {
  const { source } = cabinet(false);
  const slide = source.motions[0];
  assert.ok(slide.kind === 'slide');
  function read(x: number, z: number) {
    slide.delta = [x, 0, z];
    const sketch = exportB3dBytesForTest(sketchGeometry(source).scene);
    return importB3d(attachApprovalMotions(sketch, source, 'sketch'), 'Тумба').motions![0].tracks[0];
  }
  // Для начала (200, 95, 300) вычитание координат даёт соответственно
  // 0,009999999999990905 и 12000,000000000002 мм.
  for (const [x, z] of [[0, .01], [8982.432516747484, 7957.1292613653995], [0, -12000]]) {
    const track = read(x, z);
    assert.ok(track.type === 'slide');
    assert.deepEqual(track.offset, [x, 0, z]);
  }
  for (const z of [.00999, 12000.00001]) assert.throws(() => read(0, z), /B3D/u);
});

rust('проверяет исходный угол до округления в градусах', () => {
  const { source } = cabinet(false);
  const hinge = source.motions[1];
  assert.ok(hinge.kind === 'hinge');
  function read(angle: number) {
    hinge.angle = angle;
    const sketch = exportB3dBytesForTest(sketchGeometry(source).scene);
    return importB3d(attachApprovalMotions(sketch, source, 'sketch'), 'Тумба').motions![1].tracks[0];
  }
  for (const degrees of [.1, 360]) {
    const track = read(-degrees * Math.PI / 180);
    assert.ok(track.type === 'hinge');
    assert.equal(track.angleDegrees, degrees);
  }
  // Ближайшее меньшее значение в радианах при пересчёте тоже даёт 0,1°.
  assert.throws(() => read(.0017453292519943294), /B3D/u);
});

rust('отклоняет отсутствие единственного Anim у эскиза 1005, сохраняя статическое чтение и проверки сборки', () => {
  const { source } = cabinet(false);
  source.parts = source.parts.filter(p => p.motion !== 'door');
  source.motions.pop();
  const sketch = exportB3dBytesForTest(sketchGeometry(source).scene);
  assert.ok(measureApprovalGeometry(sketch).physical);
  const assembly = writeJointAssembly(sketch, makeAssemblyFixture(), [
    { ownerUid: 107, fastId: 1122, frame: { origin: [60, 200, 18], rotation: [0, 0, 0, 1] } },
  ]);
  assert.equal(projectApprovalAxes(assembly).counts.usedPanels, 3);
  const tree = readTree(attachApprovalMotions(sketch, source, 'sketch'));
  const drawer = field(field(tree.document, 'Model').children[0], 'Objs').children[1];
  drawer.children.splice(-3, 1);
  const altered = encodeTree(tree);
  assert.throws(() => importB3d(altered, 'Тумба'), /B3D/u);
  assert.equal(measureApprovalGeometry(altered).physical, undefined);
  assert.throws(() => projectApprovalAxes(altered), /B3D/u);
});
