import { it } from 'vitest';
import assert from 'node:assert/strict';
import { makeAssemblyFixture } from '../../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { encodeTree, readTree, type Tags } from '../src/approval-b3d-assembly-codec.js';
import { parseJointEnvelope, supportsManualEnvelope } from '../src/approval-b3d-assembly-envelope.js';
import { field } from '../src/approval-b3d-assembly-layout.js';
import { projectEnvelopeGeometry } from '../src/approval-b3d-joint-envelope.js';
import { readJointModel } from '../src/approval-b3d-joint-model.js';
import type { NativeNode } from '../src/native-artifact.js';
import { envelopeFastId, envelopeSample, makeEnvelopeFixture, manualEnvelope } from './approval-b3d-assembly-envelope-fixture.js';

it('требует установку для каждого определения каталога даже при совпадающем числе записей и владельцев', () => {
  const tree = readTree(makeEnvelopeFixture());
  const owners = field(tree.document, 'Model').children;
  const entries = field(tree.document, 'FurnList').children;
  field(owners[3], 'FastID').value = envelopeFastId;
  const supports = () => supportsManualEnvelope(readJointModel(encodeTree(tree), 2), envelopeSample);
  assert.equal(supports(), false);
  entries.pop();
  assert.equal(supports(), true);
});

it('проверяет короткую запись рёбер у соседней установки даже при выборе крепежа без сетки', () => {
  const tree = readTree(makeEnvelopeFixture());
  const other = field(tree.document, 'FurnList').children[1];
  const [entry] = readJointModel(makeAssemblyFixture({ thickness: 16 }), 1).catalog.values();
  const mesh = field(entry, 'TriData');
  const edges = { name: 'Edges', value: Buffer.alloc(4), children: [] };
  other.children.push(mesh, edges);
  tree.tags.set(mesh, 7);
  tree.tags.set(edges, 7);
  const selection = { sample: envelopeSample, envelope: manualEnvelope };
  for (const word of [0, 555, 9]) {
    edges.value.writeUInt32LE(word);
    const model = readJointModel(encodeTree(tree), 2);
    assert.equal(model.meshes.size, 1);
    assert.equal(supportsManualEnvelope(model, envelopeSample), word === 0, String(word));
    if (word === 0) assert.deepEqual(projectEnvelopeGeometry(model, selection).issues, []);
    else assert.throws(() => projectEnvelopeGeometry(model, selection));
  }
});

it('принимает только четыре явно заданных поля данных и сохраняет дробные размеры', () => {
  const valid = { ...manualEnvelope, projectionMm: 0.12500000000000003 };
  assert.deepEqual(parseJointEnvelope(Object.freeze({ ...valid })), valid);
  assert.deepEqual(parseJointEnvelope(Object.assign(Object.create(null), manualEnvelope)), manualEnvelope);
  let read = false;
  for (const key of Object.keys(valid)) {
    const rest = Object.fromEntries(Object.entries(valid).filter(([k]) => k !== key));
    for (const input of [
      rest, Object.assign(Object.create(valid), rest),
      Object.defineProperty({ ...valid }, key, { enumerable: false }),
      Object.defineProperty({ ...valid }, key, { get() { read = true; return 0; } }),
      ...[null, undefined, '0', false, -0, -1, 1_000_001, Infinity, NaN].map(value => ({ ...valid, [key]: value })),
    ]) assert.throws(() => parseJointEnvelope(input), key);
  }
  for (const input of [
    { ...valid, diameterMm: 0 }, { ...valid, insertionMm: 0 }, { ...valid, confirmed: 1 },
    { ...valid, extra: true }, { ...valid, [Symbol()]: 0 }, new Proxy(valid, {}), null, [],
  ]) assert.throws(() => parseJointEnvelope(input));
  assert.equal(read, false);
});

it('сверяет типы записи и владельца, обе оси, схему входа и привязку к реальной паре', () => {
  const bytes = makeEnvelopeFixture(), model = readJointModel(bytes, 2);
  assert.ok(supportsManualEnvelope(model, envelopeSample));
  assert.ok(supportsManualEnvelope(model, { ...envelopeSample, ownerUid: 8504 }));
  for (const key of Object.keys(envelopeSample))
    assert.equal(supportsManualEnvelope(model, { ...envelopeSample, [key]: 389 }), false);
  const hole = (n: NativeNode) => field(n, 'Holes').children[1];
  const changes: Array<(n: NativeNode, owner: NativeNode, tags: Tags) => void> = [
    n => { field(n, 'Name').value = 'First name'; },
    n => { field(n, 'RotHoleIndex').value = 0; },
    n => { field(n, 'RotEdgeIndex').value = 0; },
    n => { field(n, 'ParamOffset').value = 0; },
    n => { field(n, 'DatumMode').value = 1; },
    n => { field(n, 'ParamType').value = 2; },
    n => { n.children.pop(); },
    n => { n.children.push(...n.children.splice(-2, 1)); },
    n => { field(n, 'Holes').children.reverse(); },
    n => { hole(n).children.reverse(); },
    n => { field(hole(n), 'X').value = 0; },
    n => { field(hole(n), 'Y').value = 0.01; },
    n => { field(hole(n), 'DrillMode').value = 1; },
    (n, _, tags) => { tags.set(field(n, 'ParamOffset'), 4); },
    (n, _, tags) => { tags.set(field(n, 'MinX'), 3); },
    (n, _, tags) => { tags.set(field(hole(n), 'DirX'), 4); },
    (n, _, tags) => { tags.set(field(hole(n), 'DrillMode'), 4); },
    (_, owner) => { field(owner, 'Params').children = []; },
    (_, owner) => { field(field(owner, 'Trans'), 'Ry').value = -Math.SQRT1_2; },
    (_, owner, tags) => { tags.set(field(owner, 'SalonType'), 4); },
    (_, owner, tags) => { tags.set(field(field(owner, 'Trans'), 'X'), 4); },
  ];
  for (const name of ['TriData', 'Edges', 'Color', 'RotTriIndex', 'ParData', 'Extra']) {
    changes.push((n, _, tags) => {
      const binary = name === 'TriData' || name === 'Edges';
      const item = { name, value: binary ? Buffer.alloc(4) : 0, children: [] };
      tags.set(item, binary ? 7 : 3);
      n.children.push(item);
    });
  }
  for (const change of changes) {
    const tree = readTree(bytes);
    change(field(tree.document, 'FurnList').children[0], field(tree.document, 'Model').children[2], tree.tags);
    const altered = encodeTree(tree);
    let source;
    try { source = readJointModel(altered, 2); }
    catch { continue; } // Отдельные повреждения отсекает уже общее чтение B3D.
    assert.equal(supportsManualEnvelope(source, envelopeSample), false, String(change));
  }
});
