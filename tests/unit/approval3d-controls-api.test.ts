import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  checkApproval, checkImportedRevision, generateApproval, importApprovalRecipe, resizeApprovalRecipe,
} from '../../apps/api/src/web/approval3d-ai.js';

beforeEach(() => { vi.stubEnv('PERO_CONSTRUCTION_INDEX', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

const chest = {
  name: 'Комод', size: [800, 720, 440],
  cabinets: [{ id: 'unit', sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }],
};
const width = {
  id: 'front-width', label: 'Ширина по чертежу сотрудника', axis: 'x', source: 'drawing', mm: 797,
  from: { part: 'unit.s1.r1.face', edge: 'min' }, to: { part: 'unit.s1.r1.face', edge: 'max' },
};
const previous = { ...chest, controlDimensions: [width] };
const recipe = {
  kind: 'case', name: 'Комод', size: chest.size, bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
  controlDimensions: [{ ...width, from: { part: 'top', edge: 'min' }, to: { part: 'top', edge: 'max' }, mm: 800 }],
};
const request = { signal: new AbortController().signal, images: [], compact: false };
const reply = (data: unknown) => ({ role: 'assistant' as const, content: JSON.stringify(data) });

test('свободная заметка при импорте не разрешает убрать отрезок или подтвердить его вместо сотрудника', () => {
  for (const candidate of [chest, { ...chest, controlDimensions: [{ ...width, source: 'confirmed' }] }]) {
    expect(() => checkImportedRevision(previous, checkApproval(candidate), 'Другой вариант'))
      .toThrow(expect.objectContaining({ statusCode: 422, message: expect.stringMatching(/размер/iu) }));
  }
});

test('при пересчёте ИИ сервер возвращает исходные размеры перед проверкой и не показывает их в повторном запросе', async () => {
  const messages: string[] = [];
  const next = await generateApproval({
    ...request, previous, instruction: 'Измени высоту до 820 мм',
    invoke: async call => {
      messages.push(JSON.stringify(call.messages));
      const gap = messages.length === 1 ? 5 : 3;
      return reply({ spec: { ...chest, size: [800, 820, 440], cabinets: [{ ...chest.cabinets[0], gap }] } });
    },
  });
  expect(messages).toHaveLength(2);
  for (const message of messages) {
    expect(message).not.toContain(width.label);
    expect(message).not.toContain('controlDimensions');
    expect(message).not.toContain(width.id);
  }
  expect(next.spec).toMatchObject({ controlDimensions: [width] });
  expect(next.scene).toMatchObject({ controlDimensions: [width] });
});

test.each([false, true])('ИИ не может приписать изделию замер при создании, быстрый режим %s', async compact => {
  await expect(generateApproval({
    ...request, compact, instruction: 'Построй комод',
    images: [{ name: 'пример.jpg', mime: 'image/jpeg', data: '/9j/2Q==' }],
    invoke: async () => reply(compact ? recipe : { spec: previous }),
  })).rejects.toMatchObject({ statusCode: 502 });
});

test('ИИ не может изменить защищённую ширину даже при явном запросе на пересчёт всего корпуса', async () => {
  await expect(generateApproval({
    ...request, previous, instruction: 'Измени ширину до 820 мм',
    invoke: async () => reply({ spec: { ...chest, size: [820, 720, 440] } }),
  })).rejects.toMatchObject({ statusCode: 422, message: expect.stringContaining(width.label) });
});

test('пересчёт и точечная перекраска не доверяют несовпадающему рецепту, даже если его геометрия прежняя', async () => {
  const { controlDimensions, ...plain } = recipe;
  const base = importApprovalRecipe(recipe);
  const invoke = vi.fn(async () => { throw new Error('Внешний вызов недопустим'); });
  const paint = (input: unknown) => generateApproval({
    ...request, previous: base.spec, recipe: input, instruction: 'Перекрась фасад верхнего ящика в #abcdef', invoke,
  });
  for (const invalid of [plain, { ...recipe, controlDimensions: [{ ...controlDimensions[0], source: 'confirmed' }] }]) {
    expect(() => resizeApprovalRecipe(base.spec, invalid, { height: 780 })).toThrow(expect.objectContaining({ statusCode: 422 }));
    await expect(paint(invalid)).rejects.toMatchObject({ statusCode: 422 });
  }
  const painted = await paint(base.recipe);
  const resized = resizeApprovalRecipe(painted.spec, painted.recipe, { height: 780 });
  for (const model of [base, painted, resized]) {
    expect(model.spec).toMatchObject({ controlDimensions });
    expect(model.scene).toMatchObject({ controlDimensions });
    expect(model.recipe).toMatchObject({ controlDimensions });
  }
  expect(() => resizeApprovalRecipe(resized.spec, resized.recipe, { width: 820 })).toThrow(width.label);
  expect(invoke).not.toHaveBeenCalled();
});
