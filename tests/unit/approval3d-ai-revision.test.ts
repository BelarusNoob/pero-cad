import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { checkApproval, generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import type { ProviderMessage } from '../../packages/web-model/src/go.js';

beforeEach(() => { vi.stubEnv('PERO_CONSTRUCTION_INDEX', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

const signal = new AbortController().signal;
const images = [{ name: 'desk.jpg', mime: 'image/jpeg', data: '/9j/2Q==' }];
const desk = {
  kind: 'desk', name: 'Стол с тумбой', size: [1430, 765, 710], handle: 'bar',
  colors: { front: '#a66331', top: '#cc9944' }, wood: ['front', 'top'],
  bands: [{ columns: [{ type: 'drawers', count: 3 }] }],
  desk: { pedestal: 'right', support: 'panel', rail: true, pedestalWidth: 410 },
};
const reply = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });
const offline = vi.fn(async () => { throw new Error('Вызов модели при локальной правке'); });

async function create(input: unknown = desk, instruction = 'Стол с тумбой. Высота 770 мм, глубина 700 мм') {
  return generateApproval({ instruction, signal, images, compact: true, invoke: async () => reply(input) });
}

async function edit(source: Awaited<ReturnType<typeof create>>, instruction: string) {
  return generateApproval({
    instruction, signal, images: [], previous: source.spec, compact: true, recipe: source.recipe, invoke: offline,
  });
}

test('точная ширина пересчитывает царгу стола, сохраняя замеры и открывание без модели', async () => {
  const original = await create();
  const next = await edit(original, 'Измени только ширину до 1800 мм');
  expect(next.scene.size).toEqual([1800, 770, 700]);
  expect(next.spec.dimensionSources).toEqual({ width: 'confirmed', height: 'confirmed', depth: 'calculated' });
  expect(next.spec.confirmedOverallDepth).toBe(700);
  expect(next.scene.parts.find(p => p.id === 'rail')?.size[0]).toBe(1366);
  expect(next.scene.motions).toHaveLength(3);
  expect(checkApproval(next.spec)).toEqual(next);
  expect(offline).not.toHaveBeenCalled();
});

test('перенос тумбы с перекраской столешницы сохраняет верхний ящик, опору, крыло и фактуру', async () => {
  const original = await create({
    ...desk, size: [1500, 765, 1100], frame: true, ornament: 'diamond',
    desk: { ...desk.desk, wing: 'right', topDepth: 600, wingWidth: 520, bevel: 50 },
  }, 'Письменный стол с тумбой и правым возвратом');
  const wider = await edit(original, 'Ширина 1600 мм');
  const tinted = await edit(wider, 'Перекрась фасад верхнего ящика в #ff9900');
  const moved = await edit(tinted, 'Перенеси тумбу налево и смени цвет только столешницы на #123456');
  const { scene } = moved;
  expect(scene.size).toEqual([1600, 765, 1100]);
  expect(scene.parts.find(p => p.id === 'top')?.outline).toEqual(wider.scene.parts.find(p => p.id === 'top')?.outline);
  const top = scene.parts.find(p => p.id === 'top')!;
  expect(scene.materials[top.material]).toMatchObject({ color: '#123456', texture: 'wood' });
  expect(scene.parts.find(p => p.id === 'right')?.center[0]).toBe(1588);
  const fronts = scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => b.center[1] - a.center[1]);
  expect(fronts.map(p => p.center[0])).toEqual([205, 205, 205]);
  expect(fronts.map(p => scene.materials[p.material].color)).toEqual(['#ff9900', '#a66331', '#a66331']);
  expect(scene.motions).toHaveLength(3);
  const returned = await edit(moved, 'Перенеси тумбу направо');
  expect(returned.scene.parts.filter(p => p.id.endsWith('.face'))).toEqual(tinted.scene.parts.filter(p => p.id.endsWith('.face')));
  expect(returned.scene.materials[returned.scene.parts.find(p => p.id === 'top')!.material].color).toBe('#123456');
  expect(offline).not.toHaveBeenCalled();
});

test('противоречивая правка не теряет одну из двух тумб и не выбирает произвольную сторону', async () => {
  const original = await create({ ...desk, desk: { pedestal: 'both' } }, 'Стол с двумя тумбами');
  await expect(edit(original, 'Перенеси тумбу налево')).rejects.toMatchObject({
    statusCode: 422, message: expect.stringMatching(/тумб/iu),
  });
  await expect(edit(original, 'Ширина 20 мм')).rejects.toMatchObject({ statusCode: 422 });
});

test('явная просьба сохранить цвет украшений защищает ромб и ручки при перекраске фасада с рамкой', async () => {
  const original = await create({ ...desk, frame: true, ornament: 'diamond' });
  const upper = original.scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => b.center[1] - a.center[1])[0];
  const next = await generateApproval({
    previous: original.spec, recipe: original.recipe, signal, compact: true, images: [],
    instruction: 'Во второй версии сделай фасад верхнего ящика мятным. Сохрани фактуру фасада и исходные цвета всех ручек и украшений',
    invoke: async () => reply({ overrides: { [upper.id]: { material: 'mint' } }, materials: { mint: { color: '#92efca' } } }),
  });
  const same = (scene: typeof next.scene) => scene.parts.filter(p => p.motion === upper.motion &&
    (p.role === 'handle' || p.id.endsWith('.diamond')));
  expect(same(original.scene).some(p => p.id.endsWith('.diamond'))).toBe(true);
  expect(same(next.scene)).toEqual(same(original.scene));
  expect(next.scene.parts.find(p => p.id === upper.id)?.material).toBe('mint');
  expect(next.scene.parts.find(p => p.motion === upper.motion && p.id.includes('.frame.'))?.material).toBe('mint');
  expect(next.scene.materials.mint).toMatchObject({ texture: 'wood' });
});

test('после нового замера и переноса не возвращает устаревшие подсказки, сохраняет остальные вопросы', async () => {
  const original = await create({
    ...desk, name: 'Стол с правой тумбой',
    assumptions: ['Ориентировочная ширина 1430 мм', 'Тумба справа', 'По фото не видна задняя стенка'],
    questions: ['Верна ли ширина 1430 мм?', 'Тумба справа?', 'Какие нужны ручки?'],
  }, 'Стол с тумбой');
  const moved = await edit(original, 'Перенеси тумбу налево');
  const next = await edit(moved, 'Ширина 1600 мм');
  expect(next.scene.name).toBe('Стол с левой тумбой');
  const question = 'Подходит ли опора справа с места сидящего (плита)?';
  expect(next.answer).toContain(question);
  expect(next.answer.replace(question, '')).not.toMatch(/1430|справа/iu);
  expect(next.answer).toContain('Какие нужны ручки?');
  expect(next.answer).toContain('задняя стенка');
});

test('после перекраски не теряет глубину отдельно до закрытых фасадов и до ручек', async () => {
  const { desk: _params, ...body } = desk;
  const original = await create({ ...body, name: 'Тумба', kind: 'case', top: 'overhang' },
    'Глубина до фасада 435 мм, с ручками 465 мм');
  const next = await edit(await edit(original, 'Перекрась фасад верхнего ящика в #ff9900'), 'Ширина 1600 мм');
  expect(next.spec).toMatchObject({ size: [1600, 765, 449], confirmedOverallDepth: 465, confirmedFrontDepth: 435 });
  expect(next.scene.parts.filter(p => next.scene.materials[p.material].color === '#ff9900')).toHaveLength(1);
});

test.each([
  ['Ширина 1600 мм и добавь ещё три ящика', [], true],
  ['Ширина 1600 мм или 1700 мм', [], true],
  ['Перенеси тумбу налево и смени цвет только столешницы на #123456 и опор на #aabbcc', [], true],
  ['Перенеси тумбу налево', images, true],
  ['Перенеси тумбу налево', [], false],
] as const)('передаёт модели все условия сложной, дополненной фото или обычной правки «%s»', async (instruction, added, compact) => {
  const original = await create();
  expect(JSON.stringify(original)).not.toMatch(/"recipe"|"bands"|_approvalRecipe/u);
  const invoke = vi.fn<typeof import('../../packages/web-model/src/go.js').callModel>(async () => { throw new Error('Вызов модели'); });
  await expect(generateApproval({
    previous: original.spec, recipe: original.recipe, signal, compact, images: [...added], instruction, invoke,
  })).rejects.toMatchObject({ statusCode: 503 });
  const prompt = JSON.stringify(invoke.mock.calls[0][0].messages);
  expect(prompt).toContain(instruction);
  expect(prompt).not.toMatch(/_approvalRecipe|"bands"|pedestalWidth/u);
  if (added.length) expect(prompt).toContain('data:image/jpeg;base64,');
});

test('пересчитывает последовательные одноосевые замеры с единицами и перенос без смены других размеров', async () => {
  let model = await edit(await create(), 'Увеличь ширину до 1,8 м');
  expect(model.scene.size).toEqual([1800, 770, 700]);
  model = await edit(model, 'Сделай ширину 180 см');
  model = await edit(model, 'Измени высоту до 78 см');
  model = await edit(model, 'Глубина 720 мм');
  model = await edit(model, 'Поставь тумбу слева');
  expect(model.scene.parts.find(p => p.id.endsWith('.face'))?.center[0]).toBe(205);
  model = await edit(model, 'Тумбу направо');
  model = await edit(model, 'Перекрась только столешницу в #AABBCC');
  expect(model.scene.parts.find(p => p.id.endsWith('.face'))?.center[0]).toBe(1595);
  expect(model.scene.size).toEqual([1800, 780, 720]);
  expect(model.scene.parts.filter(p => model.scene.materials[p.material].color.toLowerCase() === '#aabbcc').map(p => p.id)).toEqual(['top']);
  expect(model.spec.confirmedOverallDepth).toBe(720);
});

test('противоречащий исходному замеру глагол не уменьшает изделие вместо увеличения', async () => {
  await expect(edit(await create(), 'Увеличь ширину до 1200 мм')).rejects.toMatchObject({ statusCode: 422 });
  const measured = await create(desk, 'Глубина 770 мм');
  await expect(edit(measured, 'Увеличь глубину до 720 мм')).rejects.toMatchObject({ statusCode: 422 });
});

test('новая полная глубина не отменяет отдельный замер до фасада', async () => {
  const measured = await create(desk, 'Глубина до фасада 670 мм, с ручками 700 мм');
  const next = await edit(measured, 'Увеличь глубину до 720 мм');
  expect(next.spec).toMatchObject({ confirmedFrontDepth: 670, confirmedOverallDepth: 720 });
  await expect(edit(measured, 'Глубина 630 мм')).rejects.toMatchObject({ statusCode: 422 });
});

const across = {
  ...desk, size: [1680, 770, 1230], name: 'Стол с правой поперечной тумбой',
  desk: { ...desk.desk, perpendicular: true, topDepth: 685 }, view: { azimuth: 3.1, elevation: 0.2 },
};

test.each(['left', 'right'])('выбирает створку относительно передней стороны поперечной тумбы %s', async pedestal => {
  const model = await create({
    ...across, bands: [{ columns: [{ type: 'pair' }] }], desk: { ...across.desk, pedestal },
  }, 'Стол');
  model.spec.parts!.reverse();
  for (const side of ['левую', 'правую']) {
    const next = await edit(model, 'Перекрась ' + side + ' створку в #123456');
    const faces = next.scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => a.center[2] - b.center[2]);
    const index = (side === 'левую') === (pedestal === 'left') ? 1 : 0;
    expect(next.scene.materials[faces[index].material].color).toBe('#123456');
    expect(next.scene.materials[faces[1 - index].material].color).toBe('#a66331');
  }
});

const grid = {
  kind: 'case', name: 'Комод', size: [1570, 850, 500],
  bands: [{ columns: Array.from({ length: 4 }, () => ({ type: 'drawers' })) },
    { columns: [{ type: 'drawers' }, { type: 'drawers' }] }],
};

test.each([
  ['Перекрась второй слева ящик в верхнем ряду в #123456', 'unit.b1.s2.r1.face'],
  ['Перекрась фасад второго справа ящика в верхнем ряду в #123456', 'unit.b1.s3.r1.face'],
  ['Перекрась 2-й ящик слева в нижнем ряду в #123456', 'unit.b2.s2.r1.face'],
])('выбирает ящик по месту в заданном ряду «%s»', async (instruction, id) => {
  const model = await create(grid, 'Комод');
  model.spec.parts!.reverse();
  const next = await edit(model, instruction);
  expect(next.scene.parts.filter(p => next.scene.materials[p.material].color === '#123456').map(p => p.id)).toEqual([id]);
});

test.each([
  ['Перекрась фасад второго снизу ящика в #123456', 2],
  ['Перекрась третий ящик сверху в #123456', 1],
])('отсчитывает фасады от верхней или нижней границы «%s»', async (instruction, index) => {
  const model = await create();
  model.spec.parts!.reverse();
  const next = await edit(model, instruction);
  const target = next.scene.parts.find(p => next.scene.materials[p.material].color === '#123456');
  expect(target?.id).toBe('right.b1.s1.r' + index + '.face');
});

test('выбирает вторую справа створку независимо от порядка деталей', async () => {
  const model = await create({ ...grid, bands: [{ columns: [{ type: 'pair' }, { type: 'pair' }] }] }, 'Шкаф');
  model.spec.parts!.reverse();
  const next = await edit(model, 'Перекрась вторую справа створку в #123456');
  const target = next.scene.parts.find(p => next.scene.materials[p.material].color === '#123456');
  expect(target?.id).toBe('unit.b1.s2.r1.left.face');
});

test.each([
  'Перекрась фасад второго слева ящика в #123456',
  'Перекрась фасад третьего слева ящика в нижнем ряду в #123456',
  'Перекрась второй ящик в #123456',
  'Перекрась второй ящик слева или справа в верхнем ряду в #123456',
  'Перекрась 2 ящика слева в верхнем ряду в #123456',
  'Перекрась второй справа ящик верхнего или нижнего ряда в #123456',
  'Перекрась второй слева правый ящик верхнего ряда в #123456',
])('не выбирает крайний ящик при недостаточных или несовместимых условиях «%s»', async instruction => {
  await expect(edit(await create(grid, 'Комод'), instruction)).rejects.toMatchObject({ statusCode: 422 });
});

test.each(['Поменяй цвет столешницы на #eeffee', 'Ширина 1900 мм'])(
  'правка «%s» не разворачивает поперечную тумбу из явно заданного заднего вида', async instruction => {
    const model = await create(across, 'Стол. Вид сзади');
    const changed = await edit(model, instruction);
    expect(changed.scene).toMatchObject({ view: across.view });
  });

test('при переносе поперечной тумбы актуализирует название и вид со стороны фасадов', async () => {
  const model = await create(across, 'Стол. Вид сзади');
  const moved = await edit(model, 'Перенеси тумбу налево');
  const next = await edit(moved, 'Ширина 1900 мм');
  expect(next.scene).toMatchObject({ name: 'Стол с левой поперечной тумбой', view: { azimuth: 0.7, elevation: 0.31 } });
});

test('прямая столешница следует за габаритом, глубина столешницы у поперечной тумбы независима', async () => {
  const straight = await create({ ...desk, size: [1500, 750, 700], desk: { ...desk.desk, topDepth: 700 } }, 'Стол');
  const deeper = await edit(straight, 'Глубина 750 мм');
  const wider = await edit(deeper, 'Ширина 1800 мм');
  expect(wider.scene.parts.find(p => p.id === 'top')?.size).toEqual([1800, 30, 750]);
  const turned = await edit(await create(across, 'Стол'), 'Глубина 1350 мм');
  expect(turned.scene.parts.find(p => p.id === 'top')?.size[2]).toBe(685);
});

test.each([
  ['вместе с ромбом в #eeffee, сохрани фактуру', '#eeffee'],
  ['вместе с ромбом в #eeffee и сохрани фактуру', '#eeffee'],
  ['в #eeffee, сохрани украшения', '#a66331'],
  ['в #eeffee, цвет декора не меняй', '#a66331'],
])('отличает сохранение фактуры от сохранения цвета украшений «%s»', async (note, color) => {
  const model = await create({ ...desk, frame: true, ornament: 'diamond' });
  const upper = model.scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => b.center[1] - a.center[1])[0];
  const next = await generateApproval({
    previous: model.spec, recipe: model.recipe, signal, compact: true, images: [],
    instruction: 'Перекрась фасад верхнего ящика ' + note,
    invoke: async () => reply({ overrides: { [upper.id]: 'mist' }, materials: { mist: { color: '#eeffee' } } }),
  });
  const diamond = next.scene.parts.find(p => p.motion === upper.motion && p.id.endsWith('.diamond'))!;
  expect(next.scene.materials[diamond.material]).toMatchObject({ color, texture: 'wood' });
});

test('правка общей глубины сохраняет высоту тумбы и предупреждение о её отдельной глубине', async () => {
  const model = await create(desk, 'Стол 1580×760×690 мм с тумбой шириной 380 мм, глубиной 530 мм и высотой 600 мм');
  const next = await edit(model, 'Глубина 750 мм');
  expect(next.scene.size).toEqual([1580, 760, 750]);
  expect(next.spec.confirmedOverallDepth).toBe(750);
  const cap = next.scene.parts.find(p => p.id === 'right.cap')!;
  expect(cap.center[1] + cap.size[1] / 2).toBe(600);
  expect(cap.size[0]).toBe(380);
  expect(next.answer).toMatch(/тумбы не применены отдельные замеры .*530 мм/u);
  expect(next.answer).not.toMatch(/тумбы не применены отдельные замеры .*600 мм/u);
});
