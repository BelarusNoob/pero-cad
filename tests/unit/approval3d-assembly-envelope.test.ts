import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';
import Fastify from 'fastify';
import { exportApprovalAssembly, previewApprovalAssembly } from '../../apps/api/src/web/approval3d-assembly.js';
import { checkAssemblyInput, parseAssemblyInput } from '../../apps/api/src/web/approval3d-assembly-input.js';
import { registerApproval3dAssemblyRoutes } from '../../apps/api/src/web/approval3d-assembly-routes.js';
import type { Approval3dEngineeringStore } from '../../apps/api/src/web/approval3d-engineering-store.js';
import { createApprovalExportGate } from '../../apps/api/src/web/approval3d-export-gate.js';
import { b3dExport } from '../../apps/api/src/web/export.js';
import { WebError } from '../../apps/api/src/web/types.js';
import { assemblySample, makeAssemblyFixture } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import {
  envelopeSample, makeEnvelopeFixture, manualEnvelope,
} from '../../packages/web-model/tests/approval-b3d-assembly-envelope-fixture.js';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const reference = makeEnvelopeFixture();
const initial = { version: 1, referenceSha256: hash(reference) };
const choice = { sample: envelopeSample, offsets: { startMm: 76.125, endMm: 43.75 },
  targets: ['left', 'right'].map(side => ({ cabinetId: 'box', faceId: 'box.' + side, edgeId: 'box.base' })) };
const query = { ...initial, ...choice, sketchSha256: 'b'.repeat(64), envelope: manualEnvelope };
const refuse = { statusCode: 422 };

it('отличает занятость экспортёра от смены решения при одинаковом статусе 409', async () => {
  const app = Fastify();
  const claim = createApprovalExportGate();
  const store = { async assemblySource() { throw new WebError(409, 'Решение изменилось.'); } };
  const path = '/approval3d/projects/' + randomUUID() + '/revisions/' + randomUUID() + '/engineering/' + randomUUID() + '/assembly/';
  registerApproval3dAssemblyRoutes(app, store as unknown as Approval3dEngineeringStore, async () => 'owner',
    async () => assert.fail('Выгрузка не должна запускаться'), claim);
  try {
    for (const route of ['preview', 'copy.b3d']) {
      const check = async (busy: boolean) => {
        const reply = await app.inject({ method: 'POST', url: path + route });
        assert.equal(reply.statusCode, 409);
        assert.equal(reply.headers['x-pero-assembly-busy'], busy ? '1' : undefined);
      };
      const release = claim('owner', 'assembly');
      await check(true);
      release();
      const a = claim('other', 'sketch'), b = claim('third', 'assembly');
      await check(true);
      a();
      b();
      await check(false);
    }
  } finally { await app.close(); }
});

it('принимает только полный выбор с явным подтверждением трёх размеров, включая нулевой выступ', () => {
  const parsed = checkAssemblyInput(query, 'preview');
  assert.deepEqual(parsed, query);
  assert.notEqual(parsed.envelope, query.envelope);
  const confirmation = { ...query, confirmed: true, materialConfirmed: true, planSha256: 'd'.repeat(64) };
  assert.deepEqual(parseAssemblyInput(JSON.stringify(confirmation), 'build'), confirmation);
  for (const key of ['sample', 'targets', 'offsets', 'sketchSha256']) {
    const partial = Object.fromEntries(Object.entries(query).filter(([k]) => k !== key));
    assert.throws(() => checkAssemblyInput(partial, 'preview'), refuse);
    delete partial.envelope;
    assert.throws(() => checkAssemblyInput(partial, 'preview'), refuse);
  }
  const omit = (key: string) => Object.fromEntries(Object.entries(manualEnvelope).filter(([k]) => k !== key));
  let called = false;
  const get = () => { called = true; return 0; };
  for (const envelope of [
    undefined, null, ...Object.keys(manualEnvelope).map(omit),
    new Proxy(manualEnvelope, { get }), Object.defineProperty({ ...manualEnvelope }, 'projectionMm', { get }),
    ...[{ diameterMm: 0 }, { projectionMm: -0 }, { insertionMm: -1 }, { confirmed: 1 }, { confirmed: false },
      { diameterMm: '10.5' }, { projectionMm: null }, { insertionMm: Infinity }, { projectionMm: 1e9 },
      { units: 'mm' }].map(patch => ({ ...manualEnvelope, ...patch })),
  ]) {
    assert.throws(() => checkAssemblyInput({ ...query, envelope }, 'preview'), refuse);
    assert.throws(() => checkAssemblyInput({ ...confirmation, envelope }, 'build'), refuse);
  }
  assert.equal(called, false);
});

it('отклоняет повторы и потерю точности любого размера в исходном JSON', () => {
  const text = JSON.stringify(query);
  assert.deepEqual(parseAssemblyInput(text.replace('10.5', '105e-1').replace('"projectionMm":0', '"projectionMm":0.00'),
    'preview'), query);
  for (const altered of [
    text.replace('10.5', '10.50000000000000001'), text.replace('35.25', '35.250000000000001'),
    ...['-0', '1e-500', '1.000000000000000001'].map(n => text.replace('"projectionMm":0', '"projectionMm":' + n)),
    text.replace('"projectionMm":', '"projecti\\u006fnMm":3,"projectionMm":'),
    text.replace('"confirmed":', '"confirmed":false,"confirmed":'), text.replace('"envelope":', '"envelope":null,"envelope":'),
  ]) assert.throws(() => parseAssemblyInput(altered, 'preview'), refuse);
});

const executable = process.env.BAZIS_B3D_EXPORTER || fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url,
));
const native = existsSync(executable) ? it : it.skip;
const rust = b3dExport(executable);
const spec = { name: 'Test box', size: [720, 812, 450], cabinets: [
  { id: 'box', thickness: 16, size: [710, 792, 450], origin: [5, 0, 0], sections: [{ rows: [{ kind: 'open' }] }] },
], parts: [{ id: 'lid', name: 'Top', material: 'oak', size: [720, 20, 450], min: [0, 792, 0] }] };
const input = { spec, scene: compile(spec), requirements: { width: 720, height: 812, depth: 450, carcassThicknessMm: 16 } };

native('показывает оси без сетки и требует явные цифры до выдачи плана', async () => {
  const first = await previewApprovalAssembly(input, reference, initial, rust);
  assert.ok(!('offsets' in first));
  assert.equal(first.samples.length, 2);
  assert.ok(first.samples.every(s => s.hasMesh === false && s.acceptsEnvelope === true));
  const job = { ...initial, ...choice, sketchSha256: first.sketchSha256 };
  const blocked = await previewApprovalAssembly(input, reference, job, rust);
  assert.match(blocked.issues.join(' '), /диаметр.*выступ.*глубин/iu);
  assert.ok(!blocked.planSha256 && !blocked.candidateSha256 && !('envelope' in blocked));
  assert.ok(!('offsets' in blocked));
  await assert.rejects(exportApprovalAssembly(input, reference, { ...job, confirmed: true, materialConfirmed: true,
    planSha256: 'e'.repeat(64) }, rust), refuse);
  for (const mesh of [true, false]) {
    const data = makeAssemblyFixture({ mesh, thickness: 16 });
    const mixed = { ...job, referenceSha256: hash(data), sample: assemblySample, envelope: manualEnvelope };
    const report = await previewApprovalAssembly(input, data, mixed, rust);
    assert.equal(report.status, 'incomplete');
    assert.equal(report.samples[0].hasMesh, mesh);
    assert.ok(!('acceptsEnvelope' in report.samples[0]) && !('envelope' in report) && !report.planSha256);
    assert.ok(!('offsets' in report));
    if (mesh) {
      const meshPlan = await previewApprovalAssembly(input, data,
        { ...job, referenceSha256: hash(data), sample: assemblySample }, rust);
      assert.equal(meshPlan.status, 'review');
      assert.ok(!('offsets' in meshPlan));
    }
  }
});

native('сверяет габарит и привязывает план к каждому размеру даже при неизменных байтах', async () => {
  const { sketchSha256 } = await previewApprovalAssembly(input, reference, initial, rust);
  const job = { ...query, sketchSha256, envelope: { ...manualEnvelope, projectionMm: 1.25 } };
  const preview = previewApprovalAssembly(input, reference, job, rust);
  job.envelope.projectionMm = 2;
  const plan = await preview;
  assert.equal(plan.status, 'review', plan.issues.join(' '));
  assert.ok(plan.planSha256);
  assert.deepEqual(plan.envelope, { ...manualEnvelope, projectionMm: 1.25 });
  assert.deepEqual(plan.offsets, job.offsets);
  assert.ok(plan.limitations.includes('В файле сохранены определения отверстий. Объёмная модель крепежа отсутствует. Учитывается габарит, введённый сотрудником.'));
  assert.equal(plan.joints?.checked, 4);
  assert.ok(plan.joints?.placements.every(p => p.status === 'matched' && p.hasMesh === false));
  assert.ok(plan.placements.every(p => !('envelope' in p)));
  assert.deepEqual(plan.bounds?.localEnvelope?.entered, { min: [-1.25, -5.25, -5.25], max: [35.25, 5.25, 5.25] });
  assert.equal(plan.bounds?.localEnvelope?.combined.max[0], 40.5);
  assert.equal(plan.bounds?.mounts.length, 4);
  const confirmation = { ...job, envelope: plan.envelope, confirmed: true, materialConfirmed: true, planSha256: plan.planSha256 };
  for (const patch of [{ projectionMm: 0 }, { insertionMm: 35.25000000000001 }, { diameterMm: 10.75 }]) {
    const envelope = { ...plan.envelope, ...patch };
    const other = await previewApprovalAssembly(input, reference, { ...job, envelope }, rust);
    assert.equal(other.candidateSha256, plan.candidateSha256);
    assert.notEqual(other.planSha256, plan.planSha256);
    await assert.rejects(exportApprovalAssembly(input, reference, { ...confirmation, envelope }, rust), refuse);
  }
  for (const patch of [{ materialConfirmed: false }, { sample: { ...envelopeSample, ownerUid: envelopeSample.ownerUid + 1 } },
    { targets: choice.targets.slice(1) }, { offsets: { startMm: 50 } }])
    await assert.rejects(exportApprovalAssembly(input, reference, { ...confirmation, ...patch }, rust), refuse);
  const built = await exportApprovalAssembly(input, reference, confirmation, rust);
  assert.deepEqual(built.report, plan);
  assert.equal(hash(built.bytes), plan.candidateSha256);
  assert.deepEqual([plan.releaseAllowed, plan.physicalDrillingVerified, plan.connectionsVerified,
    plan.materialCompatibilityVerified], [false, false, false, false]);
});

native('отказывает по глубине в образце и по выходу за габарит только в новом корпусе', async () => {
  const { sketchSha256 } = await previewApprovalAssembly(input, reference, initial, rust);
  const job = { ...query, sketchSha256 };
  for (const insertionMm of [16, 40.51])
    await assert.rejects(previewApprovalAssembly(input, reference, {
      ...job, envelope: { ...manualEnvelope, insertionMm },
    }, rust), { ...refuse, message: /глубин|торец/iu });
  const over = { ...job, envelope: { ...manualEnvelope, projectionMm: 5.01 } };
  const blocked = await previewApprovalAssembly(input, reference, over, rust);
  assert.equal(blocked.status, 'different');
  assert.equal(blocked.joints?.status, 'matched');
  assert.match(blocked.issues.join(' '), /габарит/iu);
  assert.deepEqual(blocked.envelope, over.envelope);
  assert.deepEqual(blocked.offsets, over.offsets);
  assert.ok(!blocked.planSha256 && !blocked.candidateSha256);
  await assert.rejects(exportApprovalAssembly(input, reference, { ...over, confirmed: true, materialConfirmed: true,
    planSha256: 'e'.repeat(64) }, rust), { ...refuse, message: /габарит/iu });
});

native('возвращает отступы точно и не переиспользует план даже при изменении меньше допуска координат', async () => {
  const { sketchSha256 } = await previewApprovalAssembly(input, reference, initial, rust);
  const job = { ...query, sketchSha256, offsets: { startMm: 20, endMm: 70 } };
  const first = await previewApprovalAssembly(input, reference, job, rust);
  assert.equal(first.status, 'review');
  for (const offsets of [{ startMm: 20.0000009, endMm: 70 }, { startMm: 20, endMm: 70.0000009 }]) {
    const changed = { ...job, offsets };
    const plan = await previewApprovalAssembly(input, reference, changed, rust);
    assert.equal(plan.status, 'review');
    assert.deepEqual(plan.offsets, offsets);
    assert.notEqual(plan.planSha256, first.planSha256);
    await assert.rejects(exportApprovalAssembly(input, reference, { ...changed, planSha256: first.planSha256,
      confirmed: true, materialConfirmed: true }, rust), { ...refuse, message: /план/iu });
  }
});
