import assert from 'node:assert/strict';
import { it } from 'vitest';
import { generateApproval, importApprovalRecipe, resizeApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { checkRecipe } from '../../apps/api/src/web/approval3d-ai-preserve.js';
import { checkDeskSupport } from '../../apps/api/src/web/approval3d-support-model.js';

// Каждая редакция повторно проверяет весь ход призматических деталей.
// Под нагрузкой на CI несколько таких проверок подряд занимают больше 5 с.
const multipleRevisions = { timeout: 20_000 };

const round = { kind: 'round', size: [460, 580, 460], drawerCount: 2, name: 'Тумба', handle: 'knob', rim: true };
const spec = { name: 'Комод', size: [460, 580, 360], cabinets: [{ id: 'cab', sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }] };
const images = [{ name: 'a.png', mime: 'image/png', data: 'YQ==' }];
const signal = new AbortController().signal;
const answer = (value: object) => ({ role: 'assistant' as const, content: JSON.stringify(value) });

it('Не принимает прямые ящики вместо явно заданного круглого корпуса', async () => {
  let calls = 0;
  await assert.rejects(generateApproval({
    instruction: 'Сделай круглую тумбу', images, signal,
    invoke: async () => { calls++; return answer({ spec }); },
  }));
  assert.ok(calls > 0 && calls <= 2);
});

it('Отличает круг корпуса от закругления углов и круглой крышки', async () => {
  for (const instruction of ['Тумба со скруглёнными углами', 'Комод с прямоугольным корпусом и круглой крышкой', 'Тумба не круглая']) {
    await assert.rejects(generateApproval({ instruction, images, signal, invoke: async () => answer(round) }));
    const model = await generateApproval({ instruction, images, signal, invoke: async () => answer({ spec }) });
    assert.deepEqual(model.scene.size, spec.size);
  }
});

it('Сохраняет подтверждённый диаметр без вылета ручек и проверяет воспроизводимость', multipleRevisions, async () => {
  const first = await generateApproval({
    instruction: 'Тумба цилиндрическая, диаметр 510 мм', images, signal,
    invoke: async () => answer({ ...round, dimensionSources: { height: 'confirmed' } }),
  });
  assert.deepEqual(first.scene.size, [510, 580, 510]);
  assert.equal(first.scene.dimensionSources.width, 'confirmed');
  assert.equal(first.scene.dimensionSources.height, 'assumed');
  assert.equal(first.scene.dimensionSources.depth, 'calculated');
  checkRecipe(first, first.recipe);
  assert.equal(checkDeskSupport(first, undefined, true), undefined);
  const resized = resizeApprovalRecipe(first.spec, first.recipe, { width: 530 });
  assert.deepEqual(resized.scene.size, [530, 580, 530]);
  checkRecipe(resized, resized.recipe);
  assert.equal(checkDeskSupport(resized, undefined, true), undefined);
});

it('Импортирует короткий рецепт и отвергает конфликтующий диаметр до обращения к модели', async () => {
  const first = importApprovalRecipe(round);
  checkRecipe(first, first.recipe);
  let calls = 0;
  await assert.rejects(generateApproval({
    instruction: 'Сделай тумбу круглой, диаметр 500 мм', requirements: { width: 540 }, images, signal,
    invoke: async () => { calls++; return answer(round); },
  }), /диаметр/iu);
  assert.equal(calls, 0);
});

it('Различает диаметр тумбы и отдельно указанные размеры деталей', async () => {
  const { roundDiameter, roundIntent } = await import('../../apps/api/src/web/approval3d-ai-round.js');
  assert.equal(roundDiameter('Тумба Ø480 и кнопки диаметром 18 мм'), 480);
  assert.equal(roundDiameter('Ножки диаметром 28 мм'), undefined);
  assert.equal(roundIntent('Сделай круглые ножки у тумбы'), 'other');
  assert.equal(roundIntent('Сделай тумбу круглой, если смотреть сверху'), 'round');
  assert.equal(roundIntent('У тумбы круглая только крышка'), 'other');
});

it('Редактирует диаметр и количество ящиков круглой тумбы без запроса вершин', multipleRevisions, async () => {
  const first = importApprovalRecipe(round);
  const local = { images: [], signal, invoke: async (): Promise<never> => { throw Error('Не нужен новый запрос модели'); } };
  const resized = await generateApproval({ ...local, previous: first.spec, recipe: first.recipe, instruction: 'Увеличь диаметр корпуса до 545 мм' });
  assert.deepEqual(resized.scene.size, [545, 580, 545]);
  const next = await generateApproval({ ...local, previous: resized.spec, recipe: resized.recipe, instruction: 'Сделай три ящика' });
  assert.equal(next.scene.motions.length, 3);
  assert.deepEqual(next.scene.size, [545, 580, 545]);
  checkRecipe(next, next.recipe);
});

it('Сохраняет требование круга при уточнении вида крышки, запрете менять размеры и вежливой просьбе', async () => {
  for (const instruction of ['Нужна круглая тумба с круглой крышкой', 'Сверху тумба должна быть круглой, не меняй размеры',
    'Можешь сделать тумбу круглой, если смотреть сверху?', 'Тумба круглая, а на черновике получилась прямоугольная']) {
    await assert.rejects(generateApproval({ instruction, images, signal, invoke: async () => answer({ spec }) }), /кругл/iu);
  }
  for (const instruction of ['Сделай круглой только крышку', 'Не меняй форму тумбы, сделай круглой крышку', 'Не делай тумбу круглой']) {
    await assert.rejects(generateApproval({ instruction, images, signal, invoke: async () => answer(round) }));
  }
});

it('Сохраняет явные замеры опор и зазоров при повторном распознавании', multipleRevisions, async () => {
  const invoke = async () => answer({ ...round, base: 'legs', baseHeight: 90, gap: 2 });
  const first = await generateApproval({ instruction: 'Круглая тумба, высота ножек 115 мм, зазор между фасадами 4 мм',
    images, signal, invoke });
  const verify = (model: typeof first) => {
    const legs = model.scene.parts.filter(p => /^base\.leg\d+$/u.test(p.id));
    const fronts = model.scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => b.center[1] - a.center[1]);
    assert.equal(legs.length, 4);
    assert.equal(legs[0].center[1] + legs[0].size[1] / 2, 115);
    assert.equal(fronts[0].center[1] - fronts[1].center[1] - (fronts[0].size[1] + fronts[1].size[1]) / 2, 4);
    checkRecipe(model, model.recipe);
  };
  verify(first);
  const next = await generateApproval({ instruction: 'Круглая тумба, уточни по фото', images, signal, invoke,
    previous: first.spec, recipe: first.recipe, hasNewImages: true });
  verify(next);
});

it('Отклоняет неподдерживаемые замеры до вызова поставщика', async () => {
  for (const instruction of ['Круглая тумба, зазор между фасадами 18 мм', 'Круглая тумба, толщина крышки 35 мм',
    'Круглая тумба, высота ножек 12 см или 15 см']) {
    let calls = 0;
    await assert.rejects(generateApproval({ instruction, images, signal, invoke: async () => { calls++; return answer(round); } }),
      { statusCode: 422 });
    assert.equal(calls, 0);
  }
});
