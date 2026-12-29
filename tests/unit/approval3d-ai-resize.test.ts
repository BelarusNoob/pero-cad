import { expect, test, vi } from 'vitest';
import { checkApproval, generateApproval, importApprovalRecipe, resizeApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { exactDimensions } from '../../apps/api/src/web/approval3d-ai-revision.js';
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs';
import { overallSize } from '../../scripts/approval3d/geometry.mjs';

const cabinet = {
  kind: 'case', name: 'Комод', size: [900, 850, 490], depthToFront: true,
  top: 'overhang', frame: true, handle: 'knob', wood: ['front'], view: { azimuth: 0.6, elevation: 0.3 },
  dimensionSources: { width: 'assumed', height: 'assumed', depth: 'assumed' },
  bands: [{ columns: [{ type: 'drawers', count: 3 }] }],
  assumptions: ['Размеры по фото', 'Глубина до фасада 490 мм', 'Предполагаем три ящика'],
  questions: ['Верны ли размеры?', 'Какие нужны ручки?'],
};
const requirements = { width: 1020, height: 860, depth: 550, drawers: 3, handles: 3, drawerRows: [1, 1, 1] };
const offline = vi.fn(async () => { throw new Error('Внешний провайдер отключён'); });
const request = { signal: new AbortController().signal, images: [], invoke: offline };

test('точные габариты допускают явную просьбу сохранить всё остальное', () => {
  const { scene } = importApprovalRecipe(cabinet);
  for (const suffix of [
    ', сохрани остальные размеры и конструкцию.', '. Остальные размеры и конструкцию не меняй!',
    ' и ничего больше не меняй', ' — остальное без изменений', '; ВСЁ  ОСТАЛЬНОЕ оставь как есть.',
    ', все остальное оставь как есть', ',сохрани остальные размеры', ',\nне трогай остальное', ', оставь всё остальное',
  ]) expect(exactDimensions('Измени только высоту до 980 мм' + suffix, scene), suffix).toEqual({ height: 980 });
  expect(exactDimensions('Ширина 1,2 м, высота 98,5 см и глубина с ручками 540 мм. Остальное без изменений.', scene))
    .toEqual({ width: 1200, height: 985, depth: 540 });
});

test('оговорка не разрешает пропустить часть команды, условие, отрицание или размер детали', () => {
  const { scene } = importApprovalRecipe(cabinet);
  for (const text of [
    'Если можно, высота 980 мм', 'Не изменяй высоту до 980 мм', 'Высота тумбы 980 мм',
    'Глубина без ручек 530 мм', 'Увеличь высоту на 20 мм', 'Высота 980 или 990 мм',
    'Высота 980 мм, замени ручки', 'Высота 980 мм, поменяй ящики местами',
    'Высота 980 мм, сохрани остальные размеры и конструкцию, перекрась фасад',
    'Высота 980 мм. Остальное без изменений. Если получится', 'Высота 980 мм, сохрани остальное кроме цвета',
  ]) expect(exactDimensions(text + ', ничего больше не меняй.', scene), text).toBeUndefined();
  for (const text of ['Увеличь высоту до 700 мм', 'Ширина 1 м и ширина 900 мм', 'Только высота 980 мм и ширина 900 мм'])
    expect(() => exactDimensions(text + ', остальное без изменений.', scene)).toThrow(/направление/iu);
});

test('при сохранении конструкции различает подтверждение ширины комода и замер постороннего изделия', () => {
  const { scene } = importApprovalRecipe(cabinet);
  const note = 'Измени только ширину комода до 1200 мм, сохрани остальные размеры и конструкцию.';
  expect(exactDimensions(note, scene)).toEqual({ width: 1200 });
  expect(exactDimensions('Подтверждаю ширину 1200 мм, остальное без изменений', scene)).toEqual({ width: 1200 });
  expect(exactDimensions(note.replace('ширину комода', 'ширину ящика комода'), scene)).toBeUndefined();
  expect(exactDimensions(note + ' Перекрась фасад.', scene)).toBeUndefined();
  expect(() => exactDimensions(note, { ...scene, name: 'Тумба' })).toThrow(/комод/iu);
});

test.each([true, false])('безопасно отклоняет сохранение конструкции без рецепта и при конфликте формы, quick=%s', async compact => {
  const base = importApprovalRecipe(cabinet);
  const invoke = vi.fn(async () => { throw new Error('Внешний провайдер отключён'); });
  const change = { ...request, invoke, previous: base.spec, compact, instruction: 'Высота 980 мм, ничего больше не меняй.' };
  await expect(generateApproval(change)).rejects.toMatchObject({ statusCode: 422 });
  await expect(generateApproval({ ...change, recipe: base.recipe, requirements: { width: 1190 } }))
    .rejects.toMatchObject({ statusCode: 422 });
  expect(invoke).not.toHaveBeenCalled();
});

test('запрет менять конструкцию исключает добавление крышки тумбы и проставки при подъёме стола', async () => {
  const base = importApprovalRecipe({
    name: 'Стол', kind: 'desk', size: [1500, 760, 710], bands: cabinet.bands,
    desk: { pedestal: 'right', support: 'panel', pedestalHeight: 730, thickness: 30 },
  });
  const instruction = 'Измени только высоту до 820 мм, сохрани остальные размеры и конструкцию.';
  await expect(generateApproval({ ...request, previous: base.spec, recipe: base.recipe, instruction }))
    .rejects.toThrow(/состав деталей/iu);
  expect(offline).not.toHaveBeenCalled();
});

test.each([true, false])('уточняет три габарита из формы без повторной отправки фото, быстрый режим %s', async compact => {
  const base = checkApproval(recipeSpec(cabinet));
  const result = await generateApproval({
    ...request, previous: base.spec, recipe: cabinet, compact, instruction: '', requirements, changedRequirements: requirements,
  });
  expect(offline).not.toHaveBeenCalled();
  expect(result.answer).toMatch(/локально/iu);
  expect(result.answer).not.toMatch(/490|по фото|верны ли размеры/iu);
  expect(result.answer).toContain('Какие нужны ручки?');
  expect(result.answer).toContain('Предполагаем три ящика');
  expect(result.spec).toMatchObject({
    size: [1020, 860, 536], confirmedOverallDepth: 550, view: cabinet.view,
    dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'calculated' },
  });
  expect(result.recipe).toMatchObject({ size: [1020, 860, 550], dimensionSources: { depth: 'confirmed' } });
  expect(JSON.stringify(result)).not.toContain('"bands"');
  expect(overallSize(result.scene)).toEqual([1020, 860, 550]);
  expect(result.scene.motions.map(m => m.id)).toEqual(base.scene.motions.map(m => m.id));
  expect(result.scene.motions).not.toEqual(base.scene.motions);
  expect(cabinet.size).toEqual([900, 850, 490]);
});

test('оставляет отдельные материалы, рисунок и ракурс после перекраски в обычном режиме', async () => {
  const base = importApprovalRecipe(cabinet);
  const painted = await generateApproval({
    ...request, previous: base.spec, recipe: base.recipe, compact: false,
    instruction: 'Перекрась фасад верхнего ящика в #abcdef',
  });
  expect(offline).not.toHaveBeenCalled();
  const next = resizeApprovalRecipe(painted.spec, painted.recipe, requirements);
  const again = resizeApprovalRecipe(next.spec, next.recipe, { height: 920 });
  expect(again.spec.overrides).toEqual(painted.spec.overrides);
  expect(again.spec.materials).toEqual(painted.spec.materials);
  const colored = again.scene.parts.filter(p => again.scene.materials[p.material].color === '#abcdef');
  expect(colored).toHaveLength(5);
  expect(again.scene.materials[colored[0].material]).toMatchObject({ texture: 'wood' });
  expect(overallSize(again.scene)).toEqual([1020, 920, 550]);
});

test.each(['depthToBody', 'depthToFront'])('помнит независимый подтверждённый замер %s и не подменяет его полной глубиной', field => {
  const base = importApprovalRecipe({
    ...cabinet, depthToFront: false, [field]: true, dimensionSources: { depth: 'confirmed' }, top: 'flush',
  });
  const next = resizeApprovalRecipe(base.spec, base.recipe, { width: 1000 });
  expect(next.spec.size).toEqual([1000, 850, 490]);
  expect(() => resizeApprovalRecipe(next.spec, next.recipe, { depth: 495 })).toThrow(/глубин|фасад/iu);
});

test.each([true, false])('не меняет направление тумбы и пересчитывает прямую столешницу, тумба поперёк %s', perpendicular => {
  const base = importApprovalRecipe({
    name: 'Стол', kind: 'desk', size: [1430, 760, 920], bands: cabinet.bands,
    desk: { pedestal: 'right', support: 'panel', perpendicular, topDepth: perpendicular ? 650 : 920, rail: true },
  });
  const next = resizeApprovalRecipe(base.spec, base.recipe, { width: 1610, height: 780, depth: 960 });
  expect(next.scene.parts.find(p => p.id === 'top')?.size).toEqual([1610, 30, perpendicular ? 650 : 960]);
  expect(next.scene.motions.map(m => Math.sign(m.delta![0]))).toEqual(base.scene.motions.map(m => Math.sign(m.delta![0])));
  expect(resizeApprovalRecipe(next.spec, next.recipe, { width: 1650 }).scene.size).toEqual([1650, 780, 960]);
});

test('отклоняет чужую конструкцию, изменённую деталь и несовместимые ограничения', () => {
  const base = checkApproval(recipeSpec(cabinet));
  for (const fields of [{}, { ...requirements, handles: 0 }, { ...requirements, drawerRows: [3] }, { height: 5 }]) {
    expect(() => resizeApprovalRecipe(base.spec, cabinet, fields)).toThrow(expect.objectContaining({ statusCode: 422 }));
  }
  expect(() => resizeApprovalRecipe(base.spec, { ...cabinet, frame: false }, requirements)).toThrow(/исходн/iu);
  const other = structuredClone(base.spec);
  Object.assign(other.parts![0] as object, { radius: 0.5 });
  expect(() => resizeApprovalRecipe(other, cabinet, requirements)).toThrow(/исходн/iu);
});

test.each(['depthToBody', 'depthToFront'])('уточнение полного габарита стола от %s не меняет вылет ручек и свес', field => {
  for (const top of ['flush', 'overhang']) {
    const base = importApprovalRecipe({
      name: 'Стол', kind: 'desk', size: [1740, 760, 611], bands: cabinet.bands, top, handle: 'knob', [field]: true,
      desk: { pedestal: 'right', pedestalWidth: 450, support: 'panel', thickness: 32 },
      assumptions: ['Тумба шириной 450 мм предложена по аналогу.', 'Ширина изделия оценена по фото.'],
      questions: ['Уточнить размер ручки?', 'Какова ширина тумбы?', 'Подходит ли высота стола?'],
    });
    const depth = overallSize(base.scene)[2];
    const same = resizeApprovalRecipe(base.spec, base.recipe, { depth });
    expect(same.scene.parts).toEqual(base.scene.parts);
    expect(same.scene.motions).toEqual(base.scene.motions);
    const deeper = resizeApprovalRecipe(same.spec, same.recipe, { depth: depth + 50, width: 1800 });
    expect(deeper.spec.size[2]).toBe(base.spec.size[2] + 50);
    expect(deeper.spec.confirmedOverallDepth).toBe(depth + 50);
    expect(deeper.scene.questions).toEqual([...base.scene.questions, 'Подходит ли опора слева с места сидящего (плита)?']);
    expect(deeper.scene.assumptions).toEqual(['Тумба шириной 450 мм предложена по аналогу.']);
  }
});

test('при конфликте с замером до фасада не увеличивает свес крышки по догадке', () => {
  const first = importApprovalRecipe({ ...cabinet, dimensionSources: { depth: 'confirmed' } });
  expect(() => resizeApprovalRecipe(first.spec, first.recipe, { depth: 621 })).toThrow(/фасад|глубин/iu);
});

test.each(['case', 'desk'])('совпадение корпуса и полного габарита старого файла %s не создаёт независимый замер', kind => {
  const recipe = {
    name: 'Проверка', kind, size: [910, 810, 540], bands: cabinet.bands,
    handle: kind === 'case' ? 'none' : 'knob', dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'confirmed' },
    ...(kind === 'desk' && { desk: { pedestal: 'right', support: 'panel' } }),
  };
  const previous = { ...recipeSpec(recipe), confirmedOverallDepth: 540 };
  const next = resizeApprovalRecipe(previous, recipe, { depth: 575 });
  expect(next.spec).toMatchObject({ size: [910, 810, 575], confirmedOverallDepth: 575 });
  const body = { ...recipe, depthToBody: true };
  if (kind === 'case') expect(() => resizeApprovalRecipe(previous, body, { depth: 575 })).toThrow(/глубин/iu);
});

test.each([true, false])('явный текст габаритов использует тот же локальный расчёт, быстрый режим %s', async compact => {
  const base = importApprovalRecipe(cabinet);
  const result = await generateApproval({
    ...request, previous: base.spec, recipe: base.recipe, compact,
    instruction: 'Ширина 1020 мм, высота 860 мм и глубина с ручками 550 мм',
  });
  expect(offline).not.toHaveBeenCalled();
  expect(result.spec).toEqual(resizeApprovalRecipe(base.spec, base.recipe, requirements).spec);
});

test.each([true, false])('при перекраске столешницы сохраняет точку замера и индивидуальные материалы, быстрый режим %s', async compact => {
  const base = importApprovalRecipe({
    name: 'Стол', kind: 'desk', size: [1740, 760, 611], bands: cabinet.bands, handle: 'knob', depthToBody: true,
    desk: { pedestal: 'right', pedestalWidth: 450, support: 'panel' }, wood: ['top'],
  });
  const paint = await generateApproval({
    ...request, previous: base.spec, recipe: base.recipe, compact, instruction: 'Перекрась столешницу в #ABCDEF',
  });
  expect(overallSize(paint.scene)).toEqual([1740, 760, 639]);
  const resized = resizeApprovalRecipe(paint.spec, paint.recipe, { depth: 660 });
  expect(resized.spec.size).toEqual([1740, 760, 632]);
  expect(resized.scene.materials[resized.spec.overrides!.top.material!]).toMatchObject({ color: '#abcdef', texture: 'wood' });
});

test('перенос рецепта оставляет расчётную плоскость фасада и отдельно подтверждённый габарит', () => {
  const first = importApprovalRecipe({ ...cabinet, depthToFront: false, frontDepth: 450 });
  const next = resizeApprovalRecipe(first.spec, first.recipe, { depth: 720 });
  expect(next.spec.confirmedFrontDepth).toBeUndefined();
  const imported = importApprovalRecipe(JSON.parse(JSON.stringify(next.recipe)));
  expect(imported.spec.confirmedOverallDepth).toBe(720);
  expect(imported.spec.confirmedFrontDepth).toBeUndefined();
  const second = resizeApprovalRecipe(imported.spec, imported.recipe, { depth: 740 });
  expect(second.spec.confirmedOverallDepth).toBe(740);
  expect(second.spec.confirmedFrontDepth).toBeUndefined();
});

test('у стола замер с ручками сохраняется отдельно от расчётной глубины крышки после импорта', () => {
  const base = importApprovalRecipe({
    name: 'Стол', kind: 'desk', size: [1740, 760, 611], bands: cabinet.bands, handle: 'knob', depthToFront: true,
    desk: { pedestal: 'right', pedestalWidth: 450, support: 'panel' },
  });
  const next = resizeApprovalRecipe(base.spec, base.recipe, { depth: 660 });
  const imported = importApprovalRecipe(next.recipe);
  expect(imported.spec.confirmedOverallDepth).toBe(660);
  expect(imported.spec.confirmedFrontDepth).toBeUndefined();
  expect(overallSize(imported.scene)[2]).toBe(660);
});

test('подтверждение совпадающей полной глубины не заменяет независимую глубину корпуса', () => {
  const recipe = { ...cabinet, depthToFront: false, depthToBody: true, handle: 'none', dimensionSources: { depth: 'confirmed' } };
  const base = importApprovalRecipe(recipe);
  const next = resizeApprovalRecipe(base.spec, base.recipe, { width: 900, height: 850, depth: 490 });
  for (const candidate of [next, importApprovalRecipe(next.recipe)]) {
    expect(candidate.spec.confirmedOverallDepth).toBe(490);
    expect(() => resizeApprovalRecipe(candidate.spec, candidate.recipe, { depth: 610 })).toThrow(/глубин/iu);
  }
});

test('после нового замера удаляет устаревшие вопросы о глубине с ручками и оставляет вопросы по деталям', () => {
  const original = importApprovalRecipe({ ...cabinet, questions: ['Глубина с ручками 490 мм?', 'Какой размер у цоколя?'],
    assumptions: ['Полная глубина с ручками 490 мм'] });
  const next = resizeApprovalRecipe(original.spec, original.recipe, { depth: 530 });
  expect(next.answer).not.toContain('490');
  expect(next.answer).toContain('Какой размер у цоколя?');
});

test('указание менять только ширину несовместимо с иной высотой в форме', async () => {
  const base = importApprovalRecipe(cabinet);
  await expect(generateApproval({
    ...request, previous: base.spec, recipe: base.recipe, compact: true, instruction: 'Измени только ширину до 1050 мм',
    requirements: { height: 950 }, changedRequirements: { height: 950 },
  })).rejects.toMatchObject({ statusCode: 422 });
  expect(offline).not.toHaveBeenCalled();
});

test('чужая отметка в переданном рецепте не превращает оценку глубины исходной версии в замер', () => {
  const original = importApprovalRecipe(cabinet);
  const forged = { ...cabinet, dimensionSources: { depth: 'confirmed' } };
  const result = resizeApprovalRecipe(original.spec, forged, { width: 970 });
  const imported = importApprovalRecipe(result.recipe);
  expect(imported.spec.confirmedOverallDepth).toBeUndefined();
  expect(imported.spec.confirmedFrontDepth).toBeUndefined();
  expect(imported.scene.dimensionSources.depth).toBe('assumed');
});

test('при совпадении корпуса и фасада прежнего CLI источник глубины стабилен после импорта', () => {
  const recipe = { ...cabinet, top: 'flush', dimensionSources: { depth: 'confirmed' } };
  const previous = { ...recipeSpec(recipe), confirmedFrontDepth: 490 };
  const next = resizeApprovalRecipe(previous, recipe, { width: 970, depth: 518 });
  expect(next.spec.dimensionSources?.depth).toBe('calculated');
  expect(importApprovalRecipe(next.recipe).spec).toMatchObject({
    confirmedFrontDepth: 490, confirmedOverallDepth: 518, dimensionSources: next.spec.dimensionSources,
  });
});
