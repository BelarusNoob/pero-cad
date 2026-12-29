import { test } from 'vitest';
import assert from 'node:assert/strict';
import { isKnowledgeBrief, type KnowledgeBrief } from '../../scripts/approval3d/knowledge-brief.js';
import { knowledgeAdvice } from '../../apps/api/src/web/approval3d-knowledge-advice.js';
import { searchKnowledge } from '../../apps/api/src/web/approval3d-knowledge-search.js';
import type { KnowledgeCard } from '../../apps/api/src/web/approval3d-knowledge-index.js';
import type { KnowledgeProvider } from '../../apps/api/src/web/approval3d-knowledge-config.js';

function sample(n: number, family: number, patch: Partial<KnowledgeCard> = {}): KnowledgeCard {
  return {
    id: n.toString(16).padStart(24, '0'), s: [0, 0, 1, 0, family, [0]], h: [0, 0, 0, 0], r: 0,
    b: [1, 1250, 735, 675], ...patch,
  };
}

function front(id: number, vector: readonly [number, number, number], y: number, flags = 2) {
  return sample(id, 12, {
    b: [1, 535, 320, 18], n: [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    p: [[3, 1, 3, 18, 0, 0, [0, 100, 0], [535, 320, 18], 535, 320]],
    m: [[flags, [0, y, 0], vector, -85, null, null, [0], []]],
  });
}

const box = sample(10, 14, {
  h: [16, 16, 0, 0], d: [3, 2, 0, 423, 115, 470, 17, 15, 85, 8, 11, 4, 4, 1, 1, 7.5, 7.5],
});
const options = [
  sample(1, 9), sample(2, 1), sample(3, 13), box, sample(4, 9, { b: [1, 1575, 735, 675] }),
  front(5, [1, 0, 0], 100), front(6, [0, 1, 0], 100), front(7, [397, 0, 0], 100, 3),
  sample(8, 0, { s: [0, 0, 2, 1, 0, [0]], h: [4, 4, 0, 0], b: undefined, f: [[0, 0, []]],
    m: [[6, [0, 0, 0], [0, 1, 0], 75, null, null, [], [0]]] }),
  sample(9, 0, { s: [0, 0, 2, 1, 0, [0]], h: [257, 257, 0, 0], b: undefined, f: [[0, 0, []]] }),
  sample(11, 0, { h: [32, 32, 0, 0] }), sample(12, 0, { h: [2048, 2048, 0, 0] }),
];

function catalog(cards = options): KnowledgeProvider {
  return { mode: 'pilot', allowed: owner => owner === 'staff', read: async () => ({ mode: 'pilot', cards }) };
}

type Input = Parameters<typeof knowledgeAdvice>[0];
const request = (instruction: string, patch: Partial<Input> = {}) =>
  knowledgeAdvice({ instruction, withImages: false, sizes: {}, owner: 'staff', provider: catalog(), ...patch });

function supplied(value: KnowledgeBrief | undefined) {
  assert.ok(isKnowledgeBrief(value));
  assert.equal(value.status, 'supplied');
  assert.equal(value.releaseAllowed, false);
  assert.ok(value.items.length > 0 && value.items.length <= 4);
  assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 5000);
  assert.doesNotMatch(JSON.stringify(value), /"id"|"pilot"|[a-f0-9]{24}|секрет|[\\/]/iu);
  return value;
}

test('назначенный справочник проверяет права, ошибки, режим и отзыв доступа', async () => {
  let reads = 0;
  const provider: KnowledgeProvider = { ...catalog(), read: async () => { reads++; throw new Error('секрет'); } };
  assert.equal(await request('Стол', { provider, owner: 'other' }), undefined);
  assert.equal(reads, 0);
  assert.deepEqual(await request('Стол', { provider }), { version: 1, releaseAllowed: false, status: 'unavailable', items: [] });
  assert.equal((await request('Стол', { provider: catalog([]) }))?.status, 'noMatch');
  assert.equal((await request('Стол', { provider: { ...catalog(), read: async () => ({ mode: 'library', cards: options }) } }))?.status, 'unavailable');
  let allowed = true;
  assert.equal(await request('Стол', { provider: {
    ...catalog(), allowed: () => allowed, read: async () => { allowed = false; return { mode: 'pilot', cards: options }; },
  } }), undefined);
});

test('замер важнее прошлой редакции, габарит стола не задаёт ширину ящика', async () => {
  const advice = supplied(await request('Добавь к тумбе ящики. Боковины ящика 17 мм, дно 8 мм, боковой зазор 7,5 мм', {
    previous: { name: 'Стол с тумбой', size: [1250, 735, 675] }, previousKind: 'desk', sizes: { width: 1575 },
  }));
  const desk = advice.items.find(i => i.purpose === 'product')!;
  assert.equal(desk.familyHint, 'Стол');
  assert.equal(desk.dimensions?.width, 1575);
  assert.ok(desk.limits.includes('orientationUnknown'));
  const drawer = advice.items.find(i => i.purpose === 'drawer')!;
  assert.equal(drawer.dimensions?.width, 423);
  assert.equal(drawer.drawer?.wall, 17);
  assert.equal(drawer.drawer?.bottom, 8);
  assert.deepEqual(drawer.drawer?.gaps, [7.5, 7.5]);
  assert.equal(drawer.motion, undefined);
  const conflict = await request('Комод с ящиками. Дно ящика 9 мм, зазор сбоку 7,5 мм');
  assert.equal(conflict?.items.some(i => i.drawer), false);
});

test('верхняя и складная фурнитура без движения остаются отдельными неподтверждёнными подсказками', async () => {
  for (const [phrase, kind] of [['Фасад открывается вверх', 'lift'], ['Складные дверцы гармошкой', 'fold']] as const) {
    const advice = supplied(await request(phrase));
    const example = advice.items.find(i => i.mechanism?.kind === kind)!;
    assert.equal(example.purpose, 'mechanism');
    assert.equal(example.confidence, 'hint');
    assert.equal(example.motion, undefined);
    assert.ok(advice.unmatched?.includes(kind));
  }
  const upper = supplied(await request('Подъёмный фасад', { provider: catalog([...options, front(14, [1, 0, 0], 420)]) }));
  assert.equal(upper.items[0].motion?.kind, 'upper');
  assert.equal(upper.unmatched, undefined);
});

test('если шкаф уже показывает распашную створку, подъём берётся из следующего подходящего образца', async () => {
  const panel = front(50, [0, 1, 0], 100).p![0];
  const cabinet = sample(51, 13, {
    n: [2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2],
    p: [panel, [3, 1, 3, 18, 0, 0, [0, 430, 0], [535, 250, 18], 535, 250]],
    m: [[2, [0, 100, 0], [0, 1, 0], -85, null, null, [0], []],
      [2, [0, 680, 0], [1, 0, 0], -90, null, null, [1], []]],
  });
  const flap: KnowledgeCard = {
    ...front(52, [1, 0, 0], 420),
    m: [[2, [0, 420, 0], [1, 0, 0], -95, null, null, [0], []]],
  };
  const cards = [cabinet, flap];
  const report = searchKnowledge({ mode: 'pilot', cards }, { version: 1, mechanism: 'lift' });
  assert.deepEqual(report.items.map(i => i.motion?.angle), [-90, -95]);
  const instruction = 'Шкаф с распашной дверцей и подъёмным фасадом';
  const advice = supplied(await request(instruction, { provider: catalog(cards) }));
  assert.deepEqual(advice.items.map(i => [i.purpose, i.motion?.kind, i.motion?.angle]), [
    ['product', 'side', -85], ['mechanism', 'upper', -95],
  ]);
  assert.equal(advice.unmatched, undefined);
  const single = supplied(await request(instruction, { provider: catalog([cabinet]) }));
  assert.deepEqual(single.items.map(i => i.motion?.kind), ['side']);
  assert.deepEqual(single.unmatched, ['lift']);
});

test('направления не смешиваются с выдвижением ящиков, отрицания не превращаются в механизмы', async () => {
  const advice = supplied(await request('Шкаф-купе, одна распашная дверца, другой фасад откидывается вниз, без ручек'));
  const motions = advice.items.filter(i => i.purpose === 'mechanism').map(i => i.motion?.kind);
  assert.deepEqual(motions.sort(), ['lower', 'side', 'sliding']);
  assert.ok(!advice.unmatched?.includes('handle'));
  assert.ok(!advice.items.some(i => i.drawer));
  const push = supplied(await request('Комод. Ручки не нужны, открывание нажатием, без петель'));
  assert.deepEqual(push.unmatched, ['push']);
  assert.equal(push.items.find(i => i.mechanism)?.mechanism?.kind, 'push');
  const none = await request('Ящик со скрытыми направляющими, не ставь ручки');
  assert.deepEqual(none?.unmatched, ['concealed']);
  assert.ok(!none?.items.some(i => i.mechanism));
});

test('без названия на фото три разные гипотезы, без имитации распознавания', async () => {
  const advice = supplied(await request('Повтори по фото', { withImages: true }));
  assert.deepEqual(advice.items.map(i => i.familyHint).sort(), ['Комод', 'Стол', 'Шкаф']);
  assert.ok(advice.items.every(i => i.purpose === 'example' && i.confidence === 'hint'));
});

test('покраска не читает каталог, подтверждённые ограничения формы важнее текста', async () => {
  let reads = 0;
  const provider: KnowledgeProvider = { ...catalog(), read: async () => { reads++; return { mode: 'pilot', cards: options }; } };
  assert.equal(await request('Только перекрась ручки шкафа в белый', { provider }), undefined);
  assert.equal(reads, 0);
  const advice = supplied(await request('Комод с ручками и ящиками', { provider, requirements: { handles: 0, drawers: 0 } }));
  assert.ok(!advice.items.some(i => i.mechanism || i.drawer));
  assert.ok(reads <= 2);
});

test('строгая схема отсеивает лишние поля и произвольные строки на любом уровне', () => {
  const item = { purpose: 'product', confidence: 'candidate', scope: 'assembly', basis: 'dimensions',
    familyHint: 'Стол', limits: ['mountingUnverified'], dimensions: {
      basis: 'panels', orientation: 'front', widthAxis: 'X', width: 1260, height: 730, depth: 650,
    } };
  const brief = { version: 1, releaseAllowed: false, status: 'supplied', items: [item] };
  assert.ok(isKnowledgeBrief(brief));
  for (const patch of [{ releaseAllowed: true }, { status: 'noMatch' }, { items: [] }, { items: Array(5).fill(item) },
    { extra: 'текст' }, { unmatched: ['secret'] }, { unmatched: ['lift', 'lift'] },
    ...[{ id: 'число' }, { familyHint: 'чужая строка' }, { limits: ['секрет'] },
      { dimensions: { ...item.dimensions, file: 'текст' } }, { dimensions: { ...item.dimensions, width: Infinity } },
      { motion: { kind: 'side', angle: 90, origin: [0, 0, 0] } }, { mechanism: { kind: 'неизвестно', basis: 'motion' } },
      { panels: { read: 1, groups: [{ count: 1, thickness: 18, machined: true, roleHint: 'произвольная строка' }] } },
    ].map(fields => ({ items: [{ ...item, ...fields }] }))]) assert.equal(isKnowledgeBrief({ ...brief, ...patch }), false);
});

test('ход проверен отдельно от габарита и бокового интервала, подстановка другого хода запрещена', async () => {
  const panel = front(41, [1, 0, 0], 100).p![0];
  const moving = sample(42, 14, {
    n: [3, 3, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    p: [[2, 1, 3, 8, 0, 0, [0, 0, 0], [415, 8, 360], 415, 360], panel, panel],
    f: [[0, 2 ** 7, []]], m: [[3, [0, 0, 0], [0, 0, 381], null, null, null, [0, 1, 2], [0]]],
  });
  const provider = catalog([...options, moving]);
  const ok = supplied(await request('Стол с ящиками. Направляющие с ходом 381 мм, зазор сбоку 7,5 мм', { provider }));
  assert.equal(ok.items.find(i => i.mechanism?.kind === 'runner')?.motion?.travel, 381);
  assert.equal(ok.items.find(i => i.drawer)?.motion, undefined);
  const mismatch = supplied(await request('Ящик с направляющими и ходом 605 мм', { provider }));
  assert.deepEqual(mismatch.unmatched, ['runner']);
  assert.ok(mismatch.items.every(i => !i.motion));
});

test('выбор движения учитывает синонимы и не подменяет опускание боковой петлёй', async () => {
  const side = supplied(await request('Фасад открывается сбоку'));
  assert.equal(side.items[0].motion?.kind, 'side');
  const lower = supplied(await request('Откидной фасад на петлях вниз'));
  assert.deepEqual(lower.items.map(i => i.motion?.kind), ['lower']);
  const upper = supplied(await request('Фасад поднимается вверх, ручек не надо'));
  assert.deepEqual(upper.unmatched, ['lift']);
  const mixed = supplied(await request('Шкаф с ящиком. Складные дверцы, подъёмный фасад, боковые двери распашные'));
  assert.ok(mixed.items.some(i => i.motion?.kind === 'side'));
});

test('неизвестный состав и далёкий размер не превращаются в совпадение', async () => {
  const family = supplied(await request('Сделай комод на четыре ящика', { sizes: { width: 2400 } }));
  const product = family.items.find(i => i.purpose === 'product')!;
  assert.equal(product.confidence, 'hint');
  assert.ok(product.limits.includes('sizeDiffers'));
  assert.ok(product.limits.includes('countUnconfirmed'));
  const boxOnly = await request('Отдельный ящик шириной 900 мм', { sizes: { width: 900 } });
  assert.equal(boxOnly?.status, 'noMatch');
});

test('схема не пропускает неподтверждённое движение в подсказке или чрезмерный объём', () => {
  const item = { purpose: 'mechanism', confidence: 'hint', scope: 'assembly', basis: 'label',
    mechanism: { kind: 'fold', basis: 'rootHint' }, limits: ['motionUnconfirmed', 'mountingUnverified'] };
  const brief = { version: 1, releaseAllowed: false, status: 'supplied', items: [item], unmatched: ['fold'] };
  assert.ok(isKnowledgeBrief(brief));
  assert.equal(isKnowledgeBrief({ ...brief, items: [{ ...item, motion: { kind: 'upper', angle: 90 } }] }), false);
  const groups = Array(5).fill({ roleHint: 'partition', stockHint: 'Зеркало', thickness: 15.75, machined: false, count: 10 });
  const large = {
    purpose: 'product', confidence: 'candidate', basis: 'dimensions', scope: 'assembly', familyHint: 'Столешница',
    panels: { read: 51, groups, truncated: true }, placements: 5000, axisDefinitions: 10000,
    dimensions: { basis: 'partial', orientation: 'assumed', widthAxis: 'X', width: 459.015, height: 287.104, depth: 548.02 },
    estimated: { drawers: 100, doors: 100 }, limits: ['sizeDiffers', 'orientationUnknown', 'partial', 'countUnconfirmed', 'mountingUnverified'],
  };
  assert.equal(isKnowledgeBrief({ ...brief, items: [{ ...large, panels: { read: 51, groups: [...groups, groups[0]] } }] }), false);
});

test('названные механизмы исключают обзор по фото, антресоль и навесная секция ищутся как корпус', async () => {
  const provider = catalog([...options, sample(40, 4), sample(41, 11)]);
  for (const instruction of ['Антресоль с подъёмником открывается вверх, внизу две дверцы на петлях',
    'Навесная секция с подъёмником и распашными фасадами']) {
    const advice = supplied(await request(instruction, { provider, withImages: true }));
    assert.equal(advice.items.find(i => i.purpose === 'product')?.familyHint, 'Корпус');
    assert.ok(!advice.items.some(i => i.purpose === 'example'));
    assert.ok(advice.items.some(i => i.motion?.kind === 'side'));
    assert.deepEqual(advice.unmatched, ['lift']);
  }
  const motion = supplied(await request('Распашные дверцы', { provider, withImages: true }));
  assert.ok(motion.items.every(item => item.purpose === 'mechanism'));
  const cabinet = supplied(await request('Сделай тумбу под столом, не ставь ручки', {
    provider, withImages: true, sizes: { width: 1425, height: 735, depth: 620 },
  }));
  assert.equal(cabinet.items[0].familyHint, 'Тумба');
  assert.deepEqual(cabinet.items[0].differences, ['width', 'depth']);
  assert.ok(cabinet.items.every(item => !item.mechanism));
});

test('измеренное выдвижение не доказывает связь с направляющими по одному названию', async () => {
  const panel = front(41, [1, 0, 0], 100).p![0];
  const moving = sample(48, 14, {
    h: [16, 16, 0, 0], n: [3, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    p: [[2, 1, 3, 8, 0, 0, [0, 0, 0], [415, 8, 360], 415, 360], panel, panel],
    m: [[3, [0, 0, 0], [0, 0, 358], null, null, null, [0, 1, 2], []]],
  });
  const advice = supplied(await request('Направляющие с ходом 360 мм', { provider: catalog([moving]) }));
  assert.equal(advice.items[0].motion?.travel, 358);
  assert.equal(advice.items[0].mechanism?.basis, 'rootHint');
  assert.deepEqual(advice.items[0].differences, ['travel']);
  assert.deepEqual(advice.unmatched, ['runner']);
});

test('замер участвует в подборе гипотез по фото и помечает отклонения', async () => {
  const advice = supplied(await request('Повтори по фото', { withImages: true, sizes: { width: 1575 } }));
  assert.equal(advice.items.find(i => i.familyHint === 'Стол')?.dimensions?.width, 1575);
  assert.deepEqual(advice.items.find(i => i.familyHint === 'Комод')?.differences, ['width']);
});

test('одно изделие сохраняет собственное подтверждённое движение без повтора карточки', async () => {
  const door = sample(70, 13, { ...front(70, [0, 1, 0], 100), s: [0, 0, 1, 0, 13, [0]] });
  const result = supplied(await request('Шкаф с распашной дверцей', { provider: catalog([door]) }));
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].familyHint, 'Шкаф');
  assert.equal(result.items[0].motion?.kind, 'side');
  assert.equal(result.items[0].mechanism?.kind, 'hinge');
  assert.equal(result.unmatched, undefined);
});

test('направление откидывания определяется по явной инструкции для каждого фасада', async () => {
  const lift = supplied(await request('Дверь откидывается вверх'));
  assert.deepEqual(lift.items.map(item => item.mechanism?.kind), ['lift']);
  const both = supplied(await request('Подъёмный фасад сверху и откидной снизу'));
  assert.deepEqual(both.items.map(item => item.mechanism?.kind).sort(), ['drop', 'lift']);
  const downward = supplied(await request('Откидной фасад с подъёмником открывается вниз'));
  assert.deepEqual(downward.items.map(item => item.motion?.kind), ['lower']);
});

test('отрицание ручек не распространяется на следующий механизм', async () => {
  const hidden = supplied(await request('Ящики без ручек на скрытых направляющих'));
  assert.deepEqual(hidden.unmatched, ['concealed']);
  const runner = supplied(await request('Убери ручки и добавь направляющие'));
  assert.deepEqual(runner.unmatched, ['runner']);
  assert.ok(!runner.items.some(i => i.mechanism?.kind === 'handle'));
});

test('прикроватная тумба и начальное моделирование с цветом', async () => {
  const provider = catalog([...options, sample(81, 5), sample(82, 11)]);
  const cabinet = supplied(await request('Прикроватная тумба', { provider }));
  assert.equal(cabinet.items[0].familyHint, 'Тумба');
  const desk = supplied(await request('Сделай стол и покрась его в белый', { withImages: true }));
  assert.equal(desk.items[0].familyHint, 'Стол');
});

test('запрет ручек заканчивается перед новым обозначением механизма, перечисление запретов сохраняется', async () => {
  for (const phrase of ['Ящики без ручек push-to-open', 'Комод без ручек открывание нажатием', 'Фасады без ручек tip-on']) {
    const advice = supplied(await request(phrase, { withImages: true }));
    assert.deepEqual(advice.unmatched, ['push']);
    assert.ok(advice.items.every(i => i.mechanism?.kind !== 'handle'));
  }
  for (const phrase of ['Ящики без ручек и push-to-open', 'Тумба без ручек и без push-to-open', 'Шкаф без нажимных механизмов']) {
    const advice = await request(phrase, { withImages: true });
    assert.ok(!advice?.items.some(i => i.mechanism));
    assert.equal(advice?.unmatched, undefined);
  }
});

test('откидывание без направления не отменяет указание на подъёмный механизм', async () => {
  for (const phrase of ['Кухня с подъёмником, фасады откидываются', 'Откидные дверцы на подъёмниках', 'Откидывающиеся фасады с Aventos']) {
    const advice = supplied(await request(phrase, { withImages: true }));
    assert.deepEqual(advice.unmatched, ['lift']);
    assert.ok(!advice.items.some(i => i.motion?.kind === 'lower'));
  }
});

test('направление открывания и расположение части изделия различаются', async () => {
  for (const phrase of ['Створка кверху', 'Дверь откидывается наверх', 'Фасад поднимается']) {
    const advice = supplied(await request(phrase, { withImages: true }));
    assert.deepEqual(advice.unmatched, ['lift']);
    assert.ok(!advice.items.some(i => i.motion?.kind === 'lower'));
  }
  for (const phrase of ['Створка книзу', 'Дверца опускается', 'Открывание вниз']) {
    const advice = supplied(await request(phrase, { withImages: true }));
    assert.equal(advice.items[0].motion?.kind, 'lower');
  }
  const combined = supplied(await request('Шкаф с фасадом наверх и раздвижными дверцами', { withImages: true }));
  assert.deepEqual(combined.unmatched, ['lift']);
  assert.ok(combined.items.some(i => i.motion?.kind === 'sliding'));
  const position = supplied(await request('Шкаф с дверцей сверху и ящиками снизу', { withImages: true }));
  assert.ok(position.items.every(i => !i.mechanism));
  assert.equal(position.unmatched, undefined);
});
