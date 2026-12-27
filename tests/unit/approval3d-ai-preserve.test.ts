import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { checkApproval, checkImportedRevision, generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import type { ProviderMessage } from '../../packages/web-model/src/go.js';

beforeEach(() => { vi.stubEnv('PERO_CONSTRUCTION_INDEX', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

const signal = new AbortController().signal;
const images = [{ name: 'desk.jpg', mime: 'image/jpeg', data: '/9j/2Q==' }];
const reply = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });
const cabinet = {
  id: 'cab', handle: 'bar', sections: [
    { rows: [{ kind: 'door', hinge: 'left', shelves: 2 }] },
    { rows: [{ kind: 'drawer', count: 2 }] },
  ],
};
const previous = {
  name: 'Шкаф', size: [800, 720, 440], cabinets: [cabinet],
  dimensionSources: { height: 'confirmed' }, materials: { oak: { color: '#b57b4e', texture: 'wood' } },
};
const wider = { ...previous, size: [1000, 720, 440] };
const resize = 'Ширина 1000 мм';
const error = { statusCode: 422, message: expect.stringMatching(/уточните/iu) };
function propose(spec: unknown, instruction = resize, compact = false, original: unknown = previous) {
  checkApproval(spec);
  return generateApproval({ instruction, signal, compact, images: compact ? images : [], previous: original,
    invoke: async () => reply({ spec }) });
}

const [door, drawers] = cabinet.sections;
const change = (params: object) => ({ ...wider, cabinets: [{ ...cabinet, ...params }] });
const replaceDoor = (patch: object) => change({ sections: [{ rows: [{ ...door.rows[0], ...patch }] }, drawers] });
const other = { material: 'black' };
test('приложенный spec при явной правке проходит ту же проверку замера и деталей', () => {
  const accept = (spec: unknown) => () => checkImportedRevision(previous, checkApproval(spec), resize);
  expect(accept(wider)).not.toThrow();
  const uploaded = checkApproval(wider);
  expect(checkImportedRevision(previous, uploaded, 'Закрытое задание')).toBe(uploaded);
  const depths = { confirmedFrontDepth: 440, confirmedOverallDepth: 470 };
  expect(checkImportedRevision({ ...previous, ...depths }, checkApproval({ ...wider, ...depths }), resize).spec).toMatchObject(depths);
  for (const spec of [previous, replaceDoor({ shelves: 1 }), change({ thickness: 16 })])
    expect(accept(spec)).toThrow(expect.objectContaining({ statusCode: 422 }));
});

test('пересчитывает полную глубину по полю формы локально', async () => {
  const recipe = { kind: 'case', name: 'Тумба', size: [720, 870, 465], handle: 'bar',
    bands: [{ columns: [{ type: 'drawers', count: 3 }] }] };
  const first = await generateApproval({ instruction: 'По фото', signal, images, compact: true, invoke: async () => reply(recipe) });
  const invoke = vi.fn(async () => reply({}));
  const updated = await generateApproval({ instruction: 'Глубина с ручками 480 мм', signal, images: [], compact: true,
    previous: first.spec, recipe: first.recipe, requirements: { depth: 480 }, changedRequirements: { depth: 480 }, invoke });
  expect(updated.spec.confirmedOverallDepth).toBe(480);
  expect(updated.scene.size).toEqual([720, 870, 450]);
  expect(invoke).not.toHaveBeenCalled();
});
const cases = [
  ['перестановку секций', change({ sections: [drawers, door] })],
  ['сдвиг перегородки', change({ sections: [{ ...door, width: 400 }, drawers] })],
  ['потерю скрытой полки', replaceDoor({ shelves: 1 })],
  ['перенос петли', replaceDoor({ hinge: 'right' })],
  ['другой угол', replaceDoor({ angle: 1.2 })],
  ['сдвиг крепления ручки', replaceDoor({ handle: { type: 'bar', offsetY: 10 } })],
  ['смену траектории', change({ sections: [door, { rows: [{ ...drawers.rows[0], travel: 120 }] }] })],
  ['замену короба', change({ sections: [door, { rows: [{ ...drawers.rows[0], boxDepth: 310 }] }] })],
  ['другие идентификаторы', change({ id: 'new' })],
  ['изменение толщины', change({ thickness: 16 })],
  ['изменение оценочной глубины', { ...wider, size: [1000, 720, 420] }],
  ['чужой цвет', { ...wider, overrides: { 'cab.s2.r2.face': other } }],
  ['подмену фактуры по старому ключу', { ...wider, materials: { oak: { color: '#b57b4e', texture: 'plain' } } }],
] as const;
test.each([false, true])('для обычного и быстрого режима отклоняет изменения при замере, compact=%s', async compact => {
  for (const [label, spec] of cases)
    await expect(propose(spec, resize, compact), label).rejects.toMatchObject(error);
});

test('при прежних габаритах запрещает замену внутренностей и перенос крепления на другую створку', async () => {
  const panel = (motion: string) => ({
    name: 'Шкаф', size: [800, 720, 444], cabinets: [{ ...cabinet, size: [800, 720, 440] }],
    parts: [{ id: 'pad', name: 'Накладка', size: [20, 2, 4], min: [500, 359, 440], material: 'oak', motion }],
  });
  await expect(propose(panel('cab.s2.r2'), 'Подтверждаю ширину 800 мм', false, panel('cab.s2.r1')))
    .rejects.toMatchObject(error);
  await expect(propose({ ...previous, cabinets: [{ ...cabinet, thickness: 16 }] }, 'Ширина 800 мм')).rejects.toMatchObject(error);
});

test('полный spec меняет только запрошенную отделку и ширину', async () => {
  const instruction = 'Ширина 1000 мм, перекрась только верхний фасад ящика в #123456';
  const base = { ...wider, materials: { ...wider.materials, tint: { color: '#123456', texture: 'wood' } } };
  const overrides = { 'cab.s2.r2.face': { material: 'tint' } };
  const result = await propose({ ...base, overrides }, instruction);
  expect(result.scene.size).toEqual(wider.size);
  expect(result.scene.parts.find(p => p.id === 'cab.s2.r2.face')?.material).toBe('tint');
  for (const spec of [
    { ...base, overrides: { ...overrides, 'cab.s2.r1.bottom': other } },
    { ...base, overrides: { 'cab.s2.r1.face': { material: 'tint' } } },
    { ...base, overrides: { 'cab.s2.r2.face': other } },
    { ...base, overrides, materials: { ...base.materials, tint: { color: '#123456', texture: 'plain' } } },
    { ...base, overrides, cabinets: [{ ...cabinet, frontThickness: 16 }] },
    wider,
  ]) await expect(propose(spec, instruction)).rejects.toMatchObject(error);
});

test.each([false, true])('столешница с новым фото и полным spec сохраняет опоры, цвет и фактуру, compact=%s', async compact => {
  const leg = { id: 'leg', name: 'Опора', material: 'steel', min: [0, 0, 0], size: [40, 700, 500] };
  const top = { id: 'top', name: 'Столешница', material: 'oak', min: [0, 700, 0], size: [1000, 30, 500] };
  const source = { name: 'Стол', size: [1000, 730, 500], parts: [leg, top] };
  const base = { ...source, materials: { tint: { color: '#123456', texture: 'wood' } } };
  const instruction = 'Пожалуйста, перекрась только столешницу в #123456';
  const overrides = { top: { material: 'tint' } };
  const edit = (spec: object) => propose(spec, instruction, compact, source);
  await expect(edit({ ...base, overrides })).resolves.toMatchObject({ spec: { overrides } });
  for (const spec of [
    { ...base, overrides, parts: [{ ...leg, min: [180, 0, 0] }, top] },
    { ...base, overrides: { ...overrides, leg: other } },
    { ...base, overrides: { top: other } },
  ]) await expect(edit(spec)).rejects.toMatchObject(error);
});

test('не применяет противоречивые замеры и не портит исходную редакцию', async () => {
  const saved = structuredClone(previous);
  await expect(propose(wider, 'Ширина 900 мм или 1000 мм')).rejects.toMatchObject(error);
  await expect(propose(wider, 'Ширина 1000 мм, ширина 900 мм')).rejects.toMatchObject(error);
  expect(previous).toEqual(saved);
});

test('перед локальным пересчётом сверяет сохранённый рецепт с исходными деталями', async () => {
  const recipe = { kind: 'case', name: 'Тумба', size: [720, 870, 465], handle: 'bar',
    bands: [{ columns: [{ type: 'drawers', count: 3 }] }] };
  const first = await generateApproval({ instruction: 'По фото', signal, images, compact: true, invoke: async () => reply(recipe) });
  const invoke = vi.fn(async () => reply({}));
  await expect(generateApproval({ instruction: resize, signal, images: [], compact: true, previous: first.spec,
    recipe: { ...recipe, handle: 'none' }, invoke })).rejects.toMatchObject(error);
  expect(invoke).not.toHaveBeenCalled();
});

test.each([false, true])('просит сохранить цвет при изменении ширины, compact=%s', async compact => {
  const request = 'Измени только ширину до 1000 мм, сохрани материал, цвет, все фасады, не меняй ручки';
  await expect(propose(wider, request, compact)).resolves.toMatchObject({ scene: { size: wider.size } });
  await expect(propose(change({ inside: 'steel' }), request, compact)).rejects.toMatchObject(error);
});

test('применяет замер через исходный рецепт при просьбе сохранить отделку и дополнительном фото', async () => {
  const recipe = { kind: 'desk', name: 'Стол с тумбой', size: [1500, 750, 1200], handle: 'bar',
    desk: { pedestal: 'right', perpendicular: true, topDepth: 650, pedestalWidth: 400, support: 'panel' },
    bands: [{ columns: [{ type: 'drawers', count: 2 }] }] };
  const make = (width: number) => generateApproval({ instruction: 'Стол с поперечной тумбой', signal, images,
    compact: true, invoke: async () => reply({ ...recipe, size: [width, 750, 1200] }) });
  const first = await make(1500), second = await make(1800);
  const edit = (spec: unknown) => generateApproval({
    previous: first.spec, recipe: first.recipe, instruction: 'Ширина стола 1800 мм, ширина тумбы 400 мм',
    images, signal, compact: true, invoke: async () => reply({ spec }),
  });
  const wider = await edit(second.spec);
  expect(wider.scene.parts).toEqual(second.scene.parts);
  expect(wider.recipe).toBeDefined();
  const motions = second.scene.motions.map(motion => ({ ...motion, delta: motion.delta!.map(v => v / 2) }));
  await expect(edit({ ...second.spec, motions })).rejects.toMatchObject(error);
});

test('замер с условием без изменений не разрешает пропажу полки', async () => {
  for (const note of ['не убирай полки', 'не удаляй и не заменяй полки', 'конструкция без изменений',
    'ящиков 2', 'число створок 1', 'оставь два выдвижных ящика'])
    await expect(propose(replaceDoor({ shelves: 1 }), resize + ', ' + note)).rejects.toMatchObject(error);
});

test.each([false, true])('прямое указание сохранить рамку исключает её из перекраски, compact=%s', async compact => {
  const frame = { id: 'cab.s2.r2.frame.top', name: 'Рамка', material: 'oak', motion: 'cab.s2.r2',
    min: [490, 650, 440], size: [80, 10, 4] };
  const source = { ...previous, size: [800, 720, 444], cabinets: [{ ...cabinet, size: previous.size }], parts: [frame] };
  const edit = (overrides: object) => generateApproval({
    instruction: 'Перекрась верхний фасад ящика в #2c2d30, не меняй рамку', previous: source, signal, compact, images: [],
    invoke: async () => reply({ overrides }),
  });
  const patch = { 'cab.s2.r2.face': other };
  const { scene } = await edit(patch);
  expect(scene.parts.find(p => p.id === frame.id)?.material).toBe('oak');
  await expect(edit({ ...patch, [frame.id]: other })).rejects.toMatchObject({ statusCode: expect.any(Number) });
});

test('не красит наугад и не применяет противоречивое направление размера', async () => {
  const invoke = vi.fn(async () => reply({ overrides: { 'cab.s2.r2.face': other } }));
  for (const instruction of ['Перекрась верхний и нижний фасад ящика в #012345', 'Измени цвет', 'Цвет фасада ящика #012345 или #abcdef'])
    await expect(generateApproval({ instruction, signal, images, previous, invoke })).rejects.toMatchObject(error);
  expect(invoke).not.toHaveBeenCalled();
  await expect(propose(wider, 'Уменьши ширину до 1000 мм')).rejects.toMatchObject(error);
});

test.each([false, true])('добавление одной полки не разрешает заменять остальные узлы, compact=%s', async compact => {
  const request = 'Добавь одну полку, остальное сохрани';
  const shelves = (n: number) => ({ rows: [{ ...door.rows[0], shelves: n }] });
  const expected = { ...previous, cabinets: [{ ...cabinet, sections: [shelves(3), drawers] }] };
  const lost = { ...previous, cabinets: [{ id: 'cab', sections: [{ rows: [{ kind: 'open', shelves: 3 }] }] }] };
  const accepted = await propose(expected, request, compact);
  expect(accepted.scene.motions).toEqual(checkApproval(previous).scene.motions);
  expect(accepted.scene.parts.filter(p => p.id.includes('.shelf'))).toHaveLength(3);
  for (const spec of [lost, previous, { ...expected, size: [850, 720, 440] },
    { ...expected, cabinets: [{ ...expected.cabinets[0], handle: 'none' }] },
    { ...expected, cabinets: [{ ...expected.cabinets[0], sections: [shelves(4), drawers] }] },
    { ...expected, overrides: { 'cab.s2.r2.face': other } },
  ]) await expect(propose(spec, request, compact)).rejects.toMatchObject(error);
  expect(() => checkImportedRevision(previous, checkApproval(lost), 'Добавь одну полку'))
    .toThrow(expect.objectContaining({ statusCode: 422 }));
});

test.each([false, true])('запрет перестройки защищает полки и навеску, compact=%s', async compact => {
  for (const note of ['не переделывай конструкцию', 'не перестраивай секции', 'не разделяй секции', 'без замены дверей']) {
    const instruction = 'Измени только ширину до 1000 мм, ' + note;
    await expect(propose(replaceDoor({ hinge: 'right', shelves: 1 }), instruction, compact)).rejects.toMatchObject(error);
  }
  await expect(propose(wider, resize + ', не переделывай конструкцию', compact)).resolves.toMatchObject({ scene: { size: wider.size } });
});

test.each([false, true])('ручка верхнего ящика не означает сам фасад, compact=%s', async compact => {
  const request = 'Перекрась только ручку верхнего ящика в #fedcba';
  const paint = (instruction: string, id: string) => generateApproval({
    instruction, compact, signal, previous, images, invoke: async () => reply({
      overrides: { [id]: { material: 'paint' } }, materials: { paint: { color: '#fedcba' } },
    }),
  });
  const target = 'cab.s2.r2.handle';
  await expect(paint(request, 'cab.s2.r2.face')).rejects.toMatchObject(error);
  const updated = await paint(request, target);
  expect(updated.scene.parts.filter(p => updated.scene.materials[p.material].color === '#fedcba')
    .map(p => p.id).sort()).toEqual([target, target + '.post-1', target + '.post1'].sort());
  for (const instruction of ['Не перекрашивай верхний фасад ящика в #fedcba', 'Не меняй цвет верхнего фасада ящика на #fedcba',
    'Перекрась только дно верхнего ящика в #fedcba', 'Перекрась рамку верхнего ящика в #fedcba'])
    await expect(paint(instruction, 'cab.s2.r2.face')).rejects.toMatchObject(error);
});

test.each([false, true])('добавление ящика сохраняет соседнюю секцию и выдвижение, compact=%s', async compact => {
  const next = { ...previous, cabinets: [{ ...cabinet, sections: [door, { rows: [{ kind: 'drawer', count: 3 }] }] }] };
  const request = 'Добавь один ящик';
  await expect(propose(next, request, compact)).resolves.toMatchObject({ scene: { size: previous.size } });
  for (const first of [{ ...door.rows[0], shelves: 0 }, { ...door.rows[0], hinge: 'right' }])
    await expect(propose({ ...next, cabinets: [{ ...cabinet, sections: [{ rows: [first] }, next.cabinets[0].sections[1]] }] },
      request, compact)).rejects.toMatchObject(error);
});

test.each([false, true])('пересчёт по сохранённому рецепту защищает соседнюю секцию и разрешает перенос, compact=%s', async compact => {
  const recipe = { kind: 'desk', name: 'Стол с тумбой', size: [1500, 750, 650], handle: 'bar',
    desk: { pedestal: 'right', support: 'panel', pedestalWidth: 560 },
    bands: [{ columns: [{ type: 'left', count: 2 }, { type: 'drawers', count: 2 }] }] };
  const make = (pedestal: string, shelves: number, drawers: number) => generateApproval({
    instruction: 'По фото', signal, images, compact: true, invoke: async () => reply({ ...recipe,
      desk: { ...recipe.desk, pedestal }, bands: [{ columns: [{ type: 'left', count: shelves }, { type: 'drawers', count: drawers }] }] }),
  });
  const first = await make('right', 2, 2);
  const edit = (instruction: string, spec: unknown) => generateApproval({
    instruction, compact, signal, previous: first.spec, recipe: first.recipe, images, invoke: async () => reply({ spec }),
  });
  for (const [command, permitted] of [
    ['Перенеси тумбу налево', await make('left', 2, 2)],
    ['Добавь одну полку', await make('right', 3, 2)],
    ['Добавь один ящик', await make('right', 2, 3)],
  ] as const) {
    const changed = await edit(command, permitted.spec);
    expect(changed.scene.parts).toEqual(permitted.scene.parts);
    expect(changed.recipe).toBeDefined();
    await expect(edit(command, { ...permitted.spec, overrides: { top: other } })).rejects.toMatchObject(error);
  }
});

test.each([false, true])('исключения из покраски не становятся её целью, compact=%s', async compact => {
  const face = 'cab.s2.r2.face', handle = 'cab.s2.r2.handle';
  const edit = (instruction: string, id: string) => generateApproval({
    instruction, compact, signal, previous, images, invoke: async () => reply({
      overrides: { [id]: { material: 'paint' } }, materials: { paint: { color: '#fedcba' } },
    }),
  });
  for (const instruction of [
    'Перекрась фасад верхнего ящика в #fedcba, не перекрашивай ручку',
    'Перекрась фасад верхнего ящика в #fedcba, кроме ручки',
    'Перекрась фасад верхнего ящика без ручки в #fedcba',
    'Ручку не перекрась, а фасад верхнего ящика перекрась в #fedcba',
    'Не меняй цвет ручки и перекрась фасад верхнего ящика в #fedcba',
  ]) {
    const { scene } = await edit(instruction, face);
    expect(scene.parts.filter(p => scene.materials[p.material].color === '#fedcba').map(p => p.id)).toEqual([face]);
    await expect(edit(instruction, handle)).rejects.toMatchObject({ statusCode: expect.any(Number) });
  }
  const reverse = 'Не перекрашивай фасад, измени цвет только ручки верхнего ящика на #fedcba';
  const { scene } = await edit(reverse, handle);
  expect(scene.parts.find(p => p.id === face)?.material).toBe('oak');
  await expect(edit(reverse, face)).rejects.toMatchObject(error);
  await expect(edit('Не перекрась верхний фасад ящика в #fedcba', face)).rejects.toMatchObject(error);
});

test.each([false, true])('запрет на изменение цвета разрешает сменить габарит, compact=%s', async compact => {
  for (const instruction of ['Увеличь ширину до 1000 мм, не меняй цвет фасадов', 'Цвет фасадов не меняй, ширина 1000 мм']) {
    await expect(propose(wider, instruction, compact)).resolves.toMatchObject({ scene: { size: wider.size } });
    await expect(propose({ ...wider, overrides: { 'cab.s1.r1.face': other } }, instruction, compact)).rejects.toMatchObject(error);
  }
});

test('выбирает фасад по форме «с оливковым фасадом», сохраняя всё перечисленное', async () => {
  const source = {
    name: 'Комод', size: [1600, 720, 440], cabinets: [{ id: 'cab', handle: 'bar',
      sections: Array.from({ length: 4 }, () => ({ rows: [{ kind: 'drawer', count: 2 }] })) }],
  };
  const instruction = 'Сделай ещё вариант с оливковым фасадом второго слева ящика в верхнем ряду. Оставь рисунок материала, ручки и всё остальное как есть.';
  const id = 'cab.s2.r2.face';
  const patch = { overrides: { [id]: { material: 'olive' } }, materials: { olive: { color: '#808000', texture: 'wood' } } };
  const correct = checkApproval({ ...source, ...patch });
  const wrong = checkApproval({ ...source, ...patch, overrides: { 'cab.s3.r2.face': { material: 'olive' } } });
  const resized = checkApproval({ ...source, size: [1700, 720, 440] });
  const task = 'Сделай другой вариант с новой раскладкой';
  expect(() => checkImportedRevision(source, wrong, instruction)).toThrow(expect.objectContaining({ statusCode: 422 }));
  expect(() => checkImportedRevision(source, resized, task)).toThrow(expect.objectContaining({ statusCode: 422 }));
  expect(checkImportedRevision(source, resized, 'Закрытое задание')).toBe(resized);
  expect(checkImportedRevision(source, correct, instruction).scene.parts).toEqual(correct.scene.parts);
  for (const compact of [false, true]) {
    const painted = await generateApproval({ previous: source, instruction, compact, images, signal, invoke: async () => reply(patch) });
    expect(painted.scene.parts).toEqual(correct.scene.parts);
  }
});
