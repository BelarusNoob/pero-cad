import { test } from 'vitest';
import assert from 'node:assert/strict';
import { isKnowledgeQuery, type KnowledgeQuery } from '../../scripts/approval3d/knowledge.js';
import type { KnowledgeCard } from '../../apps/api/src/web/approval3d-knowledge-index.js';
import { searchKnowledge } from '../../apps/api/src/web/approval3d-knowledge-search.js';

function sample(n: number, patch: Partial<KnowledgeCard> = {}): KnowledgeCard {
  return {
    id: n.toString(16).padStart(24, '0'), s: [0, 0, 1, 0, 9, [0]], h: [0, 0, 0, 0], r: 0,
    b: [1, 1300, 780, 720], z: [3, 1], l: [['a'.repeat(20), 'b'.repeat(20), 'c'.repeat(20)]],
    ...patch,
  };
}

function find(cards: KnowledgeCard[], query: Omit<KnowledgeQuery, 'version'>) {
  return searchKnowledge({ mode: 'library', cards }, { version: 1, ...query });
}

function box(n: number, left: number | null, right: number | null) {
  return sample(n, {
    s: [0, 0, 1, 1, 14, [0]], h: [16, 0, 0, 0], r: 1 + 2 ** 11,
    d: [3, 2, 0, 426, 110, 475, 17, 15, 85, 8, 11, 4, 4, 1, 1, left, right],
  });
}

function front(id: number, vector: readonly [number, number, number], y: number, flags = 2) {
  return sample(id, {
    s: [0, 0, 1, 0, 12, [0]], h: [2 ** 8 + 2 ** 7, 0, 0, 0], b: [1, 535, 320, 18],
    n: [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    p: [[3, 1, 3, 18, 0, 0, [0, 100, 0], [535, 320, 18], 535, 320]],
    m: [[flags, [0, y, 0], vector, -85, null, null, [0], []]],
  });
}

test('строгий контракт запроса без преобразования значений и лишних полей', () => {
  assert.ok(isKnowledgeQuery({ version: 1 }));
  assert.ok(isKnowledgeQuery({ version: 1, family: 'drawer', wall: 16.5, gap: 0, drawers: 128, doors: 0, limit: 8 }));
  for (const bad of [null, [], {}, { version: '1' }, ...[
    { limit: 1 }, { family: 'table' }, { family: '' }, { family: 'desk', limit: 9 }, { width: '4' },
    { drawers: 0.1 }, { doors: -1 }, { doors: 129 }, { mechanism: 'toString' }, { height: Infinity },
    { depth: 12001 }, { wall: 0 }, { gap: -1 }, { bottom: 101 }, { width: NaN }, { travel: 0 },
    { gap: undefined }, { file: 'a' }, { family: 'drawer', sha256: 'b' },
  ].map(fields => ({ version: 1, ...fields }))]) assert.equal(isKnowledgeQuery(bad), false);
});

test('обзор считает карточки, а не вхождения, и не выдаёт примеры', () => {
  const overview = find([sample(1), box(2, 7, 7), front(3, [0, 1, 0], 100)], {});
  assert.equal(overview.total, 3);
  assert.equal(overview.matched, 0);
  assert.equal(overview.releaseAllowed, false);
  assert.deepEqual(overview.items, []);
  assert.equal(overview.overview?.drawerCandidates, 1);
  assert.equal(overview.overview?.withMotions, 1);
});

test('сравнение огибающих, группировка повторов и порядок не зависят от порядка чтения', () => {
  const cards = [sample(9), sample(1), sample(4, { b: [2, 1302, 780, 720] }), sample(2, { b: [1, 95, 10, 10] })];
  const query = { family: 'desk', width: 1300, height: 780, depth: 720 } as const;
  const report = find(cards, query);
  assert.deepEqual(report, find([...cards].reverse(), query));
  assert.equal(report.matched, 3);
  assert.deepEqual(report.items.map(i => i.id), [sample(1).id, sample(4).id]);
  assert.equal(report.items[0].dimensions?.basis, 'panels');
  assert.equal(report.items[1].dimensions?.basis, 'partial');
  assert.match(report.items[1].warnings.join(' '), /отлич|расхожд/iu);
  assert.equal(find(cards, { ...query, limit: 1 }).items.length, 1);
  assert.doesNotMatch(JSON.stringify(report), /a{20}|b{20}|c{20}|"[lz]":/);
});

test('короб сравнивается по своим осям и обоим интервалам без вывода о монтаже', () => {
  const cards = [box(1, 7, 7), box(2, 7, 12), box(3, 7, null), box(4, 12, 12)];
  const query = { family: 'drawer', mechanism: 'runner', width: 426, height: 110, depth: 475, wall: 17, bottom: 8 } as const;
  const report = find(cards, { ...query, gap: 7 });
  assert.equal(report.matched, 1);
  const item = report.items[0];
  assert.equal(item.dimensions?.basis, 'drawer');
  assert.equal(item.drawer?.rise, 11);
  assert.deepEqual(item.drawer?.gaps, [7, 7]);
  assert.match(item.warnings.join(' '), /паз/iu);
  assert.equal(item.mechanism?.basis, 'subgroupHint');
  assert.equal(find(cards, { ...query, gap: 12 }).items[0].id, cards[3].id);
  assert.equal(find(cards, { ...query, wall: 18 }).matched, 0);
  assert.equal(find(cards, { ...query, bottom: 9 }).matched, 0);
  assert.equal(find(cards, { ...query, travel: 300 }).matched, 0);
  assert.match(find(cards, { mechanism: 'concealed' }).message ?? '', /скрыт/iu);
  assert.match(find([cards[2]], query).items[0].warnings.join(' '), /интервал/iu);
});

test('положение оси важнее общей метки подъёмника и знака угла', () => {
  const cards = [front(1, [1, 0, 0], 100), front(2, [1, 0, 0], 420), front(3, [0, -1, 0], 100),
    front(4, [1, 0, 0], 255), front(5, [1, 0, 0], 420, 10)];
  for (const [i, mechanism] of (['drop', 'lift', 'hinge'] as const).entries()) {
    const report = find(cards, { mechanism });
    assert.deepEqual(report.items.map(item => item.id), [cards[i].id]);
    assert.equal(report.items[0].motion?.angle, -85);
  }
  assert.match(find([cards[0]], { mechanism: 'lift' }).message ?? '', /верхн/iu);
});

test('сдвиг вдоль фасада отличается от выдвижения и от сложного поворота', () => {
  const h = [2 ** 13 + 16, 0, 0, 0] as const;
  const slide = { ...front(1, [387, 0, 0], 100, 3), h };
  const away = { ...front(2, [0, 0, 387], 100, 3), h };
  const fold = { ...front(3, [0, 1, 0], 100, 6), h: [2 ** 13 + 4, 4, 0, 0] as const };
  const cards = [slide, away, fold];
  assert.equal(find(cards, { mechanism: 'runner' }).matched, 0);
  const report = find(cards, { mechanism: 'slide', travel: 387, doors: 1 });
  assert.equal(report.matched, 1);
  assert.equal(report.items[0].motion?.travel, 387);
  assert.equal(report.items[0].id, slide.id);
  assert.equal(find(cards, { mechanism: 'slide', doors: 2 }).matched, 0);
  assert.equal(find(cards, { mechanism: 'slide', travel: 10 }).matched, 0);
  assert.equal(find(cards, { mechanism: 'fold' }).items[0].id, fold.id);
  assert.equal(find(cards, { drawers: 1 }).matched, 0);
});

test('название подъёмного механизма без движения остаётся отдельной подсказкой', () => {
  function hint(n: number, labels: number) {
    return sample(n, {
      s: [0, 0, 2, 1, 0, [0]], b: undefined, h: [labels, labels, 0, 0],
      n: [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0], f: [[0, 0, []]],
    });
  }
  const gas = 2 ** 8 + 2 ** 3;
  const cards = [hint(1, gas + 2), hint(2, gas), hint(3, gas), hint(4, 2 ** 8 + 1),
    { ...front(5, [1, 0, 0], 100), s: hint(1, gas).s, h: hint(1, gas).h }];
  const report = find(cards, { mechanism: 'lift' });
  assert.equal(report.matched, 0);
  assert.deepEqual(report.items, []);
  assert.deepEqual(report.suggestions?.map(x => x.id).sort(), [cards[1].id, cards[3].id]);
  assert.match(report.suggestions![0].warnings.join(' '), /направление и траектория не установлены/iu);
  assert.equal(find(cards, { mechanism: 'lift', limit: 1 }).suggestions?.length, 1);
  assert.equal(find(cards, { mechanism: 'lift', family: 'case' }).suggestions, undefined);
  assert.equal(find([...cards, front(6, [1, 0, 0], 420)], { mechanism: 'lift' }).suggestions, undefined);
});

test('пометка направляющей в другом движении не подтверждает связь с выдвижением', () => {
  const panel = front(1, [1, 0, 0], 100).p![0];
  const card = sample(1, {
    s: [0, 0, 1, 0, 14, [0]],
    n: [3, 3, 1, 0, 0, 0, 0, 0, 0, 0, 0, 2], f: [[0, 2 ** 7, []]],
    p: [[2, 1, 3, 8, 0, 0, [0, 0, 0], [415, 8, 360], 415, 360], panel, panel],
    m: [[11, [0, 0, 0], [0, 0, -180], null, null, null, [], [0]],
      [3, [0, 0, 0], [0, 0, 360], null, null, null, [0, 1, 2], []]],
  });
  const result = find([card], { mechanism: 'runner', drawers: 1 }).items[0];
  assert.equal(result.motion?.kind, 'extension');
  assert.equal(result.mechanism?.basis, 'fitHint');
  assert.equal(result.estimated?.drawers, 1);
  assert.equal(find([card], { mechanism: 'runner', travel: 180 }).matched, 0);
});

test('при равной близости сначала показаны разные конструкции, затем варианты размеров', () => {
  const base = box(1, 7, 7);
  const variants = [2, 3, 4, 5].map(n => box(n, 7, 7));
  const cards = [base, ...variants.map((v, i): KnowledgeCard => ({
    ...v, d: [3, 2, 0, 435 + i, 110, 475, 17, 15, 85, 8, 11, 4, 4, 1, 1, 7, 7],
  })), box(6, 12, 12)];
  const report = find(cards, { family: 'drawer' });
  assert.equal(report.matched, 6);
  assert.equal(report.items.length, 4);
  assert.deepEqual(report.items[1].drawer?.gaps, [12, 12]);
  assert.equal(find(cards, { family: 'drawer', width: 438 }).items[0].dimensions?.width, 438);
});

test('незначительная погрешность вектора не создаёт ещё одну конструкцию', () => {
  const cards = [front(1, [387, 0, 0], 100, 3), front(2, [-387, 0, 0.02], 100, 3)];
  const result = find(cards, { mechanism: 'slide' });
  assert.equal(result.matched, 2);
  assert.equal(result.items.length, 1);
});

test('сводка объединяет только панели своей группы и разделяет обработанные детали', () => {
  const panel = front(1, [1, 0, 0], 100).p![0];
  const card = sample(1, {
    n: [4, 3, 5, 0, 0, 0, 0, 11, 0, 0, 0, 0],
    p: [panel, panel, [3, 1, 3, 18, 0, 1, [0, 0, 0], [600, 220, 18], 600, 220],
      [8, 2, 3, 34, 0, 0, [0, 0, 0], [34, 350, 300], 350, 300]],
  });
  const result = find([card], { family: 'desk' }).items[0];
  assert.equal(result.placements, 5);
  assert.equal(result.axisDefinitions, 11);
  assert.equal(result.panels?.read, 3);
  assert.deepEqual(result.panels?.groups, [
    { roleHint: 'front', stockHint: 'ДСП', thickness: 18, machined: false, count: 2 },
    { roleHint: 'front', stockHint: 'ДСП', thickness: 18, machined: true, count: 1 },
  ]);
  assert.equal(result.panels?.truncated, undefined);
  const sparse = find([sample(2)], { family: 'desk' }).items[0];
  assert.equal(sparse.panels, undefined);
  assert.equal(sparse.placements, undefined);
  assert.equal(sparse.axisDefinitions, undefined);
});

test('число групп в сводке ограничено и неполное перечисление отмечено', () => {
  const card = sample(1, {
    n: [9, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    p: Array.from({ length: 9 }, (_, i) => [0, 0, 3, 16 + i, 0, 0, [0, 0, 0], [500, 300, 16 + i], 500, 300] as const),
  });
  const { panels } = find([card], { family: 'desk' }).items[0];
  assert.equal(panels?.groups.length, 8);
  assert.equal(panels?.read, 9);
  assert.equal(panels?.truncated, true);
  assert.equal(panels?.groups[0].stockHint, undefined);
  assert.equal(panels?.groups[0].roleHint, undefined);
});

test('при ограничении групп сохраняется столешница даже в единичном экземпляре', () => {
  const panel = front(1, [1, 0, 0], 100).p![0];
  const desk = sample(10, {
    n: [17, 17, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    p: [...Array.from({ length: 16 }, (_, i) =>
      [0, 0, 3, 10 + Math.floor(i / 2), 0, 0, panel[6], panel[7], 535, 320] as const),
      [10, 3, 3, 32, 0, 0, [0, 700, 0], [1300, 32, 720], 1300, 720]],
  });
  const result = find([desk], { family: 'desk' });
  assert.ok(result.items[0].panels?.groups.some(group => group.roleHint === 'worktop' && group.thickness === 32));
});

test('у повёрнутого фасада ширина измеряется в его плоскости', () => {
  const door = front(41, [0, -1, 0], 100);
  const turned = sample(41, {
    ...door, b: [1, 18, 320, 535],
    p: [[3, 1, 3, 18, 0, 0, [0, 100, 0], [18, 320, 535], 535, 320]],
  });
  assert.equal(find([turned], { mechanism: 'hinge', width: 18 }).matched, 0);
  const result = find([turned], { mechanism: 'hinge', width: 535, depth: 18 });
  assert.equal(result.items[0].dimensions?.widthAxis, 'Z');
  assert.equal(result.items[0].dimensions?.orientation, 'front');
  const desk = find([sample(1)], { family: 'desk' }).items[0];
  assert.equal(desk.dimensions?.orientation, 'assumed');
  assert.match(desk.warnings.join(' '), /ориентаци|условно/iu);
});

function turnedBox(): KnowledgeCard {
  return sample(42, {
    s: [0, 0, 1, 0, 14, [0]], b: [1, 470, 240, 745],
    n: [3, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    p: [[2, 1, 3, 8, 0, 0, [0, 0, 0], [470, 8, 745], 470, 745],
      [8, 1, 3, 16, 0, 0, [0, 8, 0], [470, 232, 16], 470, 232],
      [8, 1, 3, 16, 0, 0, [0, 8, 729], [470, 232, 16], 470, 232]],
    m: [[3, [0, 0, 0], [425, 0, 0], null, null, null, [0, 1, 2], []]],
  });
}

test('выдвижение вдоль X задаёт глубину и не служит ложным совпадением по ширине', () => {
  const drawer = turnedBox();
  assert.equal(find([drawer], { family: 'drawer', drawers: 1, width: 470, depth: 745 }).matched, 0);
  const item = find([drawer], { family: 'drawer', width: 745, depth: 470 }).items[0];
  assert.equal(item.dimensions?.widthAxis, 'Z');
  assert.equal(item.dimensions?.orientation, 'extension');
});

test('геометрический короб с пометкой корпуса не подменяет корпус', () => {
  const card = sample(43, { ...box(43, 7, 7), s: [0, 0, 1, 1, 4, [0]] });
  assert.equal(find([card], { family: 'case' }).matched, 0);
  assert.equal(find([card], { family: 'drawer' }).matched, 1);
});

test('движение соответствует запрошенному элементу, противоречивые оси не участвуют в подборе', () => {
  const drawer = turnedBox();
  const door = front(44, [0, -1, 0], 100);
  const card = sample(44, {
    s: [0, 0, 1, 0, 4, [0]], n: [4, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2],
    p: [...drawer.p!, ...door.p!],
    m: [[2, [0, 100, 0], [0, -1, 0], 85, null, null, [3], []], ...drawer.m!],
  });
  const result = find([card], { family: 'case', drawers: 1 }).items[0];
  assert.equal(result.motion?.kind, 'extension');
  assert.equal(result.dimensions, undefined);
  assert.match(result.warnings.join(' '), /ориентаци|направлен/iu);
  assert.equal(find([card], { family: 'case', width: 1300 }).matched, 0);
  assert.equal(find([card], { doors: 1 }).items[0].motion?.kind, 'side');
  assert.equal(find([card], { doors: 1, travel: 425 }).matched, 0);
});

test('сложное движение только фурнитуры не связывается с фасадом', () => {
  const card = sample(45, {
    s: [0, 0, 2, 1, 0, [0]], h: [4, 4, 0, 0], b: undefined,
    n: [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1], f: [[0, 2 ** 16, []]],
    m: [[6, [0, 0, 0], [0, -1, 0], 85, null, null, [], [0]]],
  });
  const report = find([card], { mechanism: 'fold' });
  assert.equal(report.matched, 0);
  assert.equal(report.suggestions?.length, 1);
  assert.equal(report.suggestions?.[0].motion, undefined);
  assert.match(report.suggestions![0].warnings.join(' '), /фасад/iu);
  assert.equal(find([card], { mechanism: 'fold', doors: 1 }).suggestions, undefined);
  const push = find([card], { mechanism: 'push' }).items[0];
  assert.equal(push.mechanism?.basis, 'fitHint');
  assert.equal(push.motion, undefined);
});

test('для корпуса собственные боковины, дно и крышка важнее одного названия группы', () => {
  const part = sample(1, { s: [0, 0, 1, 0, 4, [0]], b: [1, 600, 16, 500] });
  const cabinet = sample(2, {
    s: part.s, b: [1, 600, 760, 500], n: [4, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    p: [[8, 1, 3, 16, 0, 0, [0, 0, 0], [16, 760, 500], 760, 500],
      [8, 1, 3, 16, 0, 0, [584, 0, 0], [16, 760, 500], 760, 500],
      [2, 1, 3, 16, 0, 0, [16, 0, 0], [568, 16, 500], 568, 500],
      [9, 1, 3, 16, 0, 0, [16, 744, 0], [568, 16, 500], 568, 500]],
  });
  assert.equal(find([part, cabinet], { family: 'case', limit: 1 }).items[0].id, cabinet.id);
});
