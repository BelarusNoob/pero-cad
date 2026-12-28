import { test } from 'vitest';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import sharp from 'sharp';
import type { Approval3dStore } from '../../apps/api/src/web/approval3d-store.js';
import { registerApproval3dRoutes } from '../../apps/api/src/web/approval3d-routes.js';
import { assembleCarcass } from '../../apps/api/src/web/approval3d-carcass.js';
import {
  checkApproval, checkImportedRevision, generateApproval, importApprovalRecipe, resizeApprovalRecipe,
} from '../../apps/api/src/web/approval3d-ai.js';
import {
  actualMeasurements, carcassInstruction, checkRequirementText, mergeRequirements, parseRequirements,
} from '../../apps/api/src/web/approval3d-requirements.js';

const thickness = (carcassThicknessMm: number) => ({ carcassThicknessMm });
const recipe = {
  kind: 'case', name: 'Комод', size: [600, 720, 440], depthToFront: true, handle: 'knob',
  dimensionSources: { depth: 'confirmed' }, view: { azimuth: 0.6, elevation: 0.3 },
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
};
const cabinet = { id: 'cab.left', sections: [{ rows: [{ kind: 'open', shelves: 1 }] }] };
const spec = { name: 'Стеллаж', size: recipe.size, cabinets: [cabinet] };
const offline = { signal: new AbortController().signal, images: [], instruction: '',
  invoke: async () => { throw new Error('Внешняя модель не нужна'); } };
const image = { name: 'Тумба', data: 'AA==', mime: 'image/png' };
const reply = (value: unknown) => async () => ({ role: 'assistant' as const, content: JSON.stringify(value) });
const mismatch = { statusCode: 422, message: /толщин|плит|корпус/iu };

test('повтор толщины и габаритов сохраняет задание на изменение числа ящиков', async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#997755' } }).png().toBuffer();
  const dimensions = { width: 600, height: 720, depth: 440 };
  for (const useRecipe of [true, false]) {
    const chest = (count: number) => useRecipe
      ? importApprovalRecipe({ name: 'Комод', kind: 'case', size: recipe.size, ...thickness(16),
        bands: [{ columns: [{ type: 'drawers', count }] }] })
      : checkApproval({ name: 'Комод', size: recipe.size, cabinets: [
        { id: 'cab', thickness: 16, sections: [{ rows: [{ kind: 'drawer', count }] }] },
      ] });
    const base = chest(2);
    const target = chest(3);
    const source = {
      ...base, recipe: 'recipe' in base ? base.recipe : undefined, images: [], requirements: thickness(16),
    };
    const store = {
      source: async () => source,
      turn: async (_owner: string, _key: string, _hash: string, prepare: Parameters<Approval3dStore['turn']>[3]) => {
        const { model } = await prepare();
        return { actual: actualMeasurements(model.scene), mm: assembleCarcass(model, 16)?.thicknessMm };
      },
    };
    const calls: string[] = [];
    const app = Fastify();
    registerApproval3dRoutes(app, store as unknown as Approval3dStore, async () => 'owner',
      async call => { calls.push(JSON.stringify(call.messages)); return reply({ spec: target.spec })(); },
      async () => { throw new Error('Выгрузка не нужна'); });
    const submit = (requirements: object, photo = false) => app.inject({
      method: 'POST', url: '/approval3d/turn', headers: { 'idempotency-key': randomUUID() },
      payload: { projectId: randomUUID(), baseRevisionId: randomUUID(), quick: false, requirements,
        ...(photo && { images: [{ name: 'Комод.png', mime: 'image/png', data: png.toString('base64') }] }) },
    });
    try {
      for (const saved of [thickness(16), { ...dimensions, ...thickness(16) }]) {
        source.requirements = saved;
        for (const photo of [false, true]) {
          for (const fields of [{ drawers: 3 }, { ...saved, drawers: 3 }]) {
            calls.length = 0;
            const result = await submit(fields, photo);
            assert.equal(result.statusCode, 200, result.body);
            assert.equal(result.json().project.actual.drawers, 3);
            assert.equal(result.json().project.mm, 16);
            assert.equal(calls.length, 1);
            assert.match(calls[0], /Число ящиков 3/u);
            assert.equal(calls[0].includes('image_url'), photo);
          }
        }
        calls.length = 0;
        const resized = await submit({ ...saved, width: 750 });
        assert.equal(resized.statusCode, 200, resized.body);
        assert.equal(resized.json().project.actual.width, 750);
        assert.equal(resized.json().project.actual.drawers, 2);
        assert.equal((await submit({ ...saved, ...thickness(18), drawers: 3 })).statusCode, 422);
        assert.equal(calls.length, 0);
      }
    } finally {
      await app.close();
    }
  }
});

test('при первом замере полная схема обязана воспроизводить исходную сцену до пересчёта и обращения к модели', async () => {
  const app = Fastify();
  const original = checkApproval(spec);
  const wider = checkApproval({ ...spec, size: [900, 720, 440] });
  let scene = wider.scene;
  let invoked = false;
  const store = {
    source: async () => ({ spec: original.spec, scene, images: [] }),
    turn: async (_owner: string, _key: string, _hash: string, prepare: () => Promise<unknown>) => prepare(),
  };
  registerApproval3dRoutes(app, store as unknown as Approval3dStore, async () => 'owner',
    async () => { invoked = true; throw new Error('Внешняя модель не нужна'); },
    async () => { throw new Error('Выгрузка не нужна'); });
  const reference = { projectId: randomUUID(), baseRevisionId: randomUUID() };
  const submit = (body: object) => app.inject({
    method: 'POST', url: '/approval3d/turn', headers: { 'idempotency-key': randomUUID() },
    payload: { ...reference, ...body },
  });
  try {
    for (const body of [{ requirements: thickness(16) }, { instruction: 'Толщина корпуса 16 мм' },
      { instruction: 'Измени оформление', requirements: thickness(18) }]) {
      const response = await submit(body);
      assert.equal(response.statusCode, 422);
      assert.match(response.json().message, /исходн|сохранённ/iu);
      assert.equal(invoked, false);
    }
    scene = structuredClone(original.scene);
    scene.parts[0].center[0]++;
    assert.equal((await submit({ requirements: thickness(16) })).statusCode, 422);
    scene = original.scene;
    assert.equal((await submit({ requirements: thickness(16) })).statusCode, 200);
  } finally {
    await app.close();
  }
});

test('не отбрасывает дробь или единицу измерения при сверке замера с формой', () => {
  for (const text of ['Толщина корпуса 16,5mm', 'Толщина боковины корпуса 16.5 мм', 'Толщина стенки корпуса 16,5мм',
    'Толщина плиты корпуса 16,5 mm', 'Толщина корпуса 1,65cm', 'Корпус из ЛДСП 16,5мм']) {
    assert.throws(() => carcassInstruction(text, 16), mismatch);
    assert.deepEqual(carcassInstruction(text), { instruction: '', thicknessMm: 16.5 });
  }
  for (const text of ['Толщина корпуса 16,5мкм', 'Толщина корпуса 16.5.6мм', 'Толщина корпуса 16,5или18мм',
    'Толщина корпуса 16 мм или лучше 18 мм', 'Корпус из ЛДСП, толщина 18 мм'])
    assert.throws(() => carcassInstruction(text, 16), mismatch);
  assert.equal(carcassInstruction('Корпус из ЛДСП, толщина 18 мм').thicknessMm, 18);
});

test('габариты после слова «корпус» не служат замером толщины', () => {
  for (const instruction of ['Корпус 600x720x440', 'Корпус 600 на 720 на 440 мм', 'Корпус 600х720х440 мм',
    'Корпус 600,5 × 720,5 × 440 мм', 'Корпус 600мм на 720мм на 440мм', 'Корпус 600 мм в ширину']) {
    assert.deepEqual(carcassInstruction(instruction, 16), { instruction });
  }
});

test('после смены толщины рецепт возвращает действительный ракурс поперечной тумбы и её перенос', async () => {
  for (const pedestal of ['left', 'right']) {
    const desk = {
      name: 'Стол', kind: 'desk', size: [1430, 760, 920], bands: recipe.bands,
      desk: { pedestal, support: 'panel', perpendicular: true, topDepth: 650, rail: true },
    };
    const start = await generateApproval({ ...offline, images: [image], compact: true,
      invoke: reply({ ...desk, view: { azimuth: -0.5, elevation: 0.34 } }) });
    const thin = resizeApprovalRecipe(start.spec, start.recipe, thickness(16));
    const azimuth = pedestal === 'left' ? 0.7 : -0.7;
    assert.deepEqual(start.scene.view, { azimuth, elevation: 0.31 });
    assert.deepEqual(thin.scene.view, start.scene.view);
    assert.deepEqual(importApprovalRecipe(thin.recipe).scene.view, thin.scene.view);
    const moved = await generateApproval({ ...offline, compact: true, previous: thin.spec, recipe: thin.recipe,
      instruction: pedestal === 'left' ? 'Перенеси тумбу направо' : 'Перенеси тумбу налево' });
    assert.deepEqual(moved.scene.view, { azimuth: -azimuth, elevation: 0.31 });
    assert.deepEqual(importApprovalRecipe(moved.recipe).scene.view, moved.scene.view);
    assert.equal(assembleCarcass(moved)?.thicknessMm, 16);
    const plain = importApprovalRecipe(desk);
    const changed = resizeApprovalRecipe(plain.spec, plain.recipe, thickness(16));
    assert.equal(Object.hasOwn(changed.recipe as object, 'view'), false);
    // У поперечной тумбы геометрия сама задаёт вид при отсутствии поля.
    assert.deepEqual(importApprovalRecipe(changed.recipe).scene.view, plain.scene.view);
  }
  const plain = importApprovalRecipe({ ...recipe, view: undefined });
  const changed = resizeApprovalRecipe(plain.spec, plain.recipe, thickness(16));
  assert.equal(Object.hasOwn(changed.recipe as object, 'view'), false);
  assert.equal(importApprovalRecipe(changed.recipe).scene.view, undefined);
});

test('доказывает роль сборкой, исключает вымышленные детали, подмену и неодинаковые толщины', () => {
  const model = importApprovalRecipe({ ...recipe, ...thickness(16) });
  const actual = assembleCarcass(model, 16)!;
  assert.equal(actual.thicknessMm, 16);
  assert.equal(actual.panelCount, 4);
  assert.deepEqual(actual.members.map(m => m.role), ['left', 'right', 'base', 'top']);
  const imitation = { ...model, members: actual.members };
  assert.equal(assembleCarcass(imitation), undefined);
  assert.throws(() => assembleCarcass(imitation, 16), mismatch);
  assert.throws(() => assembleCarcass(model, 16.000000001), mismatch);
  const scene = structuredClone(model.scene);
  scene.parts.find(p => p.id === 'unit.b1.top')!.size[1] = 18;
  assert.throws(() => assembleCarcass({ ...model, recipe: model.recipe, scene }), mismatch);
  assert.throws(() => assembleCarcass({ ...model, recipe: { ...recipe, ...thickness(18) } }), mismatch);
  const mixed = checkApproval({ ...spec, size: [1200, 720, 440], cabinets: [
    { ...cabinet, size: spec.size }, { ...cabinet, id: 'cab.right', origin: [600, 0, 0], size: spec.size, thickness: 16 },
  ] });
  assert.equal(assembleCarcass(mixed), undefined);
  assert.throws(() => assembleCarcass(mixed, 16), mismatch);
});

test('при пересчёте запрещает менять контрольный размер и подменять исходный рецепт', () => {
  const part = 'unit.b1.left';
  const base = importApprovalRecipe({ ...recipe, controlDimensions: [{
    id: 'side', source: 'confirmed', label: 'Боковина', axis: 'x', mm: 18,
    from: { part, edge: 'min' }, to: { part, edge: 'max' },
  }] });
  assert.throws(() => resizeApprovalRecipe(base.spec, base.recipe, thickness(16)), { statusCode: 422, message: /размер|боковин/iu });
  assert.throws(() => resizeApprovalRecipe(base.spec, recipe, thickness(16)), { statusCode: 422 });
  assert.throws(() => checkApproval({ ...spec, members: [] }), mismatch);
});

test('подтверждает совпавшие замеры выборочно и переносит их вместе с толщиной в рецепт', () => {
  const base = importApprovalRecipe({ ...recipe, top: 'overhang', dimensionSources: {} });
  const { width, height, depth } = actualMeasurements(base.scene);
  const original = base.scene.dimensionSources;
  assert.equal(original.width, 'assumed');
  assert.equal(original.height, 'assumed');
  for (const fields of [{ width }, { height }, { depth }, { width, height, depth }, {}]) {
    const changed = resizeApprovalRecipe(base.spec, base.recipe, { ...thickness(16), ...fields });
    for (const candidate of [changed, importApprovalRecipe(changed.recipe)]) {
      assert.deepEqual(candidate.scene.dimensionSources, {
        width: 'width' in fields ? 'confirmed' : original.width,
        height: 'height' in fields ? 'confirmed' : original.height,
        depth: 'depth' in fields ? 'calculated' : original.depth,
      });
      assert.equal(candidate.spec.confirmedOverallDepth, 'depth' in fields ? depth : undefined);
      assert.equal(candidate.spec.confirmedFrontDepth, undefined);
      assert.equal(candidate.spec.confirmedBodyDepth, undefined);
      assert.deepEqual(candidate.scene.size, base.scene.size);
    }
  }
});

test('подтверждение имеющейся полной глубины не заменяет замер до фасада или без ручек', () => {
  for (const depthToBody of [true, false]) {
    const base = importApprovalRecipe({ ...recipe, depthToBody, depthToFront: !depthToBody, top: 'flush' });
    const { depth } = actualMeasurements(base.scene);
    const next = resizeApprovalRecipe(base.spec, base.recipe, { ...thickness(16), depth });
    for (const candidate of [next, importApprovalRecipe(next.recipe)]) {
      assert.equal(candidate.spec.confirmedOverallDepth, depth);
      assert.equal(candidate.spec.confirmedBodyDepth, depthToBody ? 440 : undefined);
      assert.equal(candidate.spec.confirmedFrontDepth, depthToBody ? undefined : 440);
      assert.equal(candidate.scene.dimensionSources.depth, depthToBody ? 'confirmed' : 'calculated');
    }
  }
});

test('не засчитывает подмену роли детали и несовместимый подтверждённый замер в сохранённой спецификации', () => {
  const model = importApprovalRecipe({ ...recipe, ...thickness(16) });
  const scene = structuredClone(model.scene);
  scene.parts.find(p => p.id === 'unit.b1.left')!.role = 'handle';
  const disguised = { ...model.spec, parts: scene.parts };
  assert.throws(() => assembleCarcass({ spec: disguised, scene, recipe: model.recipe }), mismatch);
  assert.throws(() => assembleCarcass({ spec: disguised, scene }, 16), mismatch);
  for (const key of ['confirmedOverallDepth', 'confirmedFrontDepth', 'confirmedBodyDepth']) {
    const spec = { ...model.spec, [key]: 555 };
    assert.throws(() => assembleCarcass({ spec, scene: model.scene, recipe: model.recipe }),
      { statusCode: 422, message: /глубин|габарит/iu });
    assert.throws(() => resizeApprovalRecipe(spec, model.recipe, thickness(18)), { statusCode: 422 });
  }
});

test('повтор габаритов не меняет точку замера глубины, новый снимок не разрешает смену толщины', async () => {
  const base = importApprovalRecipe({ ...recipe, ...thickness(16) });
  const values = { ...actualMeasurements(base.scene), ...thickness(18) };
  const next = resizeApprovalRecipe(base.spec, base.recipe, values);
  assert.equal(next.spec.confirmedFrontDepth, 440);
  assert.deepEqual(next.scene.size, base.scene.size);
  assert.equal(assembleCarcass(next)?.thicknessMm, 18);
  await assert.rejects(generateApproval({ ...offline, previous: base.spec, recipe: base.recipe,
    images: [image], requirements: thickness(18), changedRequirements: thickness(18) }), mismatch);
  const colored = await generateApproval({ ...offline, previous: base.spec, recipe: base.recipe,
    instruction: 'Перекрась фасад верхнего ящика в #abcdef' });
  assert.equal(assembleCarcass(colored)?.thicknessMm, 16);
  assert.equal(JSON.stringify(colored).includes('carcassThicknessMm'), false);
});

test('принимает только числовой замер и сохраняет его отдельно от габаритов', () => {
  for (const mm of [16, 18, 19.375, 1_000_000]) {
    const values = parseRequirements(thickness(mm));
    assert.deepEqual(values, thickness(mm));
    assert.deepEqual(mergeRequirements(values, { width: 900 }), { width: 900, ...thickness(mm) });
  }
  for (const value of ['16', '', null, false, 0, -1, NaN, Infinity, 1_000_001])
    assert.throws(() => parseRequirements({ carcassThicknessMm: value }), { statusCode: 400, message: /толщин/iu });
  assert.equal('carcassThicknessMm' in actualMeasurements(checkApproval(spec).scene), false);
});

test('выявляет противоречие и неоднозначность замера до вызова модели', async () => {
  for (const instruction of ['Толщина корпуса 18 мм', 'Корпус из ЛДСП 18 мм', 'Корпус толщиной 16 или 18 мм',
    'Толщина плит корпуса 16,5 мм', 'Задай толщину корпуса 0 мм']) {
    assert.throws(() => checkRequirementText(instruction, thickness(16)), mismatch);
    await assert.rejects(generateApproval({ ...offline, instruction, requirements: thickness(16) }), mismatch);
  }
  checkRequirementText('Корпус толщиной 16 мм, фасады 19 мм, столешница толщиной 32 мм, кромка 2 мм', thickness(16));
  checkRequirementText('Ширина корпуса 600 мм, толщина фасада 18 мм', thickness(16));
  assert.equal(carcassInstruction('Корпус 600 × 720 × 440 мм').thicknessMm, undefined);
  assert.equal(carcassInstruction('Корпус 600 мм шириной').thicknessMm, undefined);
  assert.equal(carcassInstruction('Толщина корпуса 16 мм и 2 ящика').thicknessMm, 16);
  assert.throws(() => carcassInstruction('Не меняй толщину корпуса на 16 мм'), mismatch);
  assert.throws(() => carcassInstruction('Толщина корпуса 16,0000000000000001 мм'), mismatch);
});

test('сверяет замер в файле без исправления загруженного изделия', () => {
  assert.throws(() => importApprovalRecipe(recipe, '', thickness(16)), mismatch);
  assert.throws(() => checkImportedRevision(undefined, checkApproval(spec), '', thickness(16)), mismatch);
  assert.throws(() => checkImportedRevision(undefined, checkApproval(spec), 'Толщина корпуса 16 мм'), mismatch);
  const model = importApprovalRecipe({ ...recipe, ...thickness(16) }, '', thickness(16));
  assert.equal(model.scene.parts.find(p => p.id === 'unit.b1.left')?.size[0], 16);
});

test('локально меняет только плиты корпуса и пересчитывает зависимые детали без потери отделки', async () => {
  const base = importApprovalRecipe(recipe);
  const paint = await generateApproval({ ...offline, previous: base.spec, recipe: base.recipe,
    instruction: 'Перекрась фасад верхнего ящика в #abcdef' });
  const result = await generateApproval({ ...offline, previous: paint.spec, recipe: paint.recipe,
    requirements: thickness(16), changedRequirements: thickness(16) });
  assert.equal(result.scene.parts.find(p => p.id === 'unit.b1.s1.r1.bottom')?.size[0], 542);
  assert.equal(result.spec.confirmedFrontDepth, 440);
  assert.deepEqual(result.scene.size, paint.scene.size);
  assert.deepEqual(result.scene.view, paint.scene.view);
  assert.deepEqual(result.spec.overrides, paint.spec.overrides);
  assert.deepEqual(result.scene.motions, paint.scene.motions);
  assert.equal(JSON.stringify(result).includes('carcassThicknessMm'), false);
  const back = resizeApprovalRecipe(result.spec, result.recipe, thickness(18));
  assert.deepEqual(back.scene.parts, paint.scene.parts);
  const combined = resizeApprovalRecipe(back.spec, back.recipe, { ...thickness(16.125), width: 800 });
  assert.equal(combined.scene.parts.find(p => p.id === 'unit.b1.base')?.size[0], 767.75);
  assert.equal(combined.spec.confirmedFrontDepth, 440);
});

test('для полной схемы пересчитывает простые корпуса и отклоняет неоднозначный цоколь', async () => {
  const request = { ...offline, previous: spec, requirements: thickness(16), changedRequirements: thickness(16) };
  const result = await generateApproval(request);
  assert.deepEqual(result.scene.parts.find(p => p.id.endsWith('shelf1'))?.size.slice(0, 2), [568, 16]);
  await assert.rejects(generateApproval({ ...request, instruction: 'Измени только ширину до 820 мм' }), mismatch);
  await assert.rejects(generateApproval({ ...request, previous: { ...spec, cabinets: [{ ...cabinet, plinth: 80 }] } }), mismatch);
  const text = await generateApproval({ ...offline, previous: spec, instruction: 'Измени толщину корпуса на 16,5 мм' });
  assert.equal(text.scene.parts.find(p => p.id === 'cab.left.left')?.size[0], 16.5);
});

test('в обоих режимах применяет замер до сборки, предположение модели не становится подтверждением', async () => {
  const request = { ...offline, images: [image], requirements: thickness(16.25) };
  const guess = { ...recipe, ...thickness(25) };
  const fast = await generateApproval({ ...request, compact: true, invoke: reply(guess) });
  assert.equal(fast.scene.parts.find(p => p.id === 'unit.b1.left')?.size[0], 16.25);
  assert.equal((fast.recipe as typeof guess).carcassThicknessMm, 16.25);
  const draft = await generateApproval({ ...request, requirements: undefined, compact: true, invoke: reply(guess) });
  assert.equal(Object.hasOwn(draft.recipe as object, 'carcassThicknessMm'), false);
  assert.equal(draft.scene.parts.find(p => p.id === 'unit.b1.left')?.size[0], 18);
  const full = await generateApproval({ ...request, compact: false,
    invoke: reply({ spec: { ...spec, cabinets: [{ ...cabinet, thickness: 25 }] } }) });
  assert.equal(full.scene.parts.find(p => p.id === 'cab.left.left')?.size[0], 16.25);
  await assert.rejects(generateApproval({ ...request, compact: false, invoke: reply({ spec: fast.spec }) }), mismatch);
  await assert.rejects(generateApproval({ ...request, compact: true, invoke: reply({
    name: 'Стол', kind: 'desk', size: [1400, 740, 600], desk: { pedestal: 'none', support: 'panel' }, bands: [],
  }) }), mismatch);
});
