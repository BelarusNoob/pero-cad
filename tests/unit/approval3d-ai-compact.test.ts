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
  expect(result.scene.dimensionSources.depth).toBe(overall === 381 ? 'calculated' : 'confirmed');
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
] as const)('при ошибке «%s» нет готовой модели и скрытых повторов', async (_title, message) => {
  const invoke = vi.fn(async () => message);
  const error = await generateApproval({ instruction: 'Построй тумбу', images, signal, invoke }).catch((e: unknown) => e);
  expect(error).toMatchObject({ statusCode: 502 });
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
  expect(next.scene.parts[0].material).toBe('black');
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

test('повторный полный замер не перескакивает на корпус, новая глубина до фасада заменяет прежний замер', async () => {
  const first = await generateApproval({ instruction: 'Глубина 465 мм', images, signal, invoke: async () => reply(recipe) });
  const invoke = vi.fn(async () => reply({ spec: cabinet(435) }));
  const again = await generateApproval({ instruction: 'Глубина 465 мм', images: [], previous: first.spec, signal, invoke });
  expect(again.spec.confirmedOverallDepth).toBe(465);
  expect(again.scene.size[2]).toBe(435);
  const updated = await generateApproval({
    instruction: 'Глубина до фасада 480 мм', images: [], previous: again.spec, signal,
    invoke: async () => reply({ spec: cabinet(480) }),
  });
  expect(updated.spec.confirmedOverallDepth).toBeUndefined();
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
