import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { checkApproval, generateApproval, importApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { normalizeObservation } from '../../apps/api/src/web/approval3d-ai-correction.js';
import type { ProviderMessage } from '../../packages/web-model/src/go.js';

beforeEach(() => { vi.stubEnv('PERO_CONSTRUCTION_INDEX', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

const signal = new AbortController().signal;
const request = { instruction: 'По фото', compact: true, signal,
  images: [{ name: 'image.jpg', mime: 'image/jpeg', data: '/9j/2Q==' }] };
const reply = (data: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(data) });
const inside = '#AbC184';
const upper = { weight: 2, colors: { front: '#DFB56A' }, frontWood: true, columns: [{ type: 'drawers' }] };
const lower = { weight: 3, colors: { front: '#224466' }, frontWood: false, columns: [{ type: 'drawers' }] };
const cabinet = {
  kind: 'case', name: 'Тумба', size: [720, 870, 465], colors: { inside, body: '#E8E2DF' }, wood: ['inside'],
  bands: [upper, lower],
};
const desk = {
  ...cabinet, kind: 'desk', name: 'Стол', size: [1510, 755, 670], top: 'flush',
  desk: { pedestal: 'left', pedestalWidth: 414, support: 'panel', thickness: 33, rail: true },
};
const doubleTop = { ...desk, desk: { ...desk.desk, top: desk.top } };
const doubleInside = { ...cabinet, bands: cabinet.bands.map(b => ({ ...b, colors: { ...b.colors, inside } })) };

test.each([
  ['столешница', desk, doubleTop, /desk\.top/u],
  ['цвет внутри корпуса', cabinet, doubleInside, /bands\.0\.colors\.inside/u],
] as const)('дубль поля «%s» устраняется только в ответе ИИ', async (_, original, input, field) => {
  const snapshot = structuredClone(input);
  const expected = await generateApproval({ ...request, invoke: async () => reply(original) });
  expect(expected.recipe).toMatchObject(original);
  expect(() => importApprovalRecipe(input)).toThrow(field);
  const invoke = vi.fn(async () => reply(input));
  const result = await generateApproval({ ...request, invoke });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(result.recipe).toStrictEqual(expected.recipe);
  expect(result).toStrictEqual(expected);
  expect(normalizeObservation(input)).toStrictEqual(original);
  expect(input).toStrictEqual(snapshot);
});

test.each(['none', 'flush', 'overhang'])('на полном повторе сохраняются top=%s и разные фасады тумбы', async top => {
  const original = { ...desk, top };
  const expected = await generateApproval({ ...request, invoke: async () => reply(original) });
  const corrected = { ...original, desk: { ...desk.desk, top }, bands: doubleInside.bands };
  const invoke = vi.fn().mockResolvedValueOnce(reply({ ...original, extra: true })).mockResolvedValue(reply(corrected));
  const result = await generateApproval({ ...request, invoke });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(result.recipe).toStrictEqual(expected.recipe);
  expect(result).toStrictEqual(expected);
});

test('правка верхнего фасада сохраняет нижнюю полосу, фактуру, замеры и рецепт', async () => {
  const model = await generateApproval({ ...request, instruction: 'Тумба шириной 730 мм', invoke: async () => reply(doubleInside) });
  const [first, second] = model.scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => b.center[1] - a.center[1]);
  const invoke = vi.fn();
  const next = await generateApproval({ signal, previous: model.spec, recipe: model.recipe, images: [], compact: true,
    instruction: 'Перекрась только фасад верхнего ящика в #552a13', invoke });
  expect(invoke).not.toHaveBeenCalled();
  expect(next.recipe).toStrictEqual(model.recipe);
  expect(next.scene.size).toEqual([730, 870, 465]);
  const changed = next.scene.parts.find(p => p.id === first.id)!;
  expect(next.scene.materials[changed.material]).toMatchObject({ color: '#552a13', texture: 'wood' });
  expect(next.scene.materials[second.material]).toEqual(model.scene.materials[second.material]);
  expect(next.scene.parts.filter(p => p.id !== first.id)).toEqual(model.scene.parts.filter(p => p.id !== first.id));
});

const bandColors = (colors: unknown) => ({ ...cabinet, bands: [{ ...upper, colors }, lower] });
const { top: _top, ...missingTop } = doubleTop;
test.each([
  ['нет корневого top', missingTop],
  ['нет других полей стола', { ...desk, size: [720, 30, 465], bands: [], desk: { top: desk.top } }],
  ['разные столешницы', { ...doubleTop, top: 'overhang' }],
  ['неверный тип top', { ...doubleTop, top: 1, desk: { ...desk.desk, top: 1 } }],
  ['неизвестный top', { ...doubleTop, top: 'flat', desk: { ...desk.desk, top: 'flat' } }],
  ['лишнее поле стола', { ...doubleTop, desk: { ...doubleTop.desk, height: 755 } }],
  ['нет секций тумбы', { ...doubleTop, bands: [] }],
  ['столешница в desk корпуса', { ...cabinet, top: 'flush', desk: { top: 'flush' } }],
  ['нет палитры изделия', { ...doubleInside, colors: undefined }],
  ['нет общего inside', { ...doubleInside, colors: { body: inside } }],
  ['нет front', bandColors({ inside })],
  ['неверный цвет front', bandColors({ inside, front: '#FFF' })],
  ['разный регистр', bandColors({ ...upper.colors, inside: inside.toLowerCase() })],
  ['разные цвета внутри', bandColors({ ...upper.colors, inside: '#112233' })],
  ['неверный код inside', { ...bandColors({ ...upper.colors, inside: '#123' }), colors: { inside: '#123' } }],
  ['неверный тип inside', { ...bandColors({ ...upper.colors, inside: 5 }), colors: { inside: 5 } }],
  ['лишний цвет полосы', bandColors({ ...upper.colors, inside, body: cabinet.colors.body })],
  ['лишнее поле секции', { ...doubleInside, bands: [{ ...doubleInside.bands[0], columns: [{ type: 'drawers', inside }] }] }],
  ['нет секций полосы', { ...doubleInside, bands: [{ ...doubleInside.bands[0], columns: [] }] }],
] as const)('отказ без подстановки данных, если %s', async (_, input) => {
  const invoke = vi.fn(async () => reply(input));
  await expect(generateApproval({ ...request, invoke })).rejects.toMatchObject({ statusCode: 502 });
  expect(invoke).toHaveBeenCalledTimes(1);
});

test('полная спецификация отклоняет лишние поля детали и материала', () => {
  const { spec } = importApprovalRecipe(cabinet);
  const [first, ...others] = spec.parts!;
  if (!first || typeof first !== 'object') throw new Error('В тумбе нет первой детали');
  expect(() => checkApproval({ ...spec, parts: [{ ...first, top: desk.top }, ...others] })).toThrow(/top/u);
  const materials = { ...spec.materials, front: { ...spec.materials!.front, inside } };
  expect(() => checkApproval({ ...spec, materials })).toThrow(/inside/u);
});
