import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { generateApproval, importApprovalRecipe, resizeApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { checkModelMotions, checkRequirementText } from '../../apps/api/src/web/approval3d-requirements.js';
import { checkFeatures } from '../../apps/api/src/web/approval3d-ai-compact.js';
import type { ProviderMessage } from '../../packages/web-model/src/go.js';
import { measureLayout } from '../../scripts/approval3d/geometry-layout.mjs';
import { overallSize } from '../../scripts/approval3d/geometry.mjs';

beforeEach(() => { vi.stubEnv('PERO_CONSTRUCTION_INDEX', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

const request = {
  instruction: 'Построй комод по фото', compact: true, signal: new AbortController().signal,
  images: [{ name: 'image.jpg', mime: 'image/jpeg', data: '/9j/2Q==' }],
};
const reply = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });
const upper = { weight: 2, colors: { front: '#E2D9CB' }, frontWood: true, columns: [{ type: 'drawers' }] };
const lower = { weight: 3, colors: { front: '#496D72' }, columns: [{ type: 'drawers', count: 1 }] };
const cabinet = {
  kind: 'case', name: 'Комод', size: [1160, 780, 475], top: 'flush', handle: 'knob', handleCount: 2,
  bands: [upper, lower], assumptions: ['Короба предложены по фото.'], questions: ['Подойдёт ли цвет корпуса?'],
};
const repeated = { ...lower, columns: [{ ...lower.columns[0], across: 3 }] };
const requirements = { width: 1230, height: 810, depth: 520, drawerRows: [1, 3], handles: 8 };

test('первый ответ даёт нужные ряды и рецепт для локальной перекраски и пересчёта', async () => {
  const invoke = vi.fn(async () => reply(cabinet));
  const result = await generateApproval({ ...request, requirements, invoke });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(result.recipe).toStrictEqual({
    ...cabinet, bands: [upper, repeated], size: [1230, 810, 520], assumptions: expect.arrayContaining(cabinet.assumptions),
    dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'confirmed' },
  });
  expect(result.answer).toContain(cabinet.assumptions[0]);
  expect(result.answer).toContain(cabinet.questions[0]);
  expect(result.answer).toMatch(/сотрудник.+ряд.+1.+3/iu);
  expect(result.spec.confirmedOverallDepth).toBe(520);
  expect(measureLayout(result.scene)).toMatchObject({ drawerRows: [1, 3], handles: 8 });
  expect(overallSize(result.scene)).toEqual([1230, 810, 520]);
  const top = result.scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => b.center[1] - a.center[1])[0];
  const painted = await generateApproval({
    ...request, images: [], previous: result.spec, recipe: result.recipe, requirements, invoke,
    instruction: 'Перекрась только фасад верхнего ящика в #843c22',
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(painted.recipe).toStrictEqual(result.recipe);
  expect(painted.scene.parts.filter(p => p.id !== top.id)).toEqual(result.scene.parts.filter(p => p.id !== top.id));
  const resized = resizeApprovalRecipe(painted.spec, painted.recipe, { width: 1320 });
  const face = resized.scene.parts.find(p => p.id === top.id)!;
  expect(resized.scene.materials[face.material]).toMatchObject({ color: '#843c22', texture: 'wood' });
  expect(resized.spec.confirmedOverallDepth).toBe(520);
  expect(overallSize(resized.scene)).toEqual([1320, 810, 520]);
  expect(measureLayout(resized.scene)).toEqual(measureLayout(result.scene));
  expect(resized.recipe).toMatchObject({ bands: [upper, repeated], size: [1320, 810, 520] });
});

test('ноль ручек применён вместе с рядами после нормализации цвета и до замера глубины', async () => {
  const inside = '#CAA482';
  const input = { ...cabinet, colors: { inside }, bands: [{ ...upper, colors: { ...upper.colors, inside } }, lower] };
  const invoke = vi.fn(async () => reply(input));
  const result = await generateApproval({ ...request, requirements: { ...requirements, handles: 0 }, invoke });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(result.recipe).toMatchObject({ handle: 'none', colors: { inside }, bands: [upper, repeated] });
  expect(result.recipe).not.toHaveProperty('handleCount');
  expect(result.scene.parts.some(p => p.role === 'handle')).toBe(false);
  expect(result.spec.size).toEqual([1230, 810, 520]);
  expect(result.spec.confirmedOverallDepth).toBe(520);
  expect(result.answer).toMatch(/сотрудник.+0 ручек/iu);
  expect(result.answer).toContain(cabinet.questions[0]);
});

test.each([
  ['сумма без разбивки', { drawers: 4 }, /число ящиков/iu],
  ['несовместимое число ручек', { ...requirements, handles: 5 }, /число ручек/iu],
  ['другое направление хода', { ...requirements, drawerDirection: 'left' }, /выдвижение/iu],
] as const)('остаётся обязательной проверка по сцене, %s', async (_, fields, reason) => {
  const invoke = vi.fn(async () => reply(cabinet));
  await expect(generateApproval({ ...request, requirements: fields, invoke }))
    .rejects.toMatchObject({ statusCode: 422, message: expect.stringMatching(reason) });
});

test.each(['Комод, добавь ручки-скобы на ящики', 'Комод, добавь другую ручку', 'Сверху три ящика, снизу один'])(
  'проверяет конфликт с текстом после применения формы, %s', async instruction => {
    await expect(generateApproval({
      ...request, instruction, invoke: async () => reply(cabinet), requirements: { handles: 0, drawerRows: [1, 3] },
    })).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/наличие ручек/iu) });
  },
);

test('ручной импорт и обычный режим не достраивают ряды по форме', async () => {
  expect(() => importApprovalRecipe(cabinet, '', requirements)).toThrow(/сверху вниз/iu);
  const { spec } = importApprovalRecipe(cabinet);
  await expect(generateApproval({ ...request, compact: false, requirements, invoke: async () => reply({ spec }) }))
    .rejects.toThrow(/сверху вниз/iu);
});

test('замер до фасада сохраняется при удалении ручек без правки рядов', async () => {
  const invoke = vi.fn(async () => reply(cabinet));
  const result = await generateApproval({
    ...request, instruction: 'Комод, глубина до фасада 480 мм', requirements: { handles: 0 }, invoke,
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(result.recipe).toMatchObject({ depthToFront: true, size: [1160, 780, 480], bands: cabinet.bands });
  expect(result.spec.confirmedFrontDepth).toBe(480);
  expect(result.spec.confirmedOverallDepth).toBeUndefined();
  expect(measureLayout(result.scene)).toMatchObject({ drawerRows: [1, 1], handles: 0 });
});

test('готовый ответ сохраняет вопросы, отделку и рецепт без новых пояснений', async () => {
  const invoke = vi.fn(async () => reply({ ...cabinet, bands: [upper, repeated] }));
  const withLayout = await generateApproval({ ...request, requirements, invoke });
  const sizes = { width: requirements.width, height: requirements.height, depth: requirements.depth };
  const withoutLayout = await generateApproval({ ...request, requirements: sizes, invoke });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(withLayout).toStrictEqual(withoutLayout);
  expect(withLayout.recipe).toStrictEqual(withoutLayout.recipe);
});

test('после неоднозначной схемы проверяет новый ответ и сохраняет именно его раскладку', async () => {
  const ambiguous = { ...cabinet, bands: [{ columns: [{ type: 'drawers', count: 4 }] }] };
  const invoke = vi.fn().mockResolvedValueOnce(reply(ambiguous)).mockResolvedValue(reply(cabinet));
  const result = await generateApproval({ ...request, requirements, invoke });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(result.recipe).toMatchObject({ bands: [upper, repeated] });
  expect(measureLayout(result.scene)).toMatchObject({ drawerRows: [1, 3], handles: 8 });
});

const noHandles = { drawerRows: [3, 2], handles: 0 };
const handleless = {
  ...cabinet, handle: 'none', handleCount: undefined,
  bands: noHandles.drawerRows.map(across => ({ columns: [{ type: 'drawers', across }] })),
};
const baseline = importApprovalRecipe(handleless);
const checkDraft = (text: string) => checkRequirementText(text, noHandles, undefined, true);

test.each(['Убери ручки и добавь цоколь', 'Поменяй цвет комода без ручек', 'Замени фасады на гладкие без ручек'])(
  'действие над другой частью изделия совместимо с нулём ручек, %s', async instruction => {
    const data = { ...handleless, base: 'plinth' };
    const original = importApprovalRecipe(data);
    expect(importApprovalRecipe(data, instruction).scene).toEqual(original.scene);
    expect(() => checkRequirementText(instruction, noHandles, original.scene)).not.toThrow();
    expect(() => checkModelMotions(instruction, original.scene, original.scene)).not.toThrow();
    expect(() => checkFeatures(original.scene, instruction, original.scene)).not.toThrow();
    expect(() => checkDraft(instruction)).not.toThrow();
    const result = await generateApproval({
      ...request, instruction, requirements: noHandles, invoke: async () => reply({ ...cabinet, base: 'plinth' }),
    });
    expect(measureLayout(result.scene)).toMatchObject(noHandles);
  },
);

test.each([
  'Заменить круглые ручки на длинные', 'Вместо кнопок поставь ручки-скобы', 'Вместо скоб поставь кнопки',
  'Убери круглые ручки и поставь длинные', 'Поменяй ручки на другие',
  'Комод, ящики сверху 2 и снизу 3', 'Ящики вверху два, внизу три', 'Ящики снизу три и сверху два',
  'Комод, сверху 2 и снизу 3 ящика', 'Комод, сверху 2 и снизу 3', 'Комод, 2 сверху и 3 снизу',
  'Ящики, в верхнем ряду 2, в нижнем 3', 'Комод без ножек добавь ручки',
])('требует уточнить противоречие даже при пропуске существительного, %s', async instruction => {
  expect(() => checkDraft(instruction)).toThrow(/текст/iu);
  expect(() => checkFeatures(baseline.scene, instruction, undefined, noHandles)).toThrow(/features_mismatch/u);
  await expect(generateApproval({
    ...request, instruction, requirements: noHandles, invoke: async () => reply(cabinet),
  })).rejects.toMatchObject({ statusCode: 502 });
});

test.each([
  'Комод, ящики сверху 3 и снизу 2', 'Ящики внизу два, вверху три', 'Комод, сверху 3 и снизу 2 ящика',
  'Ящики, в верхнем ряду 3, в нижнем 2', 'Зазоры в мм сверху 2 и снизу 3',
  'Не ставь ручки', 'Не устанавливай круглые кнопки', 'Ручки убрать', 'Скобы удалить', 'Ручки не ставить',
  'Снимите круглые кнопки', 'Снять ручки', 'Кнопки снять',
  'Убери ручки без замены', 'Глубина по ручкам 475 мм', 'Глубина до ручек 475 мм', 'Глубина с ручками 475 мм',
])('отрицания, замеры и согласованные ряды не препятствуют импорту и пересчёту, %s', async instruction => {
  expect(() => checkRequirementText(instruction, noHandles)).not.toThrow();
  expect(() => checkDraft(instruction)).not.toThrow();
  const { spec, recipe } = importApprovalRecipe(handleless, instruction, noHandles);
  const offline = vi.fn();
  const resized = await generateApproval({
    ...request, previous: spec, recipe, images: [], invoke: offline, instruction: '', requirements: { ...noHandles, width: 1240 },
  });
  expect(offline).not.toHaveBeenCalled();
  expect(measureLayout(resized.scene)).toMatchObject(noHandles);
  const created = await generateApproval({
    ...request, instruction, requirements: noHandles, invoke: async () => reply(cabinet),
  });
  expect(measureLayout(created.scene)).toMatchObject(noHandles);
});

test('при перечислении двух типов фасадов каждый заголовок относится к своим рядам', () => {
  const fields = { drawerRows: [3, 2], doorRows: [1, 2] };
  expect(() => checkRequirementText('Ящики сверху 3 и снизу 2, двери сверху 1 и снизу 2', fields, undefined, true)).not.toThrow();
  expect(() => checkRequirementText('Двери сверху 1 и снизу 2, ящики сверху 2 и снизу 3', fields, undefined, true)).toThrow(/текст/iu);
});

test.each([
  'Комод, ящики 2 сверху и 3 снизу', 'Ящики два сверху и три снизу', 'Сверху два ящика, внизу три',
  'Вверху два выдвижных ящика, внизу три', 'Комод, 2 ящика сверху и 3 ящика снизу',
  'Убери круглые ручки и поставь длинные ручки', 'Убери круглые кнопки и поставь скобы',
  'Комод без ножек и нужны ручки', 'Комод без ножек и поставь две круглые кнопки', 'Комод без ножек и ручки нужны',
])('противоречие проверяется и по форме, и по собранной модели, %s', async instruction => {
  expect(() => checkDraft(instruction)).toThrow(/текст/iu);
  await expect(generateApproval({
    ...request, instruction, requirements: noHandles, invoke: async () => reply(cabinet),
  })).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/наличие ручек/iu) });
});

test.each([
  'Комод, ящики 3 сверху и 2 снизу', 'Сверху три ящика, внизу два', 'Вверху три выдвижных ящика, внизу два',
  'Комод, 3 ящика сверху и 2 ящика снизу', 'Комод без ножек и ручек', 'Комод без ножек и круглых кнопок',
  'Убери круглые ручки и ножки', 'Убери круглые кнопки и ручки-скобы', 'Ручки и ножки не нужны',
  'Не добавляй ручки и ножки',
])('согласованная команда сохраняет заданный порядок и отсутствие ручек, %s', async instruction => {
  expect(() => checkDraft(instruction)).not.toThrow();
  const result = await generateApproval({
    ...request, instruction, requirements: noHandles, invoke: async () => reply(cabinet),
  });
  expect(measureLayout(result.scene)).toMatchObject(noHandles);
});

test('проверяет ширину ящиков по замеру сотрудника при заниженной оценке по фото', async () => {
  const invoke = vi.fn(async () => reply({ ...cabinet, size: [210, 850, 490] }));
  const result = await generateApproval({ ...request, requirements: { width: 1400, drawerRows: [4, 3] }, invoke });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(result.recipe).toMatchObject({ size: [1400, 850, 490], dimensionSources: { width: 'confirmed' } });
  expect(measureLayout(result.scene)).toMatchObject({ drawerRows: [4, 3], handles: 14 });
});
