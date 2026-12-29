import { readTree, encodeTree, type AssemblyTree } from '../src/approval-b3d-assembly-codec.js';
import { deflateSync, inflateSync } from 'node:zlib';
import { it } from 'vitest';
import assert from 'node:assert/strict';
import { makeAssemblyFixture } from '../../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { jointJob } from '../../../scripts/acceptance/fixtures/approval-joints.mjs';
import { compareApprovalJoints } from '../src/approval-b3d-joints.js';
import { readJointModel, sameJointEntries } from '../src/approval-b3d-joint-model.js';
import { verifyJointAssembly, writeJointAssembly, type JointMount } from '../src/approval-b3d-assembly.js';
import { nativeChild, nativeValue, readNativeApprovalModel, type NativeNode } from '../src/native-artifact.js';
import { rectangle } from '../src/contours.js';
import type { Scene, ScenePanel } from '../src/spec.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';
import { envelopeFastId, envelopeSample, makeEnvelopeFixture, manualEnvelope } from './approval-b3d-assembly-envelope-fixture.js';

const rust = hasB3dExporter ? it : it.skip;
const field = (node: NativeNode, name: string) => nativeChild(node, name)!;
const mounts: JointMount[] = [52, 94].map((x, i) => ({
  ownerUid: 105 + i, fastId: 1122, frame: { origin: [x, 40, 98], rotation: [0, 0, 0, 1] },
}));

function sketch() {
  const panel: ScenePanel = {
    id: 'face', name: 'Пласть', moduleId: 'sketch', groupId: 'fixed', materialId: 'board', role: 'panel',
    plane: 'xy', min: [0, 0, 80], max: [140, 80, 98], edges: [], holes: [], contours: [rectangle(140, 80)],
    frame: { origin: [0, 0, 80], rotation: [0, 0, 0, 1], width: 140, height: 80, thickness: 18 },
  };
  const name = 'Пробный эскиз. Без крепежа';
  const scene: Scene & { explicitGroupFrames: true } = {
    name, units: 'mm', explicitGroupFrames: true, bounds: { min: [0, 0, 0], max: [140, 80, 98] },
    modules: [{ id: 'sketch', name }],
    groups: [{ id: 'fixed', moduleId: 'sketch', name: 'Неподвижные детали', translation: [0, 0, 0],
      properties: { PERO_SKETCH_ONLY: '1', PHOTO_FIXED: 'true' } }],
    materials: [{ name: 'Плита', id: 'board', kind: 'board', thickness: 18, color: '#887766', unit: 'м²', appearanceEstimate: true }],
    panels: [panel, { ...panel, id: 'edge', name: 'Торец', min: [0, 31, 0], max: [140, 49, 80],
      frame: { ...panel.frame!, origin: [0, 31, 80], rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] } }],
  };
  return exportB3dBytesForTest(scene);
}

const manualMounts: JointMount[] = mounts.map(({ frame, ownerUid }) => ({
  ownerUid, fastId: envelopeFastId, frame: { origin: frame.origin, rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
}));
const selection = { sample: envelopeSample, envelope: manualEnvelope };

rust('переносит только выбранное определение без сетки и сохраняет точные типы и глубины обеих осей', () => {
  const source = sketch(), reference = makeEnvelopeFixture(18);
  const bytes = writeJointAssembly(source, reference, manualMounts, selection);
  verifyJointAssembly(source, reference, manualMounts, bytes, selection);
  const result = readJointModel(bytes, 2);
  assert.equal(result.meshes.size, 0);
  assert.deepEqual([...result.catalog.keys()], [envelopeFastId]);
  assert.deepEqual([...result.links.values()], [envelopeFastId, envelopeFastId]);
  assert.ok(sameJointEntries(readJointModel(reference, 2), result).has(envelopeFastId));
  const job = jointJob(reference, bytes);
  job.placements = manualMounts.map(({ ownerUid, frame }) => ({
    ownerUid, faceUid: 101, edgeUid: 102, entry: frame.origin, sample: envelopeSample,
  }));
  assert.equal(compareApprovalJoints(reference, bytes, job).status, 'matched');
  const other = { ...selection, envelope: { ...manualEnvelope, diameterMm: 11 } };
  assert.ok(writeJointAssembly(source, reference, manualMounts, other).equals(bytes));
});

rust('отказывает в ручном режиме при непроверенной сетке или рёбрах записи без установки', () => {
  const source = sketch(), reference = makeEnvelopeFixture(18);
  const bytes = writeJointAssembly(source, reference, manualMounts, selection);
  const tree = readTree(reference);
  field(tree.document, 'Model').children.pop();
  const orphan = field(tree.document, 'FurnList').children[1];
  for (const name of ['TriData', 'Edges']) {
    const node = { name, value: Buffer.alloc(4), children: [] };
    tree.tags.set(node, 7);
    orphan.children.push(node);
    const altered = encodeTree(tree);
    assert.equal(readJointModel(altered, 2).links.size, 1);
    assert.throws(() => writeJointAssembly(source, altered, manualMounts, selection), name);
    assert.throws(() => verifyJointAssembly(source, altered, manualMounts, bytes, selection), name);
  }
});

rust('не разрешает прямую запись или сверку без точного выбора и подтверждённых размеров', () => {
  const source = sketch(), reference = makeEnvelopeFixture(18);
  const bytes = writeJointAssembly(source, reference, manualMounts, selection);
  for (const invalid of [
    undefined, { ...selection, sample: { ...envelopeSample, ownerUid: 8504 } },
    { ...selection, envelope: { ...manualEnvelope, insertionMm: 18 } },
    { ...selection, envelope: { ...manualEnvelope, insertionMm: 43 } },
    { ...selection, envelope: { ...manualEnvelope, diameterMm: 22 } },
    { ...selection, envelope: { ...manualEnvelope, projectionMm: -0 } },
    Object.defineProperty({ ...selection }, 'sample', { get: () => envelopeSample }),
    Object.defineProperty({ ...selection }, 'envelope', { get: () => manualEnvelope }),
  ]) {
    assert.throws(() => writeJointAssembly(source, reference, manualMounts, invalid));
    assert.throws(() => verifyJointAssembly(source, reference, manualMounts, bytes, invalid));
  }
  const mixed = [manualMounts[0], { ...manualMounts[1], fastId: envelopeFastId + 1 }];
  assert.throws(() => writeJointAssembly(source, reference, mixed, selection));
  let reads = 0;
  const changing = [{ ...manualMounts[0], get fastId() { return envelopeFastId + Number(reads++ > 0); } }];
  assert.throws(() => writeJointAssembly(source, reference, changing, selection));
  assert.throws(() => verifyJointAssembly(source, reference, changing, bytes, selection));
  assert.equal(reads, 0);
  const mesh = makeAssemblyFixture();
  const wrongMode = { ...selection, sample: jointJob(mesh).placements[0].sample };
  assert.throws(() => writeJointAssembly(source, mesh, mounts, wrongMode));
  const normal = writeJointAssembly(source, mesh, mounts);
  assert.throws(() => verifyJointAssembly(source, mesh, mounts, normal, wrongMode));
});

rust('сверяет по готовому файлу каждое поле при подмене одной или обеих копий', () => {
  const source = sketch(), reference = makeEnvelopeFixture(18);
  const bytes = writeJointAssembly(source, reference, manualMounts, selection);
  for (const change of [
    (tree: AssemblyTree) => {
      const entry = field(tree.document, 'FurnList').children[0];
      tree.tags.set(field(entry, 'DatumMode'), 4);
    },
    (tree: AssemblyTree) => {
      const entry = field(tree.document, 'FurnList').children[0];
      field(field(entry, 'Holes').children[0], 'Depth').value = 18;
    },
    (tree: AssemblyTree) => { field(field(tree.document, 'Model').children[1], 'FastID').value = envelopeFastId + 1; },
    (tree: AssemblyTree) => { field(field(field(tree.document, 'Model').children[2], 'Trans'), 'Ry').value = 0; },
  ]) {
    const tree = readTree(bytes);
    change(tree);
    const altered = encodeTree(tree);
    assert.throws(() => verifyJointAssembly(source, reference, manualMounts, altered, selection));
  }
  const pair = [reference, bytes].map(original => {
    const tree = readTree(original);
    tree.tags.set(field(field(tree.document, 'FurnList').children[0], 'DatumMode'), 4);
    return encodeTree(tree);
  });
  assert.throws(() => writeJointAssembly(source, pair[0], manualMounts, selection));
  assert.throws(() => verifyJointAssembly(source, pair[0], manualMounts, pair[1], selection));
});

rust('создаёт отдельную сборку из эскиза Rust с двумя блоками и одной точной записью для двух установок', () => {
  const source = sketch(), original = Buffer.from(source);
  const reference = makeAssemblyFixture({ edit(model) {
    field(model.children[2], 'Name').value = 'Запрещённое имя';
    field(model.children[0], 'Mat').value = 'Чужой материал';
  } });
  const result = writeJointAssembly(source, reference, mounts);
  const native = readJointModel(result, 2);
  assert.deepEqual([...native.links], [[105, 1122], [106, 1122]]);
  assert.equal(native.catalog.size, 1);
  assert.ok(sameJointEntries(readJointModel(reference, 2), native).has(1122));
  verifyJointAssembly(source, reference, mounts, result);
  assert.ok(source.equals(original));
  assert.ok(writeJointAssembly(source, reference, mounts).equals(result));
  const title = 'ПРОВЕРКА. Заданные соединения. До производства нужна проверка';
  const codes = new WeakMap<NativeNode, number>();
  const { model } = readNativeApprovalModel(result, root => {
    if (root.name === 'Header') assert.equal(nativeValue(field(root, 'Article'), 'Name'), title);
  }, true, codes);
  const [module, a, b] = model.children;
  assert.equal(nativeValue(module, 'Name'), title);
  for (const group of [module, field(module, 'Objs').children[0]]) {
    assert.equal(nativeValue(group, 'Type'), 1005);
    assert.deepEqual(group.children.map(n => n.name), ['Type', 'Name', 'ID', 'Trans', 'Params', 'JointLength', 'Objs']);
    assert.equal(codes.get(field(group, 'JointLength')), 5);
    assert.equal(nativeValue(group, 'JointLength'), 0);
  }
  assert.deepEqual([a, b].map(n => nativeValue(n, 'Name')), [nativeValue(native.catalog.get(1122), 'Name'), 'Крепёж 106']);
  const job = jointJob(reference, result);
  job.placements = mounts.map(m => ({ sample: job.placements[0].sample, ownerUid: m.ownerUid,
    faceUid: 101, edgeUid: 102, entry: m.frame.origin }));
  const report = compareApprovalJoints(reference, result, job);
  assert.equal(report.status, 'matched', JSON.stringify(report));
});

rust('отклоняет JointLength после Objs у корня и вложенного блока даже при совпадающем значении', () => {
  const source = sketch(), reference = makeAssemblyFixture();
  const bytes = writeJointAssembly(source, reference, mounts);
  for (const nested of [false, true]) {
    const tree = readTree(bytes);
    const root = field(tree.document, 'Model').children[0];
    const group = nested ? field(root, 'Objs').children[0] : root;
    const length = field(group, 'JointLength');
    group.children = [...group.children.filter(n => n !== length), length];
    const changed = encodeTree(tree);
    assert.throws(() => verifyJointAssembly(source, reference, mounts, changed));
  }
});

rust('отказывает при неподтверждённой ссылке, сетке, служебных данных в каталоге и неверной установке', () => {
  const source = sketch(), reference = makeAssemblyFixture(), first = mounts[0];
  const invalid = [
    makeAssemblyFixture({ mesh: false }),
    makeAssemblyFixture({ edit(_, list) { field(list.children[0], 'Name').value = 'C:\\private\\data'; } }),
    makeAssemblyFixture({ edit(_, list) {
      const data = field(list.children[0], 'TriData').value as Buffer;
      data.write('C:\\private', 8, 'utf16le');
    } }),
    makeAssemblyFixture({ edit(_, list) { list.children[0].children.push({ name: 'Note', value: 'private', children: [] }); } }),
  ];
  for (const bytes of invalid) assert.throws(() => writeJointAssembly(source, bytes, mounts),
    (error: Error) => !error.message.includes('private'));
  for (const mounts of [[], [first, first], [{ ...first, ownerUid: 104 }], [{ ...first, ownerUid: 2 ** 31 }],
    [{ ...first, fastId: 1 }], Array(513).fill(first),
    [{ ...first, frame: { ...first.frame, rotation: [0, 0, 0, 2] } } as JointMount]])
    assert.throws(() => writeJointAssembly(source, reference, mounts));
  assert.throws(() => writeJointAssembly(reference, reference, mounts));
});

// Правим именно готовую запись, без вызова кодека проверочной сборки.
function change(bytes: Buffer, mutate: (doc: Buffer) => Buffer) {
  const start = bytes.lastIndexOf(Buffer.of(1, 0, 0, 255, 1)) + 5;
  return Buffer.concat([bytes.subarray(0, start), deflateSync(mutate(inflateSync(bytes.subarray(start))))]);
}

rust('независимо отклоняет другую позу, хвост, подмену материала, числового типа и лишнюю строку словаря', () => {
  const source = sketch(), reference = makeAssemblyFixture();
  const result = writeJointAssembly(source, reference, mounts);
  const verify = (bytes: Buffer) => verifyJointAssembly(source, reference, mounts, bytes);
  verify(result);
  assert.throws(() => verify(writeJointAssembly(source, reference, mounts.slice(1))));
  assert.throws(() => verify(writeJointAssembly(source, reference, [{ ...mounts[0], frame: mounts[1].frame }, mounts[1]])));
  assert.throws(() => verify(Buffer.concat([result, Buffer.of(0)])));
  const replace = (needle: Buffer, patch: (data: Buffer, at: number) => void) => {
    const changed = change(result, doc => {
      const at = doc.indexOf(needle);
      assert.ok(at >= 0);
      patch(doc, at);
      return doc;
    });
    assert.throws(() => verify(changed));
  };
  replace(Buffer.from('Плита', 'utf16le'), (doc, i) => { doc[i]++; });
  replace(Buffer.from('Крепёж 106', 'utf16le'), (doc, i) => { doc[i]++; });
  replace(Buffer.of(5, 0, 0, 0, 0, 0, 0, 0, 0), (doc, i) => { doc[i] = 9; });
  const extra = change(result, doc => {
    const count = doc.readUInt32LE();
    let at = 4;
    for (let i = 0; i < count; i++) at += 4 + doc.readUInt32LE(at);
    doc.writeUInt32LE(count + 1);
    return Buffer.concat([doc.subarray(0, at), Buffer.of(3, 0, 0, 0), Buffer.from('new'), doc.subarray(at)]);
  });
  assert.throws(() => verify(extra));
});

rust('не копирует чужие примечания, название владельца и служебную часть другой установки', () => {
  const source = sketch();
  const reference = makeAssemblyFixture({ edit(model) {
    const owner = model.children[2];
    field(owner, 'Name').value = 'Имя из образца';
    const row = { name: 'Var', value: undefined, children: [
      { name: 'Name', value: 'Служебное поле', children: [] }, { name: 'Value', value: 'Служебное значение', children: [] },
    ] };
    field(owner, 'Params').children.push({ name: 'User', value: undefined, children: [row] });
  } });
  const clean = writeJointAssembly(source, makeAssemblyFixture(), mounts);
  const bytes = writeJointAssembly(source, reference, mounts);
  assert.ok(bytes.equals(clean));
  verifyJointAssembly(source, reference, mounts, bytes);
  for (const name of ['Евровинт', 'Винт 6,5×38 мм', 'SCREW_72_X']) {
    const allowed = makeAssemblyFixture({ edit(_, list) { field(list.children[0], 'Name').value = name; } });
    verifyJointAssembly(source, allowed, mounts, writeJointAssembly(source, allowed, mounts));
  }
  for (const name of ['Евровинт частный заказ', 'Винт тел 1234567', 'Винт user@example.test', 'Винт https://example.test']) {
    const invalid = makeAssemblyFixture({ edit(_, list) { field(list.children[0], 'Name').value = name; } });
    assert.throws(() => writeJointAssembly(source, invalid, mounts));
  }
});

rust('сверяет каждый исходный узел, свойство, каталог и тело в прочитанной копии', () => {
  const source = sketch(), reference = makeAssemblyFixture();
  const result = writeJointAssembly(source, reference, mounts);
  for (const change of [
    (tree: AssemblyTree) => { field(field(tree.document, 'Camera'), 'Scale').value = 1; },
    (tree: AssemblyTree) => { field(field(tree.header, 'Article'), 'Name').value = 'Изделие'; },
    (tree: AssemblyTree) => { field(tree.document, 'FurnList').children.push(field(tree.document, 'FurnList').children[0]); },
    (tree: AssemblyTree) => { field(field(tree.document, 'FurnList').children[0], 'ParamOffset').value = 1; },
    (tree: AssemblyTree) => {
      const mesh = field(field(tree.document, 'FurnList').children[0], 'TriData').value as Buffer;
      mesh[mesh.length - 4] ^= 1;
    },
    (tree: AssemblyTree) => { field(field(tree.document, 'Model').children[1], 'FastID').value = 222; },
    (tree: AssemblyTree) => { field(field(tree.document, 'Model').children[2], 'ID').value = 105; },
    (tree: AssemblyTree) => { tree.tags.set(field(field(tree.document, 'Model').children[2], 'ID'), 4); },
    (tree: AssemblyTree) => { field(tree.document, 'Model').children.reverse(); },
    (tree: AssemblyTree) => {
      const [root, extra] = field(tree.document, 'Model').children;
      field(field(root, 'Objs').children[0], 'Objs').children.push(extra);
    },
    (tree: AssemblyTree) => {
      const [root, instance] = field(tree.document, 'Model').children;
      field(instance, 'Params').children.push(field(field(root, 'Params'), 'User'));
    },
  ]) {
    const tree = readTree(result);
    change(tree);
    const changed = encodeTree(tree);
    assert.throws(() => verifyJointAssembly(source, reference, mounts, changed));
  }
});

rust('выявляет неоднозначные подписи и подмену имени первой установки вместо изменения каталога при сохранении', () => {
  const source = sketch(), reference = makeAssemblyFixture();
  const tree = readTree(writeJointAssembly(source, reference, mounts));
  const owner = field(tree.document, 'Model').children[1];
  field(owner, 'Name').value = 'Крепёж 105';
  assert.throws(() => verifyJointAssembly(source, reference, mounts, encodeTree(tree)));
  for (const name of ['Крепёж 106', 'крепёж 106']) {
    const ambiguous = makeAssemblyFixture({ edit(_, list) { field(list.children[0], 'Name').value = name; } });
    assert.throws(() => writeJointAssembly(source, ambiguous, mounts));
  }
});

rust('отказывает при неподтверждённом одиночном слове Edges', () => {
  const source = sketch();
  for (const count of [0xffff_ffff, 9]) {
    const invalid = makeAssemblyFixture({ edit(_, list) {
      const value = Buffer.alloc(4);
      value.writeUInt32LE(count);
      list.children[0].children.push({ name: 'Edges', value, children: [] });
    } });
    assert.throws(() => writeJointAssembly(source, invalid, mounts));
  }
});

rust('не принимает вещественный тег целочисленного режима или индекса даже при совпадающем числе', () => {
  const source = sketch();
  const bytes = writeJointAssembly(source, makeAssemblyFixture(), mounts);
  for (const key of ['DrillMode', 'DatumMode', 'RotEdgeIndex', 'RotHoleIndex', 'ParamType', 'Color']) {
    const property = (entry: NativeNode) => field(key === 'DrillMode' ? field(entry, 'Holes').children[0] : entry, key);
    const invalid = makeAssemblyFixture({ edit(_, list) {
      Object.assign(property(list.children[0]), { real: true });
    } });
    assert.throws(() => writeJointAssembly(source, invalid, mounts), key);
    // Даже синхронное искажение образца и копии не должно пройти сравнение.
    const tree = readTree(bytes);
    tree.tags.set(property(field(tree.document, 'FurnList').children[0]), 5);
    const changed = encodeTree(tree);
    assert.throws(() => verifyJointAssembly(source, invalid, mounts, changed), key);
  }
});

rust('сохраняет первое имя каждого FastID по порядку установок и отказывает при совпадении имён', () => {
  const source = sketch();
  const reference = (other: string) => makeAssemblyFixture({ edit(model, catalog) {
    const first = catalog.children[0];
    field(first, 'Name').value = 'Винт 6×40';
    const second = structuredClone(first);
    field(second, 'TriData').value = field(first, 'TriData').value;
    second.name = 'F1123';
    field(second, 'FastID').value = 1123;
    field(second, 'Name').value = other;
    catalog.children.push(second);
    const owner = structuredClone(model.children[2]);
    field(owner, 'ID').value = 704;
    field(owner, 'FastID').value = 1123;
    field(field(owner, 'Trans'), 'X').value = 94;
    model.children.push(owner);
  } });
  const ordered = [{ ...mounts[1], fastId: 1123 }, mounts[0],
    { ...mounts[1], ownerUid: 107, frame: { ...mounts[1].frame, origin: [76, 40, 98] } } satisfies JointMount];
  const sample = reference('Винт 7×40');
  const bytes = writeJointAssembly(source, sample, ordered);
  verifyJointAssembly(source, sample, ordered, bytes);
  const model = field(readTree(bytes).document, 'Model');
  assert.deepEqual(model.children.slice(1).map(obj => nativeValue(obj, 'Name')),
    ['Винт 7×40', 'Винт 6×40', 'Крепёж 107']);
  assert.throws(() => writeJointAssembly(source, reference('Винт 6×40'), ordered));
  const collision = readTree(source);
  const group = field(field(collision.document, 'Model').children[0], 'Objs').children[0];
  field(field(group, 'Objs').children[0], 'Name').value = 'ВИНТ  7×40';
  assert.throws(() => writeJointAssembly(encodeTree(collision), sample, ordered));
});

rust('для одного слова Edges различает нулевой список и узкое сочетание одной объёмной поверхности', () => {
  const source = sketch();
  function sample(word: number, withEdgeIndex: boolean, triangleIndex: number) {
    return makeAssemblyFixture({ edit(_, list) {
      const entry = list.children[0];
      // Объединяем грани двух материалов в одну поверхность, сохраняя все четыре треугольника.
      const mesh = field(entry, 'TriData').value as Buffer;
      const start = (offset: number) => offset + 4 + 2 * mesh.readUInt32LE(offset) + 16 * 8 + 1 + 4;
      const first = start(4), end = first + 2 * 112;
      const surface = Buffer.concat([mesh.subarray(0, end), mesh.subarray(start(end))]);
      surface.writeUInt32LE(1);
      surface.writeUInt32LE(4, first - 4);
      field(entry, 'TriData').value = surface;
      if (!withEdgeIndex) entry.children = entry.children.filter(n => n.name !== 'RotEdgeIndex');
      entry.children.push({ name: 'Edges', value: Buffer.of(word, 0, 0, 0), children: [] },
        { name: 'RotTriIndex', value: triangleIndex, children: [] });
    } });
  }
  for (const reference of [sample(0, true, 0), sample(9, false, 1)]) {
    const result = writeJointAssembly(source, reference, mounts);
    verifyJointAssembly(source, reference, mounts, result);
    assert.ok(sameJointEntries(readJointModel(reference, 2), readJointModel(result, 2)).has(1122));
  }
  for (const reference of [sample(8, false, 1), sample(9, true, 1), sample(9, false, 0)])
    assert.throws(() => writeJointAssembly(source, reference, mounts));
});

// В тестовой паре сдвинуто локальное начало и назначены свои ID.
// Два материала сетки оставляем раздельными и задаём типы чисел БАЗИС 10.13.
const splitMounts: JointMount[] = [37, 89].map((x, i) => ({
  ownerUid: 903 + i, fastId: 8521, frame: { origin: [x, 40, 95.5], rotation: [0, 0, 0, 1] },
}));

function splitSurfaceSample(edit?: (entry: NativeNode, tags: AssemblyTree['tags']) => void) {
  const tags = new WeakMap<NativeNode, number>(), sections: NativeNode[] = [];
  const { model, furnitureList } = readNativeApprovalModel(makeAssemblyFixture({ originZ: 2.5 }),
    section => sections.push(section), true, tags);
  const [face, edge, owner] = model.children;
  field(face, 'ID').value = 810;
  field(edge, 'ID').value = 811;
  field(owner, 'ID').value = 812;
  field(owner, 'FastID').value = 8521;
  field(field(owner, 'Trans'), 'X').value = 37;
  const entry = furnitureList!.children[0];
  entry.name = 'F8521';
  field(entry, 'Name').value = 'Винт 6×40';
  field(entry, 'FastID').value = 8521;
  const edges = { name: 'Edges', value: Buffer.of(9, 0, 0, 0), children: [] };
  tags.set(edges, 7);
  const mesh = field(entry, 'TriData');
  entry.children = entry.children.filter(n => n !== mesh && n.name !== 'Color');
  entry.children.splice(entry.children.indexOf(field(entry, 'Holes')) + 1, 0, mesh, edges);
  for (const n of entry.children) {
    if (typeof n.value !== 'number') continue;
    if (n.name === 'DatumMode' || n.name === 'ParamType') tags.set(n, 3);
    else if (n.name !== 'FastID' && !n.name.startsWith('Rot')) tags.set(n, 5);
  }
  for (const hole of field(entry, 'Holes').children)
    for (const n of hole.children) tags.set(n, n.name === 'DrillMode' ? 3 : 5);
  edit?.(entry, tags);
  return encodeTree({ header: sections[0], document: sections[1], tags });
}

rust('точно переносит заново выбранную запись БАЗИС 10.13 с двумя поверхностями и словом 9', () => {
  const source = sketch(), sample = splitSurfaceSample();
  assert.ok(readJointModel(sample, 2).meshes.has(8521));
  const result = writeJointAssembly(source, sample, splitMounts);
  verifyJointAssembly(source, sample, splitMounts, result);
  assert.ok(sameJointEntries(readJointModel(sample, 2), readJointModel(result, 2)).has(8521));
  const job = jointJob(sample, result);
  job.placements = splitMounts.map(({ ownerUid, frame }) => ({
    ownerUid, faceUid: 101, edgeUid: 102, entry: [frame.origin[0], 40, 98],
    sample: { ownerUid: 812, faceUid: 810, edgeUid: 811 },
  }));
  assert.equal(compareApprovalJoints(sample, result, job).status, 'matched');
  const changed = readTree(result);
  const entry = field(changed.document, 'FurnList').children[0];
  changed.tags.set(field(entry, 'DatumMode'), 4);
  const wrongTag = encodeTree(changed);
  assert.throws(() => verifyJointAssembly(source, sample, splitMounts, wrongTag));
  const changedJob = { ...job, candidateSha256: jointJob(sample, wrongTag).candidateSha256 };
  assert.equal(compareApprovalJoints(sample, wrongTag, changedJob).status, 'different');
});

rust('отклоняет подмены формы, полей, режимов и тегов двухповерхностной записи', () => {
  const source = sketch();
  const hole = (n: NativeNode) => field(n, 'Holes').children[1];
  const corruptions: Array<(n: NativeNode, tags: AssemblyTree['tags']) => void> = [
    n => { field(n, 'Edges').value = Buffer.alloc(4, 255); },
    n => { field(n, 'Edges').value = Buffer.of(8, 0, 0, 0); },
    n => { field(n, 'RotHoleIndex').value = 0; },
    n => { field(n, 'RotEdgeIndex').value = 1; },
    n => { field(n, 'DatumMode').value = 3; },
    n => { field(n, 'ParamType').value = 2; },
    n => { field(n, 'ParamOffset').value = 1; },
    n => { field(hole(n), 'DrillMode').value = 1; },
    n => { field(hole(n), 'X').value = .5; },
    n => { field(hole(n), 'Z').value = -12; },
    n => { field(n, 'Holes').children.reverse(); },
    n => { hole(n).children.reverse(); },
    n => { n.children.push(...n.children.splice(-2, 1)); },
    (n, tags) => { tags.set(field(n, 'DatumMode'), 4); },
    (n, tags) => { tags.set(field(n, 'ParamType'), 4); },
    (n, tags) => { tags.set(field(hole(n), 'DrillMode'), 4); },
    (n, tags) => { tags.set(field(hole(n), 'DirZ'), 4); },
    (n, tags) => { tags.set(field(n, 'MinX'), 4); },
    (n, tags) => {
      const color = { name: 'Color', value: 0, children: [] };
      tags.set(color, 3);
      n.children.push(color);
    },
    n => { field(n, 'TriData').value = (field(n, 'TriData').value as Buffer).subarray(0, -1); },
    n => {
      const mesh = field(n, 'TriData').value as Buffer;
      mesh.writeFloatLE(NaN, 8 + 2 * mesh.readUInt32LE(4) + 16 * 8 + 1 + 4);
    },
  ];
  for (const change of corruptions) {
    const invalid = splitSurfaceSample(change);
    assert.throws(() => writeJointAssembly(source, invalid, splitMounts), String(change));
  }
});
