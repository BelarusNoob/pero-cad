import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'vitest';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { makeAssemblyFixture } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { hasB3dExporter, exportB3dBytesForTest } from '../../packages/web-model/tests/b3d-test-helper.js';
import { exportApprovalAssembly, previewApprovalAssembly } from '../../apps/api/src/web/approval3d-assembly.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import {
  assemblyBlock, assemblyOffset, assemblySample, previewAssembly, downloadAssembly,
} from '../../apps/web/src/approval3d-assembly-api.js';

const spec = { name: 'Тестовая тумба', size: [698, 812, 460],
  controlDimensions: [{ id: 'width', label: 'Крышка', source: 'confirmed', axis: 'x',
    from: { part: 'lid', edge: 'min' }, to: { part: 'lid', edge: 'max' }, mm: 698 }],
  cabinets: [{ id: 'cab', thickness: 18, size: [686, 792, 460], origin: [6, 0, 0],
    sections: [{ rows: [{ kind: 'open' }] }] }],
  parts: [{ id: 'lid', name: 'Крышка', material: 'oak', size: [698, 20, 460], min: [0, 792, 0] }] };
const measurements = { width: 698, height: 812, depth: 460, drawers: 0, doors: 0 };
const revision = { id: randomUUID(), number: 7, scene: compile(spec), actual: measurements,
  requirements: { ...measurements, carcassThicknessMm: 18 }, carcass: { thicknessMm: 18, panelCount: 4 } };
const decision = { id: randomUUID(), revisionId: revision.id, confirmed: true, mode: 'parameters' as const, measurements,
  number: 3, questions: [], order: 'Пробный', createdAt: '', details: {
    panels: 'Плиты', hardware: 'Крепёж', connections: 'Стыки', drilling: 'Сверить',
  } };
const ctx = { projectId: randomUUID(), revision, decision };
const reference = makeAssemblyFixture();
const source = new File([new Uint8Array(reference)], 'локальный образец.b3d', { type: 'application/x-local-b3d' });
const signal = new AbortController().signal;

it('до отправки собирает уточнения о размерах и толщине, проверяет решение, корпус и движение', () => {
  assert.equal(assemblyBlock(revision, decision), '');
  const notice = assemblyBlock({ ...revision, requirements: {} }, decision);
  for (const word of [/ширин/iu, /глубин/iu, /высот/iu, /толщин/iu]) assert.match(notice, word);
  assert.match(assemblyBlock(revision, { ...decision, confirmed: false }), /подтверд/iu);
  assert.match(assemblyBlock(revision, { ...decision, material: { uid: 3, expected: 'Плита' } }), /замен/iu);
  assert.match(assemblyBlock({ ...revision, carcass: undefined }, decision), /корпус/iu);
  assert.match(assemblyBlock({ ...revision, scene: { ...revision.scene, size: [698, 812, 500] } }, decision), /габарит/iu);
  assert.ok(assemblyBlock(revision, { ...decision, measurements: { ...measurements, doors: 1 } }));
  assert.ok(assemblyBlock(revision, { ...decision, revisionId: randomUUID() }));
});

it('принимает отступы без округления и ручное подтверждение только для отдельного BZ85', async () => {
  assert.equal(assemblyOffset(' 051,12500 '), 51.125);
  assert.equal(assemblyOffset('0.0000001'), 1e-7);
  for (const value of ['', '0', '-1', 'Infinity', '1e2', '1,2.4', '0.999999999999999999999', '1000001'])
    assert.equal(assemblyOffset(value), undefined);
  for (const file of [new File(['нет'], 'x.b3d'), new File([source], 'x.json'),
    new File([new Uint8Array(32 * 1024 ** 2 + 1)], 'x.b3d')])
    await assert.rejects(assemblySample(file));
});

it.skipIf(!hasB3dExporter)('сверяет фактические ответы Rust, стыки, оси, флаги, заголовки и байты выдачи', async () => {
  const saved = { scene: revision.scene, spec, requirements: revision.requirements,
    revisionId: revision.id, decisionId: decision.id };
  const rust = async (scene: Scene) => exportB3dBytesForTest(scene);
  const old = globalThis.fetch;
  try {
    let calls = 0;
    const sample = await assemblySample(source);
    const command = { version: 1, revisionId: revision.id, decisionId: decision.id, referenceSha256: sample.hash };
    const first = await previewApprovalAssembly(saved, reference, command, rust);
    const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' };
    let respond = () => new Response(JSON.stringify(first), { headers });
    let expected: object = command, action = 'preview';
    globalThis.fetch = async (path, init) => {
      calls++;
      assert.equal(path, `/api/web/approval3d/projects/${ctx.projectId}/revisions/${revision.id}/engineering/${decision.id}/assembly/${action}`);
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.cache, 'no-store');
      assert.equal(init?.mode, 'same-origin');
      assert.ok(init.body instanceof FormData);
      assert.deepEqual([...init.body.keys()].sort(), ['command', 'reference']);
      const file = init.body.get('reference');
      assert.ok(file instanceof File);
      assert.equal(file.name, 'sample.b3d');
      assert.equal(file.type, 'application/octet-stream');
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), reference);
      assert.deepEqual(JSON.parse(String(init.body.get('command'))), expected);
      return respond();
    };
    const choices = await previewAssembly(ctx, sample, signal);
    const selection = { choices, sample: choices.samples[0], pairs: choices.pairs, offsets: { startMm: 62.375, endMm: 85 } };
    const { ownerUid, faceUid, edgeUid } = selection.sample;
    const request = { ...command, sample: { ownerUid, faceUid, edgeUid }, sketchSha256: choices.sketchSha256,
      targets: choices.pairs.map(({ cabinetId, faceId, edgeId }) => ({ cabinetId, faceId, edgeId })), offsets: selection.offsets };
    const review = await previewApprovalAssembly(saved, reference, request, rust);
    expected = request;
    respond = () => new Response(JSON.stringify(review), { headers });
    const report = await previewAssembly(ctx, sample, signal, selection);
    assert.equal(report.status, 'review');
    assert.equal(report.placements.length, 8);
    const busy = 'Сейчас готовится проверочная сборка. Повторите запрос позже.';
    respond = () => new Response(JSON.stringify({ error: busy }), { status: 409, headers });
    await assert.rejects(previewAssembly(ctx, sample, signal, selection), { status: 409, message: busy });
    for (const edit of [
      { controlDimensions: undefined },
      { controlDimensions: [{ ...review.controlDimensions![0], actualMm: 999 }] },
      { controlDimensions: [{ ...review.controlDimensions![0], from: { part: 'other', edge: 'min' } }] },
      { controlDimensions: [{ ...review.controlDimensions![0], start: [] }] },
      { revisionId: randomUUID() }, { decisionId: randomUUID() }, { referenceSha256: '0'.repeat(64) },
      { sketchSha256: 'a'.repeat(64) }, { candidateSha256: 'b'.repeat(64) }, { planSha256: undefined },
      { issues: ['Ошибка'] }, { pairs: [] }, { placements: review.placements.slice(1) }, { bounds: undefined },
      { samples: [{ ...review.samples[0], faceMm: 20 }] }, { releaseAllowed: true }, { connectionsVerified: true },
      { physicalDrillingVerified: true }, { materialCompatibilityVerified: true }, { motions: 1 },
      { joints: { ...review.joints, checked: 1 } }, { joints: { ...review.joints, releaseAllowed: true } },
      { placements: review.placements.map(p => ({ ...p, entry: [0, 0, 0] })) },
      { joints: { ...review.joints, placements: review.joints!.placements.map(p => ({ ...p, measurement: {} })) } },
    ]) {
      respond = () => new Response(JSON.stringify({ ...review, ...edit }), { headers });
      await assert.rejects(previewAssembly(ctx, sample, signal, selection));
    }
    respond = () => new Response(new Uint8Array(4 * 1024 ** 2 + 1), { headers });
    await assert.rejects(previewAssembly(ctx, sample, signal, selection), { status: 413 });
    const confirmation = { ...request, planSha256: review.planSha256, confirmed: true, materialConfirmed: true };
    const { bytes } = await exportApprovalAssembly(saved, reference, confirmation, rust);
    action = 'copy.b3d';
    expected = confirmation;
    const name = 'ПРОВЕРКА-редакция-7.b3d';
    const meta = { ...headers, 'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="ASSEMBLY-CHECK-rev-7.b3d"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'X-Pero-Assembly-Kind': 'approval-assembly', 'X-Pero-Assembly-Revision': revision.id,
      'X-Pero-Assembly-Decision': decision.id, 'X-Pero-Assembly-Release': 'blocked',
      'X-Pero-Assembly-Count': '8', 'X-Pero-Assembly-Plan': review.planSha256!,
      'X-Pero-Assembly-Sha256': review.candidateSha256! };
    const download = () => downloadAssembly(ctx, sample, signal, selection, report);
    respond = () => new Response(new Uint8Array(bytes), { headers: meta });
    const result = await download();
    assert.equal(result.name, name);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
    for (const key of Object.keys(meta)) {
      respond = () => new Response(new Uint8Array(bytes), { headers: { ...meta, [key]: 'other' } });
      await assert.rejects(download());
    }
    respond = () => new Response(new Uint8Array(reference), { headers: meta });
    await assert.rejects(download());
    const before = calls;
    await assert.rejects(downloadAssembly(ctx, sample, signal, selection, choices));
    await assert.rejects(previewAssembly(ctx, { ...sample, file: new File([source, 'x'], 'x.b3d') }, signal));
    assert.equal(calls, before);
  } finally { globalThis.fetch = old; }
});
