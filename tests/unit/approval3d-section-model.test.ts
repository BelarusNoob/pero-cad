import { test } from 'vitest';
import assert from 'node:assert/strict';
import { checkFileRequirements, generateApproval, importApprovalRecipe, resizeApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { checkRevision } from '../../apps/api/src/web/approval3d-ai-preserve.js';
import type { ApprovalScene } from '../../scripts/approval3d/geometry.mjs';

const chest = {
  kind: 'case' as const, name: 'Комод', size: [1500, 900, 520], handle: 'knob', frame: true, wood: ['front'],
  view: { azimuth: 0.6, elevation: 0.3 },
  bands: [
    { weight: 2, columns: [{ type: 'drawers', across: 3 }] },
    { weight: 3, columns: [{ type: 'drawers', weight: 2 }, { type: 'drawers', weight: 3 }] },
  ],
};
const axes = (row: number, ...xMm: number[]) => ({ kind: 'drawers' as const, row, xMm });
const fields = { width: 1500, sectionAxes: [axes(1, 415.123456, 974.875)] };
const image = { name: 'Комод', data: 'AA==', mime: 'image/png' };
const offline = { signal: new AbortController().signal, images: [], instruction: '',
  invoke: async () => { throw new Error('Внешняя модель не нужна'); } };
const reply = (value: unknown) => ({ role: 'assistant' as const, content: JSON.stringify(value) });
const mismatch = { statusCode: 422 };
const face = (scene: ApprovalScene, band: number, column: number) =>
  scene.parts.find(p => p.id === 'unit.b' + band + '.s' + column + '.r1.face')!;

test('пересчёт сохраняет другие ярусы, повтор секций, ракурс и перекраску при повторе формы', async () => {
  const base = importApprovalRecipe(chest);
  const local = await generateApproval({ ...offline, previous: base.spec, recipe: base.recipe,
    requirements: fields, changedRequirements: fields });
  assert.equal(face(local.scene, 1, 1).size[0], 412.123456);
  assert.deepEqual(face(local.scene, 2, 1), face(base.scene, 2, 1));
  assert.deepEqual(local.scene.view, base.scene.view);
  assert.deepEqual((local.recipe as typeof chest).bands, chest.bands);
  assert.equal(JSON.stringify(local.scene).includes('sectionAxes'), false);
  assert.equal(face(base.scene, 1, 1).size[0], 497);
  const painted = await generateApproval({ ...offline, previous: local.spec, recipe: local.recipe,
    requirements: fields, changedRequirements: fields, instruction: 'Перекрась фасад правого верхнего ящика вместе с рамкой в #abcdef' });
  assert.equal(painted.scene.parts.filter(p => painted.scene.materials[p.material].color === '#abcdef').length, 5);
  const wider = resizeApprovalRecipe(painted.spec, painted.recipe, {
    width: 1640, carcassThicknessMm: 16.25, sectionAxes: [axes(2, 675.16)],
  });
  assert.equal(face(wider.scene, 1, 1).size[0], 412.123456);
  assert.equal(face(wider.scene, 1, 3).size[0], 662.125);
  assert.equal(face(wider.scene, 2, 1).size[0], 672.16);
  assert.deepEqual(wider.spec.overrides, painted.spec.overrides);
  assert.deepEqual(wider.spec.materials, painted.spec.materials);
  assert.deepEqual(wider.scene.dimensionSources, local.scene.dimensionSources);
  assert.throws(() => resizeApprovalRecipe(wider.spec, wider.recipe, { width: 970 }), mismatch);
});

test('при первом фото сервер задаёт оси до построения независимо от режима и от значений ответа', async () => {
  const observation = { ...chest, size: [900, 900, 520], sectionAxes: [axes(1, 350, 710), axes(2, 950)] };
  for (const compact of [false, true]) {
    const next = await generateApproval({ ...offline, compact, instruction: 'Построй комод',
      images: [image], requirements: fields, invoke: async () => reply(observation) });
    assert.equal(face(next.scene, 1, 1).size[0], 412.123456);
    assert.equal(face(next.scene, 2, 1).size[0], 597);
    assert.deepEqual((next.recipe as typeof fields).sectionAxes, fields.sectionAxes);
  }
  const draft = await generateApproval({ ...offline, compact: true, images: [image],
    invoke: async () => reply({ ...chest, sectionAxes: fields.sectionAxes }) });
  assert.equal(face(draft.scene, 1, 1).size[0], 497);
  assert.ok(draft.recipe && !Object.hasOwn(draft.recipe, 'sectionAxes'));
});

test('сначала восстанавливает пропущенные ящики черновика и затем применяет замеры', async () => {
  const observation = { ...chest, bands: [{ columns: [{ type: 'drawers' }] }, chest.bands[1]] };
  const draft = await generateApproval({ ...offline, images: [image], compact: true,
    requirements: { ...fields, drawerRows: [3, 2] }, invoke: async () => reply(observation) });
  assert.equal(face(draft.scene, 1, 1).size[0], 412.123456);
  assert.equal(draft.scene.motions.length, 5);
});

test('не приписывает файлу оси, отсутствующие в рецепте, и требует измеренную ширину', async () => {
  const base = importApprovalRecipe(chest);
  assert.throws(() => checkFileRequirements(base, fields, undefined, base.recipe), mismatch);
  assert.throws(() => importApprovalRecipe(chest, '', fields), mismatch);
  assert.throws(() => resizeApprovalRecipe(base.spec, base.recipe, { sectionAxes: fields.sectionAxes }), /ширин/iu);
  const confirmed = importApprovalRecipe(chest, '', { width: fields.width });
  const next = resizeApprovalRecipe(confirmed.spec, confirmed.recipe, { sectionAxes: fields.sectionAxes }, { width: fields.width });
  assert.equal(face(next.scene, 1, 1).size[0], 412.123456);
  await assert.rejects(generateApproval({ ...offline, previous: base.spec, requirements: fields }), mismatch);
  await assert.rejects(generateApproval({ ...offline, previous: base.spec, recipe: { ...chest, frame: false }, requirements: fields }), mismatch);
});

test('контрольный размер фасада и зазор соседних створок исключают скрытые подгонки', () => {
  const part = 'unit.b1.s1.r1.face';
  const base = importApprovalRecipe({ ...chest, controlDimensions: [{
    id: 'width', label: 'Ширина полотна', axis: 'x', source: 'drawing', mm: 497,
    from: { part, edge: 'min' }, to: { part, edge: 'max' },
  }] });
  assert.throws(() => resizeApprovalRecipe(base.spec, base.recipe, fields), /Ширина полотна/iu);
  const cabinet = importApprovalRecipe({ ...chest, handle: 'none', frame: false,
    bands: [{ columns: [{ type: 'left' }, { type: 'right' }] }] });
  assert.throws(() => resizeApprovalRecipe(cabinet.spec, cabinet.recipe,
    { width: 1500, sectionAxes: [{ kind: 'doors', row: 1, xMm: [110] }] }), /зазор/iu);
});

test('доказательство локальной правки не принимает эталон из изменённой модели', () => {
  const base = importApprovalRecipe(chest);
  const moved = resizeApprovalRecipe(base.spec, base.recipe, fields);
  const verify = (scene: ApprovalScene) => checkRevision(base, scene, '', { sizes: { width: 1500 }, hasMeasurement: false },
    undefined, moved.spec, { fields, recipe: chest });
  verify(moved.scene);
  assert.throws(() => verify(base.scene), mismatch);
  const tampered = structuredClone(moved.scene);
  face(tampered, 2, 2).center[0] += 0.001;
  assert.throws(() => verify(tampered), mismatch);
  const view = structuredClone(moved.scene);
  view.view!.azimuth += 0.01;
  assert.throws(() => verify(view), mismatch);
});

test('новая ширина смещает середину крайней пары только по явно заданной оси', () => {
  const base = importApprovalRecipe({ ...chest, size: [2550, 900, 520], handle: 'none',
    bands: [{ columns: [{ type: 'pair', across: 3 }] }] });
  const doors = (end: number) => [{ kind: 'doors' as const, row: 1, xMm: [440, 880, 1280, 1680, end] }];
  const moved = resizeApprovalRecipe(base.spec, base.recipe, { width: 2550, sectionAxes: doors(2115) });
  assert.throws(() => resizeApprovalRecipe(moved.spec, moved.recipe, { width: 2610 }), /пар|середин/iu);
  const larger = resizeApprovalRecipe(moved.spec, moved.recipe, { width: 2610, sectionAxes: doors(2145) });
  assert.deepEqual(larger.scene.motions.map(m => m.id), moved.scene.motions.map(m => m.id));
  assert.deepEqual((larger.recipe as typeof fields).sectionAxes, doors(2145));
});

test('новая фотография не стирает исходный рецепт и не переносит оси на другой ярус', async () => {
  const base = importApprovalRecipe(chest);
  const edited = { ...offline, images: [image], previous: base.spec, recipe: base.recipe, instruction: 'Сверь по фото' };
  const draft = await generateApproval({ ...edited, invoke: async () => reply({ spec: base.spec }) });
  assert.deepEqual(draft.recipe, base.recipe);
  const next = resizeApprovalRecipe(base.spec, base.recipe, fields);
  await assert.rejects(generateApproval({ ...edited, requirements: fields, changedRequirements: fields }), mismatch);
  const measured = { ...edited, previous: next.spec, recipe: next.recipe, requirements: fields, previousRequirements: fields };
  const restored = await generateApproval({ ...measured, invoke: async () => reply({ spec: next.spec }) });
  assert.deepEqual(restored.recipe, next.recipe);
  await assert.rejects(generateApproval({ ...measured, invoke: async () => reply({ spec: base.spec }) }), mismatch);
});

test('обычный режим принимает рецепт прямого комода по фото и сохраняет прежнюю полную схему', async () => {
  const request = { ...offline, images: [image], compact: false, instruction: 'Построй комод' };
  const draft = await generateApproval({ ...request, invoke: async () => reply({ ...chest, sectionAxes: fields.sectionAxes }) });
  assert.equal(face(draft.scene, 1, 1).size[0], 497);
  assert.ok(draft.recipe && !Object.hasOwn(draft.recipe, 'sectionAxes'));
  const spec = { name: 'Комод', size: chest.size, cabinets: [{ id: 'plain', sections: [{ rows: [{ kind: 'drawer' }] }] }] };
  const full = await generateApproval({ ...request, invoke: async () => reply({ spec }) });
  assert.equal(full.recipe, undefined);
  assert.equal(full.scene.motions.length, 1);
});

test('использует прежний профиль при замерах и запрашивает у модели только структуру рядов', async () => {
  const messages: string[] = [];
  const draft = await generateApproval({ ...offline, images: [image], compact: false, requirements: fields,
    invoke: async call => {
      assert.equal(call.goProfile?.effort, 'max');
      messages.push(JSON.stringify(call.messages));
      return reply(chest);
    } });
  assert.equal(messages.length, 1);
  assert.match(messages[0], /ряд ящиков 1.+3 фасад/iu);
  assert.match(messages[0], /повторяющ.+групп/iu);
  assert.match(messages[0], /верхн.+ниш.+ящик/iu);
  assert.equal(face(draft.scene, 1, 2).size[0], 974.875 - 415.123456 - 3);
});

test('ошибка отсчёта пары и общий каркас требуют уточнения до смены конструкции', async () => {
  const joined = { ...chest, bands: [{ columns: [{ type: 'drawers', count: 2, across: 3 }] }] };
  const base = importApprovalRecipe(joined);
  assert.throws(() => resizeApprovalRecipe(base.spec, base.recipe, fields), /общие перегородки/iu);
  const same = { width: fields.width, sectionAxes: [...fields.sectionAxes, axes(2, ...fields.sectionAxes[0].xMm)] };
  const linked = resizeApprovalRecipe(base.spec, base.recipe, same);
  assert.equal(face(linked.scene, 1, 1).size[0], 412.123456);
  const invalid = { ...fields, sectionAxes: [axes(1, 388, 901), same.sectionAxes[1]] };
  assert.throws(() => resizeApprovalRecipe(linked.spec, linked.recipe, invalid), /общие перегородки/iu);
  const table = { ...offline, images: [image], instruction: 'Построй стол', requirements: fields };
  await assert.rejects(generateApproval(table), mismatch);
  await assert.rejects(generateApproval({ ...table, instruction: '', invoke: async () => reply(joined) }), /общие перегородки/iu);
});

test('отметка ширины внутри импортированного файла не заменяет задание сотрудника', async () => {
  const base = importApprovalRecipe({ ...chest, dimensionSources: { width: 'confirmed' } });
  const requirements = { sectionAxes: fields.sectionAxes };
  assert.throws(() => resizeApprovalRecipe(base.spec, base.recipe, requirements), /ширин/iu);
  const request = { ...offline, previous: base.spec, recipe: base.recipe, requirements };
  await assert.rejects(generateApproval(request), /ширин/iu);
  const edited = await generateApproval({ ...request, previousRequirements: { width: fields.width } });
  assert.equal(face(edited.scene, 1, 1).size[0], 412.123456);
  for (const instruction of ['Ширина 1500 мм', 'Ширина изделия 1500 мм', 'Ширина шкафа 1500 мм']) {
    const fromText = await generateApproval({ ...request, instruction });
    assert.equal(face(fromText.scene, 1, 1).size[0], 412.123456);
  }
});

test('проверка без смены конструкции сохраняет возможность уточнить предложенную разбивку', async () => {
  const base = importApprovalRecipe(chest);
  for (const compact of [false, true]) {
    const next = await generateApproval({ ...offline, compact, previous: base.spec, recipe: base.recipe,
      instruction: 'Проверь конструкцию', invoke: async () => reply({ spec: base.spec }) });
    assert.deepEqual(next.recipe, base.recipe);
    assert.equal(face(resizeApprovalRecipe(next.spec, next.recipe, fields).scene, 1, 1).size[0], 412.123456);
  }
});

test('новое фото может уточнить допущение о наполнении, ракурс и оси остаются прежними', async () => {
  const base = importApprovalRecipe(chest);
  const source = resizeApprovalRecipe(base.spec, base.recipe, fields);
  const assumptions = ['За фасадами предполагаются полки.'];
  const spec = { ...source.spec, assumptions, view: { azimuth: 0.1, elevation: 0.7 } };
  for (const compact of [false, true]) {
    const request = { ...offline, compact, images: [image], previous: source.spec, recipe: source.recipe,
      requirements: fields, previousRequirements: fields, invoke: async () => reply({ spec }) };
    const next = await generateApproval({ ...request, instruction: 'Сверь по фото' });
    assert.deepEqual(next.scene.view, source.scene.view);
    assert.deepEqual(next.scene.assumptions, assumptions);
    assert.deepEqual(next.scene.dimensionSources, source.scene.dimensionSources);
    assert.deepEqual((next.recipe as typeof fields).sectionAxes, fields.sectionAxes);
    const changed = await generateApproval({ ...request, instruction: 'Измени ракурс' });
    assert.deepEqual(changed.scene.view, spec.view);
  }
});

test('при подтверждении осей остаются автоматические вопросы о неизвестных размерах и наполнении', async () => {
  const base = await generateApproval({ ...offline, images: [image], compact: true, invoke: async () => reply(chest) });
  for (const width of [1500, 1570]) {
    const next = resizeApprovalRecipe(base.spec, base.recipe, { ...fields, width });
    assert.match(next.scene.assumptions.join(' '), /наполнен/iu);
    assert.match(next.scene.questions.join(' '), /наполнен/iu);
    assert.match(next.scene.questions.join(' '), /высота/iu);
    assert.match(next.scene.questions.join(' '), /глубина/iu);
    assert.doesNotMatch(next.scene.questions.join(' '), /ширин/iu);
  }
});

test('новая ширина уточняет только связанные с ней числовые допущения', () => {
  const note = 'Размеры внутренних деталей требуют проверки.';
  const question = 'Уточнить ширину рамок?';
  const base = importApprovalRecipe({ ...chest, assumptions: [note, 'Ширина изделия 1500 мм.', 'Габарит изделия 1500 мм.'],
    questions: [question, 'Подходит ли ширина изделия 1500 мм?'] });
  const next = resizeApprovalRecipe(base.spec, base.recipe, { ...fields, width: 1670 });
  assert.deepEqual(next.scene.assumptions, [note]);
  assert.deepEqual(next.scene.questions, [question]);
});
