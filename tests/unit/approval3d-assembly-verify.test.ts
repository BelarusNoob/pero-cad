import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { previewApprovalAssembly } from '../../apps/api/src/web/approval3d-assembly.js';
import { b3dExport } from '../../apps/api/src/web/export.js';
import { AssemblyResult } from '../../apps/web/src/Approval3dAssemblyResult.js';
import type { AssemblyContext, AssemblyReport } from '../../apps/web/src/approval3d-assembly-api.js';
import { checkedAssemblyReport } from '../../apps/web/src/approval3d-assembly-verify.js';
import { makeAssemblyFixture } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs';

const executable = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url,
));
const rust = b3dExport(executable);

async function fixture(turned = false) {
  const recipe = { kind: 'desk', name: 'Стол', size: [1710, 770, 1280], top: 'flush',
    desk: { pedestal: 'left', pedestalWidth: 470, perpendicular: true, support: 'panel', topDepth: 690 },
    bands: Array.from({ length: 2 }, () => ({ columns: [{ type: 'open' }] })), carcassThicknessMm: 18 };
  const spec = turned ? JSON.parse(JSON.stringify(recipeSpec(recipe))) : {
    name: 'Тумба', size: [660, 720, 410],
    cabinets: [{ id: 'group.unit', size: [640, 700, 410], origin: [10, 0, 0], thickness: 18,
      sections: [{ rows: [{ kind: 'open' }] }] }],
    parts: [{ id: 'lid', name: 'Крышка', material: 'oak', size: [660, 20, 410], min: [0, 700, 0] }],
  };
  const scene = compile(spec);
  const [width, height, depth] = scene.size;
  const requirements = { width, height, depth, carcassThicknessMm: 18 };
  const revisionId = randomUUID(), decisionId = randomUUID();
  const saved = { scene, spec, ...(turned && { recipe }), revisionId, decisionId, requirements };
  const ctx: AssemblyContext = { projectId: randomUUID(), revision: { id: revisionId, number: 1, scene, requirements },
    decision: { id: decisionId, revisionId, number: 1, order: 'Тест', createdAt: '', questions: [],
      mode: 'parameters', confirmed: true } };
  const ref = makeAssemblyFixture({ secondaryStart: turned ? 'face' : 'edge' });
  const hash = createHash('sha256').update(ref).digest('hex');
  const command = { version: 1, referenceSha256: hash, revisionId, decisionId };
  const choices = checkedAssemblyReport(await previewApprovalAssembly(saved, ref, command, rust), ctx, hash);
  const sample = choices.samples[0], pairs = [choices.pairs[0]], offsets = { startMm: 63.5 };
  const { ownerUid, faceUid, edgeUid } = sample;
  const request = { ...command, sketchSha256: choices.sketchSha256, sample: { ownerUid, faceUid, edgeUid },
    targets: pairs.map(({ cabinetId, faceId, edgeId }) => ({ cabinetId, faceId, edgeId })), offsets };
  const selection = { choices, sample, pairs, offsets };
  const verify = (value: unknown) => checkedAssemblyReport(value, ctx, hash, selection);
  const report = verify(await previewApprovalAssembly(saved, ref, request, rust));
  return { ctx, hash, selection, report, verify };
}

it.skipIf(!existsSync(executable))('сверяет роль каждой плиты с геометрией корпуса уже при выборе стыков', async () => {
  for (const turned of [false, true]) {
    const { ctx, hash, selection, report } = await fixture(turned);
    assert.equal(report.status, turned ? 'different' : 'review');
    for (const [index, edit] of [[0, { edgeRole: 'top' }], [1, { edgeRole: 'base' }], [0, { faceRole: 'right' }],
      [2, { faceRole: 'left' }], [0, { cabinetId: 'group' }], [0, { lengthMm: 99 }]] as const) {
      const changed = structuredClone(selection);
      Object.assign(changed.choices.pairs[index], edit);
      assert.throws(() => checkedAssemblyReport(changed.choices, ctx, hash), { status: 422 });
      const second = structuredClone(report);
      Object.assign(second.pairs[index], edit);
      assert.throws(() => checkedAssemblyReport(second, ctx, hash, changed), { status: 422 });
    }
  }
});

it.skipIf(!existsSync(executable))('сверяет оба локальных участка оси с точкой входа и отступом', async () => {
  const { report, verify } = await fixture();
  for (const kind of ['face', 'edge'] as const) {
    const changed = structuredClone(report);
    const check = changed.joints!.placements[0];
    assert.ok(check.status === 'matched');
    const segment = check.measurement[kind];
    const end = segment.exit;
    segment.exit = [333, 300, 0];
    assert.throws(() => verify(changed), { status: 422 });
    segment.exit = end;
    segment.entry[1] += 1e-8;
    assert.equal(verify(changed).status, 'review');
    segment.entry[1] += 1;
    segment.exit[1] += 1;
    assert.throws(() => verify(changed), { status: 422 });
  }
});

it.skipIf(!existsSync(executable))('для подтверждения монтажная граница вмещает ось и входит в габарит', async () => {
  const { report, verify } = await fixture();
  for (const edit of [{ min: [-500, 0, 0] }, { max: [28, 12, 72] }, { max: [50, 900, 72] }]) {
    const changed = structuredClone(report);
    Object.assign(changed.bounds!.mounts[0], edit);
    assert.throws(() => verify(changed), { status: 422 });
  }
});

it.skipIf(!existsSync(executable))('отклоняет повторы и проверенные стыки в списке остальных контактов', async () => {
  const { report, verify } = await fixture();
  const { faceUid, edgeUid } = report.placements[0];
  for (const contact of [{ faceUid, edgeUid }, { faceUid: edgeUid, edgeUid: faceUid },
    report.joints!.uncheckedContacts[0], { faceUid, edgeUid: report.placements[0].ownerUid }]) {
    const changed = structuredClone(report);
    changed.joints!.uncheckedContacts.push(contact);
    assert.throws(() => verify(changed), { status: 422 });
  }
});

it.skipIf(!existsSync(executable))('при неполной сверке показывает причину без неподтверждённых точек', async () => {
  const { ctx, report, selection, verify } = await fixture();
  const { planSha256, candidateSha256, bounds, ...rest } = report;
  const message = 'Превышен размер отчёта о стыках.';
  const incomplete: AssemblyReport = { ...rest, status: 'incomplete', issues: [message],
    joints: { ...report.joints!, status: 'incomplete', message, checked: 0, placements: [], uncheckedContacts: [] } };
  const checked = verify(incomplete);
  assert.equal(checked.status, 'incomplete');
  const html = renderToStaticMarkup(createElement(AssemblyResult, { scene: ctx.revision.scene, report: checked, selection }));
  assert.ok(html.includes(message));
  assert.doesNotMatch(html, /Координаты и габариты|Других контактов|расположение крепежа/u);
  for (const edit of [{ checked: 1 }, { expected: 0 }, { status: 'matched' }, { releaseAllowed: true }])
    assert.throws(() => verify({ ...incomplete, joints: { ...incomplete.joints, ...edit } }), { status: 422 });
  assert.throws(() => verify({ ...incomplete, planSha256, candidateSha256, bounds }), { status: 422 });
});
