import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { describe, it } from 'vitest';
import { previewApprovalAssembly, exportApprovalAssembly } from '../../apps/api/src/web/approval3d-assembly.js';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { makeAssemblyFixture, assemblySample } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { makeWorkshopB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { nativeChild, nativeProperties, nativeValue } from '../../packages/web-model/src/native-artifact.js';
import { readApproval } from '../../packages/web-model/src/approval-b3d-model.js';
import { hasB3dExporter, exportB3dBytesForTest } from '../../packages/web-model/tests/b3d-test-helper.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { exportApprovalSketch } from '../../apps/api/src/web/approval3d-sketch.js';

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const reference = makeAssemblyFixture();
const initial = { version: 1, referenceSha256: hash(reference) };
const measurements = { width: 680, height: 810, depth: 470, carcassThicknessMm: 18 };
function revision() {
  const spec = { name: 'Пробный корпус', size: [680, 810, 470],
    cabinets: [{ id: 'cab', thickness: 18, sections: [{ rows: [{ kind: 'open' }] }] }] };
  return { spec, scene: compile(spec), requirements: { ...measurements } };
}

it('требует три габарита и замер корпуса, привязывает запрос к точной редакции до экспорта', async () => {
  const input = revision();
  let called = false;
  const unexpected = async () => { called = true; return Buffer.alloc(0); };
  for (const key of Object.keys(measurements)) {
    const requirements = Object.fromEntries(Object.entries(measurements).filter(([k]) => k !== key));
    await assert.rejects(previewApprovalAssembly({ ...input, requirements }, reference, initial, unexpected),
      { statusCode: 422, message: /толщин/iu });
  }
  const ids = { revisionId: randomUUID(), decisionId: randomUUID() };
  const saved = { ...input, ...ids };
  for (const query of [initial, { ...initial, ...ids, decisionId: randomUUID() }, { ...initial, ...ids, revisionId: randomUUID() }]) {
    await assert.rejects(previewApprovalAssembly(saved, reference, query, unexpected), { statusCode: 422, message: /редакц/iu });
  }
  await assert.rejects(previewApprovalAssembly(input, reference, { ...initial, ...ids }, unexpected), { statusCode: 422 });
  assert.equal(called, false);
});

it('проверяет отпечаток образца до запуска Rust и отклоняет неоднозначный ввод', async () => {
  const input = revision();
  let called = false;
  const unexpected = async () => { called = true; return Buffer.alloc(0); };
  const altered = Buffer.from(reference);
  altered[altered.length - 1] ^= 1;
  await assert.rejects(previewApprovalAssembly(input, altered, initial, unexpected), { statusCode: 422, message: /отпечаток/iu });
  const trick = Buffer.from(reference);
  Object.defineProperty(trick, 'byteLength', { value: 1 });
  for (const data of [trick, Buffer.from(new SharedArrayBuffer(8))]) {
    await assert.rejects(previewApprovalAssembly(input, data, initial, unexpected), { statusCode: 422 });
  }
  const get = () => { called = true; return 18; };
  Object.defineProperty(input.requirements, 'carcassThicknessMm', { get });
  await assert.rejects(previewApprovalAssembly(input, reference, initial, unexpected), { statusCode: 422 });
  assert.equal(called, false);
});

it('отклоняет современный заголовок образца до запуска Rust и чтения повреждённого документа', async () => {
  const modern = makeWorkshopB3dFixture().subarray(0, -8);
  let called = false;
  const unexpected = async () => { called = true; return Buffer.alloc(0); };
  await assert.rejects(previewApprovalAssembly(revision(), modern, { version: 1, referenceSha256: hash(modern) }, unexpected),
    { statusCode: 422, message: /заголов.*10\.13/iu });
  assert.equal(called, false);
});

it('отличает превышение лимита от повреждения файла и недоступности экспортёра', async () => {
  const input = revision();
  const large = Buffer.alloc(32 * 1024 * 1024 + 1);
  await assert.rejects(previewApprovalAssembly(input, large.subarray(0, -1), initial, async () => large), { message: /заголов/iu });
  await assert.rejects(previewApprovalAssembly(input, large, initial, async () => large), { message: /32 МиБ/u });
  const huge = { ...input, spec: { ...input.spec, name: 'я'.repeat(4 * 1024 * 1024) } };
  await assert.rejects(previewApprovalAssembly(huge, reference, initial, async () => large),
    { statusCode: 413, message: /размер.*редакци/iu });
  await assert.rejects(previewApprovalAssembly(input, reference, initial, async () => large), { statusCode: 413, message: /32 МиБ/u });
  await assert.rejects(previewApprovalAssembly(input, reference, initial, async () => Buffer.alloc(0)), { statusCode: 422 });
  await assert.rejects(previewApprovalAssembly(input, reference, initial, async () => { throw new Error('private'); }),
    { statusCode: 503, message: /^(?!.*private)/u });
});

const rust = async (scene: Scene) => exportB3dBytesForTest(scene);
function withLid() {
  const { spec, requirements } = revision();
  const source = { ...spec, cabinets: [{ ...spec.cabinets[0], size: [668, 790, 470], origin: [6, 0, 0] }],
    parts: [{ id: 'lid', name: 'Столешница', material: 'oak', size: [680, 20, 470], min: [0, 790, 0] }] };
  return { spec: source, scene: compile(source), requirements };
}

describe.skipIf(!hasB3dExporter)('Проверочная сборка из редакции', () => {
  it('привязывает выбор и сборку к выданному эскизу с ходом, сохраняя UID и оси после установки крепежа', async () => {
    const { spec, requirements } = withLid();
    function moving(degrees: number) {
      const source = { ...spec, size: [960, 810, 470], parts: [{ ...spec.parts[0], size: [960, 20, 470] }],
        cabinets: [{ ...spec.cabinets[0], size: [948, 790, 470], handle: 'bar',
          sections: [{ rows: [{ kind: 'drawer', count: 2 }] },
            { rows: [{ kind: 'door', hinge: 'pair', angle: degrees * Math.PI / 180 }] }] }] };
      return { spec: source, scene: compile(source), requirements: { ...requirements, width: 960, depth: 500 } };
    }
    const input = moving(80);
    let raw = '';
    const sketch = await exportApprovalSketch(input, async scene => {
      const bytes = await rust(scene);
      raw = hash(bytes);
      return bytes;
    });
    const sketchSha256 = hash(sketch.bytes);
    assert.notEqual(sketchSha256, raw);
    assert.equal(sketch.report.sha256, sketchSha256);
    const query = { ...initial, sketchSha256, sample: assemblySample, offsets: { startMm: 84 },
      targets: [{ cabinetId: 'cab', faceId: 'cab.left', edgeId: 'cab.top' }] };
    await assert.rejects(previewApprovalAssembly(input, reference, { ...query, sketchSha256: raw }, rust),
      { statusCode: 422, message: /отпечаток/iu });
    const plan = await previewApprovalAssembly(input, reference, query, rust);
    assert.equal(plan.status, 'review', plan.issues.join(' '));
    const copy = await exportApprovalAssembly(input, reference, {
      ...query, confirmed: true, materialConfirmed: true, planSha256: plan.planSha256,
    }, rust);
    assert.equal(hash(copy.bytes), plan.candidateSha256);
    assert.equal(plan.joints?.candidateSha256, plan.candidateSha256);
    assert.equal(copy.report.sketchSha256, sketchSha256);
    assert.equal(copy.report.planSha256, plan.planSha256);
    function tracks(bytes: Buffer) {
      return [...readApproval(bytes, 'projection').members].flatMap(([uid, { node }]) => {
        const anim = nativeChild(node, 'Anim');
        return anim ? [{ uid, id: nativeProperties(node).get('PERO_GROUP_ID'), anim }] : [];
      });
    }
    const moves = tracks(copy.bytes);
    assert.deepEqual(moves, tracks(sketch.bytes));
    assert.deepEqual(moves.map(m => nativeValue(m.anim, 'AnimType')).sort(), [1, 1, 2, 2]);
    const changed = moving(70);
    const next = { ...query, sketchSha256: hash((await exportApprovalSketch(changed, rust)).bytes) };
    const other = await previewApprovalAssembly(changed, reference, next, rust);
    assert.equal(other.status, 'review');
    assert.notEqual(other.sketchSha256, plan.sketchSha256);
    assert.notEqual(other.candidateSha256, plan.candidateSha256);
    assert.notEqual(other.planSha256, plan.planSha256);
    await assert.rejects(exportApprovalAssembly(changed, reference, {
      ...next, confirmed: true, materialConfirmed: true, planSha256: plan.planSha256,
    }, rust), { statusCode: 422, message: /план/iu });
  });

  it('проверяет неполный габарит и допускает ручку, заполняющую подтверждённую глубину', async () => {
    const { spec, requirements } = withLid();
    for (const [width, depth] of [[680, 470], [680, 500], [700, 470]]) {
      const source = { ...spec, size: [width, 810, depth], cabinets: [{ ...spec.cabinets[0],
        handle: 'bar', sections: [{ rows: [{ kind: 'drawer', count: 3 }] }] }] };
      const input = { spec: source, scene: compile(source), requirements: { ...requirements, depth: 500 } };
      const sketch = await exportApprovalSketch(input, rust);
      assert.equal(sketch.incompleteSize, width > 680 || depth > 470);
      const query = { ...initial, sketchSha256: hash(sketch.bytes), sample: assemblySample, offsets: { startMm: 84 },
        targets: [{ cabinetId: 'cab', faceId: 'cab.left', edgeId: 'cab.top' }] };
      const preview = previewApprovalAssembly(input, reference, query, rust);
      if (width > 680) await assert.rejects(preview, { statusCode: 422, message: /габарит/iu });
      else {
        const report = await preview;
        assert.equal(report.status, 'review');
        assert.equal(report.motions, 3);
      }
    }
  });

  it('объясняет отказ при неподдержанном обозначении каталога без вывода записи образца', async () => {
    const data = makeAssemblyFixture({ edit(_model, catalog) {
      nativeChild(catalog.children[0], 'Name')!.value = 'private/build.json';
    } });
    const input = withLid(), sketch = await exportApprovalSketch(input, rust);
    const query = { version: 1, referenceSha256: hash(data), sketchSha256: hash(sketch.bytes), sample: assemblySample,
      offsets: { startMm: 79 }, targets: [{ cabinetId: 'cab', faceId: 'cab.left', edgeId: 'cab.base' }] };
    await assert.rejects(previewApprovalAssembly(input, data, query, rust),
      { statusCode: 422, message: /^(?!.*private).*каталог.*сетк/iu });
  });

  it('отказывает при выходе головки за одну границу и при риске только в середине хода', async () => {
    const { spec, requirements } = withLid();
    const moving = { ...spec, motions: [{ id: 'm', name: 'Ход', kind: 'slide', delta: [0, 0, 132] }],
      parts: [...spec.parts, { id: 'trim', name: 'Накладка', size: [1, 8, 11], min: [4.8, 5, 28],
        motion: 'm', material: 'steel' }] };
    const sliding = { spec: moving, scene: compile(moving), requirements };
    for (const [input, reason] of [[revision(), /габарит/iu], [sliding, /ход/iu]] as const) {
      const { bytes } = await exportApprovalSketch(input, rust);
      const query = { ...initial, sketchSha256: hash(bytes), sample: assemblySample, offsets: { startMm: 79 },
        targets: [{ cabinetId: 'cab', faceId: 'cab.left', edgeId: 'cab.base' }] };
      const report = await previewApprovalAssembly(input, reference, query, rust);
      assert.equal(report.joints?.status, 'matched');
      assert.match(report.issues[0], reason);
      assert.equal(report.status, input === sliding ? 'incomplete' : 'different');
      assert.ok(!report.planSha256 && !('bytes' in report));
      await assert.rejects(exportApprovalAssembly(input, reference, {
        ...query, confirmed: true, materialConfirmed: true, planSha256: '0'.repeat(64),
      }, rust), { statusCode: 422, message: reason });
    }
  });

  it('сверяет контрольные размеры без свободного текста редакции в ответе и связывает план с исходным заданием', async () => {
    const { spec, requirements } = withLid();
    const source = { ...spec, controlDimensions: [{ id: 'check', label: 'private/build.json', source: 'confirmed',
      axis: 'x', from: { part: 'lid', edge: 'min' }, to: { part: 'lid', edge: 'max' }, mm: 680 }] };
    const input = { spec: source, scene: compile(source), requirements };
    const sketch = await exportApprovalSketch(input, rust);
    const query = { ...initial, sketchSha256: hash(sketch.bytes), sample: assemblySample, offsets: { startMm: 84 },
      targets: [{ cabinetId: 'cab', faceId: 'cab.left', edgeId: 'cab.top' }] };
    const report = await previewApprovalAssembly(input, reference, query, rust);
    assert.equal(report.status, 'review');
    assert.equal(report.controlDimensions?.[0].actualMm, 680);
    assert.equal(JSON.stringify(report).includes('private'), false);
    const confirmation = { ...query, confirmed: true, materialConfirmed: true, planSha256: report.planSha256 };
    const changed = { ...input, requirements: { ...requirements, doors: 0 } };
    assert.equal(hash((await exportApprovalSketch(changed, rust)).bytes), query.sketchSha256);
    await assert.rejects(exportApprovalAssembly(changed, reference, confirmation, rust), { statusCode: 422, message: /план/iu });
    for (const patch of [{ materialConfirmed: false }, { confirmed: false }, { offsets: { startMm: 85 } },
      { planSha256: '0'.repeat(64) }, { sketchSha256: '0'.repeat(64) }]) {
      await assert.rejects(exportApprovalAssembly(input, reference, { ...confirmation, ...patch }, rust), { statusCode: 422 });
    }
  });

  it('собирает оба стыка без перестановки осей и сверяет готовые байты при каждом подтверждении', async () => {
    const input = { ...withLid(), revisionId: randomUUID(), decisionId: randomUUID() };
    const sketch = await exportApprovalSketch(input, rust);
    const query = { ...initial, revisionId: input.revisionId, decisionId: input.decisionId,
      sketchSha256: hash(sketch.bytes), sample: assemblySample, offsets: { startMm: 79, endMm: 82 },
      targets: ['right', 'left'].map(side => ({ cabinetId: 'cab', faceId: 'cab.' + side, edgeId: 'cab.base' })) };
    const report = await previewApprovalAssembly(input, reference, query, rust);
    assert.equal(report.status, 'review', JSON.stringify(report.issues));
    assert.ok(report.planSha256 && !('bytes' in report));
    assert.deepEqual(report.placements.map(p => p.entry.map(Math.round)), [[674,9,83], [674,9,388], [6,9,83], [6,9,388]]);
    const confirmation = { ...query, confirmed: true, materialConfirmed: true, planSha256: report.planSha256 };
    const built = await exportApprovalAssembly(input, reference, confirmation, rust);
    assert.equal(hash(built.bytes), report.candidateSha256);
    assert.notEqual(hash(built.bytes), hash(sketch.bytes));
    assert.equal(built.report.planSha256, report.planSha256);
    assert.equal(built.report.joints?.checked, 4);
    assert.equal(built.report.joints?.candidateSha256, report.candidateSha256);
    assert.ok(built.report.joints?.uncheckedContacts.length);
    assert.deepEqual(built.report.bounds?.assembly, built.report.bounds?.sketch);
    assert.equal(built.report.bounds?.mounts.length, 4);
    assert.equal(built.report.bounds?.parts.length, input.scene.parts.length);
    assert.equal(built.report.releaseAllowed, false);
    assert.equal(built.report.materialCompatibilityVerified, false);
    assert.equal(built.report.physicalDrillingVerified, false);
    assert.equal(built.report.connectionsVerified, false);
  });

  it('показывает неполный выбор без файла и не доверяет подмене байтов во время экспорта', async () => {
    const input = withLid(), buffer = Buffer.from(reference);
    const sketch = await exportApprovalSketch(input, rust);
    const report = await previewApprovalAssembly(input, buffer, initial, async scene => {
      buffer.fill(0);
      input.scene.parts.length = 0;
      return rust(scene);
    });
    assert.equal(report.status, 'incomplete');
    assert.equal(report.sketchSha256, hash(sketch.bytes));
    assert.equal(report.referenceSha256, initial.referenceSha256);
    assert.ok(report.issues.length);
    assert.ok(!('bytes' in report) && !report.planSha256 && !report.candidateSha256);
    assert.equal(report.samples[0]?.ownerUid, assemblySample.ownerUid);
    assert.equal(report.pairs.length, 4);
    assert.deepEqual(report.dimensions, { width: 680, height: 810, depth: 470 });
  });
});
