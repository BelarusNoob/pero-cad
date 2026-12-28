import assert from 'node:assert/strict';
import { test } from 'vitest';
import { jointJob, makeJointFixture } from '../../../scripts/acceptance/fixtures/approval-joints.mjs';
import { compareApprovalJoints } from '../src/approval-b3d-joints.js';
import { nativeChild } from '../src/native-artifact.js';
import { clipAxis, type Panel } from '../src/approval-b3d-axes-clip.js';
import { checkJointGeometry, measuredJointMatches, uncheckedJointContacts } from '../src/approval-b3d-joint-geometry.js';
import type { JointProjection } from '../src/approval-b3d-joint-projection.js';
import { framePoint, identity, multiplyRotation } from '../src/frames.js';
import type { Frame, Vec3 } from '../src/spec.js';

const target = { faceUid: 2, edgeUid: 3, ownerUid: 7 };
const q = Math.SQRT1_2;

function fixture(nested = true): JointProjection {
  const panels: Panel[] = [
    { uid: 2, origin: [0, 0, 0], rotation: identity, min: [0, 0, 0], max: [93, 82, 13], processed: false },
    { uid: 3, origin: [41.5, 0, 13], rotation: [0, -q, 0, q], min: [0, 0, 0], max: [77, 80, 19], processed: false },
  ];
  return {
    panels, profile: '10.13', coverage: 'complete', warnings: [], hits: [], obstacles: [],
    counts: { panels: 2, usedPanels: 2, axes: 2, usedAxes: 2, crossings: nested ? 3 : 2, touches: nested ? 1 : 2, missed: 0, uncertain: 0 },
    axes: [
      { ownerUid: 7, index: 0, diameter: 6, mode: 1, start: [32, 43, 0], end: [32, 43, 13] },
      { ownerUid: 7, index: 1, diameter: 4, mode: 2, start: [32, 43, nested ? 0 : 13], end: [32, 43, 39] },
    ],
    frames: new Map([[7, { origin: [32, 43, 0], rotation: identity }]]),
    envelopes: new Map([[7, { min: [-5, -5, -2], max: [5, 5, 39] }]]),
    corners: new Map([[2, 0], [3, 0]]),
  };
}

function check(p: JointProjection, entry?: Vec3) {
  p.hits = p.axes.flatMap(axis => p.panels.flatMap(panel => clipAxis({ panel, adjusted: [] }, axis) ?? []));
  return checkJointGeometry(p, target, entry);
}

function measure(p: JointProjection) {
  const result = check(p, p.axes[0].start);
  assert.equal(result.status, 'matched');
  return result.measurement;
}

function rotate(p: JointProjection, frame: Frame) {
  for (const part of [...p.panels, ...p.frames.values()]) {
    part.origin = framePoint(frame, part.origin);
    part.rotation = multiplyRotation(frame.rotation, part.rotation);
  }
  for (const axis of p.axes) {
    axis.start = framePoint(frame, axis.start);
    axis.end = framePoint(frame, axis.end);
  }
}

test('обе схемы дают одни и те же участки в двух плитах без повторного суммирования', () => {
  const a = measure(fixture()), b = measure(fixture(false));
  assert.equal(a.secondaryStart, 'face');
  assert.equal(b.secondaryStart, 'edge');
  assert.deepEqual(a.entry, [32, 43, 0]);
  assert.deepEqual(a.direction, [0, 0, 1]);
  assert.deepEqual(a.face, { entry: [32, 43, 0], exit: [32, 43, 13], depthMm: 13, diameterMm: 6, thicknessMm: 13 });
  assert.equal(a.edge.entry[0], 0);
  assert.ok(Math.abs(a.edge.exit[0] - 26) < 1e-8 && Math.abs(a.edge.entry[2] - 9.5) < 1e-8);
  assert.ok(Math.abs(b.edge.depthMm - 26) < 1e-8);
  assert.equal(b.edge.thicknessMm, 19);
  assert.equal(b.edge.diameterMm, 4);
  assert.ok(!measuredJointMatches(a, b));
  for (const part of ['face', 'edge'] as const) for (const field of ['depthMm', 'diameterMm', 'thicknessMm'] as const) {
    const changed = structuredClone(a);
    changed[part][field] += 1e-6;
    assert.ok(!measuredJointMatches(a, changed));
  }
});

test('перенос, общий поворот и смена стороны не меняют схему', () => {
  const a = measure(fixture());
  for (const rotation of [[0, 1, 0, 0], [q, 0, 0, q], [0, Math.sin(.31), 0, Math.cos(.31)]] as Frame['rotation'][]) {
    const p = fixture();
    rotate(p, { origin: [1400, -345, 718], rotation });
    assert.ok(measuredJointMatches(a, measure(p)));
    assert.deepEqual(uncheckedJointContacts(p, []), [{ faceUid: 2, edgeUid: 3 }]);
  }
});

test('отклоняет сдвиг, недоход, просвет, перекрытие, неверные режимы, разворот и сквозной торец', () => {
  assert.equal(check(fixture(), [32, 43.000001, 0]).status, 'different');
  const changes: ((p: JointProjection) => void)[] = [
    p => p.axes[0].start[2] -= .1,
    p => p.axes[0].end[2] -= .1,
    p => p.axes[0].end[2] += .1,
    p => p.axes[1].start[2] += .1,
    p => p.axes[1].mode = 1,
    p => p.axes[1].diameter = 7,
    p => p.axes[1].end[2] = 90,
    p => p.axes[1].start[1] = p.axes[1].end[1] = 43.1,
    p => [p.axes[1].start, p.axes[1].end] = [p.axes[1].end, p.axes[1].start],
    p => p.panels[1].origin[2] += .05,
    p => p.panels[1].origin[2] -= .05,
    p => p.panels[1].origin[0] += .05,
  ];
  for (const change of changes) {
    const p = fixture();
    change(p);
    assert.equal(check(p).status, 'different', String(change));
  }
});

test('не засчитывает микрослой, касание радиусом, недостающие и некорректные габариты', () => {
  const changes: ((p: JointProjection) => void)[] = [
    p => p.axes[1].end[2] = 13.00001,
    p => p.panels[0].min[0] = 29,
    p => p.corners.delete(3),
    p => p.corners.set(2, NaN),
    p => p.frames.delete(7),
    p => p.envelopes.delete(7),
    p => p.envelopes.get(7)!.max[0] = NaN,
    p => p.envelopes.get(7)!.max[2] = 18,
    p => p.frames.get(7)!.rotation = [0, 0, 0, 0],
  ];
  for (const change of changes) {
    const p = fixture();
    change(p);
    assert.equal(check(p).status, 'incomplete', String(change));
  }
});

test('проверяет прямой участок торца и углы головки у скругления пласти', () => {
  const p = fixture();
  p.corners.set(3, 12);
  p.panels[1].min[1] = 29;
  assert.equal(check(p).status, 'incomplete');
  p.panels[1].min[1] = 25;
  p.corners.set(2, 16);
  p.panels[0].min = [24, 35, 0];
  assert.equal(check(p).status, 'incomplete');
  p.panels[0].min = [21, 32, 0];
  assert.equal(check(p).status, 'matched');
});

test('габарит головки, внешняя полупрямая и весь канал закрываются даже при свободном центре', () => {
  for (const z of [-134, -3, 9, 35]) {
    const p = fixture();
    const part: Panel = { ...p.panels[0], uid: 5, min: [36.9, 42, 0], max: [39, 44, 2], origin: [0, 0, z] };
    p.panels.push(part);
    p.corners.set(5, .6);
    assert.notEqual(check(p).status, 'matched');
    part.min[0] = 37.1;
    if (z > 0) {
      // Теперь канал свободен, но третья панель ещё внутри одной из плит.
      assert.equal(check(p).status, 'incomplete');
      part.origin[0] = 60;
    }
    assert.equal(check(p).status, 'matched');
    p.obstacles.push({ uid: 6, min: [36, 42, z], max: [38, 44, z + 1] });
    assert.notEqual(check(p).status, 'matched');
  }
});

test('повтор, наложение двух огибающих и пересечение чужого канала обнаруживаются независимо', () => {
  const p = fixture();
  const other: Frame = { rotation: identity, origin: [32, 43, 0] };
  p.frames.set(9, other);
  p.envelopes.set(9, p.envelopes.get(7)!);
  p.axes.push(...p.axes.map(a => ({ ...structuredClone(a), ownerUid: 9 })));
  for (const y of [43, 52, 54]) {
    other.origin[1] = y;
    for (const axis of p.axes.slice(2)) axis.start[1] = axis.end[1] = y;
    assert.equal(check(p).status, y === 43 ? 'different' : y === 54 ? 'matched' : 'incomplete');
  }
  other.origin[1] = 47;
  for (const axis of p.axes.slice(2)) axis.start[1] = axis.end[1] = 47;
  const overlap = check(p);
  assert.equal(overlap.status, 'incomplete');
  assert.match(overlap.message, /огибающей канала/);
});

test('список пар различает прямой контакт, выбранную пару, просвет, перекрытие и области вне скругления', () => {
  const p = fixture();
  assert.deepEqual(uncheckedJointContacts(p, [target]), []);
  p.corners.set(2, 15);
  p.corners.set(3, 8);
  const edge = p.panels[1];
  edge.origin = [2, -70, 13];
  assert.deepEqual(uncheckedJointContacts(p, []), []);
  edge.origin = [10, -62, 13];
  assert.deepEqual(uncheckedJointContacts(p, []), [{ faceUid: 2, edgeUid: 3 }]);
  for (const z of [12, 14]) {
    edge.origin[2] = z;
    assert.deepEqual(uncheckedJointContacts(p, []), []);
  }
});

test('обратная пласть и вход на максимуме второй координаты торца', () => {
  const p = fixture(false);
  p.panels[0].origin[2] = -13;
  p.panels[1] = {
    ...p.panels[1], origin: [0, 52.5, -90], rotation: [q, 0, 0, q], max: [80, 77, 19],
  };
  p.frames.get(7)!.rotation = [0, 1, 0, 0];
  p.axes[0].end[2] = p.axes[1].start[2] = -13;
  p.axes[1].end[2] = -39;
  const result = measure(p);
  assert.deepEqual(result.direction, [0, 0, -1]);
  assert.equal(result.edge.entry[1], 77);
  assert.ok(measuredJointMatches(measure(fixture(false)), result));
  p.obstacles.push({ uid: 15, min: [32, 43, 16], max: [33, 44, 17] });
  assert.equal(check(p).status, 'incomplete');
});

test('незаметный у оси наклон не скрывает пересечение на дальнем конце стыка', () => {
  const p = fixture(), edge = p.panels[1];
  edge.max[1] = p.panels[0].max[1] = 900;
  edge.rotation = multiplyRotation([-5e-11, 0, 0, 1], edge.rotation);
  assert.notEqual(check(p).status, 'matched');
  assert.deepEqual(uncheckedJointContacts(p, []), []);
});

test('поиск контактов ограничивает число пар до обхода и размер списка', () => {
  const p = fixture();
  const [face, edge] = p.panels;
  p.panels = Array.from({ length: 1415 }, () => face);
  assert.throws(() => uncheckedJointContacts(p, []), /пар панелей/);
  p.panels = Array.from({ length: 130 }, (_, i) => ({ ...(i % 2 ? face : edge), uid: 20 + i }));
  for (const panel of p.panels) p.corners.set(panel.uid, 0);
  assert.throws(() => uncheckedJointContacts(p, []), /непроверенных стыков/);
});

test('отсутствие карты габаритов не заменяется пустым списком', () => {
  for (const key of ['corners', 'envelopes', 'frames', 'obstacles'] as const) {
    const p = fixture();
    Reflect.deleteProperty(p, key);
    assert.equal(check(p).status, 'incomplete');
  }
});

test('для полной огибающей нужна свободная толщина и прямая часть торца даже при узком канале', () => {
  const p = fixture();
  const body = p.envelopes.get(7)!;
  body.min[0] = -9.6;
  assert.equal(check(p).status, 'incomplete');
  body.min[0] = -9.4;
  assert.equal(check(p).status, 'matched');
  p.corners.set(3, 10);
  p.panels[1].min[1] = 29;
  assert.equal(check(p).status, 'incomplete');
  p.panels[1].min[1] = 27.9;
  assert.equal(check(p).status, 'matched');
});

test('обе установки в B3D отклоняются при взаимном проникновении вторых плит вдали от осей', () => {
  const reference = makeJointFixture();
  for (const y of [45, 49, 50]) {
    const candidate = makeJointFixture({ edit(model) {
      const [, side, owner] = model.children;
      const second = structuredClone(side), fastener = structuredClone(owner);
      nativeChild(second, 'Contour')!.value = Buffer.from(nativeChild(side, 'Contour')!.value as Buffer);
      nativeChild(second, 'ID')!.value = 402;
      nativeChild(nativeChild(second, 'Trans'), 'Y')!.value = y;
      nativeChild(fastener, 'ID')!.value = 703;
      nativeChild(nativeChild(fastener, 'Trans'), 'X')!.value = 92;
      nativeChild(nativeChild(fastener, 'Trans'), 'Y')!.value = y + 9;
      model.children.push(second, fastener);
    } });
    const job = jointJob(reference, candidate);
    job.placements.push({ ...job.placements[0], ownerUid: 703, edgeUid: 402, entry: [92, y + 9, 18] });
    const report = compareApprovalJoints(reference, candidate, job);
    const expected = y === 45 ? 'different' : 'matched';
    assert.deepEqual(report.placements.map(row => row.status), [expected, expected]);
    assert.equal(report.status, expected);
  }
});

test('чужая плита у дальней грани пласти после общего поворота допустима только до касания', () => {
  for (const penetration of [-1, 0, .000001, 3]) {
    const p = fixture();
    p.panels.push({ ...p.panels[0], uid: 6, origin: [93 - penetration, 3, 0] });
    p.corners.set(6, 0);
    rotate(p, { origin: [236, 42, -81], rotation: [0, Math.sin(.24), 0, Math.cos(.24)] });
    assert.equal(check(p).status, penetration > 0 ? 'different' : 'matched');
    p.corners.set(6, 1);
    assert.equal(check(p).status, penetration > 0 ? 'incomplete' : 'matched');
  }
});

test('наклонная панель у угла разделяется осью, перпендикулярной двум рёбрам', () => {
  const p = fixture(), s = Math.sin(Math.PI / 8), c = Math.cos(Math.PI / 8);
  const part: Panel = { ...p.panels[0], uid: 8, min: [-2, -9, 0], max: [2, 9, 4],
    rotation: multiplyRotation([0, 0, s, c], [0, s, 0, c]), origin: [94, 83, 6 - Math.SQRT2] };
  p.panels.push(part);
  p.corners.set(8, 0);
  assert.equal(check(p).status, 'matched');
  part.origin[0] -= .1;
  assert.equal(check(p).status, 'different');
});
