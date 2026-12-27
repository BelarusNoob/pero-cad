import { expect, test, vi } from 'vitest';
import { checkApproval, checkImportedRevision, generateApproval } from '../../apps/api/src/web/approval3d-ai.js';

const target = 'low.s1.r2.face';
const neighbor = 'high.s2.r1.face';
const framed = 'low.s1.r2.frame';
const previous = {
  name: 'Письменный стол', size: [1080, 732, 510],
  dimensionSources: { width: 'confirmed', height: 'calculated', depth: 'confirmed' }, confirmedBodyDepth: 510,
  controlDimensions: [{
    id: 'check', label: 'Ширина филёнки', source: 'drawing', axis: 'x', mm: 357,
    from: { part: target, edge: 'min' }, to: { part: target, edge: 'max' },
  }],
  cabinets: [
    { id: 'low', size: [360, 540, 500], handle: 'knob', sections: [{ rows: [{ kind: 'drawer', count: 3 }] }] },
    { id: 'high', origin: [0, 540, 0], size: [1080, 164, 500], sections: [
      { rows: [{ kind: 'drawer' }] }, { rows: [{ kind: 'drawer' }] },
    ] },
  ],
  parts: [
    { id: 'cover', name: 'Столешница', material: 'walnut', min: [0, 704, 0], size: [1080, 28, 510] },
    { id: framed, name: 'Рамка', motion: 'low.s1.r2', material: 'white', min: [5, 184, 500], size: [350, 16, 5] },
    { id: 'low.s1.r2.diamond', name: 'Ромб', motion: 'low.s1.r2', material: 'oak', min: [25, 220, 500], size: [25, 25, 5] },
  ],
  overrides: { 'low.s1.r1.face': { material: 'walnut' } },
};
const request = { previous, signal: new AbortController().signal, images: [] };
const command = 'В новой редакции перекрась только фасад второго снизу ящика тумбы в синий. Сохрани фактуру и всё остальное.';
const color = '#2B5389';
const exact = command.replace('синий', color);
const offline = () => vi.fn(async () => { throw new Error('Вызван провайдер'); });

function answer(...ids: string[]) {
  const overrides = Object.fromEntries(ids.map(id => [id, { material: 'ink' }]));
  return { role: 'assistant' as const, content: JSON.stringify({ overrides, materials: { ink: { color, texture: 'plain' } } }) };
}

test.each([false, true])('проверяет ответ ИИ по фасаду тумбы и сохраняет остальные детали, compact=%s', async compact => {
  const before = checkApproval(previous);
  const invoke = vi.fn(async () => answer(target));
  const next = await generateApproval({ ...request, compact, instruction: command, invoke });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith(expect.objectContaining({ outputValidator: expect.objectContaining({ operation: 'approval3d_finish' }) }));
  expect(next.spec).toEqual({ ...before.spec,
    overrides: { ...before.spec.overrides, [target]: { material: 'ink' } },
    materials: { ...before.spec.materials, ink: { ...before.scene.materials.oak, color } },
  });
  expect(next.scene.controlDimensions).toEqual(previous.controlDimensions);
  expect(checkImportedRevision(previous, next, command, undefined, undefined, 'verify')).toEqual(next);
  const wood = await generateApproval({
    ...request, compact, instruction: 'Сделай деревянный фасад второго снизу ящика тумбы синим.', invoke,
  });
  expect(wood.spec).toEqual(next.spec);
  for (const ids of [[neighbor], [target, neighbor], [target, framed], ['low.s1.r1.face']]) {
    const wrong = vi.fn(async () => answer(...ids));
    await expect(generateApproval({ ...request, compact, instruction: command, invoke: wrong })).rejects.toMatchObject({ statusCode: 502 });
    expect(wrong).toHaveBeenCalled();
  }
});

test.each([false, true])('локальная перекраска и проверка файла одинаково учитывают рамку, compact=%s', async compact => {
  const invoke = offline();
  const paint = (instruction: string) => generateApproval({ ...request, compact, instruction, invoke });
  const only = await paint(exact);
  const withFrame = exact.replace('тумбы', 'тумбы с рамкой');
  const both = await paint(withFrame);
  expect(Object.keys(only.spec.overrides!)).toEqual([...Object.keys(previous.overrides), target]);
  expect(Object.keys(both.spec.overrides!)).toEqual([...Object.keys(previous.overrides), target, framed]);
  expect(checkImportedRevision(previous, both, withFrame)).toEqual(both);
  expect(() => checkImportedRevision(previous, both, exact)).toThrow();
  expect(() => checkImportedRevision(previous, only, withFrame)).toThrow();
  for (const change of [
    { controlDimensions: undefined }, { confirmedBodyDepth: undefined },
    { dimensionSources: { ...previous.dimensionSources, height: 'assumed' } },
  ]) {
    const modified = checkApproval({ ...only.spec, ...change });
    expect(() => checkImportedRevision(previous, modified, exact)).toThrow();
  }
  expect(invoke).not.toHaveBeenCalled();
});

test.each([false, true])('не выполняет часть команды и не просит заново построить изделие, compact=%s', async compact => {
  const invoke = offline();
  for (const instruction of [
    command + ' Добавь полку.',
    command + ' Измени ширину до 1120 мм.',
    command + ' Не меняй цвет фасада.',
    'Сделай правый подстольный фасад синим. Добавь один ящик.',
    'Перекрась фасад второго снизу ящика в #122344',
    'Смени цвет правого подстольного фасада на #132465 или #831664',
    'Измени цвет первого снизу ящика тумбы и левого подстольного фасада на #415689',
  ]) {
    await expect(generateApproval({ ...request, compact, instruction, invoke }), instruction).rejects.toMatchObject({ statusCode: 422 });
    expect(() => checkImportedRevision(previous, checkApproval(previous), instruction), instruction).toThrow();
  }
  expect(invoke).not.toHaveBeenCalled();
});

test('при сверке старой редакции сохраняет оценку глубины корпуса при известной полной глубине', async () => {
  const source = { ...previous, confirmedBodyDepth: undefined, confirmedOverallDepth: 529,
    dimensionSources: { ...previous.dimensionSources, depth: 'assumed' } };
  const next = await generateApproval({ ...request, previous: source, instruction: exact, invoke: offline() });
  expect(checkImportedRevision(source, next, exact)).toEqual(next);
});

test('при перекраске нельзя добавить отрезок или подменить им прежнюю привязку', async () => {
  const extra = {
    id: 'check-height', label: 'Высота филёнки', source: 'confirmed', axis: 'y', mm: 177,
    from: { part: target, edge: 'min' }, to: { part: target, edge: 'max' },
  };
  const both = [...previous.controlDimensions, extra];
  const next = await generateApproval({ ...request, instruction: exact, invoke: offline() });
  for (const controlDimensions of [both, [extra]]) {
    const changed = checkApproval({ ...next.spec, controlDimensions });
    expect(() => checkImportedRevision(previous, changed, exact)).toThrow();
    expect(() => checkImportedRevision(previous, changed, command, undefined, undefined, 'verify')).toThrow();
  }
  const measured = checkApproval({ ...previous, controlDimensions: both });
  expect(checkImportedRevision(previous, measured, 'Контрольный размер по чертежу')).toEqual(measured);
  const reordered = checkApproval({ ...next.spec, controlDimensions: [...both].reverse() });
  expect(checkImportedRevision(measured.spec, reordered, exact)).toEqual(reordered);
});

test('только для перекраски в указанной группе защищает старые образцы и не добавляет лишних', () => {
  const original = { color: '#826445', texture: 'wood' };
  const reserve = { color: '#E8E2CD' };
  const source = { ...previous, materials: { original, reserve },
    overrides: { ...previous.overrides, [target]: { material: 'original' } } };
  const ink = { ...original, color };
  const paint = { ...source, overrides: { ...previous.overrides, [target]: { material: 'ink' } } };
  for (const materials of [{ original, reserve, ink }, { original, ink }, { reserve, ink }]) {
    const valid = checkApproval({ ...paint, materials });
    expect(checkImportedRevision(source, valid, exact)).toEqual(valid);
  }
  const invalid = [
    { ...source, materials: { original: ink, reserve } },
    { ...paint, materials: { original: reserve, reserve, ink } },
    { ...paint, materials: { original, reserve: ink, ink } },
    { ...paint, materials: { original, reserve, ink, spare: reserve } },
  ];
  for (const candidate of invalid) {
    const changed = checkApproval(candidate);
    expect(() => checkImportedRevision(source, changed, exact)).toThrow();
    expect(() => checkImportedRevision(source, changed, command, undefined, undefined, 'verify')).toThrow();
  }
  const free = checkApproval(invalid[3]);
  expect(checkImportedRevision(source, free, 'Импорт модели')).toEqual(free);
});
