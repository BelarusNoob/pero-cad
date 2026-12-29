import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { b3dExport } from '../../apps/api/src/web/export.js';
import { exportApprovalAssembly, previewApprovalAssembly } from '../../apps/api/src/web/approval3d-assembly.js';
import { AssemblyChoices } from '../../apps/web/src/Approval3dAssemblyChoices.js';
import { AssemblyResult } from '../../apps/web/src/Approval3dAssemblyResult.js';
import { assemblySample, downloadAssembly, previewAssembly } from '../../apps/web/src/approval3d-assembly-api.js';
import type { AssemblyPair, AssemblyReport, AssemblySample } from '../../apps/web/src/approval3d-assembly-api.js';
import { editFields, selectionFor } from '../../apps/web/src/approval3d-assembly-form.js';
import { checkedAssemblyReport } from '../../apps/web/src/approval3d-assembly-verify.js';
import { makeEnvelopeFixture, manualEnvelope } from '../../packages/web-model/tests/approval-b3d-assembly-envelope-fixture.js';
import { compile } from '../../scripts/approval3d/geometry.mjs';

const sample: AssemblySample = { ownerUid: 5, faceUid: 1, edgeUid: 2, fastId: 7, entry: [42.125, 19, 0],
  hasMesh: false, acceptsEnvelope: true, faceMm: 16, edgeMm: 16, throughDiameterMm: 7, edgeDiameterMm: 4, edgeDepthMm: 22,
  secondaryStart: 'edge', faceMaterial: 'ЛДСП', edgeMaterial: 'ДСП' };

it('разрешает ввод только для подходящей установки и оставляет все три размера и согласие пустыми', () => {
  const unknown = { ...sample, ownerUid: 6, acceptsEnvelope: undefined };
  const other = { ...sample, ownerUid: 7, faceMm: 18 };
  const render = (choice: AssemblySample) => renderToStaticMarkup(createElement(AssemblyChoices, {
    samples: [sample, unknown, other], labels: [], thickness: 16,
    fields: { sample: choice, pairs: [], start: '', end: '' }, change: () => {},
  }));
  const markup = render(sample);
  assert.match(markup, /В образце есть оси сверления. Объём крепежа в файле отсутствует/u);
  assert.match(markup, /Толщина не совпадает/u);
  assert.match(markup, /Схема крепежа.+не поддерживается/u);
  const radios = markup.match(/<input type="radio"[^>]+>/gu)!;
  assert.equal(radios.length, 3);
  assert.equal(radios.filter(s => s.includes('disabled')).length, 2);
  for (const word of ['Наружный диаметр, мм', 'Выступ наружу, мм', 'Глубина внутрь, мм', 'заподлицо', 'головк',
    'наружной пласти', 'Подтверждаю три размера']) assert.ok(markup.includes(word), word);
  assert.equal(markup.match(/type="text"[^>]*value=""/gu)?.length, 5);
  assert.doesNotMatch(markup, /type="checkbox"[^>]*checked|value="0"|[\u2022\u00b7]/u);
  for (const choice of [unknown, other]) assert.doesNotMatch(render(choice), /Выступ наружу/u);
});

const pair: AssemblyPair = { cabinetId: 'side', faceId: 'side.left', edgeId: 'side.base', faceUid: 8, edgeUid: 9,
  faceRole: 'left', edgeRole: 'base', lengthMm: 400, faceMaterial: 'ЛДСП', edgeMaterial: 'ДСП' };
const choices: AssemblyReport = {
  version: 1, kind: 'approval-assembly', status: 'incomplete', decisionId: 'd', revisionId: 'r',
  referenceSha256: 'a'.repeat(64), sketchSha256: 'b'.repeat(64), parts: 4, motions: 0,
  dimensions: { width: 430, height: 940, depth: 400 }, carcassThicknessMm: 16,
  releaseAllowed: false, connectionsVerified: false, physicalDrillingVerified: false,
  materialCompatibilityVerified: false, samples: [sample], pairs: [pair], issues: ['Выберите стык.'],
  limitations: ['Сверьте материал.'], placements: [],
};
const fields = { sample, pairs: [pair], start: '52.5', end: '', diameter: '10,000000000000002',
  insertion: '35.125', projection: '0,00', confirmed: true };

it('требует три точных размера, явный ноль и подтверждение после последней правки', () => {
  const plan = selectionFor(choices, fields);
  assert.deepEqual(plan?.envelope, { diameterMm: 10.000000000000002, projectionMm: 0, insertionMm: 35.125, confirmed: true });
  for (const patch of [{ diameter: '' }, { diameter: '0' }, { insertion: '1e2' }, { insertion: '-1' },
    { projection: '' }, { projection: '-0' }, { projection: '1,00000000000000001' }, { projection: '1000001' },
    { confirmed: false }, { confirmed: undefined }, { pairs: [] }, { start: '' }])
    assert.equal(selectionFor(choices, { ...fields, ...patch }), undefined);
  const changed = editFields(fields, { diameter: '11' });
  assert.equal(changed.insertion, fields.insertion);
  assert.equal(selectionFor(choices, changed), undefined);
  assert.equal(selectionFor(choices, editFields(changed, { confirmed: true }))?.envelope?.diameterMm, 11);
  for (const patch of [{ pairs: [] }, { start: '54' }, { end: '42' }, { sample: { ...sample, ownerUid: 17 } }]) {
    const next = editFields(fields, patch);
    assert.ok(!next.confirmed && !next.diameter && !next.projection && !next.insertion);
    assert.equal(selectionFor(choices, next), undefined);
  }
  const mesh = { ...sample, hasMesh: true, acceptsEnvelope: undefined };
  const old = selectionFor({ ...choices, samples: [mesh] }, editFields(fields, { sample: mesh }));
  assert.ok(old && !('envelope' in old));
});

const executable = process.env.BAZIS_B3D_EXPORTER || fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url,
));
const native = existsSync(executable) ? it : it.skip;
const spec = { name: 'Пробный корпус', size: [720, 812, 450], cabinets: [
  { id: 'cab', thickness: 16, size: [710, 792, 450], origin: [5, 0, 0], sections: [{ rows: [{ kind: 'open' }] }] },
], parts: [{ id: 'lid', name: 'Крышка', material: 'oak', size: [720, 20, 450], min: [0, 792, 0] }] };
const actual = { width: 720, height: 812, depth: 450, drawers: 0, doors: 0 };
const revision = { id: randomUUID(), number: 2, scene: compile(spec), actual,
  requirements: { ...actual, carcassThicknessMm: 16 }, carcass: { thicknessMm: 16, panelCount: 4 } };
const decision = { id: randomUUID(), revisionId: revision.id, confirmed: true, mode: 'parameters' as const, measurements: actual,
  number: 3, questions: [], order: 'Пробный', createdAt: '', details: {
    panels: 'Плиты', hardware: 'Крепёж', connections: 'Стыки', drilling: 'Сверить',
  } };
const ctx = { projectId: randomUUID(), revision, decision };

it('допускает повтор при занятом экспортёре, сохраняя блокировку при смене решения или доступа', async () => {
  const file = await assemblySample(new File([new Uint8Array(makeEnvelopeFixture())], 'sample.b3d'));
  const old = globalThis.fetch;
  const message = 'Сейчас готовится проверочная сборка. Повторите запрос позже.';
  try {
    for (const [status, flag, expected] of [[409, '1', 429], [409, '0', 409], [409, '', 409], [403, '1', 403],
      [404, '1', 404], [401, '1', 401], [410, '1', 410]] as const) {
      globalThis.fetch = async () => Response.json({ error: message }, { status,
        headers: flag ? { 'X-Pero-Assembly-Busy': flag } : {} });
      await assert.rejects(previewAssembly(ctx, file, new AbortController().signal),
        expected === 429 ? { status: expected, message } : { status: expected });
    }
  } finally { globalThis.fetch = old; }
});

async function prepare(endMm?: number) {
  const reference = makeEnvelopeFixture();
  const file = await assemblySample(new File([new Uint8Array(reference)], 'test.b3d'));
  const rust = b3dExport(executable);
  const binding = { decisionId: decision.id, revisionId: revision.id };
  const saved = { scene: revision.scene, spec, requirements: revision.requirements, ...binding };
  const command = { version: 1, referenceSha256: file.hash, ...binding };
  const data = await previewApprovalAssembly(saved, reference, command, rust);
  const first = checkedAssemblyReport(data, ctx, file.hash);
  const selection = selectionFor(first, { ...fields, sample: first.samples[0], pairs: first.pairs,
    diameter: '10,5', projection: '1.25', insertion: '35,25', end: endMm === undefined ? '' : String(endMm) })!;
  const { ownerUid, faceUid, edgeUid } = selection.sample;
  const job = { ...command, sample: { ownerUid, faceUid, edgeUid }, sketchSha256: first.sketchSha256,
    targets: first.pairs.map(({ cabinetId, faceId, edgeId }) => ({ cabinetId, faceId, edgeId })),
    offsets: { startMm: 52.5, ...(endMm && { endMm }) }, envelope: { ...manualEnvelope, projectionMm: 1.25 } };
  const report = await previewApprovalAssembly(saved, reference, job, rust);
  assert.equal(report.status, 'review', report.issues.join(' '));
  return { file, selection, report, job, saved, reference, rust };
}

native('сверяет отступы задания без геометрического допуска для обеих точек', async () => {
  for (const end of [undefined, 74.125]) {
    const { file, selection, report } = await prepare(end);
    const verify = (r: unknown, offsets = selection.offsets) =>
      checkedAssemblyReport(r, ctx, file.hash, { ...selection, offsets });
    const review = verify(report);
    assert.throws(() => verify(report, { ...selection.offsets, startMm: 52.5000009 }), { status: 422 });
    if (end) assert.throws(() => verify(report, { ...selection.offsets, endMm: 74.12500000000001 }), { status: 422 });
    assert.deepEqual(review.offsets, selection.offsets);
    for (const offsets of [undefined, null, { ...selection.offsets, startMm: 52.49999999999999 },
      { ...selection.offsets, endMm: 74.12500000000001 }, { ...selection.offsets, extra: 1 }])
      assert.throws(() => verify({ ...report, offsets }), { status: 422 });
    assert.throws(() => checkedAssemblyReport({ ...selection.choices, offsets: selection.offsets }, ctx, file.hash));
  }
});

native('отклоняет подмену отпечатка и снятие подтверждения при получении копии', async () => {
  const { file, selection, report, job, saved, reference, rust } = await prepare();
  const plan = checkedAssemblyReport(report, ctx, file.hash, selection);
  const { bytes } = await exportApprovalAssembly(saved, reference,
    { ...job, planSha256: plan.planSha256, confirmed: true, materialConfirmed: true }, rust);
  const old = globalThis.fetch;
  const name = 'ПРОВЕРКА-редакция-2.b3d';
  const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="ASSEMBLY-CHECK-rev-2.b3d"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'X-Pero-Assembly-Kind': 'approval-assembly', 'X-Pero-Assembly-Revision': revision.id,
    'X-Pero-Assembly-Decision': decision.id, 'X-Pero-Assembly-Release': 'blocked',
    'X-Pero-Assembly-Count': '4', 'X-Pero-Assembly-Plan': plan.planSha256!,
    'X-Pero-Assembly-Sha256': plan.candidateSha256! };
  const download = (r: AssemblyReport) => downloadAssembly(ctx, file, new AbortController().signal, selection, r);
  try {
    globalThis.fetch = async () => new Response(new Uint8Array(bytes), { headers });
    assert.deepEqual(Buffer.from(await (await download(plan)).arrayBuffer()), bytes);
    const changed = structuredClone(plan);
    globalThis.fetch = async () => new Response(new Uint8Array(reference), {
      headers: { ...headers, 'X-Pero-Assembly-Sha256': file.hash },
    });
    const replaced = download(changed);
    changed.candidateSha256 = file.hash;
    Object.assign(changed.envelope!, { confirmed: false });
    await assert.rejects(replaced, { status: 422 });
    globalThis.fetch = async () => new Response(new Uint8Array(bytes), { headers });
    const stale = download(plan);
    Object.assign(plan.envelope!, { confirmed: false });
    await assert.rejects(stale, { status: 422 });
  } finally { globalThis.fetch = old; }
});

native('передаёт размеры для расчёта и повторной проверки и блокирует подмену до запроса копии', async () => {
  const { file, selection, report, job } = await prepare();
  const signal = new AbortController().signal;
  const old = globalThis.fetch;
  try {
    const commands: unknown[] = [];
    globalThis.fetch = async (_, init) => {
      assert.ok(init?.body instanceof FormData);
      commands.push(JSON.parse(String(init.body.get('command'))));
      return Response.json(report, { headers: { 'Cache-Control': 'no-store' } });
    };
    const plan = await previewAssembly(ctx, file, signal, selection);
    assert.deepEqual(commands, [job]);
    for (const patch of [{ projectionMm: 0 }, { diameterMm: 10.500000000000002 }, { insertionMm: 35.1 }])
      await assert.rejects(downloadAssembly(ctx, file, signal,
        { ...selection, envelope: { ...job.envelope, ...patch } }, plan));
    assert.equal(commands.length, 1);
    // Даже совпадающий план в JSON не заменяет проверенную двоичную копию.
    await assert.rejects(downloadAssembly(ctx, file, signal, selection, plan));
    assert.deepEqual(commands[1], { ...job, confirmed: true, materialConfirmed: true, planSha256: plan.planSha256 });
  } finally { globalThis.fetch = old; }
});

native('пересчитывает границы от наружной пласти и поворот каждой установки, сверяет источник размеров', async () => {
  const { file, selection, report } = await prepare();
  const verify = (r: unknown) => checkedAssemblyReport(r, ctx, file.hash, selection);
  const review = verify(report);
  const local = review.bounds!.localEnvelope!;
  assert.deepEqual(local.entered, { min: [-1.25, -5.25, -5.25], max: [35.25, 5.25, 5.25] });
  const tamper = (edit: (r: AssemblyReport) => void) => {
    const changed = structuredClone(review);
    edit(changed);
    assert.throws(() => verify(changed), { status: 422 });
  };
  tamper(r => { delete r.bounds!.localEnvelope; });
  tamper(r => { r.bounds!.localEnvelope!.entered.min[1] += .000000001; });
  tamper(r => { r.bounds!.localEnvelope!.combined.max[0] = 35.25; });
  tamper(r => { r.bounds!.localEnvelope!.catalog.min[1] = -1; });
  tamper(r => { r.bounds!.mounts[1].max[2] -= .5; });
  tamper(r => { r.bounds!.mounts[1].frame.rotation = [0, 0, 0, 1]; r.bounds!.mounts[1].frame.origin[2] += 1; });
  tamper(r => { r.bounds!.mounts[1].frame.rotation = [0, 0, Math.SQRT1_2, Math.SQRT1_2]; });
  tamper(r => { r.limitations = ['Сверьте материал.']; });
  tamper(r => { delete r.envelope; });
  tamper(r => { Object.assign(r.envelope!, { confirmed: false }); });
  tamper(r => { Object.assign(r.envelope!, { extension: 1 }); });
  tamper(r => { Object.assign(r.joints!.placements[1], { hasMesh: true }); });
  tamper(r => { r.placements[0].sample.ownerUid++; });
  tamper(r => { r.envelope!.diameterMm = 10.500000000000002; });
  const inspect = (first: AssemblyReport) => checkedAssemblyReport(first, ctx, file.hash);
  assert.throws(() => inspect({ ...selection.choices, envelope: manualEnvelope }));
  for (const patch of [{ hasMesh: true }, { secondaryStart: 'face' }, { acceptsEnvelope: false }]) {
    const first = structuredClone(selection.choices);
    Object.assign(first.samples[0], patch);
    assert.throws(() => inspect(first));
  }
});

native('на разрезе отделяет границу контроля от осей, даёт сверить введённый и каталожный габарит', async () => {
  const { file, selection, report } = await prepare();
  const review = checkedAssemblyReport(report, ctx, file.hash, selection);
  const markup = renderToStaticMarkup(createElement(AssemblyResult, { scene: revision.scene, report: review, selection }));
  for (const word of ['Объёмная модель крепежа отсутствует', 'Диаметр 10,5 мм', 'выступ 1,25 мм', 'глубина 35,25 мм',
    'Граница контроля', 'Ввод сотрудника', 'Каталог и отверстия', 'Общие границы', '40,5', '−1,25',
    file.hash, review.planSha256!, review.candidateSha256!])
    assert.ok(markup.includes(word), word);
});

native('отклоняет повторы и скрытое округление в ответе, не отправляет устаревшие согласия', async () => {
  const { file, selection, report } = await prepare();
  const old = globalThis.fetch;
  try {
    let calls = 0;
    const signal = new AbortController().signal;
    const json = JSON.stringify(report);
    let response = json;
    globalThis.fetch = async () => {
      calls++;
      return new Response(response, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    };
    for (response of [json.replace('"diameterMm":10.5', '"diameterMm":10.5000000000000001'),
      json.replace('"projectionMm":1.25', '"projectionMm":0,"projectionMm":1.25'),
      json.replace('"confirmed":true', '"confirmed":false,"confirmed":true')]) {
      assert.notEqual(response, json);
      await assert.rejects(previewAssembly(ctx, file, signal, selection), { status: 422 });
    }
    const before = calls;
    const plan = checkedAssemblyReport(report, ctx, file.hash, selection);
    const changed = structuredClone(selection);
    await assert.rejects(previewAssembly(ctx, file, signal, { ...selection, envelope: undefined }));
    await assert.rejects(previewAssembly(ctx, file, signal, { ...selection,
      choices: { ...selection.choices, decisionId: randomUUID() } }));
    const download = downloadAssembly(ctx, file, signal, changed, plan);
    changed.envelope!.projectionMm = 0;
    await assert.rejects(download, { status: 422 });
    assert.equal(calls, before);
    const late = structuredClone(selection);
    globalThis.fetch = async () => {
      late.offsets.startMm = 52.50000000000001;
      return Response.json(report, { headers: { 'Cache-Control': 'no-store' } });
    };
    await assert.rejects(previewAssembly(ctx, file, signal, late), { status: 422 });
  } finally { globalThis.fetch = old; }
});
