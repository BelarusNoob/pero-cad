import assert from 'node:assert/strict';
import { test } from 'vitest';
import { generateApproval, importApprovalRecipe, resizeApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { checkRecipe } from '../../apps/api/src/web/approval3d-ai-preserve.js';
import { roundDrawerCommand } from '../../apps/api/src/web/approval3d-ai-round.js';
import { editTransaction } from '../../apps/api/src/web/approval3d-ai-transaction.js';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs';
import { revisionChanges } from '../../apps/api/src/web/approval3d-requirements.js';

const recipe = {
  kind: 'round', size: [484, 735, 484], drawerCount: 3, name: 'Комод', handle: 'knob',
  rim: true, base: 'legs', baseHeight: 105, tips: true, wood: false,
};
type Model = ReturnType<typeof importApprovalRecipe>;
const answer = (...operations: object[]) => ({ role: 'assistant' as const, content: JSON.stringify({ kind: 'edit', operations }) });
const edit = (model: Model, instruction: string, compact = false) => ({
  previous: model.spec, recipe: model.recipe, instruction, compact, signal: new AbortController().signal, images: [],
});

function verify(before: Model, after: Model, ids: string[], texture = 'wood') {
  assert.deepEqual(revisionChanges(before.scene, after.scene), {
    added: 0, removed: 0, geometry: 0, motions: 0, finish: ids.length,
  });
  assert.deepEqual(after.scene.motions, before.scene.motions);
  assert.deepEqual(after.scene.dimensionSources, before.scene.dimensionSources);
  assert.deepEqual(after.scene.size, before.scene.size);
  for (const [index, part] of before.scene.parts.entries()) {
    const next = after.scene.parts[index];
    const old = before.scene.materials[part.material];
    const changed = ids.includes(part.id);
    assert.deepEqual(next, changed ? { ...part, material: next.material } : part);
    assert.deepEqual(after.scene.materials[next.material], changed ? { ...old, texture } : old, part.id);
  }
  checkRecipe(after, after.recipe);
}

const body = ['deck', 'back.0', 'back.1', 'back.2', 'back.3', 'support.-1', 'support.1'];
const faces = ['drawer.1.face', 'drawer.2.face', 'drawer.3.face'];
const boxes = [1, 2, 3].flatMap(n => ['bottom', 'side.-1', 'side.1', 'rear'].map(id => 'drawer.' + n + '.' + id));
const wood = { op: 'finish', set: { texture: 'wood' } };

test('Передаёт ИИ состав текущей редакции и сохраняет отдельный оттенок фасада при смене фактуры', { timeout: 30_000 }, async () => {
  const first = importApprovalRecipe(recipe);
  first.spec.materials!.front.roughness = 0.63;
  const painted = await generateApproval({
    ...edit(first, 'Перекрась верхний фасад в #863A67'), invoke: async () => assert.fail('Точный цвет задан'),
  });
  const resized = resizeApprovalRecipe(painted.spec, painted.recipe, { height: 782 });
  const saved = structuredClone(resized.spec);
  const instruction = 'Пусть читаются волокна, как на шпонированной мебели. Верх и ножки оставь как были.';
  const requests: string[] = [];
  const next = await generateApproval({
    ...edit(resized, instruction, true), requirements: { height: 782, drawers: 3 },
    hasNewImages: false, images: [{ name: 'old.png', mime: 'image/png', data: 'YQ==' }],
    invoke: async call => {
      requests.push(JSON.stringify(call.messages));
      return answer({ ...wood, groups: ['body', 'front', 'inside'] });
    },
  });
  assert.equal(requests.length, 1);
  assert.ok(requests[0].includes(instruction));
  assert.doesNotMatch(requests[0], /outline|image_url/u);
  for (const part of resized.scene.parts) assert.ok(requests[0].includes(part.id), part.id);
  assert.match(requests[0], /#863A67/u);
  verify(resized, next, [...body, ...faces, ...boxes]);
  assert.deepEqual(resized.spec, saved);
  const taller = resizeApprovalRecipe(next.spec, next.recipe, { height: 825 });
  assert.equal(taller.scene.size[1], 825);
  checkRecipe(taller, taller.recipe);
  for (const part of taller.scene.parts) {
    const old = next.scene.parts.find(p => p.id === part.id)!;
    assert.deepEqual(taller.scene.materials[part.material], next.scene.materials[old.material], part.id);
  }
  const front = taller.scene.parts.find(p => p.id === faces[0])!;
  assert.deepEqual(taller.scene.materials[front.material], { color: '#863A67', roughness: 0.63, texture: 'wood' });
});

test('Исправляет неверный ID при повторной попытке и разделяет общий материал с учётом исключения', { timeout: 20_000 }, async () => {
  const first = importApprovalRecipe(recipe);
  const requests: string[] = [];
  const next = await generateApproval({
    ...edit(first, 'Нанеси фактуру дерева на корпус и фасады, за исключением верхнего фасада'),
    invoke: async call => {
      requests.push(JSON.stringify(call.messages));
      return answer({ ...wood, materials: ['body', 'front'], except: [requests.length === 1 ? 'missing.part' : faces[0]] });
    },
  });
  assert.equal(requests.length, 2);
  assert.match(requests[1], /missing\.part/u);
  verify(first, next, [...body, ...faces.slice(1)]);
  const plain = await generateApproval({
    ...edit(next, 'Там, где виден рисунок на фасадах, хочу гладкое покрытие'),
    invoke: async () => answer({ op: 'finish', ids: faces.slice(1), set: { texture: 'plain' } }),
  });
  verify(next, plain, faces.slice(1), 'plain');
});

test('Одна транзакция меняет профиль верха и вид тех же деталей', { timeout: 20_000 }, async () => {
  const first = importApprovalRecipe({ ...recipe, rim: false });
  const next = await generateApproval({
    ...edit(first, 'Добавь на столешницу бортик в тон бургунди, а кнопки сделай более матовыми'),
    invoke: async () => answer(
      { op: 'recipe', patch: { rim: true } },
      { op: 'finish', groups: ['top'], set: { color: '#781239' } },
      { op: 'finish', ids: ['drawer.1.handle', 'drawer.2.handle', 'drawer.3.handle'], set: { roughness: 0.81 } },
    ),
  });
  const rim = next.scene.parts.find(p => p.id === 'upper.rim.0')!;
  assert.equal(next.scene.materials[rim.material].color, '#781239');
  const handle = next.scene.parts.find(p => p.id === 'drawer.3.handle')!;
  const tip = next.scene.parts.find(p => p.id === 'base.leg1.toe')!;
  assert.equal(next.scene.materials[handle.material].roughness, 0.81);
  assert.deepEqual(next.scene.materials[tip.material], first.scene.materials.handle);
  checkRecipe(next, next.recipe);
});

test('Уточнение от ИИ не вызывает повторную попытку', { timeout: 10_000 }, async () => {
  const first = importApprovalRecipe({ ...recipe, drawerCount: 1, rim: false });
  let calls = 0;
  await assert.rejects(generateApproval({
    ...edit(first, 'Оформи в стиле прошлого проекта'),
    invoke: async () => { calls++; return { role: 'assistant', content: JSON.stringify({ kind: 'clarify', question: 'Какой проект взять за образец?' }) }; },
  }), { statusCode: 422, message: /проект взять/u });
  assert.equal(calls, 1);
});

test('Не применяет локально только последнюю часть составного задания', () => {
  const scene = compile(recipeSpec(recipe));
  assert.equal(roundDrawerCommand('Крышку сделай гладкой. Добавь ящик', scene), undefined);
  assert.equal(roundDrawerCommand('На эти опоры добавь ящик', scene), undefined);
  assert.equal(roundDrawerCommand('Добавь ящик', scene), 4);
});

test('Группы и индивидуальные исключения работают и для прямого корпуса. Правка отделки не разрешает другие поля', () => {
  const spec = recipeSpec({ kind: 'case', name: 'Шкаф', size: [800, 900, 464],
    bands: [{ weight: 1, columns: [{ type: 'pair', handle: 'knob' }] }] });
  const scene = compile(spec);
  const selected = scene.parts.find(p => p.material === 'front')!;
  const patch = { ...wood, all: true, exceptGroups: ['handle'], except: [selected.id] };
  const plan = (...operations: object[]) => editTransaction({ scene, spec }, undefined, { kind: 'edit', operations });
  const next = plan(patch);
  assert.equal(next.kind, 'edit');
  const changed = compile(next.spec);
  for (const [i, part] of scene.parts.entries()) {
    const target = changed.materials[changed.parts[i].material];
    const old = scene.materials[part.material];
    assert.deepEqual(target, part.material === 'handle' || part === selected ? old : { ...old, texture: 'wood' });
  }
  for (const invalid of [{ radius: 1 }, { name: 'A77' }, { texture: 'wood', grain: 'x' }, { roughness: 3 }, {}]) {
    assert.throws(() => plan(patch, { ...patch, set: invalid }), { statusCode: 422 });
  }
  assert.throws(() => plan(patch, { op: 'recipe', patch: { rim: true } }), { statusCode: 422 });
  assert.deepEqual(compile(spec), scene);
});

const small = { ...recipe, drawerCount: 1, dimensionSources: { height: 'confirmed' }, tips: false, base: 'none', baseHeight: 0 };
const input = (instruction: string) => ({
  previous: recipeSpec(small), recipe: small, instruction, images: [], signal: new AbortController().signal,
});

test('Сверяет дополнительный замер после ответа модели и не пропускает часть задания', { timeout: 15_000 }, async () => {
  let calls = 0;
  const updated = await generateApproval({
    ...input('Убери бортик, зазор между фасадами 5 мм'),
    invoke: async () => answer({ op: 'recipe', patch: ++calls === 1 ? { rim: false } : { rim: false, gap: 5 } }),
  });
  assert.equal(calls, 2);
  assert.deepEqual(updated.recipe, { ...updated.recipe as object, rim: false, gap: 5 });
});

test('Не заменяет подтверждённый замер при правке внешнего вида', { timeout: 15_000 }, async () => {
  await assert.rejects(generateApproval({
    ...input('Сделай поверхность более гладкой'),
    invoke: async () => answer({ op: 'recipe', patch: { height: 837 } }, { ...wood, groups: ['body'] }),
  }), { statusCode: 422 });
});

test('Применяет совместно подтверждённую в сообщении высоту и изменение формы', { timeout: 15_000 }, async () => {
  const previousRequirements = { height: small.size[1], drawers: 1 };
  const updated = await generateApproval({
    ...input('Убери бортик и увеличь высоту тумбы до 843 мм'), previousRequirements, requirements: previousRequirements,
    invoke: async () => answer({ op: 'recipe', patch: { height: 843, rim: false } }),
  });
  assert.equal(updated.scene.size[1], 843);
  assert.equal(updated.scene.dimensionSources.height, 'confirmed');
  assert.ok(!updated.scene.parts.some(p => p.id === 'upper.surface'));
  checkRecipe(updated, updated.recipe);
});

test('Ножки тумбы не превращаются в задание на опору письменного стола', { timeout: 15_000 }, async () => {
  const updated = await generateApproval({
    ...input('Добавь четыре ножки'),
    invoke: async () => answer({ op: 'recipe', patch: { base: 'legs', baseHeight: 98 } }),
  });
  assert.equal(updated.scene.parts.filter(p => p.id.startsWith('base.leg')).length, 4);
});

test('Подготовленная подсказка доступной библиотеки передаётся для свободного редактирования', { timeout: 10_000 }, async () => {
  const hint = 'Данные о покрытии из тестовой библиотеки';
  let messages = '';
  await generateApproval({
    ...input('Покажи древесную фактуру на боковинах'),
    knowledge: { prepare: async () => ({ type: 'text', text: hint }), beforeCall() {}, selection: () => undefined },
    invoke: async call => {
      messages = JSON.stringify(call.messages);
      return answer({ ...wood, groups: ['body'] });
    },
  });
  assert.ok(messages.includes(hint));
});

test('Относительный размер требует цитату из задания, новый размер остаётся расчётным', () => {
  const spec = recipeSpec(small);
  const scene = compile(spec);
  const request = { instruction: 'Пусть станет выше на пятую часть, и убери ободок', requirements: { height: small.size[1] } };
  const propose = (height: string) => editTransaction({ scene, spec }, small, {
    kind: 'edit', operations: [{ op: 'recipe', patch: { height: 882, rim: false }, evidence: { height } }],
  }, request);
  assert.throws(() => propose('Добавь 147 мм'), { statusCode: 422 });
  const next = propose('выше на пятую часть');
  assert.equal(next.kind, 'edit');
  assert.equal(next.requirements?.height, undefined);
  assert.equal(compile(next.spec).dimensionSources.height, 'calculated');
});

test('Принимает карту оставшихся ящиков без точной команды количества, сверяет новую форму и глубину', () => {
  const spec = recipeSpec(recipe);
  const scene = compile(spec);
  const propose = (instruction: string, drawers: number) => editTransaction({ scene, spec }, recipe, {
    kind: 'edit', operations: [{ op: 'recipe', patch: { drawerCount: 2, drawerOrder: ['drawer.1', 'drawer.3'] } }],
  }, { instruction, requirements: { drawers }, changedRequirements: { drawers } });
  assert.throws(() => propose('Убери средний ящик', 4), { statusCode: 422 });
  assert.throws(() => propose('Убери средний ящик, полная глубина 529 мм', 3), { statusCode: 422 });
  const next = propose('Убери средний ящик', 3);
  assert.equal(next.kind, 'edit');
  assert.equal(next.requirements?.drawers, 2);
});
