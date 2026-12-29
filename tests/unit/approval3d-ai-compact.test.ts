import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { checkApproval, generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import { constructionIndex } from '../../apps/api/src/web/construction-search.js';
import type { ConstructionCard } from '../../packages/web-model/src/construction-search.js';
import type { ModelCall, ProviderMessage } from '../../packages/web-model/src/go.js';

vi.mock('../../apps/api/src/web/construction-search.js', () => ({ constructionIndex: vi.fn() }));

beforeEach(() => {
  vi.stubEnv('PERO_APPROVAL3D_COMPACT', '1');
  vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
});
afterEach(() => { vi.unstubAllEnvs(); });

const signal = new AbortController().signal;
const images = [{ name: 'image.jpg', mime: 'image/jpeg', data: '/9j/2Q==' }];
const recipe = {
  kind: 'case', name: 'Тумба', size: [720, 870, 465], handle: 'bar',
  colors: { front: '#a66331' }, wood: ['front'],
  bands: [{ weight: 1, columns: [{ weight: 1, type: 'drawers', count: 3 }] }],
};
const reply = (data: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(data) });

test('один короткий ответ по фото даёт проверенную редакцию с замером и тремя подвижными узлами', async () => {
  const calls: ModelCall[] = [];
  const profile = { model: 'glm-5.3-flash', effort: 'low' } as const;
  const result = await generateApproval({
    instruction: 'По фото тумбы с ящиками. Общая ширина 646 мм, глубина с ручками 498 мм',
    images, signal, profile, invoke: async call => {
      calls.push(call);
      const message = reply(recipe);
      if (!call.outputValidator?.validate(message)) throw new Error('Проверка отклонена');
      return message;
    },
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ stage: 'planning', goProfile: profile, tools: [], jsonObject: true,
    outputValidator: { operation: 'approval3d_perceive' } });
  expect(calls[0].deadline).toBeLessThanOrEqual(Date.now() + 300_000);
  const prompt = JSON.stringify(calls[0].messages);
  expect(prompt).toContain('data:image/jpeg;base64,/9j/2Q==');
  expect(prompt).toContain('bands');
  expect(prompt).not.toContain('cabinets');
  expect(result.spec).toMatchObject({ confirmedOverallDepth: 498, dimensionSources: {
    width: 'confirmed', height: 'assumed', depth: 'calculated',
  } });
  expect(result.scene.size).toEqual([646, 870, 468]);
  expect(result.scene.motions.map(m => m.kind)).toEqual(['slide', 'slide', 'slide']);
  expect(result.answer).toMatch(/черновик[\s\S]*498 мм[\s\S]*\?/iu);
  expect(checkApproval(result.spec)).toEqual(result);
});

test.each([
  ['Глубина до фасадов 381 мм', 381, 411],
  ['Глубина 381 мм без ручек', 381, 411],
  ['Глубина 381 мм', 351, 381],
  ['Габарит 923 × 766 × 381 мм', 351, 381],
] as const)('замер «%s» относится к нужной поверхности', async (instruction, body, overall) => {
  const result = await generateApproval({ instruction, images, signal, invoke: async () => reply(recipe) });
  expect(result.answer).toContain('Глубина без ручек ' + body + ' мм, с ручками ' + overall + ' мм.');
  expect(result.spec.confirmedOverallDepth).toBe(overall === 381 ? overall : undefined);
  expect(result.scene.dimensionSources.depth).toBe(instruction.includes('без ручек') ? 'confirmed' : 'calculated');
});

test.each(['Тумба с ящиками', 'Шкаф с двумя дверцами'])('щит не заменяет открывание в задании «%s»', async instruction => {
  const invoke = vi.fn(async () => reply({ ...recipe, bands: [{ weight: 1, columns: [{ weight: 1, type: 'panel' }] }] }));
  await expect(generateApproval({ instruction, images, signal, invoke }))
    .rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/открыван|ящик|створк/iu) });
  expect(invoke).toHaveBeenCalledTimes(1);
});

test.each(['Перекрась левую дверцу в зелёный', 'Перекрась фасад среднего ящика в #738412'])(
  'при отсутствии однозначной цели «%s» спрашиваем сотрудника до вызова ИИ', async instruction => {
    const initial = await generateApproval({
      instruction: 'Построй предмет', images, signal,
      invoke: async () => reply({ ...recipe, bands: [{ weight: 1, columns: [{ weight: 1, type: 'drawers', count: 4 }] }] }),
    });
    const first = initial.scene.parts.find(p => p.id.endsWith('.face'))!;
    const invoke = vi.fn(async () => reply({ overrides: { [first.id]: { material: 'black' } } }));
    await expect(generateApproval({ instruction, previous: initial.spec, images: [], signal, invoke }))
      .rejects.toMatchObject({ statusCode: 422, message: expect.stringMatching(/уточните/iu) });
    expect(invoke).not.toHaveBeenCalled();
  });

test('при смене цвета деревянного фасада сохраняются фактура и обрамление, ручка и остальные фасады не меняются', async () => {
  const initial = await generateApproval({
    instruction: 'По фото, глубина 532 мм', images, signal, invoke: async () => reply({ ...recipe, frame: true }),
  });
  const first = initial.scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => b.center[1] - a.center[1])[0];
  const next = await generateApproval({
    instruction: 'Поменяй цвет верхнего деревянного фасада на жёлтый', previous: initial.spec, images: [], signal,
    invoke: async () => reply({ overrides: { [first.id]: { material: 'tint' } },
      materials: { tint: { color: '#eda629', texture: 'plain' } } }),
  });
  expect(next.spec.confirmedOverallDepth).toBe(532);
  const changed = next.scene.parts.filter(p => p.material === 'tint');
  expect(changed).toHaveLength(5);
  expect(changed.every(p => p.motion === first.motion && !p.role)).toBe(true);
  expect(next.scene.materials.tint).toMatchObject({ color: '#eda629', texture: 'wood' });
  expect(next.scene.parts.filter(p => !changed.includes(p))).toEqual(initial.scene.parts.filter(p =>
    p.id !== first.id && !p.id.startsWith(first.motion + '.frame.')));
});

test('для фото без названия берём из индекса краткие обезличенные данные без второго вызова', async () => {
  const card = (width: number, completed = true): ConstructionCard => ({
    id: 'testing-' + width, family: 'Тумба', source: 'private-source', pattern: 'private-pattern',
    completed, examples: 1, coverage: 'panels', kind: 'b3d', scope: 'model', width, height: 632, depth: 412,
    boxes: [{ role: 'Полка', stock: 'ЛДСП', thickness: 16, min: [0, 0, 0], max: [width, 16, 412], rectangular: true, edges: 1, cuts: 0 }],
    tags: [], materials: ['ЛДСП'],
  });
  vi.stubEnv('PERO_CONSTRUCTION_INDEX', 'mock');
  vi.mocked(constructionIndex).mockResolvedValueOnce([card(543, false), card(1987), card(545)]);
  const calls: ModelCall[] = [];
  await generateApproval({
    instruction: 'По фото, ширина 543 мм', images, signal,
    invoke: async call => { calls.push(call); return reply(recipe); },
  });
  expect(calls).toHaveLength(1);
  const request = JSON.stringify(calls[0].messages);
  expect(request).toContain('Аналоги PERO');
  expect(request).toContain('[545,632,412]');
  expect(request).toContain('Полка');
  expect(request).not.toMatch(/private-|1987|543,632|testing-/u);
});

test('оценка глубины по фото требует вопроса о габарите даже при вопросах о конструкции', async () => {
  const result = await generateApproval({
    instruction: 'Ширина 900 мм, высота 850 мм', images, signal,
    invoke: async () => reply({ ...recipe, questions: ['Оставляем внутреннюю полку?'],
      assumptions: ['Наполнение предположительное.'], dimensionSources: { depth: 'confirmed' } }),
  });
  expect(result.spec.confirmedOverallDepth).toBeUndefined();
  expect(result.scene.dimensionSources.depth).toBe('assumed');
  expect(result.scene.questions.join(' ')).toMatch(/глубин[^?]*\?/iu);
  expect(result.scene.questions).toContain('Оставляем внутреннюю полку?');
});

test.each([
  ['ответ с посторонними полями', reply({ ...recipe, force: true })],
  ['лишние движения', reply({ ...recipe, bands: [{ columns: [{ type: 'drawers', count: 33 }] }] })],
  ['чрезмерный JSON', { role: 'assistant', content: ' '.repeat(525_000) + JSON.stringify(recipe) }],
  ['чрезмерная вложенность', reply({ ...recipe, bands: '['.repeat(32).split('').reduce<unknown>(value => [value], 0) })],
  ['полная схема вместо наблюдения', reply({ spec: recipe })],
] as const)('при ошибке «%s» нет готовой модели и скрытых повторов', async (title, message) => {
  const invoke = vi.fn(async () => message);
  const error = await generateApproval({ instruction: 'Построй тумбу', images, signal, invoke }).catch((e: unknown) => e);
  expect(error).toMatchObject({ statusCode: 502 });
  if (title === 'чрезмерный JSON') expect(String(error)).toMatch(/спецификац.*512 КиБ/iu);
  expect(String(error)).not.toMatch(/три попытки/iu);
  expect(invoke).toHaveBeenCalledTimes(1);
});

test('поздний ответ по фото после 300 секунд не становится готовой моделью', async () => {
  const time = vi.spyOn(Date, 'now').mockReturnValue(1200);
  try {
    await expect(generateApproval({
      instruction: 'Построй тумбу', images, signal,
      invoke: async () => { time.mockReturnValue(301_200); return reply(recipe); },
    })).rejects.toMatchObject({ statusCode: 503, message: expect.stringMatching(/время/iu) });
  } finally { time.mockRestore(); }
});

test('любой флаг кроме 1 оставляет прежнюю схему, профиль и поведение', async () => {
  vi.stubEnv('PERO_APPROVAL3D_COMPACT', 'true');
  const spec = { name: 'Шкаф', size: [851, 1312, 516], cabinets: [{ id: 'unit', sections: [{ rows: [{ kind: 'door' }] }] }] };
  const calls: ModelCall[] = [];
  const result = await generateApproval({
    instruction: 'Шкаф', images, signal,
    invoke: async call => { calls.push(call); return reply({ spec }); },
  });
  expect(calls[0]).toMatchObject({ goProfile: { effort: 'max' }, outputValidator: { operation: 'approval3d_design' } });
  expect(result.spec).toMatchObject(spec);
});

test('стол с тумбой и возвратом учитывает общую глубину по внешнему контуру', async () => {
  const result = await generateApproval({
    instruction: 'Стол с тумбой и ящиками. Полная глубина 1260 мм, ширина 1830 мм',
    images, signal, invoke: async () => reply({
      ...recipe, kind: 'desk', name: 'Стол', size: [1710, 758, 1150],
      desk: { pedestal: 'right', support: 'metal', pedestalWidth: 363, wing: 'right', wingWidth: 482, topDepth: 660, bevel: 45, rail: true },
    }),
  });
  expect(result.spec.confirmedOverallDepth).toBe(1260);
  expect(result.scene.size).toEqual([1830, 758, 1260]);
  expect(result.scene.parts.some(p => p.outline && p.outline.length >= 6)).toBe(true);
  expect(result.scene.motions.filter(m => m.kind === 'slide')).toHaveLength(3);
  expect(checkApproval(result.spec)).toEqual(result);
});

test('цвет вместе с рамкой получает декор из того же материала, другие детали остаются прежними', async () => {
  const { spec, scene } = await generateApproval({
    instruction: 'Тумба с орнаментом без дверей', images, signal,
    invoke: async () => reply({ ...recipe, frame: true, ornament: 'diamond', handleAt: 'top' }),
  });
  const invoke = vi.fn(async () => reply({}));
  const next = await generateApproval({
    instruction: 'Перекрась только фасад верхнего ящика в #552a13', previous: spec, images, signal, invoke,
  });
  expect(invoke).not.toHaveBeenCalled();
  const top = scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => b.center[1] - a.center[1])[0];
  const changed = next.scene.parts.filter(p => next.scene.materials[p.material].color === '#552a13');
  expect(changed.map(p => p.id)).toEqual(scene.parts.filter(p => p.motion === top.motion && p.material === top.material).map(p => p.id));
  expect(changed).toHaveLength(6);
});

test('неверный ответ при смене цвета отклоняется без повторных вызовов и записи новой редакции', async () => {
  const { spec, scene } = await generateApproval({
    instruction: 'По фото', images, signal, invoke: async () => reply(recipe),
  });
  const invoke = vi.fn(async () => reply({ overrides: { 'unknown.face': { material: 'black' } } }));
  await expect(generateApproval({
    instruction: 'Поменяй цвет верхнего фасада на жёлтый', previous: spec, images, signal, invoke,
  })).rejects.toMatchObject({ statusCode: 502 });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(checkApproval(spec).scene).toEqual(scene);
});

test('явное отсутствие ящиков и дверок оставляет открытые ячейки без движений', async () => {
  const result = await generateApproval({
    instruction: 'Открытый стеллаж. Дверей и ящиков нет', images, signal,
    invoke: async () => reply({ ...recipe, name: 'Стеллаж', bands: [{ columns: [{ type: 'open', count: 3 }] }] }),
  });
  expect(result.scene.motions).toEqual([]);
});

test('отсутствие ручек не отменяет требование выдвижных ящиков', async () => {
  await expect(generateApproval({
    instruction: 'Тумба без ручек с ящиками', images, signal,
    invoke: async () => reply({ ...recipe, handle: 'none', bands: [{ columns: [{ type: 'panel' }] }] }),
  })).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/открыван/iu) });
});

test.each(['0', '1'])('жёсткая остановка зависшего провайдера и освобождение таймера, флаг %s', async mode => {
  vi.useFakeTimers();
  vi.stubEnv('PERO_APPROVAL3D_COMPACT', mode);
  try {
    let finish!: (message: ProviderMessage) => void;
    const invoke = vi.fn((_call: ModelCall) => new Promise<ProviderMessage>(resolve => { finish = resolve; }));
    const settled = vi.fn();
    const pending = generateApproval({ instruction: 'По фото', images, signal, invoke }).catch(settled);
    await vi.advanceTimersByTimeAsync(299_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 503, message: expect.stringMatching(/время/iu) }));
    const request = invoke.mock.calls[0][0];
    expect(request.signal?.aborted).toBe(true);
    expect(request.outputValidator?.validate(reply(recipe))).toBe(false);
    finish(reply({}));
    await pending;
    await vi.runAllTimersAsync();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

test('при внешней отмене зависший провайдер не удерживает запрос и таймер', async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const invoke = vi.fn((_call: ModelCall) => new Promise<ProviderMessage>(() => {}));
    const settled = vi.fn();
    void generateApproval({ instruction: 'По фото', images, signal: controller.signal, invoke }).catch(settled);
    await vi.advanceTimersByTimeAsync(15);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 503, message: expect.stringMatching(/отмен/iu) }));
    expect(invoke.mock.calls[0][0].signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await generateApproval({ instruction: 'По фото', images, signal, invoke: async () => reply(recipe) });
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

const supported = { ...recipe, base: 'feet' };
test.each([
  ['Комод с тремя ящиками', { bands: [{ columns: [{ type: 'drawers', count: 2 }] }] }],
  ['Тумба с 3 ящиками и ручками-скобами на четырёх ножках', { handle: 'none' }],
  ['Тумба с ящиками на четырёх ножках', { base: 'none' }],
  ['Шкаф с двумя дверцами', { bands: [{ columns: [{ type: 'right' }] }] }],
  ['Тумба без ящиков и дверок', {}],
  ['Комод без ручек', {}],
  ['Тумба, у ящиков нет ручек', { handle: 'none', bands: [{ columns: [{ type: 'panel' }] }] }],
  ['Выдвижные ящики с ручками-скобами', { handle: 'knob' }],
  ['На трёх ногах', {}],
  ['Габарит 816 × 986 × 502 мм', { size: [{}, null, '?'] }],
] as const)('нет модели при нарушении условий «%s»', async (instruction, patch) => {
  const invoke = vi.fn(async () => reply({ ...supported, ...patch }));
  await expect(generateApproval({ instruction, images, signal, invoke })).rejects.toMatchObject({ statusCode: 502 });
  expect(invoke).toHaveBeenCalledTimes(1);
});

test.each([
  ['Комод с 3 ящиками и ручками-скобами на четырёх ножках', supported],
  ['У ящиков нет ручек', { ...recipe, handle: 'none' }],
  ['Шкаф без ящиков с двумя створками', { ...recipe, bands: [{ columns: [{ type: 'pair' }] }] }],
] as const)('при соблюдении условий «%s» сохраняем модель', async (instruction, value) => {
  const result = await generateApproval({ instruction, images, signal, invoke: async () => reply(value) });
  expect(result.scene.parts.length).toBeGreaterThan(0);
});

test('для импортированной модели с произвольным id фасада остаётся правка через общий контракт', async () => {
  const previous = {
    name: 'Панель', size: [701, 430, 18],
    parts: [{ id: 'front', name: 'Фасад', size: [701, 430, 18], material: 'oak', min: [0, 0, 0] }],
  };
  const invoke = vi.fn(async (_call: ModelCall) => reply({ overrides: { front: { material: 'black' } } }));
  const next = await generateApproval({ instruction: 'Поменяй цвет фасада на чёрный', images: [], previous, signal, invoke });
  expect(next.scene.materials[next.scene.parts[0].material]).toEqual({ color: '#2c2d30', texture: 'wood' });
  expect(invoke.mock.calls[0][0].outputValidator?.operation).toBe('approval3d_design');
});

test('при двух одинаковых верхних ящиках уточняем сторону до вызова ИИ', async () => {
  const column = { type: 'drawers', count: 2 };
  const { spec } = await generateApproval({ instruction: 'Тумба', images, signal,
    invoke: async () => reply({ ...recipe, bands: [{ columns: [column, column] }] }) });
  const invoke = vi.fn(async () => reply({ overrides: { 'unit.b1.s1.r2.face': { material: 'black' } } }));
  await expect(generateApproval({ instruction: 'Перекрась верхний фасад ящика в #112233', images, previous: spec, signal, invoke }))
    .rejects.toMatchObject({ statusCode: 422 });
  expect(invoke).not.toHaveBeenCalled();
});

test.each(['#a66331', '#203040'])('не принимаем неизменившийся или посторонний цвет при запросе %s', async color => {
  const { spec, scene } = await generateApproval({ instruction: 'Тумба', images, signal, invoke: async () => reply(recipe) });
  const first = scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => b.center[1] - a.center[1])[0];
  const invoke = vi.fn(async () => reply({ overrides: { [first.id]: { material: 'black' } } }));
  await expect(generateApproval({ instruction: 'Перекрась верхний фасад в ' + color + (color === '#203040' ? ' пожалуйста' : ''),
    previous: spec, images, signal, invoke })).rejects.toMatchObject({ statusCode: expect.any(Number) });
});

const cabinet = (depth: number) => ({
  name: 'Шкаф', size: [720, 870, depth],
  cabinets: [{ id: 'cab', handle: 'bar', sections: [{ rows: [{ kind: 'drawer', count: 3 }] }] }],
});

test('замер до фасада не отменяет полную глубину, новый полный замер заменяет прежний', async () => {
  const first = await generateApproval({ instruction: 'Глубина 465 мм', images, signal, invoke: async () => reply(recipe) });
  const invoke = vi.fn(async () => reply({ spec: cabinet(435) }));
  await expect(generateApproval({ instruction: 'Глубина 465 мм', images: [], previous: first.spec, signal, invoke }))
    .rejects.toMatchObject({ statusCode: 422 });
  const again = await generateApproval({ instruction: 'Глубина 465 мм', images: [], previous: first.spec, signal,
    invoke: async () => reply({ spec: first.spec }) });
  expect(again.scene.parts).toEqual(first.scene.parts);
  expect(again.spec.confirmedOverallDepth).toBe(465);
  expect(again.scene.size[2]).toBe(435);
  await expect(generateApproval({
    instruction: 'Глубина до фасада 480 мм', images: [], previous: { ...cabinet(435), confirmedOverallDepth: 465 }, signal,
    invoke: async () => reply({ spec: cabinet(480) }),
  })).rejects.toMatchObject({ statusCode: 422 });
  const updated = await generateApproval({
    instruction: 'Глубина с ручками 510 мм', images: [], previous: { ...cabinet(435), confirmedOverallDepth: 465 }, signal,
    invoke: async () => reply({ spec: cabinet(480) }),
  });
  expect(updated.spec.confirmedOverallDepth).toBe(510);
  expect(updated.scene.size[2]).toBe(480);
  expect(updated.answer).toContain('с ручками 510 мм');
});

test('при повторе полного замера нельзя принять глубину корпуса вместо полной', async () => {
  const { spec } = await generateApproval({ instruction: 'Глубина 465 мм', images, signal, invoke: async () => reply(recipe) });
  await expect(generateApproval({ instruction: 'Глубина 465 мм', images: [], previous: spec, signal,
    invoke: async () => reply({ spec: cabinet(465) }) })).rejects.toMatchObject({ statusCode: 502 });
});

test.each([
  'Глубина до фасада 435 мм, с ручками 465 мм',
  'Полная глубина 46,5 см. До плоскости фасадов 435 мм',
  'Глубина с учётом ручек 465 мм и до фасадов 435 мм',
])('два независимых замера «%s» проверяются вместе с учётом свеса крышки', async instruction => {
  const { spec, scene } = await generateApproval({ instruction, images, signal,
    invoke: async () => reply({ ...recipe, top: 'overhang', frame: true }) });
  expect(spec).toMatchObject({ confirmedFrontDepth: 435, confirmedOverallDepth: 465 });
  expect(scene.size[2]).toBe(449);
  expect(checkApproval(spec).scene).toEqual(scene);
  expect(() => checkApproval({ ...spec, confirmedFrontDepth: 449 })).toThrow(/фасад/iu);
  expect(() => checkApproval({ ...spec, confirmedOverallDepth: 495 })).toThrow(/ручк/iu);
  const tinted = await generateApproval({ instruction: 'Перекрась верхний фасад в #112233', previous: spec,
    images: [], signal, invoke: async () => reply({}) });
  expect(tinted.spec).toMatchObject({ confirmedFrontDepth: 435, confirmedOverallDepth: 465 });
});

test.each(['Глубина до фасада 439 мм, с ручками 420 мм', 'Глубина до фасада 439 мм, с ручками 450 мм'])(
  'при несовместимых замерах «%s» просим уточнить глубину', async instruction => {
    await expect(generateApproval({ instruction, images, signal, invoke: async () => reply(recipe) }))
      .rejects.toMatchObject({ message: expect.stringMatching(/уточните.*глубин|глубин.*уточните/iu) });
  });

test.each([
  'Сделай четыре ящика без ручек',
  'Добавь одну дверь над ящиками',
  'Добавь один выдвижной ящик',
  'Убери один ящик',
  'Сохрани три ящика без ручек',
  'Ящиков 4, ручек 4',
  'Замени скобы на ручки-кнопки',
])('при правке «%s» отклоняем неизменившуюся модель с тремя ящиками на скобах', async instruction => {
  const previous = cabinet(410);
  await expect(generateApproval({ instruction, previous, images: [], signal,
    invoke: async () => reply({ spec: previous }) })).rejects.toMatchObject({ statusCode: 502 });
});

const changeDrawers = (count: number, handle = 'bar') => ({
  ...cabinet(410), cabinets: [{ id: 'cab', handle, sections: [{ rows: [{ kind: 'drawer', count }] }] }],
});

test.each([
  ['Сделай четыре ящика без ручек', 4, 'none'],
  ['Добавь ещё два ящика', 5, 'bar'],
  ['Убери один ящик', 2, 'bar'],
  ['Ящиков четыре, ручек 4', 4, 'bar'],
  ['Замени скобы на ручки-кнопки', 3, 'knob'],
] as const)('учитываем требуемый результат правки «%s»', async (instruction, count, handle) => {
  const updated = await generateApproval({ instruction, previous: cabinet(410), images: [], signal,
    invoke: async () => reply({ spec: changeDrawers(count, handle) }) });
  expect(updated.scene.motions).toHaveLength(count);
});

const drawerHandles = (...handles: string[]) => ({
  ...cabinet(410), cabinets: [{ id: 'cab', sections: [{ rows: handles.map(handle => ({ kind: 'drawer', handle })) }] }],
});

test.each([
  ['Добавь ручки на все ящики', 'none', 'bar'],
  ['Убери все ручки у ящиков', 'bar', 'none'],
  ['Убери ручки', 'bar', 'none'],
] as const)('при правке «%s» проверяем каждую ручку, сохраняя ящики', async (instruction, from, to) => {
  const request = { instruction, previous: changeDrawers(3, from), images: [], signal };
  await expect(generateApproval({ ...request, invoke: async () => reply({ spec: drawerHandles(to, from, from) }) }))
    .rejects.toMatchObject({ statusCode: 502 });
  const result = await generateApproval({ ...request, invoke: async () => reply({ spec: changeDrawers(3, to) }) });
  expect(result.scene.motions).toHaveLength(3);
});

test.each([
  ['Комод, 2 ящика сверху, 2 ящика снизу', 4, 3],
  ['Слева два ящика и справа три ящика', 5, 4],
  ['Комод, сверху два ящика', 3, 1],
  ['Всего четыре ящика, сверху два ящика', 4, 5],
  ['Комод, по два ящика в каждой секции', 4, 1],
  ['По фото два ящика', 2, 3],
] as const)('локальное количество в задании «%s» не подменяет общее', async (instruction, valid, invalid) => {
  const run = (count: number) => generateApproval({ instruction, images, signal,
    invoke: async () => reply({ ...recipe, bands: [{ columns: [{ type: 'drawers', count }] }] }) });
  expect((await run(valid)).scene.motions).toHaveLength(valid);
  await expect(run(invalid)).rejects.toMatchObject({ statusCode: 502 });
});

test.each(['Ящиков 4, ручек 4', 'Ящиков четыре, ручек три', 'Ящиков 3, ручек 2'])(
  'числительное после названия узла задаёт количество «%s»', async instruction => {
    await expect(generateApproval({ instruction, images, signal, invoke: async () => reply(recipe) }))
      .rejects.toMatchObject({ statusCode: 502 });
  });


const straightDesk = {
  ...recipe, kind: 'desk', name: 'Стол с тумбой', size: [1430, 765, 710],
  desk: { pedestal: 'left', support: 'panel' },
};

test.each([
  ['Стол с правой тумбой и опорой из плиты', 'right', 'panel'],
  ['Стол с тумбой справа', 'right', 'panel'],
  ['Стол с двумя тумбами', 'both', 'none'],
  ['Стол без тумбы', 'none', 'legs'],
] as const)('проверяем сторону и число тумб по заданию «%s»', async (instruction, pedestal, support) => {
  const run = (input: unknown) => generateApproval({ instruction, images, signal, invoke: async () => reply(input) });
  const result = await run({ ...straightDesk, desk: { pedestal, support }, bands: pedestal === 'none' ? [] : recipe.bands });
  expect(result.scene.motions).toHaveLength(pedestal === 'none' ? 0 : pedestal === 'both' ? 6 : 3);
  await expect(run(straightDesk)).rejects.toMatchObject({
    statusCode: pedestal === 'both' ? 422 : 502, message: expect.stringMatching(/тумб/iu),
  });
});

test.each([['left', 1], ['both', 2]] as const)(
  'подсказка и проверка допускают стол без отдельной опоры с ручками внизу, pedestal=%s', async (pedestal, count) => {
    const calls: ModelCall[] = [];
    const { scene } = await generateApproval({ instruction: 'По фото', images, signal, invoke: async call => {
      calls.push(call);
      return reply({ ...straightDesk, desk: { pedestal, support: 'none' },
        bands: [{ columns: [{ type: 'left', handleAt: 'bottom' }] }] });
    } });
    expect(calls).toHaveLength(1);
    const faces = scene.parts.filter(p => p.id.endsWith('.face'));
    expect(faces).toHaveLength(count);
    expect(scene.parts.some(p => p.name === 'Опора из плиты')).toBe(false);
    for (const face of faces) {
      const handle = scene.parts.find(p => p.motion === face.motion && p.id.endsWith('.handle'));
      expect(handle?.center[1]).toBeLessThan(face.center[1]);
    }
    const prompt = (calls[0].messages[0] as { content: string }).content;
    expect(prompt).toMatch(/handleAt.*bottom.*нижн/iu);
    expect(prompt).toMatch(/pedestal="both".*support="none"/u);
    expect(prompt).toMatch(/отдельн.*опор.*не видн.*support="none"/iu);
  });

test.each(['Шкаф-купе с раздвижными дверями', 'Шкаф с раздвижными створками', 'Круглый стол с тумбой', 'Стол с овальной столешницей'])(
  'предупреждаем до вызова ИИ об отсутствии поддержки «%s»', async instruction => {
    const invoke = vi.fn(async () => reply(instruction.startsWith('Шкаф') ?
      { ...recipe, bands: [{ columns: [{ type: 'pair' }] }] } : straightDesk));
    await expect(generateApproval({ instruction, images, signal, invoke }))
      .rejects.toMatchObject({ statusCode: 422, message: expect.stringMatching(/раздвижн|кругл|овальн/iu) });
    expect(invoke).not.toHaveBeenCalled();
  });

test.each(['none', 'left'])('угловой стол с правым возвратом не допускает крыло %s', async wing => {
  const value = { ...straightDesk, desk: { ...straightDesk.desk, wing } };
  await expect(generateApproval({ instruction: 'Угловой стол с правым возвратом и тумбой', images, signal,
    invoke: async () => reply(value) })).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/возврат|столешниц/iu) });
});

test('правый возврат и круглые ручки на столе не запрещают построение', async () => {
  const value = { ...straightDesk, handle: 'knob', desk: { ...straightDesk.desk, wing: 'right' } };
  const result = await generateApproval({ instruction: 'Угловой стол с возвратом справа, тумба с круглыми ручками', images, signal,
    invoke: async () => reply(value) });
  expect(result.scene.parts.find(p => p.id === 'top')?.outline).toBeDefined();
});

test.each([
  'Глубина с ручками 465 мм, без ручек 435 мм',
  'Глубина 465 мм с ручками, 435 мм без ручек',
  'Глубина до фасада 435 мм, с ручками 465',
])('уточнение глубины «%s» не требует удалить ручки или изменить их число', async instruction => {
  const { scene, spec } = await generateApproval({ instruction, images, signal, invoke: async () => reply(recipe) });
  expect(scene.size[2]).toBe(435);
  expect(spec.confirmedOverallDepth).toBe(465);
});

test.each([
  'Глубина 490 мм до фасадов, 530 мм с ручками',
  'Глубина до фасада 490 мм, полная 530 мм',
  'Глубина до фасадов 49 см и 53 см с ручками',
])('различаем второй замер без повтора названия оси «%s»', async instruction => {
  const { spec } = await generateApproval({ instruction, images, signal, invoke: async () => reply({ ...recipe, top: 'overhang' }) });
  expect(spec).toMatchObject({ confirmedFrontDepth: 490, confirmedOverallDepth: 530 });
});

test('замеры всего стола перекрывают оценку модели, размеры тумбы и столешницы не подменяют габарит', async () => {
  const { scene, spec } = await generateApproval({
    instruction: 'Общая ширина стола 1600 мм, высота стола 740 мм, глубина стола 650 мм. Ширина тумбы 380 мм, глубина тумбы 540 мм. Высота столешницы 35 мм.',
    images, signal, invoke: async () => reply(straightDesk),
  });
  expect(scene.size).toEqual([1600, 740, 650]);
  expect(spec.confirmedOverallDepth).toBe(650);
  expect(scene.dimensionSources).toMatchObject({ width: 'confirmed', height: 'confirmed' });
});

test('размеры частей стола не фиксируют неподтверждённые размеры всего изделия', async () => {
  const { scene, spec } = await generateApproval({
    instruction: 'Стол с тумбой. Ширина тумбы 380 мм, глубина тумбы 540 мм. Высота столешницы 35 мм.',
    images, signal, invoke: async () => reply(straightDesk),
  });
  expect(scene.size).toEqual(straightDesk.size);
  expect(spec.confirmedOverallDepth).toBeUndefined();
  expect(scene.dimensionSources).toEqual({ width: 'assumed', height: 'assumed', depth: 'assumed' });
});


test.each([
  'Только верхние фасады #112233',
  'Левые фасады #112233, правые #ff00ff',
  'Не крась фасады #112233',
  'Все фасады #112233, кроме нижних',
])('частное или отрицательное указание «%s» не меняет цвет всех фасадов', async instruction => {
  const { scene } = await generateApproval({ instruction, images, signal, invoke: async () => reply(recipe) });
  expect(scene.materials.front.color).toBe(recipe.colors.front);
});

test.each(['Цвет всех фасадов #123abc', 'Перекрась фасады в #123abc'])(
  'общий цвет по заданию «%s» важнее оценки ИИ, фактура и соседние материалы сохраняются', async instruction => {
  const { scene } = await generateApproval({
    instruction, images, signal,
    invoke: async () => reply({ ...recipe, frame: true, colors: { ...recipe.colors, body: '#a5b287' } }),
  });
  const panels = scene.parts.filter(p => p.id.endsWith('.face') || p.id.includes('.frame.'));
  expect(panels).toHaveLength(15);
  for (const part of panels) expect(scene.materials[part.material]).toMatchObject({ color: '#123abc', texture: 'wood' });
  expect(scene.materials.body.color).toBe('#a5b287');
});

test('общая перекраска охватывает все полосы с сохранением их фактуры и кнопок', async () => {
  const value = { ...recipe, handle: 'knob', handleCount: 2, bands: [
    { columns: [{ type: 'drawers', count: 2 }], colors: { front: '#324567' }, frontWood: false, frame: true },
    { columns: [{ type: 'drawers' }], colors: { front: '#876543' }, handleCount: 1, frontWood: true },
  ] };
  const run = (instruction: string) => generateApproval({ instruction, images, signal, invoke: async () => reply(value) });
  const initial = await run('Три ящика. Всего пять ручек-кнопок');
  const updated = await run('Цвет всех фасадов #112233');
  for (const [material, color, texture] of [['front.b1', '#324567', 'plain'], ['front.b2', '#876543', 'wood']]) {
    expect(initial.scene.materials[material]).toMatchObject({ color, texture });
    expect(updated.scene.materials[material]).toMatchObject({ color: '#112233', texture });
  }
  const knobs = (scene: typeof updated.scene) => scene.parts.filter(p => p.id.endsWith('.handle'));
  expect(knobs(updated.scene)).toHaveLength(5);
  expect(knobs(updated.scene)).toEqual(knobs(initial.scene));
});

test.each(['На каждом ящике по две ручки-кнопки', 'Три ящика с двумя ручками-кнопками на каждом',
  'По две ручки-кнопки на каждом ящике'])(
  'число кнопок в просьбе «%s» относится к одному ящику', async instruction => {
    const run = (handleCount: number) => generateApproval({ instruction, images, signal, invoke: async () =>
      reply({ ...recipe, handle: 'knob', handleCount }) });
    expect((await run(2)).scene.motions).toHaveLength(3);
    await expect(run(1)).rejects.toMatchObject({ statusCode: 502 });
  });

test.each(['фактуру оставь как есть', 'текстуру сохрани', 'материал не меняй'])(
  'при просьбе «%s» проверяем заданный код цвета независимо от порядка слов', async note => {
    const { spec, scene } = await generateApproval({ instruction: 'По фото', images, signal, invoke: async () => reply(recipe) });
    const first = scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => b.center[1] - a.center[1])[0];
    const request = { instruction: 'Перекрась верхний фасад в #112233, ' + note, previous: spec, images, signal };
    const update = (color: string) => generateApproval({ ...request, invoke: async () => reply({
      overrides: { [first.id]: { material: 'paint' } }, materials: { paint: { color, texture: 'plain' } },
    }) });
    await expect(update('#abcdef')).rejects.toMatchObject({ statusCode: 502 });
    const changed = await update('#112233');
    expect(changed.scene.materials.paint).toMatchObject({ color: '#112233', texture: 'wood' });
  });


test.each([true, false])('вид ручек проверяется на соответствующем подвижном узле, совпадение %s', async correct => {
  const request = generateApproval({
    instruction: 'Два ящика с ручками-скобами и дверь без ручки', images, signal,
    invoke: async () => reply({ ...recipe, bands: [{ columns: [
      { type: 'drawers', count: 2, handle: correct ? 'bar' : 'none' },
      { type: 'right', handle: correct ? 'none' : 'bar' },
    ] }] }),
  });
  if (correct) expect((await request).scene.motions).toHaveLength(3);
  else await expect(request).rejects.toMatchObject({ statusCode: 502 });
});

test.each([
  ['Стол 1400x760x590 мм', [1400, 760, 590]],
  ['Стол 170 × 75 × 61 см', [1700, 750, 610]],
  ['Стол 1630х730х585 мм', [1630, 730, 585]],
  ['Стол 1400 × 570 × 760 мм (Ш × Г × В)', [1400, 760, 570]],
  ['Стол 1480x760x620 мм. Размер столешницы 1480x30x620 мм', [1480, 760, 620]],
] as const)('три габарита стола «%s» имеют приоритет над моделью', async (instruction, size) => {
  const { scene, spec } = await generateApproval({ instruction, images, signal, invoke: async () => reply(straightDesk) });
  expect(scene.size).toEqual(size);
  expect(scene.dimensionSources).toMatchObject({ width: 'confirmed', height: 'confirmed' });
  expect(spec.confirmedOverallDepth).toBe(size[2]);
});

test.each(['Стол. Размер столешницы 1600х36х610 мм', 'Стол с тумбой. Тумба 425×650×500 мм', 'Стол. Размер царги 970x215x18 мм'])(
  'три размера детали «%s» не подменяют габарит стола', async instruction => {
    const { scene } = await generateApproval({ instruction, images, signal, invoke: async () => reply(straightDesk) });
    expect(scene.size).toEqual(straightDesk.size);
    expect(scene.dimensionSources).toEqual({ width: 'assumed', height: 'assumed', depth: 'assumed' });
  });

const doors = { ...recipe, bands: [{ columns: [{ type: 'pair' }] }] };
test.each([
  ['Шкаф с двумя дверцами, на фото не видно, есть ли за ними ящики', doors],
  ['Тумба. По фото неясно, есть ли ящики', doors],
  ['Шкаф. За дверями есть ящики?', doors],
  ['Шкаф с парой дверок. Возможно, внутри есть ящики', doors],
  ['На фото видны два ящика, нижняя часть закрыта', recipe],
  ['Низ не попал в кадр. Видно два ящика с ручками', recipe],
] as const)('вопрос или неполный ракурс «%s» не задаёт точное количество узлов', async (instruction, value) => {
  const model = await generateApproval({ instruction, images, signal, invoke: async () => reply(value) });
  expect(model.scene.motions.length).toBeGreaterThan(0);
});

test.each(['Шкаф с двумя дверцами, по фото неясно, есть ли ящики', 'Виден только верх, но сделай четыре ящика'])(
  'явное требование «%s» сохраняется рядом с сомнением', async instruction => {
    await expect(generateApproval({ instruction, images, signal, invoke: async () => reply(recipe) })).rejects.toMatchObject({ statusCode: 502 });
  });


test('видимые узлы при неполном ракурсе задают нижнюю границу', async () => {
  const value = { ...recipe, bands: [{ columns: [{ type: 'drawers', count: 1 }] }] };
  await expect(generateApproval({ instruction: 'Видно два ящика, низ скрыт', images, signal, invoke: async () => reply(value) }))
    .rejects.toMatchObject({ statusCode: 502 });
});

test('пример синтаксиса из запроса проходит полную проверку и описывает правила материалов и скосов', async () => {
  const calls: ModelCall[] = [];
  const result = await generateApproval({ instruction: 'По фото', images, signal, invoke: async call => {
    calls.push(call);
    const system = (call.messages[0] as { content: string }).content;
    const example = system.split('\n').find(line => line.startsWith('{'));
    return reply(example ? JSON.parse(example) : {});
  } });
  expect(calls).toHaveLength(1);
  expect(checkApproval(result.spec)).toEqual(result);
  const prompt = (calls[0].messages[0] as { content: string }).content;
  const keys = prompt.match(/в корне допустимы только ключи ([\w, ]+)\./iu)?.[1].split(', ');
  expect(keys?.sort()).toEqual([
    'name', 'kind', 'size', 'bands', 'colors', 'wood', 'base', 'baseHeight', 'top', 'handle', 'handleCount', 'handleAt',
    'frame', 'sideFrame', 'ornament', 'sideOrnament', 'cornerOrnament', 'desk', 'view', 'assumptions', 'questions',
  ].sort());
  expect(prompt).toMatch(/значен.*не.*ключ/iu);
  expect(prompt).toMatch(/ornament.*diamond/iu);
  expect(prompt).toMatch(/полос.*colors.*front.*frontWood/iu);
  expect(prompt).toMatch(/handleCount.*ящик.*2.*knob/iu);
  expect(prompt).toMatch(/прям.*pedestalHeight.*тумб/iu);
  expect(prompt).toMatch(/только внутри desk.*wing.*support/iu);
  expect(prompt).toMatch(/assumptions.*скрыт.*опор/iu);
  expect(prompt).toMatch(/questions.*одним.*подтверд/iu);
  expect(prompt).toMatch(/пояснени.*чисел/iu);
  expect(prompt).toContain('["inside","front"]');
  expect(prompt).toMatch(/bevel.*outerBevel.*мм/iu);
  expect(prompt).toMatch(/швами/iu);
  expect(prompt).toMatch(/рамк.*кромк|кромк.*рамк/iu);
  expect(prompt).toMatch(/только.*kind.*desk/iu);
  expect(prompt).toMatch(/размер.*пример|пример.*размер/iu);
});

test.each([
  ['корпус без параметров стола', { ...recipe, desk: { pedestal: 'none', wing: 'none', support: 'none', rail: false } }, recipe],
  ['стол без скосов', { ...straightDesk, desk: { ...straightDesk.desk, bevel: false, outerBevel: false } }, straightDesk],
] as const)('эквивалентные пустые значения не требуют повторного запроса, %s', async (_title, input, canonical) => {
  const invoke = vi.fn(async () => reply(input));
  const result = await generateApproval({ instruction: 'По фото', images, signal, invoke });
  const expected = await generateApproval({ instruction: 'По фото', images, signal, invoke: async () => reply(canonical) });
  expect(result).toEqual(expected);
  expect(invoke).toHaveBeenCalledTimes(1);
});

test.each([['дуб'], ['inside,front'], ['#AA7788'], [{ material: 'front' }]])(
  'исправляем только список фактур, не передаём некорректное значение %j и не меняем геометрию', async invalid => {
    const calls: ModelCall[] = [];
    const result = await generateApproval({ instruction: 'По фотографии', images, signal, invoke: async call => {
      calls.push(call);
      const message = reply(calls.length === 1 ? { ...recipe, wood: [invalid] } : { wood: ['front'] });
      if (!call.outputValidator?.validate(message)) throw Object.assign(new Error('Ошибка данных'), { code: 'MODEL_INVALID' });
      return message;
    } });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ deadline: calls[0].deadline, session: calls[0].session, goProfile: calls[0].goProfile,
      stage: 'planning', jsonObject: true });
    const correction = JSON.stringify(calls[1].messages);
    expect(correction).toContain('data:image/jpeg;base64,');
    expect(correction).toMatch(/wood.*body.*front.*top.*inside.*handle.*base/iu);
    expect(correction).not.toContain('bands');
    expect(correction).not.toContain(typeof invalid === 'string' ? invalid : 'material');
    const baseline = await generateApproval({ instruction: 'По фотографии', images, signal, invoke: async () => reply(recipe) });
    expect(result).toEqual(baseline);
  });

test('одной поправкой уточняем неизвестный материал и длину скоса, сохраняя исходные движения', async () => {
  const desk = { ...straightDesk.desk, wing: 'right', topDepth: 410, outerBevel: false, bevel: true };
  const calls: ModelCall[] = [];
  const result = await generateApproval({ instruction: 'По фото', images, signal, invoke: async call => {
    calls.push(call);
    return reply(calls.length === 1 ? { ...straightDesk, wood: ['дуб'], desk } : { wood: ['body'], desk: { bevel: 36 } });
  } });
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(calls[1].messages)).toMatch(/desk\.bevel.*мм/iu);
  expect(result.scene.materials.body).toMatchObject({ texture: 'wood' });
  expect(result.scene.motions).toHaveLength(3);
  expect(result.scene.parts.find(p => p.id === 'top')?.outline).toBeDefined();
});

test('наличие опоры стола у корпуса требует явного подтверждения отсутствия стола', async () => {
  const calls: ModelCall[] = [];
  const result = await generateApproval({ instruction: 'По фото', images, signal, invoke: async call => {
    calls.push(call);
    return reply(calls.length === 1 ? { ...recipe, desk: { pedestal: 'none', wing: 'none', support: 'panel', rail: false } } : { desk: {} });
  } });
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(calls[1].messages)).toContain('desk');
  expect(result.scene.motions).toHaveLength(3);
});

test.each([{ wood: ['SECRET_VALUE'] }, { wood: ['front'], size: [800, 700, 500] }, {}])(
  'повторно неверная или избыточная поправка %j не заменяет весь объект и не раскрывается гостю', async patch => {
    const invoke = vi.fn(async () => reply(invoke.mock.calls.length === 1 ? { ...recipe, wood: ['SECRET_VALUE'] } : patch));
    const error = await generateApproval({ instruction: 'По фото', images, signal, invoke }).catch((e: unknown) => e);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(error).toMatchObject({ statusCode: 502, message: expect.stringMatching(/фактур|материал/iu) });
    expect(String(error)).not.toMatch(/SECRET_VALUE|wood|desk|bands|JSON/u);
  });

test('коррекция не превращает стол с тумбой в самостоятельный корпус', async () => {
  const calls: ModelCall[] = [];
  const input = { ...recipe, desk: { pedestal: 'none', wing: 'none', support: 'panel', rail: false } };
  const error = await generateApproval({
    instruction: 'Стол 1400x760x590 мм с тумбой и опорой из плиты', images, signal, invoke: async call => {
      calls.push(call);
      return reply(calls.length === 1 ? input : { desk: {} });
    },
  }).catch((e: unknown) => e);
  expect(error).toMatchObject({ statusCode: 502, message: expect.stringMatching(/стол/iu) });
  expect(calls).toHaveLength(1);
});

test.each([
  ['Сделай прямой письменный стол', recipe],
  ['Повтори по фотографии тумбу с широкой столешницей', straightDesk],
  ['Комод с полкой для настольной лампы', straightDesk],
  ['На фото стол с тумбой. Выдели только левую тумбу стола', straightDesk],
  ['Покажи отдельно тумбу под столом', straightDesk],
  ['Стол с тумбой и опорой из плиты', { ...straightDesk, bands: [], desk: { pedestal: 'none', support: 'panel' } }],
] as const)('вид изделия из задания «%s» проверяем до попытки скорректировать ответ', async (instruction, input) => {
  const invoke = vi.fn(async () => reply({ ...input, wood: ['дуб'] }));
  await expect(generateApproval({ instruction, images, signal, invoke }))
    .rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/стол|корпус|тумб/iu) });
  expect(invoke).toHaveBeenCalledTimes(1);
});

test.each([
  ['Выдели только тумбу стола. Ширина тумбы 425 мм', recipe, 425],
  ['На фото стол с тумбой. Смоделируй только тумбу', recipe, 720],
  ['Тумба с широкой столешницей', recipe, 720],
  ['Тумба под письменным столом', recipe, 720],
  ['Стол с тумбой и опорой из плиты', straightDesk, 1430],
] as const)('отделяем запрошенный объект от соседних деталей в задании «%s»', async (instruction, input, width) => {
  const result = await generateApproval({ instruction, images, signal, invoke: async () => reply(input) });
  expect(result.scene.size[0]).toBe(width);
});

test.each([
  ['Дверцы и ящики, если видны на фото', doors],
  ['Дверцы и ящики, если видны на фото', recipe],
  ['Если видны на снимке, добавь ящики', doors],
  ['Шкаф с двумя дверцами, ящики только если видны', doors],
] as const)('условная видимость не требует скрытых узлов «%s»', async (instruction, input) => {
  const result = await generateApproval({ instruction, images, signal, invoke: async () => reply(input) });
  expect(result.scene.motions.length).toBeGreaterThan(0);
});

test('условная видимость ящиков не отменяет требование двух дверей', async () => {
  await expect(generateApproval({ instruction: 'Шкаф с двумя дверцами, ящики только если видны', images, signal,
    invoke: async () => reply(recipe) })).rejects.toMatchObject({ statusCode: 502 });
});

const wingDesk = {
  ...straightDesk, name: 'Письменный стол', size: [1775, 816, 1120], handle: 'none',
  desk: { pedestal: 'left', support: 'metal', wing: 'left', rail: true },
};
const crossDesk = {
  ...straightDesk, size: [1680, 770, 1230],
  desk: { perpendicular: true, pedestal: 'left', support: 'splayed', wing: 'none', rail: true,
    pedestalWidth: 415, pedestalHeight: 610, topDepth: 685, topInset: 85, thickness: 33 },
};
const frontRight = { ...straightDesk, desk: { pedestal: 'right', support: 'metal' } };
const crossRight = { ...crossDesk, desk: { ...crossDesk.desk, pedestal: 'right' } };
const noPedestal = { ...straightDesk, desk: { support: 'metal' }, bands: [] };

test.each([
  ['Стол без поперечной тумбы', noPedestal],
  ['Стол без перпендикулярной тумбы', noPedestal],
  ['Стол без поперечной тумбы, с обычной тумбой справа', frontRight],
  ['Стол с обычной прямой тумбой справа, ящики выезжают прямо вперёд', frontRight],
  ['Стол с тумбой справа, ящики выдвигаются вперёд', frontRight],
] as const)('учитываем явное исключение поперечной тумбы в задании «%s»', async (instruction, valid) => {
  const run = (input: unknown) => generateApproval({ instruction, images, signal, invoke: async () => reply(input) });
  expect((await run(valid)).scene.size).toEqual(valid.size);
  await expect(run(crossRight)).rejects.toMatchObject({ statusCode: 502 });
});

test('для необычно глубоких ящиков проверяем ориентацию с сотрудником, сохраняя замеры', async () => {
  const value = { ...wingDesk, desk: { ...wingDesk.desk, wingWidth: 575, pedestalWidth: 480, topDepth: 640 },
    bands: [{ columns: [{ type: 'drawers', count: 2 }, { type: 'pair' }, { type: 'open' }] }] };
  const invoke = vi.fn(async () => reply(value));
  const { scene, spec, answer } = await generateApproval({ instruction: 'Стол 1850×760×1550 мм по фото', images, signal, invoke });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(scene.size).toEqual([1850, 760, 1550]);
  expect(spec.confirmedOverallDepth).toBe(1550);
  expect(answer).toMatch(/глубин.*ящик.*ширин/iu);
  expect(scene.questions.filter(q => /ящик.*вперёд.*вбок/iu.test(q))).toHaveLength(1);
  const ordinary = await generateApproval({ instruction: 'Стол по фото', images, signal, invoke: async () => reply(wingDesk) });
  expect(ordinary.answer).not.toMatch(/ящик.*вперёд.*вбок/iu);
});


test.each(['left', 'right'])('угловой стол с поперечной тумбой %s сохраняет прямую столешницу', async pedestal => {
  const calls: ModelCall[] = [];
  const { scene } = await generateApproval({ instruction: 'Угловой стол с поперечной тумбой и ящиками', images, signal,
    invoke: async call => {
      calls.push(call);
      return reply({ ...crossDesk, desk: { ...crossDesk.desk, pedestal } });
    } });
  expect(calls).toHaveLength(1);
  const top = scene.parts.find(p => p.id === 'top')!;
  expect(top.size).toEqual([1595, 33, 685]);
  expect(top.outline).toBeUndefined();
  expect(scene.parts.find(p => p.id === pedestal + '.lid')?.size).toEqual([415, 18, 1230]);
  const prompt = (calls[0].messages[0] as { content: string }).content;
  expect(prompt).toMatch(/splayed.*наклонн/iu);
  expect(prompt).toMatch(/perpendicular=true.*wing="none".*flush/iu);
  expect(prompt).toMatch(/pedestalWidth.*фасад.*pedestalHeight.*topInset/iu);
  expect(prompt).toMatch(/columns.*глядя.*тумб/iu);
});

test('перенос вынесенных размеров поперечной тумбы не требует повторной генерации', async () => {
  const { pedestalHeight, topInset, ...desk } = crossDesk.desk;
  const invoke = vi.fn(async () => reply({ ...crossDesk, desk, pedestalHeight, topInset }));
  const result = await generateApproval({ instruction: 'Стол с тумбой поперёк', images, signal, invoke });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(result.scene.parts.find(p => p.id === 'top')?.size[0]).toBe(crossDesk.size[0] - topInset);
});

test.each([
  ['Стол с поперечной тумбой', straightDesk],
  ['Стол с тумбой поперёк', wingDesk],
  ['Стол с правой поперечной тумбой', crossDesk],
  ['Стол с Г-образной столешницей', crossDesk],
  ['Стол с левым возвратом', crossDesk],
  ['Стол с поперечной тумбой, глубина до фасадов 550 мм', crossDesk],
] as const)('не подменяем конструкцию или замер в задании «%s»', async (instruction, input) => {
  await expect(generateApproval({ instruction, images, signal, invoke: async () => reply(input) }))
    .rejects.toMatchObject({ statusCode: 502 });
});

test.each([{ depthToBody: true }, { depthToFront: true }, { frontDepth: 530 }, { topInset: 120 }])(
  'конфликтующий замер %j не теряется при сборке поперечной тумбы', async patch => {
    await expect(generateApproval({ instruction: 'Стол по фото', images, signal,
      invoke: async () => reply({ ...crossDesk, ...patch }) })).rejects.toMatchObject({ statusCode: 502 });
  });

test('наклонные опоры применимы и к прямому столу без тумбы', async () => {
  const result = await generateApproval({ instruction: 'Прямой стол без тумбы на наклонных металлических ножках', images,
    signal, invoke: async () => reply({ ...straightDesk, bands: [], desk: { support: 'splayed' } }) });
  expect(result.scene.parts.filter(p => p.name === 'Узел опоры')).toHaveLength(2);
});

const deskMeasures = { pedestalWidth: 395, thickness: 41, wingWidth: 515, topDepth: 552, bevel: 27, outerBevel: 43 };

test('вынесенные наружу размеры и совпадающие дубли однозначно относятся к столу', async () => {
  const request = { instruction: 'Письменный стол с тумбой и левым возвратом', images, signal };
  const expected = await generateApproval({ ...request,
    invoke: async () => reply({ ...wingDesk, desk: { ...wingDesk.desk, ...deskMeasures } }),
  });
  const calls: ModelCall[] = [];
  const result = await generateApproval({ ...request, invoke: async call => {
    calls.push(call);
    return reply({ ...wingDesk, ...deskMeasures, desk: { ...wingDesk.desk, thickness: deskMeasures.thickness } });
  } });
  expect(result).toEqual(expected);
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls[0].messages)).toMatch(/свободн.*(?:стул|ног)/iu);
});

test.each([
  { ...wingDesk, ...deskMeasures, desk: { ...wingDesk.desk, thickness: 28 } },
  { ...wingDesk, pedestalWidth: '395' },
  { ...recipe, topDepth: 401 },
])('конфликт, подмена типа или параметр чужого изделия не переносятся в стол', async input => {
  const invoke = vi.fn(async () => reply(input));
  await expect(generateApproval({ instruction: 'По фото', images, signal, invoke })).rejects.toMatchObject({ statusCode: 502 });
  expect(invoke).toHaveBeenCalledTimes(1);
});

test('строковое назначение оттенка сохраняет фактуру и не позволяет перекрасить соседнюю дверь', async () => {
  const { spec, scene } = await generateApproval({ instruction: 'Шкаф с двумя дверьми', images, signal,
    invoke: async () => reply({ ...doors, frame: true, handle: 'knob' }) });
  const [left, right] = scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => a.center[0] - b.center[0]);
  const request = { previous: spec, instruction: 'Перекрась правую дверцу в розовый', images: [], signal };
  const palette = { petal: { color: '#c06887', texture: 'plain' } };
  const run = (overrides: Record<string, string>) => generateApproval({ ...request, invoke: async () => reply({ overrides, materials: palette }) });
  const result = await run({ [right.id]: 'petal' });
  expect(result.scene.materials.petal).toMatchObject({ color: '#c06887', texture: 'wood' });
  expect(result.scene.parts.filter(p => p.material === 'petal').every(p => p.motion === right.motion && !p.role)).toBe(true);
  expect(result.scene.parts.find(p => p.id === left.id)).toEqual(left);
  await expect(run({ [right.id]: 'petal', [left.id]: 'petal' })).rejects.toMatchObject({ statusCode: 502 });
  await expect(run({ [right.id]: 'missing' })).rejects.toMatchObject({ statusCode: 502 });
  vi.stubEnv('PERO_APPROVAL3D_COMPACT', '0');
  await expect(run({ [right.id]: 'petal' })).rejects.toMatchObject({ statusCode: 502 });
});

test.each([
  { alternateFinish: 'SECRET_MARKER' }, { diamond: 'SECRET_MARKER' }, { extraLength: 371 }, { hasFrame: true },
])('при одном лишнем поле %j запрашиваем полный ответ без пересылки посторонних данных', async extra => {
  const calls: ModelCall[] = [];
  const result = await generateApproval({ instruction: 'Тумба', images, signal, invoke: async call => {
    calls.push(call);
    return reply(calls.length === 1 ? { ...recipe, ...extra } : recipe);
  } });
  expect(calls).toHaveLength(2);
  expect(calls[1].deadline).toBe(calls[0].deadline);
  const [initial, retry] = calls.map(call => (call.messages[0] as { content: string }).content);
  expect(retry.startsWith(initial)).toBe(true);
  const correction = retry.slice(initial.length);
  expect(correction).toMatch(/лишн.*ключ.*списк/iu);
  expect(correction).not.toMatch(/diamond|alternateFinish|extraLength|hasFrame|SECRET_MARKER|371/u);
  expect(JSON.stringify(calls[1].messages)).not.toMatch(/SECRET_MARKER|alternateFinish|extraLength|hasFrame|371/u);
  expect(result.scene.motions).toHaveLength(3);
});

test.each([
  [{ otherFinish: 'неизвестно' }, 2], [{ command: 'не выполнять' }, 1],
  [{ diamond: 'none' }, 2], [{ extraLength: 371 }, 2], [{ hasFrame: true }, 2],
  [{ otherFinish: 'неизвестно', extraType: 'другое' }, 1], [{ extraType: { action: 'не выполнять' } }, 1],
  [{ handle: 'неизвестно' }, 1],
] as const)('лишние и недопустимые поля не игнорируются при ошибке %j', async (invalid, attempts) => {
  const invoke = vi.fn(async () => reply({ ...recipe, ...invalid }));
  await expect(generateApproval({ instruction: 'По фото', images, signal, invoke })).rejects.toMatchObject({ statusCode: 502 });
  expect(invoke).toHaveBeenCalledTimes(attempts);
});
