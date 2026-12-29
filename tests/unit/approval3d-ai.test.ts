import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { checkApproval, generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import type { ModelCall, ProviderMessage } from '../../packages/web-model/src/go.js';
import type { CadProfile } from '../../packages/web-model/src/cad-profile.js';

beforeEach(() => { vi.stubEnv('PERO_CONSTRUCTION_INDEX', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

const signal = new AbortController().signal;
const photo = { name: 'комод.jpg', mime: 'image/jpeg', data: '/9j/2Q==' };
const reply = (result: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(result) });

const chest = {
  name: 'Комод',
  size: [800, 720, 440],
  cabinets: [{ id: 'unit', sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }],
};

test('при импорте видны оба короба, а пересекающиеся детали нельзя сохранить', () => {
  const { scene, answer } = checkApproval(chest);
  expect(scene).toMatchObject({
    motions: [{ id: 'unit.s1.r1', kind: 'slide' }, { id: 'unit.s1.r2', kind: 'slide' }],
    parts: expect.arrayContaining([expect.objectContaining({ id: 'unit.s1.r2.bottom', motion: 'unit.s1.r2' })]),
  });
  expect(answer).toContain('≈800 × ≈440 × ≈720 мм (Ш × Г × В)');
  expect(answer).toContain('согласован');
  const block = { id: 'block', name: 'Плита', size: [100, 100, 100], min: [0, 0, 0], material: 'oak' };
  expect(() => checkApproval({ ...chest, parts: [block] }))
    .toThrow(expect.objectContaining({ statusCode: 422, message: expect.stringMatching(/пересечен/iu) }));
});

test('по одному фото без замеров сразу получаем черновик, допущения и общий блок вопросов', async () => {
  const calls: ModelCall[] = [];
  const result = await generateApproval({
    instruction: 'Построй комод с фотографии', images: [photo], signal,
    invoke: async request => {
      calls.push(request);
      return reply({ spec: { ...chest, dimensionSources: { width: 'confirmed', depth: 'calculated' } } });
    },
  });
  expect(calls[0]).toMatchObject({ signal, tools: [], jsonObject: true,
    goProfile: { model: 'deepseek-v4.1-flash', effort: 'max' } });
  expect(JSON.stringify(calls[0].messages)).toContain('data:image/jpeg;base64,/9j/2Q==');
  expect(JSON.stringify(calls[0].messages)).toContain('Построй комод с фотографии');
  const dimensions = { width: 'assumed', height: 'assumed', depth: 'assumed' };
  expect(result.spec).toMatchObject({ dimensionSources: dimensions });
  expect(result.scene).toMatchObject({
    dimensionSources: dimensions, assumptions: [expect.stringMatching(/оцен|допущ|предполож/iu)],
    questions: [expect.stringMatching(/размер|габарит/iu)],
    motions: [{ kind: 'slide' }, { kind: 'slide' }],
  });
  expect(result.answer).toMatch(/черновик/iu);
  expect(result.answer).toMatch(/наполнен|короб/iu);
  expect(result.answer).toContain('?');
});

test('замер важнее фото, при правке высоты остаётся подтверждённая ширина и пересчитываются оба короба', async () => {
  const initial = await generateApproval({
    instruction: 'Комод по фото, общая ширина 800 мм', images: [photo], signal, invoke: async () => reply({ spec: chest }),
  });
  const calls: ModelCall[] = [];
  const changed = await generateApproval({
    instruction: 'Измени высоту до 820 мм', previous: initial.spec, images: [], signal,
    invoke: async request => {
      calls.push(request);
      return reply({ spec: { ...chest, size: [800, 820, 440] } });
    },
  });
  expect(initial.spec).toMatchObject({ dimensionSources: { width: 'confirmed', height: 'assumed' } });
  expect(JSON.stringify(calls[0].messages)).toContain('800,720,440');
  expect(changed.spec).toMatchObject({
    size: [800, 820, 440], dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'assumed' },
  });
  expect(changed.answer).toContain('800 × ≈440 × 820 мм (Ш × Г × В)');
  expect(changed.scene).toMatchObject({
    parts: expect.arrayContaining([expect.objectContaining({ id: 'unit.s1.r2.face', size: [797, 407, 18] })]),
  });
});

test('OpenCode Go получает причины отклонений и исходные фото, сохраняется только проверенная редакция', async () => {
  const calls: ModelCall[] = [];
  const previous = { ...chest, dimensionSources: { width: 'confirmed' } };
  const intersecting = { ...chest, parts: [{ id: 'rail', name: 'Планка', material: 'oak', size: [400, 40, 4], min: [0, 0, 0] }] };
  const result = await generateApproval({
    previous, instruction: 'Добавь полку над ящиками', images: [photo], signal,
    invoke: async request => {
      calls.push(request);
      if (calls.length === 1) return reply({ spec: { ...chest, size: [780, 720, 440] } });
      if (calls.length === 2) return reply({ spec: intersecting });
      return reply({ spec: { ...chest, cabinets: [{ id: 'unit', sections: [
        { rows: [{ kind: 'drawer', count: 2 }, { kind: 'open', shelves: 1 }] },
      ] }] } });
    },
  });
  const corrected = JSON.stringify(calls[2].messages);
  expect(corrected).toContain('data:image/jpeg;base64,/9j/2Q==');
  expect(corrected).toMatch(/пересечен.*rail/iu);
  expect(JSON.stringify(calls[1].messages)).toMatch(/ширина 800/iu);
  expect(result.scene).toMatchObject({
    size: [800, 720, 440],
    parts: expect.arrayContaining([expect.objectContaining({ id: 'unit.s1.r3.shelf1' })]),
  });
});

test('точечная смена отделки затрагивает только выбранный фасад и оставляет исходную редакцию', async () => {
  const previous = {
    ...chest, view: { azimuth: -0.5, elevation: 0.1 },
    overrides: { 'unit.s1.r2.face': { grain: 'y', radius: 2 }, 'unit.s1.r1.face': { material: 'black' } },
    assumptions: ['Короба из ЛДСП.'], questions: ['Оставляем ЛДСП?'],
  };
  const initial = checkApproval(previous);
  const calls: ModelCall[] = [];
  const updated = await generateApproval({
    previous, instruction: 'Поменяй цвет только верхнего фасада на зелёный', images: [], signal,
    invoke: async request => {
      calls.push(request);
      return reply({
        materials: { sage: { color: '#789977', texture: 'plain' } },
        overrides: { 'unit.s1.r2.face': { material: 'sage' } },
      });
    },
  });
  const expected = structuredClone(initial.scene);
  expected.parts.find(part => part.id === 'unit.s1.r2.face')!.material = 'sage';
  expect(updated.scene).toEqual({ ...expected, materials: { ...expected.materials, sage: { color: '#789977', texture: 'wood' } } });
  expect(previous.overrides['unit.s1.r2.face']).toEqual({ grain: 'y', radius: 2 });
  expect(updated.answer).toContain('Оставляем ЛДСП?');
  expect(JSON.stringify(calls[0].messages)).toContain('unit.s1.r2.face');
});

test('для одного фасада нельзя изменить общую палитру, второй фасад или заменить весь комод', async () => {
  const single = { 'unit.s1.r2.face': { material: 'black' } };
  const bad = [
    { overrides: single, materials: { black: { color: '#789977' } } },
    { overrides: { ...single, 'unit.s1.r1.face': { material: 'black' } } },
    { spec: { ...chest, cabinets: [{ id: 'unit', sections: [{ rows: [{ kind: 'panel' }] }] }] } },
  ];
  const result = await generateApproval({
    previous: chest, instruction: 'Поменяй цвет только верхнего фасада', signal, images: [],
    invoke: async () => reply(bad.shift()),
  }).catch((error: unknown) => error);
  expect(result).toMatchObject({ statusCode: 502, message: expect.stringMatching(/фасад|отделк/iu) });
});

test('для неописанного фото в ИИ передаются размеры и состав близкого аналога из подключённого индекса', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'approval3d-'));
  const path = join(dir, 'index.json');
  function card(key: string, family: string, width: number) {
    return {
      id: key.repeat(20), source: 'a'.repeat(20), pattern: key.repeat(20), family, width, height: 720, depth: 440,
      kind: 'b3d', scope: 'model', completed: true, coverage: 'panels', examples: 1, tags: [], materials: ['ЛДСП'],
      boxes: [{ role: 'Полка', stock: 'ЛДСП', thickness: 16, min: [0, 0, 0], max: [width, 16, 440], rectangular: true, edges: 1, cuts: 0 }],
    };
  }
  try {
    await writeFile(path, JSON.stringify({ version: 1, cards: [
      card('b', 'Шкаф', 799), card('c', 'Комод', 2307), card('d', 'Комод', 806), card('e', 'Комод', 826),
    ] }));
    vi.stubEnv('PERO_CONSTRUCTION_INDEX', path);
    const design: string[] = [];
    const profiles: Array<CadProfile | undefined> = [];
    const profile: CadProfile = { model: 'glm-5.3-flash', effort: 'high' };
    const invoke = async (call: ModelCall) => {
      profiles.push(call.goProfile);
      if (call.stage === 'reference') return reply({ family: 'Комод', size: [800, 720, 440], observation: 'Два ящика' });
      design.push(JSON.stringify(call.messages));
      return reply({ spec: chest });
    };
    for (const instruction of ['Повтори по фотографии', 'Комод шириной 800 мм']) {
      const result = await generateApproval({ instruction, images: [photo], invoke, signal, profile });
      expect(result.scene).toMatchObject({ name: 'Комод' });
    }
    for (const request of design) {
      expect(request).toContain('[806,720,440]');
      expect(request).toContain('Полка');
      expect(request).not.toContain('[2307,720,440]');
      expect(request).not.toContain('[799,720,440]');
      expect(request).not.toContain('a'.repeat(20));
      expect(request).not.toContain(dir);
    }
    expect(design[0]).toContain('Два ящика');
    expect(profiles).toEqual([profile, profile, profile]);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('при исправлении ответа сохраняются выбранные модель, уровень рассуждений и общий дедлайн', async () => {
  const calls: ModelCall[] = [];
  const profile: CadProfile = { model: 'glm-5.3-flash', effort: 'low' };
  const initialTime = Date.now();
  await generateApproval({
    instruction: 'Построй комод', images: [photo], signal, profile,
    invoke: async request => {
      calls.push(request);
      return calls.length === 1 ? reply({ spec: {} }) : reply({ spec: chest });
    },
  });
  expect(calls.map(c => c.goProfile)).toEqual([profile, profile]);
  expect(calls[1].deadline).toBe(calls[0].deadline);
  expect(calls[1].deadline).toBeGreaterThan(initialTime);
  expect(calls[1].deadline).toBeLessThanOrEqual(Date.now() + 300_000);
});

test('формат для построения включает секции, самостоятельные детали, контур столешницы и движения', async () => {
  const calls: ModelCall[] = [];
  await generateApproval({
    instruction: 'Стол с тумбой', images: [photo], signal,
    invoke: async request => { calls.push(request); return reply({ spec: chest }); },
  });
  const contract = JSON.stringify(calls[0].messages);
  for (const key of ['origin', 'parts', 'outline', 'prism', 'shape', 'materials', 'rotation', 'grain', 'motion', 'hinge', 'drawer', 'travel', 'handle', 'plinth', 'view'])
    expect(contract).toContain(key);
});

function framed(kind: 'door' | 'drawer') {
  const motion = kind === 'door' ? 'unit.s1.r1.left' : 'unit.s1.r2';
  const row = kind === 'door' ? { kind, hinge: 'pair' } : { kind, count: 3 };
  return {
    ...chest, cabinets: [{ id: 'unit', size: [800, 720, 434], handle: 'bar', sections: [{ rows: [row] }] }],
    parts: Array.from({ length: 8 }, (_, i) => ({
      id: motion + '.frame.' + i, motion, name: 'Планка обрамления', material: 'oak',
      min: [30 + i * 31, 410, 434], size: [30, 20, 6],
    })),
  };
}

test.each([
  ['door', 'Цвет левой дверцы сделай тёмно-зелёным', 'unit.s1.r1.left'],
  ['drawer', 'Фасад среднего ящика сделай небесно-голубым', 'unit.s1.r2'],
] as const)('смена отделки затрагивает фасад с восемью накладками для %s и сохраняет ручку', async (kind, instruction, target) => {
  const previous = framed(kind);
  const old = checkApproval(previous);
  const calls: ModelCall[] = [];
  const updated = await generateApproval({
    previous, instruction, signal, images: [], invoke: async request => {
      calls.push(request);
      return reply({ overrides: { [target + '.face']: { material: 'tint' } },
        materials: { tint: { color: kind === 'door' ? '#125938' : '#72C4EE', texture: 'plain' } } });
    },
  });
  const expected = old.scene.parts.map(part => part.id === target + '.face' || part.id.startsWith(target + '.frame.')
    ? { ...part, material: 'tint' } : part);
  expect(updated.scene.parts).toEqual(expected);
  expect(JSON.stringify(calls[0].messages)).not.toContain('Планка обрамления');
});

test.each([
  ['фасад среднего ящика', 'unit.s1.r1.face'],
  ['фасад самого верхнего ящика', 'unit.s1.r2.face'],
  ['фасад среднего ящика', 'unit.s1.r2.handle'],
  ['фасад среднего ящика', 'unit.s1.r2.bottom'],
] as const)('при выборе «%s» нельзя заменить материал детали %s', async (part, id) => {
  await expect(generateApproval({
    previous: framed('drawer'), instruction: 'Сделай ' + part + ' тёмно-зелёным', signal, images: [],
    invoke: async () => reply({ overrides: { [id]: { material: 'black' } } }),
  })).rejects.toMatchObject({ statusCode: 502 });
});

test.each([
  ['PROVIDER_AUTH', /доступ|ключ/iu],
  ['NEEDS_CONFIGURATION', /настро|ключ/iu],
  ['PROVIDER_RATE_LIMIT', /лимит/iu],
  ['PROVIDER_CONTEXT_LIMIT', /изображен|объ[её]м/iu],
  ['PROVIDER_TIMEOUT', /врем/iu],
  ['PROVIDER_UNAVAILABLE', /недоступ/iu],
] as const)('отказ %s не раскрывает данные сервера и не вызывает другую модель', async (code, reason) => {
  const calls: ModelCall[] = [];
  const result = await generateApproval({
    instruction: 'Построй шкаф', images: [photo], signal,
    invoke: async request => {
      calls.push(request);
      throw Object.assign(new Error('SECRET_TOKEN'), { code });
    },
  }).catch((error: unknown) => error);
  expect(result).toMatchObject({ statusCode: 503, message: expect.stringMatching(reason) });
  expect(String(result)).not.toContain('SECRET_TOKEN');
  expect(calls).toHaveLength(1);
});

test('отмена до обмена с провайдером и во время него не возвращает готовую модель', async () => {
  const controller = new AbortController();
  const calls: ModelCall[] = [];
  for (let i = 0; i < 2; i++) {
    await expect(generateApproval({
      instruction: 'Построй комод', images: [photo], signal: controller.signal,
      invoke: async request => { calls.push(request); controller.abort(); return reply({ spec: chest }); },
    })).rejects.toMatchObject({ statusCode: 503, message: expect.stringMatching(/отмен/iu) });
  }
  expect(calls).toHaveLength(1);
});

test('проверяет объём входа и число развёрнутых деталей до расчёта столкновений', () => {
  expect(() => checkApproval({ ...chest, name: 'я'.repeat(270_000) }))
    .toThrow(expect.objectContaining({ statusCode: 413 }));
  expect(() => checkApproval({ ...chest, name: 'Комод\u0000' }))
    .toThrow(expect.objectContaining({ statusCode: 422 }));
  const many = { ...chest, size: [800, 8800, 440], cabinets: [
    { id: 'large', sections: [{ rows: [{ kind: 'drawer', count: 48 }] }] },
  ] };
  expect(() => checkApproval(many)).toThrow(expect.objectContaining({
    statusCode: 422, message: expect.stringMatching(/детал|движен/iu),
  }));
});

test('ответ с командами, неразбираемый текст и чрезмерный ответ останавливаются после двух исправлений', async () => {
  const calls: ModelCall[] = [];
  const invalid: ProviderMessage[] = [
    { ...reply({ spec: chest }), tool_calls: [{ type: 'function', id: 'tool', function: { name: 'write', arguments: '{}' } }] },
    { role: 'assistant', content: 'SECRET_TOKEN + throw new Error()' },
    { role: 'assistant', content: ' '.repeat(525_000) + JSON.stringify({ spec: chest }) },
  ];
  await expect(generateApproval({
    instruction: 'Построй комод', images: [photo], signal,
    invoke: async request => { calls.push(request); return invalid.shift()!; },
  })).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/спецификац.*лимит 512 КиБ/iu) });
  expect(calls).toHaveLength(3);
  expect(JSON.stringify(calls[2].messages)).not.toContain('SECRET_TOKEN');
});

test('после трёх ошибок геометрии сообщается причина без имён из недоверенного ответа', async () => {
  const calls: ModelCall[] = [];
  const collision = { id: 'SECRET_TOKEN', name: 'Планка', material: 'oak', size: [400, 40, 4], min: [0, 0, 0] };
  const error = await generateApproval({
    instruction: 'Построй комод', images: [photo], signal,
    invoke: async request => {
      calls.push(request);
      const message = reply({ spec: { ...chest, parts: [collision] } });
      if (request.outputValidator && !request.outputValidator.validate(message))
        throw Object.assign(new Error('SECRET_TOKEN'), { code: 'MODEL_INVALID' });
      return message;
    },
  }).catch((failure: unknown) => failure);
  expect(error).toMatchObject({ statusCode: 502, message: expect.stringMatching(/пересечен/iu) });
  expect(String(error)).not.toContain('SECRET_TOKEN');
  expect(calls).toHaveLength(3);
});

test('полную глубину с ручками сверяем по крайним точкам, а глубину корпуса показываем отдельно', async () => {
  const withHandle = (handle: string) => ({ ...chest, cabinets: [{ ...chest.cabinets[0], handle }] });
  const result = await generateApproval({
    instruction: 'Комод, глубина с учётом ручек 470 мм', images: [photo], signal,
    invoke: async () => reply({ spec: withHandle('bar') }),
  });
  expect(result.answer).toContain('Глубина без ручек 440 мм, с ручками 470 мм.');
  expect(result.scene).toMatchObject({ size: [800, 720, 440], dimensionSources: { depth: 'calculated' } });
  expect(checkApproval(result.spec).answer).toContain('с ручками 470 мм');
  await expect(generateApproval({
    instruction: 'Измени только высоту до 750 мм', images: [], previous: result.spec, signal,
    invoke: async () => reply({ spec: { ...withHandle('knob'), size: [800, 750, 440] } }),
  })).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/габарит|глубин/iu) });
});

test('замер без выступающих ручек относится к корпусу', async () => {
  const result = await generateApproval({
    instruction: 'Комод. Глубина без учёта ручек 440 мм', images: [photo], signal,
    invoke: async () => reply({ spec: { ...chest, cabinets: [{ ...chest.cabinets[0], handle: 'bar' }] } }),
  });
  expect(result.answer).toContain('Глубина без ручек 440 мм, с ручками 470 мм.');
  expect(result.scene).toMatchObject({ size: [800, 720, 440], dimensionSources: { depth: 'confirmed' } });
});

test('принимает изделие с сотнями отдельных фигурных деталей и более тысячи точек контуров', () => {
  const shape = {
    name: 'Реечный экран', size: [3100, 800, 12],
    parts: Array.from({ length: 310 }, (_, index) => ({
      id: 'rail' + index, name: 'Рейка', material: 'oak', size: [10, 800, 12], min: [index * 10, 0, 0],
      shape: 'prism', outline: [[-5, -6], [5, -6], [5, 6], [-5, 6]],
    })),
  };
  expect(checkApproval(shape).scene.parts).toHaveLength(310);
});

test('новая ширина с изменением цвета требует полной редакции и пересчитывает оба короба', async () => {
  const calls: ModelCall[] = [];
  const previous = { ...chest, cabinets: [{ ...chest.cabinets[0], front: 'white' }] };
  const overrides = { 'unit.s1.r2.face': { material: 'oak' } };
  const result = await generateApproval({
    previous, instruction: 'Измени ширину до 1000 мм, верхний фасад сделай дубовым', images: [], signal,
    invoke: async request => {
      calls.push(request);
      if (calls.length === 1) return reply({ overrides });
      if (calls.length === 2) return reply({ spec: { ...previous, overrides } });
      return reply({ spec: { ...previous, size: [1000, 720, 440], overrides } });
    },
  });
  expect(result.spec).toMatchObject({ size: [1000, 720, 440], dimensionSources: { width: 'confirmed' } });
  expect(result.scene.parts).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'unit.s1.r1.face', size: [997, 357, 18], material: 'white' }),
    expect.objectContaining({ id: 'unit.s1.r2.face', size: [997, 357, 18], material: 'oak' }),
  ]));
  expect(calls.map(c => c.outputValidator?.operation)).toEqual(Array(3).fill('approval3d_design'));
  expect(JSON.stringify(calls[0].messages)).toContain('[800,720,440]');
});

test.each(['Ширина 1000 мм', 'Подтверждаю ширину 800 мм', 'Глубина с учётом ручек 480 мм'])(
  'правка отделки не подменяет замер в задании «%s»', async instruction => {
    await expect(generateApproval({
      previous: chest, instruction, images: [], signal,
      invoke: async () => reply({ overrides: { 'unit.s1.r1.face': { material: 'black' } } }),
    })).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/габарит/iu) });
  });

const resizedRows = (rows: object[]) => ({
  ...chest, size: [1000, 720, 440], cabinets: [{ id: 'unit', sections: [{ rows }] }],
});

test.each([
  ['исчезновение двух ящиков', [{ kind: 'panel' }]],
  ['замена ящиков дверями', [{ kind: 'door', hinge: 'pair' }]],
  ['лишний ящик', [{ kind: 'drawer', count: 3 }]],
])('при правке только габарита отклоняется %s', async (_title, rows) => {
  await expect(generateApproval({
    previous: chest, instruction: 'Измени только ширину до 1000 мм, сохрани все ящики', images: [], signal,
    invoke: async () => reply({ spec: resizedRows(rows) }),
  })).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/ящик|створк|открыван/iu) });
});

test.each([
  ['Ширина 1000 мм. Вместо ящиков сделай две дверцы', [{ kind: 'door', hinge: 'pair' }], ['hinge', 'hinge']],
  ['Ширина 1000 мм. Убери верхний ящик', [{ kind: 'drawer' }], ['slide']],
  ['Ширина 1000 мм. Оставь три выдвижных ящика', [{ kind: 'drawer', count: 3 }], ['slide', 'slide', 'slide']],
] as const)('при новом замере можно явно изменить конструкцию по запросу «%s»', async (instruction, rows, kinds) => {
  const result = await generateApproval({
    previous: chest, instruction, images: [], signal,
    invoke: async () => reply({ spec: resizedRows([...rows]) }),
  });
  expect(result.scene.size).toEqual([1000, 720, 440]);
  expect(result.scene.motions.map(m => m.kind)).toEqual(kinds);
});

test('просьба сохранить два ящика не разрешает сократить их число при новом замере', async () => {
  await expect(generateApproval({
    previous: chest, instruction: 'Ширина 1000 мм, сохрани два ящика', images: [], signal,
    invoke: async () => reply({ spec: resizedRows([{ kind: 'drawer' }]) }),
  })).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/открывание/iu) });
});

test('при перекраске фасада и рамки сохраняются собственные фактуры, рельеф, оси и шероховатость', async () => {
  const panel = framed('drawer');
  const previous = {
    ...panel,
    parts: panel.parts.map((part, i) => ({ ...part, material: ['stone', 'steel', 'glass', 'trim'][i % 4], grain: 'y', radius: 2 })),
    materials: { trim: { color: '#999999', texture: 'wood', roughness: 0.81 } },
  };
  const old = checkApproval(previous).scene;
  const { scene } = await generateApproval({
    previous, instruction: 'Перекрась только фасад среднего ящика в синий', signal, images: [],
    invoke: async () => reply({ materials: { blue: { texture: 'plain', roughness: 0.12, color: '#126ac3' } },
      overrides: { 'unit.s1.r2.face': { material: 'blue' } } }),
  });
  expect(scene.materials).toMatchObject(old.materials);
  for (const [i, part] of scene.parts.entries()) {
    const source = old.parts[i];
    if (part.id === 'unit.s1.r2.face' || part.id.startsWith('unit.s1.r2.frame.')) {
      expect(part).toEqual({ ...source, material: part.material });
      expect(scene.materials[part.material]).toEqual({ ...old.materials[source.material], color: '#126ac3' });
    } else expect(part).toEqual(source);
  }
});

test('явная смена материала позволяет заменить дерево металлом', async () => {
  const { scene } = await generateApproval({
    previous: chest, instruction: 'Замени материал верхнего фасада на сталь', signal, images: [],
    invoke: async () => reply({ overrides: { 'unit.s1.r2.face': { material: 'steel' } } }),
  });
  expect(scene.parts.find(p => p.id === 'unit.s1.r2.face')?.material).toBe('steel');
});

test('для точного HEX и единственного подходящего фасада перекрашивает рамку локально без отправки фото', async () => {
  const previous = framed('drawer');
  const invoke = vi.fn(async () => reply({}));
  const result = await generateApproval({
    previous, instruction: 'Перекрась только фасад среднего ящика в #142C9D', signal, images: [photo], invoke,
  });
  expect(invoke).not.toHaveBeenCalled();
  const tinted = result.scene.parts.filter(p => result.scene.materials[p.material].color === '#142C9D');
  expect(tinted).toHaveLength(9);
  expect(tinted.every(p => p.motion === 'unit.s1.r2')).toBe(true);
  for (const part of tinted) expect(result.scene.materials[part.material]).toMatchObject({ texture: 'wood' });
});

test('при неоднозначном выборе запрашиваем уточнение, а существующий цвет из палитры не стирает фактуру', async () => {
  const invoke = vi.fn(async () => reply({ overrides: { 'unit.s1.r1.face': { material: 'black' } } }));
  await expect(generateApproval({ previous: chest, instruction: 'Перекрась фасад в #2c2d30', signal, images: [], invoke }))
    .rejects.toMatchObject({ statusCode: 422 });
  expect(invoke).not.toHaveBeenCalled();
  const result = await generateApproval({ previous: chest, instruction: 'Перекрась нижний фасад в #2c2d30, пожалуйста', signal, images: [], invoke });
  expect(invoke).toHaveBeenCalled();
  const tinted = result.scene.parts.find(p => p.id === 'unit.s1.r1.face')!;
  expect(result.scene.materials[tinted.material]).toEqual({ color: '#2c2d30', texture: 'wood' });
  expect(result.scene.materials.black).toEqual({ color: '#2c2d30', texture: 'plain' });
});
