import assert from 'node:assert/strict';
import { test } from 'vitest';
import { checkApproval, generateApproval, importApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { checkDeskSupport, deskSupportReport, supportAnswer } from '../../apps/api/src/web/approval3d-support-model.js';

const photo = { name: 'Эскиз.png', mime: 'image/png', data: 'AA==' };
const request = { signal: new AbortController().signal, images: [photo], instruction: '' };
const source = {
  kind: 'desk', name: 'Учебный стол', size: [1372, 772, 671], top: 'overhang',
  desk: { pedestal: 'left', pedestalHeight: 654, rail: true },
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }], wood: ['front'],
  view: { azimuth: 0.21, elevation: 0.17 },
  assumptions: ['Справа точно настенное крепление.', 'Наполнение условное.'],
  questions: ['Нужны ли ножки?', 'Какие ручки?', 'Что за опора справа?'],
};

test('по одному фото без замеров проставка над тумбой не закрывает вопрос о свободном крае', async () => {
  const model = await generateApproval({
    ...request, compact: true, invoke: async () => ({ role: 'assistant', content: JSON.stringify(source) }),
  });
  assert.match(model.answer, /Опирание справа не подтверждено/u);
  assert.equal(model.answer.match(/Что уточнить/gu)?.length, 1);
  assert.equal(model.answer.match(/опирается/giu)?.length, 1);
  assert.match(model.answer, /Какие ручки/u);
  assert.doesNotMatch(model.answer, /точно настенное|Нужны ли ножки|Что за опора/u);
  assert.ok(model.scene.parts.some(p => p.id === 'left.spacer'));
});

test('выбор из формы задаёт реальную раму в обоих режимах, подпись от ИИ не принимается', async () => {
  for (const compact of [true, false]) {
    const model = await generateApproval({
      ...request, compact, requirements: { deskSupport: { kind: 'metal', side: 'right' } },
      invoke: async () => ({ role: 'assistant', content: JSON.stringify(source) }),
    });
    assert.equal(model.scene.parts.filter(p => /^right\.(post|bar)/u.test(p.id)).length, 4);
    assert.doesNotMatch(model.answer, /опирается|Нужны ли ножки|Что за опора/iu);
  }
  assert.throws(() => checkApproval({ ...importApprovalRecipe(source).spec, deskSupport: { confirmed: true } }));
  assert.throws(() => importApprovalRecipe(source, '', { deskSupport: { kind: 'legs' } }), /опор|опира/iu);
});

test('локальные замены с новым замером сохраняют отделку, ракурс и движения при повторной отправке фото', async () => {
  let calls = 0;
  const local = { ...request, hasNewImages: false, invoke: async () => { calls++; throw new Error('Внешний вызов'); } };
  const base = importApprovalRecipe({ ...source, carcassThicknessMm: 19, dimensionSources: { depth: 'confirmed' } });
  const painted = await generateApproval({
    ...local, previous: base.spec, recipe: base.recipe, instruction: 'Перекрась фасад верхнего ящика в #518db4',
  });
  let previous = painted;
  for (const kind of ['panel', 'legs', 'metal', 'splayed', 'wall', 'panel'] as const) {
    const fields = { width: 1437, deskSupport: { kind, side: 'right' as const } };
    previous = await generateApproval({
      ...local, compact: kind !== 'legs', previous: previous.spec, recipe: previous.recipe,
      requirements: fields, changedRequirements: fields,
    });
    assert.equal(previous.scene.size[0], fields.width);
    assert.deepEqual(previous.spec.overrides, painted.spec.overrides);
    assert.deepEqual(previous.scene.view, painted.scene.view);
    assert.deepEqual(previous.scene.motions, painted.scene.motions);
    assert.equal(previous.spec.confirmedOverallDepth, base.spec.confirmedOverallDepth);
    assert.equal(previous.scene.parts.some(p => p.id.startsWith('right')), kind !== 'wall');
    assert.doesNotMatch(previous.answer, /точно настенное|Нужны ли ножки|Что за опора/u);
    assert.match(previous.answer, /Какие ручки/u);
    assert.deepEqual(importApprovalRecipe(previous.recipe).scene.motions, previous.scene.motions);
  }
  assert.equal(calls, 0);
});

test('предложение не становится подтверждением без выбора сотрудника и не дублирует вопрос', () => {
  for (const pedestal of ['left', 'right', 'none', 'both']) {
    const side = pedestal === 'left' ? 'right' : pedestal === 'right' ? 'left' : 'both';
    const support = pedestal === 'both' ? 'none' : 'legs';
    const kind = pedestal === 'both' ? 'pedestals' : 'legs';
    const model = importApprovalRecipe({ ...source, desk: { pedestal, support }, bands: pedestal === 'none' ? [] : source.bands });
    const report = deskSupportReport(model);
    assert.equal(report?.status, 'proposed');
    assert.equal(report?.kind, kind);
    assert.equal(report?.side, side);
    assert.equal(supportAnswer(model.answer, report), model.answer);
    assert.deepEqual(checkDeskSupport(model, { kind }), { status: 'confirmed', kind, side, pedestal });
    assert.throws(() => checkDeskSupport(model, { kind, side: side === 'both' ? 'right' : 'both' }), /опор|опира/iu);
    assert.throws(() => checkDeskSupport(model, { kind: 'wall' }), /опор|опира/iu);
  }
});

test('подмена стойки, материала, царги или исходного рецепта не проходит даже при сохранении имён', () => {
  const model = importApprovalRecipe({ ...source, desk: { ...source.desk, support: 'metal' } });
  const choice = { kind: 'metal' } as const;
  for (const change of ['post', 'material', 'rail', 'recipe']) {
    const scene = structuredClone(model.scene);
    const post = scene.parts.find(p => p.id === 'right.post1')!;
    if (change === 'post') post.center[0]--;
    if (change === 'material') post.material = 'top';
    if (change === 'rail') scene.parts.find(p => p.id === 'rail')!.size[0]--;
    const recipe = change === 'recipe' ? source : model.recipe;
    const spec = { ...model.spec, parts: scene.parts };
    assert.equal(deskSupportReport({ spec, scene, recipe }, choice), undefined);
    assert.throws(() => checkDeskSupport({ spec, scene, recipe }, choice), /опирание/iu);
  }
  assert.throws(() => checkDeskSupport({ spec: model.spec, scene: model.scene }, undefined, true), /рецепт/iu);
  assert.equal(checkDeskSupport({ spec: model.spec, scene: model.scene }), undefined);
});

test('при несовместимой стороне или отсутствии рецепта локально запрашивает уточнение', async () => {
  let calls = 0;
  const base = importApprovalRecipe(source);
  const form = { deskSupport: { kind: 'legs', side: 'left' } } as const;
  for (const recipe of [base.recipe, undefined]) {
    await assert.rejects(generateApproval({
      ...request, hasNewImages: false, previous: base.spec, recipe, requirements: form, changedRequirements: form,
      invoke: async () => { calls++; throw new Error('Внешний вызов'); },
    }), { statusCode: 422 });
  }
  assert.equal(calls, 0);
});

const offline = { ...request, hasNewImages: false, invoke: async () => { throw new Error('Внешний вызов'); } };

test('замена по тексту учитывает направление поперечной тумбы и скос крыла, повторный вход сохраняет результат', async () => {
  for (const desk of [
    { pedestal: 'right', perpendicular: true, topDepth: 452 },
    { pedestal: 'left', wing: 'right', topDepth: 439, bevel: 51 },
  ]) {
    const base = importApprovalRecipe({ ...source, top: 'flush', desk: { ...desk, support: 'panel', rail: true } });
    const next = await generateApproval({
      ...offline, previous: base.spec, recipe: base.recipe, instruction: 'Поставь наклонные опоры',
    });
    assert.deepEqual(next.scene.motions, base.scene.motions);
    assert.deepEqual(next.scene.parts.find(p => p.id === 'top'), base.scene.parts.find(p => p.id === 'top'));
    assert.equal(next.scene.parts.filter(p => p.material === 'support').length, 5);
    const saved = JSON.parse(JSON.stringify({ ...next, recipe: next.recipe }));
    assert.equal(checkDeskSupport(saved, { kind: 'splayed' }, true)?.status, 'confirmed');
    assert.throws(() => checkDeskSupport(saved, { kind: 'wall' }), /стене/iu);
  }
});

test('наклонная опора требует высоты и глубины от 240 мм и места для двух узлов без тумб', async () => {
  const fields = { deskSupport: { kind: 'splayed' } } as const;
  for (const size of [[480, 270, 240], [480, 269, 240], [480, 270, 239], [402, 270, 240]]) {
    const base = importApprovalRecipe({ ...source, size, bands: [], top: 'flush', desk: { support: 'legs' } });
    const job = generateApproval({ ...offline, previous: base.spec, recipe: base.recipe, requirements: fields, changedRequirements: fields });
    if (size[0] === 480 && size[1] === 270 && size[2] === 240)
      assert.equal((await job).scene.parts.filter(p => p.material === 'support').length, 10);
    else await assert.rejects(job, { statusCode: 422 });
  }
});

test('не теряет контрольный размер и три точки глубины, не переносит привязку на другую деталь', async () => {
  const control = {
    id: 'checkWidth', label: 'Длина верха', source: 'confirmed', axis: 'x', mm: source.size[0],
    from: { part: 'top', edge: 'min' }, to: { part: 'top', edge: 'max' },
  };
  const input = {
    ...source, handle: 'bar', desk: { ...source.desk, support: 'panel' }, depthToFront: true,
    dimensionSources: { depth: 'confirmed' }, confirmedOverallDepth: source.size[2] + 30,
    confirmedBodyDepth: source.size[2] + 18, controlDimensions: [control],
  };
  const base = importApprovalRecipe(input);
  const fields = { deskSupport: { kind: 'legs' } } as const;
  const update = (model: typeof base) => generateApproval({
    ...offline, previous: model.spec, recipe: model.recipe, requirements: fields, changedRequirements: fields,
  });
  const next = await update(base);
  for (const model of [next, importApprovalRecipe(next.recipe)]) {
    assert.deepEqual(model.scene.controlDimensions, [control]);
    assert.equal(model.spec.confirmedBodyDepth, source.size[2] + 18);
    assert.equal(model.spec.confirmedFrontDepth, source.size[2]);
    assert.equal(model.spec.confirmedOverallDepth, source.size[2] + 30);
  }
  const anchor = { ...control, mm: 24, from: { part: 'right', edge: 'min' }, to: { part: 'right', edge: 'max' } };
  await assert.rejects(update(importApprovalRecipe({ ...input, controlDimensions: [anchor] })), { statusCode: 422 });
});

test('полную схему со свесом нельзя объявить комодом через имя, декор на корпусе не вводит запрет', () => {
  const cabinet = {
    id: 'block', size: [530, 704, 446], sections: [{ rows: [{ kind: 'open' }] }],
  };
  const model = (width: number) => checkApproval({
    name: 'Комод', size: [width, 724, 450], cabinets: [cabinet],
    parts: [
      { id: 'casecap', name: 'Крышка', material: 'oak', size: [width, 20, 446], min: [0, 704, 0] },
      { id: 'decor', name: 'Накладка', material: 'steel', size: [50, 20, 4], min: [80, 684, 446] },
    ],
  });
  assert.throws(() => checkDeskSupport(model(1213), undefined, true), /рецепт/iu);
  assert.equal(checkDeskSupport(model(539), undefined, true), undefined);
});

test('передний и задний свесы вровень с крышкой не проходят как накладка или ручка даже после поворота', () => {
  const width = 1286, height = 769, depth = 339, extension = 312;
  for (const front of [true, false]) for (const rotated of [true, false]) for (const disguised of [true, false]) {
    const model = checkApproval({
      name: 'Комод', size: [width, height, depth + extension],
      cabinets: [{ id: 'cab', size: [width, height, depth], origin: [0, 0, front ? 0 : extension],
        sections: [{ rows: [{ kind: 'open' }] }] }],
      parts: [{
        id: 'trim', name: 'Ручка', material: 'oak', ...(disguised && { role: 'handle' }),
        center: [width / 2, height - 11, front ? depth + extension / 2 : extension / 2],
        size: rotated ? [width, extension, 22] : [width, 22, extension],
        ...(rotated && { rotation: [Math.PI / 2, 0, 0] }),
      }],
    });
    assert.equal(checkDeskSupport(model), undefined);
    assert.throws(() => checkDeskSupport(model, undefined, true), { statusCode: 422 });
  }
});

test('накладка у фасада движется вместе с ним и прилегает к плоскости корпуса', () => {
  const cabinet = {
    id: 'unit', size: [562, 728, 458], sections: [{ rows: [{ kind: 'drawer', handle: 'bar' }] }],
  };
  const input = {
    name: 'Комод', size: [562, 728, 462], cabinets: [cabinet],
    parts: [{ id: 'strip', name: 'Накладка', material: 'oak', min: [104, 608, 458], size: [260, 22, 4], motion: 'unit.s1.r1' }],
  };
  assert.equal(checkDeskSupport(checkApproval(input), undefined, true), undefined);
  const gap = checkApproval({
    ...input, size: [562, 728, 470], parts: [{ ...input.parts[0], min: [104, 608, 466] }],
  });
  assert.throws(() => checkDeskSupport(gap, undefined, true), { statusCode: 422 });
  const hanging = checkApproval({
    ...input, cabinets: [{ ...cabinet, sections: [{ rows: [{ kind: 'open' }] }] }],
    parts: [{ ...input.parts[0], motion: undefined }],
  });
  assert.throws(() => checkDeskSupport(hanging, undefined, true), { statusCode: 422 });
});

test('перенос тумбы не зеркалит подтверждение без явного выбора новой стороны', async () => {
  const base = importApprovalRecipe({ ...source, desk: { ...source.desk, support: 'panel' } });
  let calls = 0;
  for (const compact of [false, true]) {
    await assert.rejects(generateApproval({
      ...offline, compact, recipe: base.recipe, previous: base.spec, instruction: 'Перенеси тумбу направо',
      requirements: { deskSupport: { kind: 'panel', side: 'right' } }, changedRequirements: {},
      invoke: async () => { calls++; throw new Error('Внешний вызов'); },
    }), { statusCode: 422 });
  }
  assert.equal(calls, 0);
});

test('два свободных края не превращают две заказанные ножки в четыре', async () => {
  await assert.rejects(generateApproval({
    ...request, compact: true, instruction: 'Поставь две ножки',
    invoke: async () => ({ role: 'assistant', content: JSON.stringify({ ...source, desk: {}, bands: [] }) }),
  }), { statusCode: 422 });
});

test('наклонная опора не перезаписывает существующий материал с тем же ключом', async () => {
  const base = importApprovalRecipe(source);
  const previous = { ...base.spec, materials: { ...base.spec.materials, support: { color: '#383838' } } };
  await assert.rejects(generateApproval({
    ...offline, previous, recipe: base.recipe, instruction: 'Поставь наклонные опоры',
  }), /материал/iu);
});

test('переносит тумбу и ту же подтверждённую опору вместе с индивидуальной отделкой в обоих режимах', async () => {
  const choice = { kind: 'legs', side: 'right' } as const;
  const base = importApprovalRecipe({ ...source, carcassThicknessMm: 19, desk: { ...source.desk, support: 'legs' } });
  const painted = await generateApproval({
    ...offline, recipe: base.recipe, previous: base.spec, instruction: 'Перекрась фасад верхнего ящика в #587c31',
    requirements: { deskSupport: choice },
  });
  const previousDeskSupport = checkDeskSupport(painted, choice)!;
  const fields = { width: source.size[0], carcassThicknessMm: 19, deskSupport: { kind: 'legs', side: 'left' } } as const;
  const move = {
    ...offline, recipe: painted.recipe, previous: painted.spec, previousDeskSupport,
    instruction: 'Перенеси тумбу направо', requirements: fields, changedRequirements: fields,
  };
  for (const compact of [false, true]) {
    const next = await generateApproval({ ...move, compact });
    const mirrored = checkDeskSupport(next, fields.deskSupport)!;
    assert.deepEqual(mirrored, { status: 'confirmed', kind: 'legs', side: 'left', pedestal: 'right' });
    assert.equal(next.scene.parts.filter(p => p.id.startsWith('left.leg')).length, 2);
    assert.equal(next.scene.motions.length, base.scene.motions.length);
    assert.deepEqual(next.scene.size, base.scene.size);
    assert.deepEqual(next.scene.view, base.scene.view);
    assert.deepEqual(next.spec.materials, painted.spec.materials);
    const old = { ...fields, deskSupport: choice };
    const back = await generateApproval({
      ...move, compact, recipe: next.recipe, previous: next.spec, previousDeskSupport: mirrored,
      instruction: 'Перенеси тумбу налево и смени цвет только столешницы на #86132d',
      requirements: old, changedRequirements: old,
    });
    assert.deepEqual(back.scene.motions, painted.scene.motions);
    assert.deepEqual(back.scene.parts.filter(p => p.id !== 'top'), painted.scene.parts.filter(p => p.id !== 'top'));
    assert.equal(back.scene.materials[back.scene.parts.find(p => p.id === 'top')!.material].color, '#86132d');
  }
  for (const report of [undefined, deskSupportReport(painted), { ...previousDeskSupport, kind: 'wall' as const },
    { ...previousDeskSupport, pedestal: 'right' as const }, { ...previousDeskSupport, kind: 'panel' as const }]) {
    await assert.rejects(generateApproval({ ...move, previousDeskSupport: report }), { statusCode: 422 });
  }
  const wrong = { ...fields, deskSupport: { kind: 'panel', side: 'left' } } as const;
  await assert.rejects(generateApproval({ ...move, requirements: wrong, changedRequirements: wrong }), { statusCode: 422 });
});

test('верхняя секция должна полностью опираться на нижний ряд без зазоров вдоль любой оси', () => {
  const cabinet = (id: string, origin: number[], size: number[]) =>
    ({ id, origin, size, thickness: 18, sections: [{ rows: [{ kind: 'open' }] }] });
  const bridge = cabinet('upper', [0, 635, 0], [1120, 112, 574]);
  const bottom = (id: string, x: number, width: number, z = 0, depth = 574, height = 635) =>
    cabinet(id, [x, 0, z], [width, height, depth]);
  const build = (...units: ReturnType<typeof cabinet>[]) =>
    checkApproval({ name: 'Шкаф', size: [1120, 747, 574], cabinets: [bridge, ...units] });
  const left = bottom('first', 0, 502);
  const right = bottom('second', 502, 618);
  for (const lower of [[left], [left, bottom('second', 540, 580)], [left, bottom('second', 502, 618, 12, 562)],
    [bottom('whole', 0, 1120, 0, 574, 623)], [bottom('back', 0, 1120, 0, 301), bottom('front', 0, 1120, 312, 262)]]) {
    const model = build(...lower);
    assert.equal(checkDeskSupport(model), undefined);
    assert.throws(() => checkDeskSupport(model, undefined, true), { statusCode: 422 });
  }
  assert.equal(checkDeskSupport(build(left, right), undefined, true), undefined);
  assert.equal(checkDeskSupport(build(bottom('back', 0, 1120, 0, 301), bottom('front', 0, 1120, 301, 273)), undefined, true), undefined);
});

test('при очистке предположений сохраняются ограничения и вопросы о других узлах', () => {
  const original = [
    'Черновик', 'Допущения\nСотрудник подтвердил способ монтажа. Нагрузка на опоры не рассчитана.',
    'Что уточнить\nСколько полок? Нужна ли рама?\nКак крепить ручки?',
  ].join('\n\n');
  const cleaned = supportAnswer(original, { status: 'confirmed', kind: 'metal', pedestal: 'left', side: 'right' });
  assert.doesNotMatch(cleaned, /подтвердил|Нужна ли рама/u);
  assert.match(cleaned, /Нагрузка на опоры не рассчитана/u);
  assert.match(cleaned, /Сколько полок\?\nКак крепить ручки\?/u);
});

test('выбор ножек исключает заверения о настенном креплении без потери размеров и ограничений', async () => {
  const claims = [
    'Рабочая поверхность зафиксирована на стене.', 'Столешница держится на стене.',
    'Столешница прикручена к стене.', 'К стене привинчена рабочая поверхность.',
  ];
  const limits = ['Расстояние от стены до фасада 516 мм.', 'Крепление столешницы требует отдельной проверки.'];
  const model = await generateApproval({
    ...request, compact: true, requirements: { deskSupport: { kind: 'legs' } },
    invoke: async () => ({ role: 'assistant', content: JSON.stringify({ ...source, assumptions: [...claims, ...limits] }) }),
  });
  for (const claim of claims) {
    assert.ok(!model.answer.includes(claim));
    assert.ok(!model.scene.assumptions.includes(claim));
  }
  for (const limit of limits) {
    assert.ok(model.answer.includes(limit));
    assert.ok(model.scene.assumptions.includes(limit));
  }
});

test('предложение про наклонные стойки исчезает после выбора формы на каждой свободной стороне', async () => {
  for (const pedestal of ['left', 'right', 'none'] as const) {
    const side = pedestal === 'left' ? 'right' : pedestal === 'right' ? 'left' : 'both';
    const draft = importApprovalRecipe({
      ...source, desk: { pedestal, support: 'splayed' }, bands: pedestal === 'none' ? [] : source.bands,
      assumptions: ['Предположительно наклонные стойки.', 'Цвет оценён по фото.'],
      questions: ['Наклонные стойки подходят?', 'Сохраняем цвет?'],
    });
    const question = deskSupportReport(draft)!.question!;
    assert.match(question, /наклонные стойки/u);
    assert.equal(draft.answer.match(/наклонные стойки/giu)?.length, 1);
    for (const kind of ['panel', 'metal', 'legs', 'splayed'] as const) {
      const fields = { deskSupport: { kind, side } } as const;
      const next = await generateApproval({
        ...offline, recipe: draft.recipe, previous: draft.spec, requirements: fields, changedRequirements: fields,
      });
      assert.deepEqual(checkDeskSupport(next, fields.deskSupport), { status: 'confirmed', kind, side, pedestal });
      assert.doesNotMatch(next.answer, /наклонные стойки|Подходит ли опора/iu);
      assert.deepEqual(next.scene.questions, ['Сохраняем цвет?']);
      assert.deepEqual(next.scene.assumptions, ['Цвет оценён по фото.']);
    }
  }
});

test('отчёт различает пару ножек и четыре ножки, не выдаёт заявления модели за согласие сотрудника', async () => {
  for (const pedestal of ['left', 'none']) {
    const raw = {
      ...source, desk: { pedestal, support: 'legs' }, bands: pedestal === 'none' ? [] : source.bands,
      assumptions: ['Крепление столешницы к стене подтверждено.', 'Способ монтажа подтверждён сотрудником.', 'Ширина оценена по фото.'],
    };
    const invoke = async () => ({ role: 'assistant' as const, content: JSON.stringify(raw) });
    const draft = await generateApproval({ ...request, compact: true, invoke });
    assert.match(deskSupportReport(draft)!.question!, pedestal === 'none' ? /четыре ножки|по две ножки/iu : /две ножки/iu);
    const confirmed = await generateApproval({ ...request, compact: true, invoke, requirements: { deskSupport: { kind: 'legs' } } });
    for (const model of [draft, confirmed]) {
      assert.doesNotMatch(model.answer, /подтвержд[её]н[оы]? сотрудником|крепление столешницы к стене/iu);
      assert.deepEqual(model.scene.assumptions.filter(t => /монтаж|крепление/iu.test(t)), []);
      assert.match(model.answer, /Ширина оценена по фото/iu);
    }
  }
});
