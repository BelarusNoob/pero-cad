import { expect, test, vi } from 'vitest';
import { checkApproval, checkImportedRevision, generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import { finishScope } from '../../apps/api/src/web/approval3d-ai-preserve.js';

const color = '#44616B';
const command = 'Измени цвет только правого верхнего фасада вместе с его рамкой на сине-зелёный ' + color
  + '. Сохрани рисунок древесины, ручки и всё остальное без изменений.';
const request = { signal: new AbortController().signal, images: [] };
const offline = () => vi.fn(async () => { throw new Error('Вызван провайдер'); });

// Произвольная модель без рецепта. У рамки свой материал, у ромба тот же, что и у филёнки.
function chest(rows = [2, 3]) {
  const fronts = rows.flatMap((count, row) => Array.from({ length: count }, (_, column) => ({
    motion: 'box' + row + '_' + column, width: 1200 / count,
    x: column * 1200 / count, y: (rows.length - 1 - row) * 260,
  })));
  return {
    name: 'Комод', size: [1200, rows.length * 260, 440],
    materials: {
      panel: { color: '#976435', texture: 'wood', roughness: 0.63 },
      trim: { color: '#976435', texture: 'plain', roughness: 0.25 },
    },
    motions: fronts.map(({ motion }) => ({ id: motion, kind: 'slide', name: 'Ящик', delta: [0, 0, 250] })),
    parts: fronts.flatMap(({ motion, x, y, width }) => [
      { motion, id: motion + '.face', name: 'Фасад', material: 'panel', grain: 'x',
        min: [x + 2, y + 2, 418], size: [width - 4, 256, 18] },
      { motion, id: motion + '.frame', name: 'Рамка', material: 'trim', grain: 'y',
        min: [x + 5, y + 5, 436], size: [width - 10, 15, 4] },
      { motion, id: motion + '.diamond', name: 'Ромб', material: 'panel',
        min: [x + 50, y + 50, 436], size: [30, 30, 4] },
      { motion, id: motion + '.handle', name: 'Ручка', material: 'steel', role: 'handle',
        min: [x + 100, y + 110, 436], size: [50, 10, 20] },
    ]).reverse(),
  };
}

test.each([
  [[2, 3], 'верхний правый', 'box0_1'],
  [[3, 4, 3], 'правый верхний', 'box0_2'],
  [[4, 2], 'левый нижний', 'box1_0'],
  [[1, 2], 'нижний правый', 'box1_1'],
  [[2, 1], 'первый справа верхний', 'box0_1'],
] as const)('находит в рядах %j фасад «%s»', (rows, where, motion) => {
  const { scene } = checkApproval(chest([...rows]));
  expect(finishScope(scene, 'Перекрась ' + where + ' фасад в ' + color, false, false)?.targets.map(p => p.motion))
    .toEqual([motion]);
});

test.each([false, true])('локально меняет только оттенок фасада и его рамки, compact=%s', async compact => {
  const previous = chest();
  const before = checkApproval(previous);
  const invoke = offline();
  for (const instruction of [command,
    'Перекрась верхний правый фасад вместе со своей рамкой в ' + color + '. Сохрани фактуру рамки.',
    'Перекрась верхний правый фасад с её рамкой в ' + color + '. Остальное не меняй.',
    'Перекрась верхний правый фасад вместе с обрамлением в ' + color + ', сохрани фактуру.',
    'Перекрась фасад верхнего правого ящика с рамкой в ' + color + '. Текстуру оставь как есть.',
  ]) {
    const next = await generateApproval({ ...request, previous, instruction, compact, invoke });
    expect(next.scene.motions).toEqual(before.scene.motions);
    expect(next.scene.parts).toHaveLength(before.scene.parts.length);
    for (const [i, part] of before.scene.parts.entries()) {
      const after = next.scene.parts[i];
      if (['box0_1.face', 'box0_1.frame'].includes(part.id)) {
        expect(after).toEqual({ ...part, material: after.material });
        expect(next.scene.materials[after.material]).toEqual({ ...before.scene.materials[part.material], color });
      } else expect(after).toEqual(part);
    }
    expect(checkImportedRevision(previous, next, instruction, undefined, undefined, 'verify')).toEqual(next);
  }
  expect(invoke).not.toHaveBeenCalled();
  expect(previous).toEqual(chest());
});

test.each([
  'Перекрась верхний правый фасад с рамкой в #44616B, но рамку не меняй',
  'Перекрась верхний правый фасад с рамкой в #44616B, кроме рамки',
  'Перекрась верхний правый фасад с рамкой в #44616B. Фасады не перекрашивай.',
  'Перекрась верхний правый фасад с рамкой в #44616B или #778899',
  'Перекрась верхний правый фасад с рамкой в #44616B и покрась ручки в чёрный',
  'Перекрась верхний правый фасад с рамкой в #44616B. Добавь полку.',
  'Перекрась верхний правый фасад с рамкой в #44616B. Сохрани фактуру и перенеси ручку вниз.',
  'Перекрась верхний правый фасад с рамкой в #44616B и поменяй ширину до 1800 мм',
  'Перекрась верхний правый фасад с рамкой в #44616B на два тона темнее',
  'Перекрась верхний правый фасад с рамкой в #44616B и поменяй материал',
  'Перекрась верхний правый фасад в #44616B. Не перекрашивай фасад.',
  'Перекрась верхний правый фасад в #44616B. Сохрани ручки и смести фасад на 30 мм.',
  'Перекрась верхний правый фасад в #44616B. Ручки покрась в чёрный.',
  'Перекрась верхний правый фасад в #44616B, по центру вырежи окошко',
  'Перекрась верхний правый фасад и левую нижнюю рамку в #44616B',
  'Не перекрашивай правый верхний фасад с рамкой в #44616B',
])('не выполняет часть несовместимой команды «%s»', async instruction => {
  const previous = chest();
  const invoke = offline();
  for (const compact of [false, true])
    await expect(generateApproval({ ...request, previous, instruction, compact, invoke })).rejects.toMatchObject({ statusCode: 422 });
  expect(invoke).not.toHaveBeenCalled();
  expect(() => checkImportedRevision(previous, checkApproval(previous), instruction)).toThrow();
});

test('не угадывает ряд по несовпадающей высоте или разным направлениям фасадов', () => {
  for (const change of [{ size: [590, 190, 18] }, { rotation: [0, Math.PI / 2, 0] }]) {
    const { scene } = checkApproval(chest());
    Object.assign(scene.parts.find(p => p.id === 'box0_0.face')!, change);
    expect(() => finishScope(scene, 'Перекрась правый верхний фасад в ' + color, false, false)).toThrow();
  }
});

test.each(['рамку оставь как есть', 'кроме рамки'])('исключает обрамление и вставки по условию «%s»', async note => {
  const previous = chest();
  const invoke = offline();
  const instruction = 'Перекрась верхний правый фасад в ' + color + ', ' + note;
  const next = await generateApproval({ ...request, previous, instruction, compact: true, invoke });
  expect(Object.keys(next.spec.overrides ?? {})).toEqual(['box0_1.face']);
  expect(invoke).not.toHaveBeenCalled();
});

test('отсутствие собственной рамки требует уточнения', async () => {
  const previous = chest();
  previous.parts = previous.parts.filter(p => p.id !== 'box0_1.frame');
  const invoke = offline();
  await expect(generateApproval({ ...request, previous, instruction: command, invoke })).rejects.toMatchObject({
    statusCode: 422, message: expect.stringMatching(/рамк|обрамлен/iu),
  });
  expect(invoke).not.toHaveBeenCalled();
});

const named = 'Перекрась верхний правый фасад вместе с его рамкой в сине-зелёный.';

test.each([
  'Не меняй правый верхний фасад.',
  'Не трогай фасады.',
  'Сохрани исходный цвет фасада.',
  'Сохрани ручку и передвинь полку.',
  'Измени форму ножек.',
  'Рамку оставь как есть.',
  'Перекрась также нижний ящик.',
])('цвет без кода не разрешает пропустить условие «%s»', async extra => {
  const previous = chest();
  const invoke = offline();
  const next = await generateApproval({ ...request, previous, instruction: command, invoke });
  const instruction = named + ' ' + extra;
  for (const mode of ['import', 'verify'] as const)
    expect(() => checkImportedRevision(previous, next, instruction, undefined, undefined, mode))
      .toThrow(expect.objectContaining({ statusCode: 422 }));
  for (const compact of [false, true])
    await expect(generateApproval({ ...request, previous, instruction, compact, invoke })).rejects.toMatchObject({ statusCode: 422 });
  expect(invoke).not.toHaveBeenCalled();
});

test.each([
  named + ' Сохрани ручки и рисунок дерева.',
  'Измени цвет правого верхнего фасада с его рамкой на тёмно-синий. Текстуру оставь как есть.',
  'Сделай верхний правый фасад вместе с обрамлением оливковым.',
])('разрешает одну перекраску с названием оттенка без кода «%s»', async instruction => {
  const previous = chest();
  const invoke = vi.fn(async () => ({ role: 'assistant' as const, content: JSON.stringify({
    overrides: { 'box0_1.face': { material: 'paint' } }, materials: { paint: { color } },
  }) }));
  for (const compact of [false, true]) {
    const next = await generateApproval({ ...request, previous, instruction, compact, invoke });
    expect(Object.keys(next.spec.overrides ?? {}).sort()).toEqual(['box0_1.face', 'box0_1.frame']);
    expect(checkImportedRevision(previous, next, instruction, undefined, undefined, 'verify')).toEqual(next);
  }
  expect(invoke).toHaveBeenCalledTimes(2);
});

test.each(['diamond', 'handle', 'overlay', '1.extra', '1'])('вложенная деталь frame.%s не становится планкой рамки', async suffix => {
  const previous = chest();
  const extra = previous.parts.find(p => p.id === 'box0_1.diamond')!;
  extra.id = 'box0_1.frame.' + suffix;
  const invoke = offline();
  const next = await generateApproval({ ...request, previous, instruction: command, invoke });
  expect(Object.keys(next.spec.overrides ?? {}).sort()).toEqual(['box0_1.face', 'box0_1.frame']);
  const tampered = checkApproval({
    ...next.spec, overrides: { ...next.spec.overrides, [extra.id]: next.spec.overrides!['box0_1.face'] },
  });
  expect(() => checkImportedRevision(previous, tampered, command, undefined, undefined, 'verify')).toThrow();
  previous.parts = previous.parts.filter(p => p.id !== 'box0_1.frame');
  await expect(generateApproval({ ...request, previous, instruction: command, invoke })).rejects.toMatchObject({ statusCode: 422 });
  expect(invoke).not.toHaveBeenCalled();
});

test.each([
  'Перекрась верхний правый фасад в #44616B. Не меняй правый верхний фасад.',
  'Перекрась верхний правый фасад в #44616B на два тона темнее.',
])('подтверждение ширины не скрывает условие «%s»', async extra => {
  const model = chest();
  const back = { id: 'back', name: 'Задняя стенка', min: [0, 0, 0], size: [1200, 520, 8], material: 'oak' };
  const previous = { ...model, parts: [...model.parts, back] };
  const invoke = offline();
  const next = await generateApproval({ ...request, previous, instruction: command, invoke });
  const clean = 'Ширина 1200 мм. Перекрась верхний правый фасад в #44616B';
  expect(() => checkImportedRevision(previous, next, clean, undefined, undefined, 'verify')).not.toThrow();
  const instruction = 'Ширина 1200 мм. ' + extra;
  expect(() => checkImportedRevision(previous, next, instruction, undefined, undefined, 'verify')).toThrow();
  for (const compact of [false, true])
    await expect(generateApproval({ ...request, previous, instruction, compact, invoke })).rejects.toMatchObject({ statusCode: 422 });
  expect(invoke).not.toHaveBeenCalled();
});

test('выбор учитывает сторону выдвижения и перекрытие ящиков по высоте', () => {
  const reverse = chest();
  reverse.motions[1].delta = [0, 0, -250];
  expect(() => finishScope(checkApproval(reverse).scene, command, false, false)).toThrow();
});

test('нумерация сверху требует непересекающихся рядов', () => {
  const overlap = chest([1, 1]);
  for (const part of overlap.parts.filter(p => p.motion === 'box1_0')) {
    part.min[1] += 60;
    part.min[2] -= 360;
  }
  const request = 'Перекрась второй сверху фасад вместе с его рамкой в #44616B';
  expect(() => finishScope(checkApproval(overlap).scene, request, false, false)).toThrow();
});

test('допуск высоты одного ряда совпадает с проверкой разбивки', () => {
  const previous = chest();
  for (const part of previous.parts.filter(p => p.motion === 'box0_1')) part.min[1] -= 0.01;
  const { scene } = checkApproval(previous);
  expect(finishScope(scene, command, false, false)?.targets.map(p => p.id)).toEqual(['box0_1.face']);
});


test.each([
  'Перекрась верхний правый фасад в тёмно-синий. Не трогай фасады.',
  'Сделай верхний правый фасад тёмно-синим. Не меняй цвет фасада.',
  'Перекрась верхний правый фасад в тёмно-синий. Измени форму ножек.',
  'Перекрась верхний правый фасад в тёмно-синий. Сохрани ручку и передвинь полку.',
])('импорт проверяет все условия и без рамки или точного кода «%s»', async instruction => {
  const previous = chest();
  const next = await generateApproval({ ...request, previous, instruction: command, invoke: offline() });
  expect(() => checkImportedRevision(previous, next, instruction, undefined, undefined, 'verify')).toThrow();
});

test('название оттенка до или после выбора детали не меняет порядок отсчёта', () => {
  const cases = [
    { scene: checkApproval(chest([1, 1, 1, 1])).scene, id: 'box2_0.face',
      instruction: 'Во второй версии перекрась фасад второго снизу ящика тумбы в светло-синий. Текстуру и всё остальное сохрани.' },
    { scene: checkApproval({
      name: 'Шкаф', size: [1500, 960, 440], cabinets: [{ id: 'unit', sections: Array.from({ length: 3 },
        () => ({ rows: [{ kind: 'door', hinge: 'pair' }] })) }],
    }).scene, id: 'unit.s3.r1.left.face',
      instruction: 'В новой версии поменяй на бирюзовый только цвет второй справа дверцы в верхнем ряду. Всё остальное оставь без изменений.' },
  ];
  for (const { scene, id, instruction } of cases) {
    for (const compact of [false, true]) {
      expect(finishScope(scene, instruction, compact, false)?.targets.map(p => p.id)).toEqual([id]);
      expect(() => finishScope(scene, instruction + ' Не меняй цвет фасада.', compact, false)).toThrow();
      expect(() => finishScope(scene, instruction + ' Передвинь полку.', compact, false)).toThrow();
    }
  }
});
