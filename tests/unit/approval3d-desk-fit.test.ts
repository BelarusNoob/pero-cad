import assert from 'node:assert/strict';
import { test } from 'vitest';
import { automaticPedestal, generateApproval, importApprovalRecipe, resizeApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { dimensionCommand } from '../../apps/api/src/web/approval3d-ai-revision.js';
import { checkDeskSupport } from '../../apps/api/src/web/approval3d-support-model.js';

const desk = { pedestal: 'left', support: 'panel', thickness: 38, pedestalHeight: 714, rail: true };
const input = {
  kind: 'desk', name: 'Письменный стол', size: [1480, 752, 670], top: 'overhang', desk,
  base: 'plinth', baseHeight: 60, handle: 'bar', wood: ['top'],
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
};
const command = 'Увеличь только высоту до 812 мм, сохрани остальные размеры и конструкцию.';
function request(model: ReturnType<typeof importApprovalRecipe>, instruction = command) {
  return {
    previous: model.spec, recipe: model.recipe, instruction, previousFlushPedestal: true as const,
    images: [], signal: new AbortController().signal, invoke: async () => assert.fail('Вызов ИИ'),
  };
}

test('изменение высоты в чате сохраняет контакт с плитой, опору, движения и ручную отделку', async () => {
  for (const compact of [false, true]) {
    const base = importApprovalRecipe(input);
    const painted = await generateApproval({ ...request(base, 'Перекрась столешницу в #ABCDEF'), compact });
    const raised = await generateApproval({ ...request(painted), compact });
    const lowered = await generateApproval({ ...request(raised, 'Высота 706 мм'), compact });
    for (const [model, height] of [[raised, 812], [lowered, 706]] as const) {
      const expected = importApprovalRecipe({
        ...input, size: [1480, height, 670], desk: { ...desk, pedestalHeight: height - 38 },
      });
      assert.deepEqual(model.scene.parts, expected.scene.parts.map(part => part.id === 'top'
        ? { ...part, material: painted.spec.overrides!.top.material } : part));
      assert.deepEqual(model.scene.motions, painted.scene.motions);
      assert.deepEqual(model.scene.materials, painted.scene.materials);
      assert.deepEqual(model.spec.overrides, painted.spec.overrides);
      assert.equal(checkDeskSupport(model)?.status, 'proposed');
      assert.deepEqual(importApprovalRecipe(model.recipe).scene.parts, expected.scene.parts);
    }
    assert.deepEqual(base.scene.size, [1480, 752, 670]);
  }
});

test('точную высоту стола отличает от замеров тумбы и столешницы без обращения к ИИ', async () => {
  const base = importApprovalRecipe(input);
  const parse = (text: string) => dimensionCommand(text, base.scene, false, base.recipe);
  for (const text of [
    'Общая высота стола 795 мм', 'Измени только общую высоту стола до 795 мм, сохрани остальное.',
    'Высота стола 79,5 см', 'Увеличь высоту стола до 795 мм.',
  ]) {
    assert.deepEqual(parse(text)?.sizes, { height: 795 });
    const model = await generateApproval(request(base, text));
    assert.equal(model.scene.size[1], 795);
    assert.equal(model.scene.parts.length, base.scene.parts.length);
  }
  for (const text of [
    'Высота тумбы стола 795 мм', 'Высота стола до столешницы 795 мм', 'Толщина столешницы стола 42 мм',
    'Высота стола 795 мм, высота тумбы 720 мм', 'Высота стола 795 мм и замени опору',
    'Высота стола шкафа 795 мм', 'Не меняй высоту стола до 795 мм',
  ]) assert.equal(parse(text), undefined);
  assert.equal(dimensionCommand('Высота стола 795 мм', base.scene), undefined);
  await assert.rejects(generateApproval({
    ...request(base, 'Общая высота стола 795 мм'), requirements: { height: 805 },
  }), { statusCode: 422 });
});

test('форма учитывает прежнюю или новую толщину корпуса и не меняет сторону подтверждённой опоры', () => {
  const base = importApprovalRecipe({
    ...input, desk: { ...desk, pedestal: 'right', support: 'legs' }, carcassThicknessMm: 17,
  });
  const deskSupport = { kind: 'legs', side: 'left' } as const;
  const fields = { height: 803, width: 1480, depth: 670, deskSupport, carcassThicknessMm: 16 };
  const raised = resizeApprovalRecipe(base.spec, base.recipe, fields, undefined, true);
  const next = resizeApprovalRecipe(raised.spec, raised.recipe, { ...fields, height: 731 }, fields, true);
  for (const [model, height] of [[raised, 803], [next, 731]] as const) {
    assert.equal(checkDeskSupport(model, deskSupport)?.status, 'confirmed');
    const side = model.scene.parts.find(p => p.id === 'right.b1.left')!;
    assert.equal(side.size[0], 16);
    assert.equal(side.center[1] + side.size[1] / 2, height - 38);
    assert.deepEqual(model.scene.parts.map(p => p.id), base.scene.parts.map(p => p.id));
  }
});

test('при изменении глубины сохраняет высоту тумбы, без подтверждения не добавляет проставку', async () => {
  const base = importApprovalRecipe(input);
  const deeper = resizeApprovalRecipe(base.spec, base.recipe, { depth: 710 }, undefined, true);
  assert.deepEqual((deeper.recipe as typeof input).desk, desk);
  assert.throws(() => resizeApprovalRecipe(deeper.spec, deeper.recipe, { height: 790 }), { statusCode: 422 });
  const { previousFlushPedestal, ...unverified } = request(deeper, 'Высота 790 мм');
  await assert.rejects(generateApproval(unverified), { statusCode: 422 });
});

test('не снимает ограничения контрольного размера и не достраивает неполную опору', async () => {
  const control = {
    id: 'cabinetHeight', label: 'Высота боковины', source: 'confirmed', axis: 'y', mm: 654,
    from: { part: 'left.b1.left', edge: 'min' }, to: { part: 'left.b1.left', edge: 'max' },
  };
  for (const recipe of [
    { ...input, controlDimensions: [control] },
    { ...input, desk: { ...desk, support: 'none' } },
  ]) await assert.rejects(generateApproval(request(importApprovalRecipe(recipe))), { statusCode: 422 });
  const gap = importApprovalRecipe({ ...input, desk: { ...desk, pedestalHeight: 694 } });
  assert.equal(automaticPedestal(gap, gap.recipe), undefined);
  const next = await generateApproval(request(gap));
  assert.equal(next.scene.parts.find(p => p.id === 'left.spacer')?.size[1], 80);
});

test('посадку под прямой столешницей не переносит на поперечную тумбу или крыло', () => {
  const across = importApprovalRecipe({
    ...input, top: 'flush', size: [1570, 752, 1150],
    desk: { ...desk, perpendicular: true, topDepth: 630, pedestalHeight: 620 },
  });
  const corner = importApprovalRecipe({
    ...input, size: [1570, 752, 1150],
    desk: { pedestal: 'left', support: 'panel', wing: 'left', wingWidth: 570, topDepth: 630 },
  });
  for (const model of [across, corner]) {
    assert.equal(automaticPedestal(model, model.recipe), undefined);
    assert.equal(dimensionCommand('Высота стола 810 мм', model.scene, false, model.recipe), undefined);
    const change = { height: 810 };
    const expected = resizeApprovalRecipe(model.spec, model.recipe, change);
    const result = resizeApprovalRecipe(model.spec, model.recipe, change, undefined, true);
    assert.deepEqual(result.scene, expected.scene);
  }
});

test('проверяет исходную сцену, допустимую высоту и совпадение команды с формой', async () => {
  const base = importApprovalRecipe(input);
  const change = request(base);
  const damaged = structuredClone(base.spec);
  Object.assign(damaged.parts![0] as object, { radius: 0.5 });
  await assert.rejects(generateApproval({ ...change, previous: damaged }), { statusCode: 422 });
  await assert.rejects(generateApproval({ ...change, instruction: 'Высота 110 мм' }), { statusCode: 422 });
  await assert.rejects(generateApproval({ ...change, requirements: { height: 832 } }), { statusCode: 422 });
  await assert.rejects(generateApproval({ ...change, requirements: { width: 1420 } }), { statusCode: 422 });
  assert.throws(() => resizeApprovalRecipe(base.spec, base.recipe, {
    width: 1480, height: 812, sectionAxes: [{ kind: 'drawers', row: 1, xMm: [430] }],
  }, undefined, true), { statusCode: 422 });
});
