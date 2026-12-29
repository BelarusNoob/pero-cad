import assert from 'node:assert/strict';
import { test } from 'vitest';
import { generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import { editTransaction } from '../../apps/api/src/web/approval3d-ai-transaction.js';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs';

const recipe = {
  kind: 'round', size: [446, 710, 446], drawerCount: 2, name: 'Комод', handle: 'knob',
  pullProjection: 27, base: 'legs', baseHeight: 95, dimensionSources: { height: 'confirmed' },
};
const paint = { op: 'finish', groups: ['front'], set: { texture: 'wood' } };
const edit = (...operations: object[]) => ({ kind: 'edit', operations });
const review = (data: object = {}) => ({ kind: 'intent', ...data });
const moved = { op: 'recipe', patch: { drawerCount: 1, drawerOrder: ['drawer.1'] } };

function run(instruction: string, proposal: object, check: object) {
  const calls: { stage?: string; text: string; operation?: string }[] = [];
  const task = generateApproval({
    previous: recipeSpec(recipe), recipe, instruction, images: [], signal: new AbortController().signal,
    requirements: { height: 710, drawers: 2 }, explicitProfile: true,
    invoke: async call => {
      calls.push({ text: JSON.stringify(call.messages), stage: call.stage, operation: call.outputValidator?.operation });
      if (calls.length > 1 && check instanceof Error) throw check;
      const response = { role: 'assistant' as const, content: JSON.stringify(calls.length === 1 ? proposal : check) };
      call.outputValidator?.validate(response);
      return response;
    },
  });
  return { calls, task };
}

test('Цитата о фактуре не разрешает менять габарит. Вторая проверка не видит предложенный размер', { timeout: 15_000 }, async () => {
  const instruction = 'Добавь на фасады фактуру шпона';
  const proposal = edit(paint, { op: 'recipe', patch: { height: 864 }, evidence: { height: 'шпона' } });
  const { calls, task } = run(instruction, proposal, review());
  await assert.rejects(task, { statusCode: 422, message: /864/u });
  assert.deepEqual(calls.map(c => c.stage), ['reference', 'planning']);
  assert.equal(calls[1].operation, 'approval3d_edit_intent');
  assert.ok(calls[1].text.includes(instruction));
  assert.doesNotMatch(calls[1].text, /864|evidence|operations|outline/u);
});

test('Сверяет выбор удаляемого ящика и отклоняет удаление при смене фактуры', { timeout: 20_000 }, async () => {
  for (const [instruction, intent] of [
    ['Пусть будут видны древесные волокна', review()],
    ['Удали верхний ящик', review({ drawerOrder: ['drawer.2'] })],
  ] as const) {
    const { task, calls } = run(instruction, edit(moved, paint), intent);
    await assert.rejects(task, { statusCode: 422, message: /ящик/iu });
    assert.equal(calls.length, 2);
  }
  const { task, calls } = run('Удали нижний ящик', edit(moved), review({ drawerOrder: ['drawer.1'] }));
  assert.equal((await task).scene.motions.length, 1);
  assert.equal(calls.length, 2);
});

test('Согласованное относительное изменение сохраняется как расчёт, при сбое транспорта нет повторной отправки', { timeout: 20_000 }, async () => {
  const instruction = 'Сделай выше на десять процентов';
  const proposal = edit({ op: 'recipe', patch: { height: 781 }, evidence: { height: 'выше на десять процентов' } });
  const { task, calls } = run(instruction, proposal, review({ height: 781 }));
  const next = await task;
  assert.equal(next.scene.size[1], 781);
  assert.equal(next.scene.dimensionSources.height, 'calculated');
  assert.equal(calls.length, 2);
  const failed = run(instruction, proposal, new Error('Сбой'));
  await assert.rejects(failed.task, { statusCode: 503 });
  assert.equal(failed.calls.length, 2);
});

test('Сверяет отдельные части задания, альтернативные замеры не считаются подтверждёнными', () => {
  const spec = recipeSpec(recipe);
  const input = { spec, scene: compile(spec) };
  const propose = (instruction: string, ...ops: object[]) => editTransaction(input, recipe, edit(...ops), { instruction });
  const text = 'Покрой шпоном фасад и увеличь высоту тумбы до 793 мм';
  const height = { op: 'recipe', patch: { height: 793 }, evidence: { height: 'высоту тумбы до 793 мм' } };
  assert.throws(() => propose(text, paint), { statusCode: 422 });
  const next = propose(text, paint, height);
  assert.equal(next.kind, 'edit');
  assert.equal(next.requirements?.height, 793);
  assert.equal(compile(next.spec).dimensionSources.height, 'confirmed');
  assert.throws(() => propose('Высота тумбы до 793 мм или 818 мм, добавь шпон', paint, height), { statusCode: 422 });
});

test('Новая полная глубина формы имеет приоритет над сохранённым замером', () => {
  const previous = { ...recipe, confirmedOverallDepth: 473 };
  const spec = recipeSpec(previous);
  const next = editTransaction({ spec, scene: compile(spec) }, previous,
    edit(paint, { op: 'recipe', patch: { pullProjection: 32 } }),
    { instruction: 'Покажи рисунок дерева', requirements: { depth: 478 }, changedRequirements: { depth: 478 } });
  assert.equal(next.kind, 'edit');
  assert.equal(next.spec.confirmedOverallDepth, 478);
});

test('Не путает высоту ножек с общим габаритом. Противоречивый точный замер отклоняется', { timeout: 15_000 }, async () => {
  const { task, calls } = run('Увеличь высоту ножек до 117 мм, сохрани высоту', edit({ op: 'recipe', patch: { baseHeight: 117 } }), review());
  const next = await task;
  assert.equal(next.scene.size[1], 710);
  assert.equal(calls.length, 1);
  const bad = run('Увеличь высоту до 770 мм, сохрани высоту', edit(paint), review());
  await assert.rejects(bad.task, { statusCode: 422 });
  assert.equal(bad.calls.length, 0);
});
