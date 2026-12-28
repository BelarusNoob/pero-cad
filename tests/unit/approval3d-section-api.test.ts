import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { previewApprovalAssembly, exportApprovalAssembly } from '../../apps/api/src/web/approval3d-assembly.js';
import { makeAssemblyFixture, assemblySample } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { describe, it } from 'vitest';
import { sectionInstruction, sectionWidthFromText } from '../../apps/api/src/web/approval3d-section.js';
import { exportApprovalSketch } from '../../apps/api/src/web/approval3d-sketch.js';
import { sketchGeometry } from '../../apps/api/src/web/approval3d-sketch-geometry.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs';

it('отличает команду о шве от описания изделия и размеров отдельных секций', () => {
  for (const note of ['Сдвинь перегородку на 600 мм от левого края', 'Ось X первого шва 600 мм',
    'Поставь второй шов на 520 мм', 'Оси ящиков ряда 1 слева в мм 200, 400'])
    assert.throws(() => sectionInstruction(note), { statusCode: 422, message: /Оси ящиков ряда 1/u });
  for (const note of ['Ширина секции 480 мм', 'Сделай комод шириной 1200 мм с двумя перегородками',
    'На фото видны швы и перегородки. Ширина 1200 мм', 'Хочу равные секции шириной 500 мм'])
    assert.deepEqual(sectionInstruction(note), { instruction: note, sectionAxes: undefined });
});

it('отличает общий замер ширины от размера отдельной детали и неоднозначной записи', () => {
  for (const note of ['Ширина 1600 мм', 'Комод. Ширина 1600 мм, высота 830 мм. Сделай по фото',
    'Комод\nШирина 1600 мм\nВысота 830 мм', 'Ширина 1600 мм, глубина 500 мм. Пожалуйста, не меняй ручки',
    'Ширина комода 1600 мм', 'Подтверждаю ширину 1600 мм']) assert.equal(sectionWidthFromText(note), 1600);
  for (const note of ['Ширина ящика 480 мм', 'Верхний ящик. Ширина 480 мм', 'Ширина 480 мм или 520 мм',
    'Ширина 480 мм, 520 мм', 'Ширина 480 мм, ширина 520 мм', 'Ширина 480 мм?', 'Ширина 1600 мм. Пока не подтверждаю',
    'Дизайнер предполагает, ширина 1600 мм', 'Проверь, ширина 1600 мм', 'Ширина 1600 мм, я не уверен',
    'Предлагают шкаф. Ширина 1600 мм', 'Ширина комода 1600 мм. Уточнить при замере'])
    assert.equal(sectionWidthFromText(note), undefined, note);
});

it('принимает размер всего шкафа или комода вместе с количеством фасадов', () => {
  for (const note of ['Сделай комод шириной 1400 мм', 'Ширина 1400 мм, два ящика',
    'Шкаф шириной 1400 мм', 'Создай шкаф шириной 140 см, две створки', 'Ширина 1400 мм, 4 фасада'])
    assert.equal(sectionWidthFromText(note), 1400, note);
  for (const note of ['Ящик шириной 1400 мм', 'Один ящик шириной 1400 мм', 'Комод с ящиками шириной 1400 мм',
    'Один ящик. Ширина 1400 мм',
    'Шкаф с двумя створками шириной 1400 мм', 'Если поместится, сделай комод шириной 1400 мм',
    'Не делай комод шириной 1400 мм', 'Ширина 1400 мм, два ящика, если хватит места',
    'Ширина 1400 мм, два ящика. Пока не подтверждаю', 'Ширина 1400 мм, два ящика по 650 мм'])
    assert.equal(sectionWidthFromText(note), undefined, note);
});

const cabinet = {
  kind: 'case', name: 'Шкаф', size: [980, 1210, 460], top: 'flush', handle: 'none',
  bands: [{ columns: [{ type: 'open', count: 2, across: 2 }] }],
};
const axes = [{ kind: 'open', row: 1, xMm: [388.125] }];
const requirements = { width: 980, sectionAxes: axes };
function build(recipe: object) {
  const spec = JSON.parse(JSON.stringify(recipeSpec(recipe)));
  return { recipe, spec, scene: compile(spec) };
}

it('сверяет условие файла с моделью до запуска экспортёра даже без замера толщины', async () => {
  const plain = build(cabinet);
  let calls = 0;
  const exporter = async () => { calls++; return Buffer.from('BZ85'); };
  const altered = { ...plain, recipe: { ...cabinet, sectionAxes: axes } };
  for (const input of [altered, { ...plain, requirements }, { ...altered, requirements }, { ...plain, recipe: undefined, requirements }])
    await assert.rejects(exportApprovalSketch(input, exporter), { statusCode: 422 });
  assert.equal(calls, 0);
});

describe.skipIf(!hasB3dExporter)('Обратный обмер осей секций', () => {
  const rust = async (scene: Scene) => exportB3dBytesForTest(scene);
  it('сохраняет байты старой редакции и оставляет оси файла предложением', async () => {
    const plain = build(cabinet);
    const old = await exportApprovalSketch(plain, rust);
    assert.ok(old.bytes.equals(await rust(sketchGeometry(plain.scene).scene)));
    assert.ok(!('sectionAxes' in old.report));
    const file = build({ ...cabinet, sectionAxes: axes });
    const { report, bytes } = await exportApprovalSketch(file, rust);
    assert.equal(report.sectionAxes?.[0].status, 'proposed');
    assert.equal(report.carcass, undefined);
    const confirmed = await exportApprovalSketch({ ...file, requirements }, rust);
    assert.equal(confirmed.report.sectionAxes?.[0].status, 'confirmed');
    assert.ok(confirmed.bytes.equals(bytes));
    assert.equal(confirmed.report.releaseAllowed, false);
  });

  it('повторно проверяет перегородки с крепежом и различает планы с одинаковыми байтами эскиза', async () => {
    const source = build({ ...cabinet, top: 'overhang', carcassThicknessMm: 18, sectionAxes: axes });
    const dimensions = { width: 980, height: 1210, depth: 460, carcassThicknessMm: 18 };
    const input = { ...source, requirements: { ...dimensions, sectionAxes: axes } };
    const sample = makeAssemblyFixture();
    const initial = { version: 1, referenceSha256: createHash('sha256').update(sample).digest('hex') };
    const preview = await previewApprovalAssembly(input, sample, initial, rust);
    const targets = preview.pairs.filter(p => p.edgeRole === 'base')
      .map(({ cabinetId, faceId, edgeId }) => ({ cabinetId, faceId, edgeId }));
    assert.equal(targets.length, 2);
    const query = { ...initial, targets, sketchSha256: preview.sketchSha256, sample: assemblySample, offsets: { startMm: 84 } };
    const plan = await previewApprovalAssembly(input, sample, query, rust);
    assert.equal(plan.status, 'review', JSON.stringify(plan.issues));
    const command = { ...query, planSha256: plan.planSha256, confirmed: true, materialConfirmed: true };
    const built = await exportApprovalAssembly(input, sample, command, rust);
    assert.equal(built.report.releaseAllowed, false);
    assert.equal(createHash('sha256').update(built.bytes).digest('hex'), plan.candidateSha256);
    const proposed = { ...source, requirements: dimensions };
    assert.equal((await exportApprovalSketch(proposed, rust)).report.sha256, preview.sketchSha256);
    await assert.rejects(exportApprovalAssembly(proposed, sample, command, rust), { statusCode: 422, message: /план/iu });
  });

  for (const thickness of [undefined, 16]) it('берёт положение перегородки из фактической позы B3D, толщина ' +
      (thickness ?? 'по модели'), async () => {
    const recipe = { ...cabinet, ...(thickness && { carcassThicknessMm: thickness }), sectionAxes: axes };
    const input = { ...build(recipe), requirements };
    const shifted = (mm: number) => exportApprovalSketch(input, async scene => {
      assert.doesNotMatch(JSON.stringify(scene), /sectionAxes|linkedRows|pairSeams/u);
      const divider = scene.panels.find(part => Math.abs((part.min[0] + part.max[0]) / 2 - 388.125) < 1e-8);
      assert.ok(divider?.frame);
      divider.frame.origin[0] += mm;
      divider.min[0] += mm;
      divider.max[0] += mm;
      return rust(scene);
    });
    const { report } = await shifted(0.0000005);
    assert.ok(Math.abs(report.sectionAxes![0].xMm[0] - 388.1250005) < 1e-10);
    assert.equal(report.carcass?.thicknessMm, thickness);
    await assert.rejects(shifted(2), { statusCode: 422 });
  });
});
