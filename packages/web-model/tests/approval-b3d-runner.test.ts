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
import type { Group, Leaf, Measurement, Reference } from '../src/approval-b3d-runner-types.js';
import { nativeChild, nativeFrame, nativeProperties, nativeValue, readNativeApprovalModel, type NativeNode } from '../src/native-artifact.js';
import type { Frame, Vec3 } from '../src/spec.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const rust = hasB3dExporter ? it : it.skip;
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const rotation: Frame['rotation'] = [0, 0, 0, 1];
const sqrt = Math.SQRT1_2;

// Искусственный профиль из одного треугольника, одной полилинии и одной окружности.
function sampleFixture(change?: (nodes: Leaf[], tri: Buffer, edges: Buffer) => void) {
  const tags: Tags = new WeakMap(), nodes: Leaf[] = [], groups: Group[] = [], entries: NativeNode[] = [];
  function node(name: string, type: number, value: NativeNode['value'], children: NativeNode[] = []) {
    const n = { name, value, children };
    tags.set(n, type);
    return n;
  }
  const group = (name: string, children: NativeNode[]) => node(name, 0, undefined, children);
  const number = (name: string, x: number) => node(name, 5, x);
  const doubles = (values: Record<string, number>) => Object.entries(values).map(([k, x]) => number(k, x));
  const trans = ([X, Y, Z]: Vec3, [Rx, Ry, Rz, Rw]: Frame['rotation']) =>
    group('Trans', doubles({ X, Y, Z, Rx, Ry, Rz, Rw }));
  const common = (id: number, type: number, name: string) =>
    [node('Type', 4, type), node('Name', 6, name), node('ID', 4, id)];
  const tri = Buffer.alloc(253), edges = Buffer.alloc(84), circle = Buffer.alloc(29);
  tri.writeUInt32LE(1);
  tri.writeUInt32LE(1, 137);
  [0, 0, 0, 3, 0, 0, 0, 3, 1, ...Array(4).fill([0, 0, 1]).flat()].forEach((v, i) => tri.writeFloatLE(v, 141 + i * 4));
  edges.writeUInt32LE(1);
  edges.writeUInt32LE(4, 4);
  edges.writeUInt32LE(3, 8);
  edges.writeDoubleLE(3, 36);
  edges.writeDoubleLE(3, 68);
  edges.writeDoubleLE(1, 76);
  circle.writeUInt32LE(1);
  circle[4] = 0x11;
  circle.writeDoubleLE(2, 21);
  for (const [j, side] of (['left', 'right'] as const).entries()) {
    const x = j * 340;
    for (const [i, role] of ['fixedRail', 'damper', 'middleRail', 'drawerRail', 'damperHook',
      'insert', 'adjuster', 'rearHook', 'clip', 'aux1', 'aux2'].entries()) {
      const origin: Vec3 = role === 'rearHook' ? [x + (j ? -37 : 37) - 1.5, 23.5, -276.5] :
        [x + (j ? -9 : 6), i, -200 + 15 * i];
      const id = 520 + nodes.length;
      if (i > 8) nodes.push({ id, role, side, stage: 'fixed', type: 8100, origin, rotation, circles: 1, contourSha256: sha(circle) });
      else nodes.push({ id, role, side, stage: i < 2 ? 'fixed' : i === 2 ? 'middle' : 'drawer', type: 10000,
        origin, rotation, triangles: 1, triSha256: '', geometrySha256: '', edgesSha256: '',
        bounds: { min: origin, max: [origin[0] + 3, origin[1] + 3, origin[2] + 1] } });
    }
    for (const [i, role] of ['supportNear', 'supportFar', 'rearAxis'].entries()) {
      const rear = i === 2;
      const origin: Vec3 = rear ? [x + (j ? -37 : 37), 25, -280] : [x, 20, -45 - i * 120];
      const fastId = 800 + j * 2 + Number(rear);
      nodes.push({ id: 520 + nodes.length, role, side, stage: rear ? 'drawer' : 'fixed', type: 3001, origin,
        rotation: rear ? [1, 0, 0, 0] : [0, j ? -sqrt : sqrt, 0, sqrt], entry: origin,
        end: rear ? [origin[0], 25, -275] : [x + (j ? 5 : -5), 20, origin[2]],
        diameter: 4, depth: 5, drillMode: 2, fastId, target: rear ? 'rear' : j ? 'rightSupport' : 'leftSupport' });
      if (i === 1) continue;
      entries.push(group('F' + fastId, [
        node('Name', 6, 'Mount'), node('FastID', 4, fastId), node('DatumMode', 3, 1), node('ParamType', 3, 6),
        number('ParamOffset', 16), node('Color', 3, 0), ...doubles({ MinX: -2, MinY: -2, MinZ: -5, MaxX: 2, MaxY: 2, MaxZ: 0 }),
        group('Holes', [group('Hole', [
          ...doubles({ X: 0, Y: 0, Z: 0, DirX: 0, DirY: 0, DirZ: -1, Radius: 2, Depth: 5 }), node('DrillMode', 3, 2),
        ])]), node('RotHoleIndex', 4, -1), node('RotEdgeIndex', 4, -1),
      ]));
    }
  }
  change?.(nodes, tri, edges);
  function leaf(l: Leaf) {
    const props = common(l.id, l.type, l.side + ' ' + l.role);
    if (l.type !== 10000) props.push(node('Color', 3, 0));
    props.push(trans(l.origin, l.rotation), group('Params', []));
    if (l.type === 10000) {
      l.triSha256 = sha(tri);
      l.geometrySha256 = sha(tri.subarray(8));
      l.edgesSha256 = sha(edges);
      props.push(node('Mat', 6, 'Metal'), node('TriData', 7, tri), node('Edges', 7, edges));
    } else if (l.type === 8100) props.push(node('Contour', 7, circle));
    else props.push(node('FastID', 4, l.fastId), node('SalonType', 3, 0));
    return group('Obj', props);
  }
  function stage(id: number, role: Group['role'], parent: number | null, children: NativeNode[], step?: number) {
    const type = role === 'fixed' ? 4001 : 1005;
    children.push(...nodes.filter(n => n.stage === role).map(leaf));
    groups.push({ id, role, parent, type, children: children.map(c => Number(nativeValue(c, 'ID'))) });
    const props = [...common(id, type, role), trans([0, 0, 0], rotation), group('Params', [])];
    if (step) props.push(group('Anim', [node('AnimType', 3, 2),
      group('AxisStart', doubles({ x: 0, y: 0, z: 0 })), group('AxisEnd', doubles({ x: 0, y: 0, z: step }))]));
    if (type === 1005) props.push(number('JointLength', 0));
    return group('Obj', [...props, group('Objs', children)]);
  }
  const root = stage(500, 'root', null, [stage(501, 'fixed', 500, []),
    stage(502, 'middle', 500, [stage(503, 'drawer', 502, [], 115)], 125)]);
  const sample = encodeTree({ tags, header: group('Header', [node('Version', 3, 15)]),
    document: group('Document', [node('VersionMajor', 3, 23), node('VersionMinor', 3, 15),
      group('FurnList', entries), group('Model', [root])]) });
  const ref: Reference = { nominalMm: 300, boxDepthMm: 280, middleMm: 125, innerMm: 115, travelMm: 240,
    bytes: sample.length, sha256: sha(sample), nodes, triangles: 18, minWidthExclusiveMm: 18,
    physicalDepthMm: 310, objects: 32, entries: 4 };
  const ids = (...roles: string[]) => nodes.filter(n => roles.includes(n.role)).map(n => n.id);
  const manifest: RunnerAssemblyInput['manifest'] = { profile: '23.15', references: [ref], groups,
    frame: { referenceWidthMm: 340, baseOffsetYMm: 15 },
    application: { gapMm: 10, wallMm: 14, riseMm: 10, bottomMm: 12, facadeOffsetZMm: 4,
      facadeThicknessMm: 18, supportThicknessMm: [16, 18], clipAdjustmentZMm: 4, adjustOnlyIds: ids('clip', 'rearAxis') },
    mapping: { leftSupport: ids('supportNear', 'supportFar').slice(0, 2), rightSupport: ids('supportNear', 'supportFar').slice(2),
      rear: ids('rearAxis'), clips: ids('clip'), rearHooks: ids('rearHook'), contoursNotHoles: ids('aux1', 'aux2') } };
  return { manifest, ref, sample };
}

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
