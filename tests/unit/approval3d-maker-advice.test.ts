import { test } from 'vitest';
import assert from 'node:assert/strict';
import { isKnowledgeBrief } from '../../scripts/approval3d/knowledge-brief.js';
import type { MakerCard } from '../../scripts/approval3d/knowledge-maker.js';
import { searchMakers } from '../../apps/api/src/web/approval3d-maker-search.js';
import { knowledgeAdvice } from '../../apps/api/src/web/approval3d-knowledge-advice.js';
import { bindKnowledge } from '../../apps/api/src/web/approval3d-knowledge-binding.js';
import type { KnowledgeProvider } from '../../apps/api/src/web/approval3d-knowledge-config.js';

const pair: MakerCard = {
  id: 'B90001', brand: 'BOYARD', sourceClass: 'table', code: 'QA8371Ab/440', kind: 'concealed', role: 'pair',
  nominal: 440, motion: { kind: 'extension', scope: 'pair', travel: 412 }, limits: ['mountingUnverified'],
  profile: '23.15', format: 'fr3d', meshes: 6, axisDefinitions: 22,
};
const drawer: MakerCard = { ...pair, id: 'B90002', role: 'drawer', motion: { kind: 'extension', scope: 'drawer', travel: 398 } };
const other: MakerCard = { ...pair, id: 'B90003', code: 'QA8371Ab/412', nominal: 412 };
const hinge: MakerCard = {
  id: 'H90004', brand: 'HETTICH', sourceClass: 'marked', code: '9876531', kind: 'hinge', role: 'component',
  motion: { kind: 'rotation', scope: 'cup', angle: 105 }, limits: ['mountingUnverified', 'partial'],
  profile: '23.15', format: 'fr3d', meshes: 2, axisDefinitions: 5,
};
const hettich: MakerCard = {
  id: 'H90005', brand: 'HETTICH', sourceClass: 'group', kind: 'concealed', role: 'pair', nominal: 450,
  limits: ['mountingUnverified', 'motionUnconfirmed', 'partial'],
  profile: '11.14', format: 'fr3d', meshes: 4, axisDefinitions: 8,
};
function group(kind: 'lift' | 'push' | 'handle', n: number): MakerCard {
  return {
    id: 'B9000' + n, brand: 'BOYARD', sourceClass: 'table', kind, role: kind === 'lift' ? 'assembly' : 'component',
    code: 'QA700' + n, profile: '23.15', format: 'fr3d', meshes: 4, axisDefinitions: 3,
    limits: ['mountingUnverified', 'motionUnconfirmed'],
  };
}
const cards = [pair, drawer, other, hinge, hettich, group('lift', 6), group('push', 7), group('handle', 8)];
const provider: KnowledgeProvider = {
  allowed: key => key === 'staff', mode: 'library', read: async () => ({ mode: 'library', cards: [] }),
  maker: { allowed: key => key === 'staff', read: async () => cards },
};
const request = (instruction: string, source = provider) =>
  knowledgeAdvice({ instruction, withImages: true, owner: 'staff', provider: source, sizes: {} });

test('строгий поиск считает до группировки, сохраняет роли и не раскрывает технические поля', () => {
  const sources = [...cards, { ...pair, id: 'B90009' }];
  const query = { version: 1, code: 'qa8371ab/440' } as const;
  const result = searchMakers(sources, query);
  assert.equal(result.releaseAllowed, false);
  assert.equal(result.matched, 3);
  assert.equal(result.items.length, 2);
  assert.equal(result.items.find(x => x.role === 'pair')?.motion?.scope, 'pair');
  assert.equal(result.items.find(x => x.role === 'drawer')?.motion?.scope, 'drawer');
  assert.deepEqual(result, searchMakers(sources.reverse(), query));
  assert.doesNotMatch(JSON.stringify(result), /"id"|profile|format|guideLevel/u);
  for (const patch of [{ nominal: 412 }, { brand: 'HETTICH' as const }, { code: 'QA8371Ab' }])
    assert.equal(searchMakers(cards, { ...query, ...patch }).matched, 0);
  assert.equal(searchMakers(cards, { version: 1 }).items.length, 0);
  const two = searchMakers(cards, { version: 1, kind: 'concealed', limit: 2 });
  assert.equal(new Set(two.items.map(i => i.brand)).size, 2);
});

test('без примеров изделий передаётся только проверенное совпадение по артикулу', async () => {
  const result = await request('Ящик BOYARD qa8371AB/440');
  assert.ok(isKnowledgeBrief(result));
  assert.equal(result.status, 'supplied');
  assert.equal(result.items.length, 0);
  assert.equal(result.fittings?.status, 'supplied');
  assert.equal(result.fittings?.items.length, 1);
  assert.equal(result.fittings?.items[0].code, pair.code);
  assert.equal(result.fittings?.items[0].role, 'drawer');
  assert.deepEqual(result.fittings?.requested, [{ brand: true, code: true, nominal: false }]);
  assert.ok(!isKnowledgeBrief({ ...result, fittings: { ...result.fittings, path: 'лишнее' } }));
  assert.ok(!isKnowledgeBrief({ ...result, fittings: { ...result.fittings, requested: [] } }));
  assert.ok(!isKnowledgeBrief({ ...result, fittings: { ...result.fittings, items: [pair] } }));
  assert.ok(!isKnowledgeBrief({ ...result, fittings: { ...result.fittings, status: 'noMatch' } }));
});

test('нет подмены марки, кода, номинала, вида механизма или известного хода', async () => {
  for (const text of [
    'Направляющие скрытого монтажа Hettich 440 мм', 'Ящик Hettich QA8371Ab/440',
    'Скрытые направляющие BOYARD QA8371Ab/440, номинал 412 мм',
    'Ящик BOYARD QA8371Ab/441', 'Петли Боярд арт. QA8371Ab/440', 'Петля HETTICH 9876532',
    'Направляющие скрытого монтажа Blum 440 мм', 'Фасад открывается вниз',
    'Скрытые направляющие BOYARD, ход 405 мм', 'Направляющие скрытого монтажа BOYARD 440 и 412 мм',
  ]) {
    const advice = await request(text);
    assert.equal(advice?.fittings?.status, 'noMatch', text);
    assert.deepEqual(advice.fittings.items, []);
  }
});

test('номинал, габарит и ход не заменяют друг друга, указываются заданные условия', async () => {
  const pairAdvice = await request('Шкаф глубиной 412 мм. Направляющие скрытого монтажа Боярд 440 мм, ход 412 мм');
  assert.equal(pairAdvice?.fittings?.items[0].nominal, 440);
  assert.equal(pairAdvice?.fittings?.items[0].motion?.scope, 'pair');
  assert.deepEqual(pairAdvice?.fittings?.requested[0], { brand: true, nominal: true, code: false });
  const hettichAdvice = await request('Скрытые направляющие Хеттих 450 мм');
  assert.equal(hettichAdvice?.fittings?.items[0].brand, 'HETTICH');
  assert.equal(hettichAdvice?.fittings?.items[0].motion, undefined);
  const travel = await request('Комод глубиной 540 мм, скрытые направляющие, ход 398 мм');
  assert.equal(travel?.fittings?.items[0].nominal, 440);
  assert.equal(travel?.fittings?.requested[0].nominal, false);
});

test('в одном задании учитываются две марки, назначение и отрицание', async () => {
  const advice = await request('Петли Hettich и скрытые направляющие Boyard 440 мм');
  assert.deepEqual(advice?.fittings?.items.map(i => i.kind).sort(), ['concealed', 'hinge']);
  assert.ok(advice?.fittings?.requested.every(item => item.brand));
  const push = await request('Без ручек, открывание нажатием');
  assert.deepEqual(push?.fittings?.items.map(i => i.kind), ['push']);
  assert.equal(push?.fittings?.requested[0].brand, false);
  const up = await request('Подъёмник для верхней двери');
  assert.equal(up?.fittings?.items[0].kind, 'lift');
  assert.ok(up?.fittings?.items[0].limits.includes('motionUnconfirmed'));
  assert.equal((await request('Верхний фасад без ручек'))?.fittings, undefined);
});

test('изолированный режим, локальная покраска и отсутствие прав не читают фирменные данные', async () => {
  let reads = 0;
  const broken = { ...provider, maker: { allowed: () => true, read: async () => { reads++; throw new Error('закрыто'); } } };
  const pilot = { ...broken, mode: 'pilot' as const, read: async () => ({ mode: 'pilot' as const, cards: [] }) };
  assert.equal((await request('Петли', pilot))?.fittings, undefined);
  assert.equal((await request('Петли', { ...broken, maker: { ...broken.maker, allowed: () => false } }))?.fittings, undefined);
  assert.equal((await request('Только перекрась ручки', broken)), undefined);
  assert.equal((await request('Стол', broken))?.fittings, undefined);
  assert.equal(reads, 0);
  assert.equal((await request('Петли', broken))?.fittings?.status, 'unavailable');
  assert.equal(reads, 1);
});

test('сводка выдаётся один раз проверенному владельцу и не повторяется после отзыва прав', async () => {
  let allowed = true;
  const bound = bindKnowledge('staff', { ...provider, maker: { allowed: () => allowed, read: async () => cards } });
  const supplied = await bound.prepare({ instruction: 'Петля Hettich 9876531', withImages: false, sizes: {} });
  assert.ok(supplied);
  assert.deepEqual(JSON.parse(supplied.text.split('\n').at(-1)!), bound.selection()?.brief);
  assert.equal(bound.selection()?.brief.fittings?.items[0].code, hinge.code);
  allowed = false;
  assert.throws(() => bound.beforeCall());
});

test('точный артикул направляющей важнее общего названия, явное противоречие исключается', async () => {
  const ordinary = await request('Поставь направляющие BOYARD QA8371Ab/440');
  assert.equal(ordinary?.fittings?.items[0].kind, 'concealed');
  const ball = await request('Шариковые направляющие BOYARD QA8371Ab/440');
  assert.equal(ball?.fittings?.status, 'noMatch');
  const two = await request('У тумбы ящики. Нужна фурнитура Боярд QA8371Ab/440 и ручка');
  assert.deepEqual(two?.fittings?.items.map(i => i.kind), ['concealed', 'handle']);
  assert.deepEqual(two?.fittings?.requested.map(i => i.code), [true, false]);
  assert.equal((await request('Распашная дверца, петли Hettich'))?.fittings?.items.length, 1);
});

test('непроверяемые обязательные свойства исключают уверенное назначение артикула', async () => {
  for (const phrase of ['Ручка-скоба с шагом 131 мм', 'Ящик со скрытыми направляющими на 34 кг',
    'Открывание вверх на газлифте 93 Н', 'Ручка длиной 190 мм', 'Петли с доводчиком']) {
    const brief = await request(phrase);
    assert.equal(brief?.fittings?.status, 'noMatch', phrase);
    assert.equal(brief.fittings.requirementsUnverified, true);
    assert.deepEqual(brief.fittings.items, []);
  }
  for (const phrase of ['Открыть вниз на подъёмнике', 'Откидной фасад вниз на газлифте', 'Петли UnknownBrand']) {
    assert.equal((await request(phrase))?.fittings?.status, 'noMatch', phrase);
  }
});

test('длина номинала учитывается вместе с прилагательным, габариты изделия не смешиваются с ней', async () => {
  const ok = await request('Ящик глубиной 580 мм. Скрытые направляющие HETTICH номинальной длиной 450 мм');
  assert.equal(ok?.fittings?.items[0].nominal, 450);
  assert.equal(ok?.fittings?.requested[0].nominal, true);
  assert.equal((await request('Скрытые направляющие Hettich номинальной длиной 449 мм'))?.fittings?.status, 'noMatch');
});

test('учитывает предлог перед номиналом, не предлагает запрещённую марку или ручку', async () => {
  const valid = await request('Пара направляющих Hettich скрытого монтажа на 450 мм');
  assert.equal(valid?.fittings?.items[0].nominal, 450);
  assert.equal(valid?.fittings?.items[0].role, 'pair');
  assert.equal(valid?.fittings?.requested[0].nominal, true);
  for (const phrase of ['Скрытые направляющие на 449 мм', 'Скрытые направляющие вместо BOYARD',
    'Петли не Hettich', 'Без ручек BOYARD, артикул QA7008', 'Направляющие BOYARD QA8371Ab/440 или 412 мм']) {
    assert.equal((await request(phrase))?.fittings?.status, 'noMatch', phrase);
  }
});

test('при открытии редакции передаются только совпадающие с текущим справочником сведения', async () => {
  const { visibleBrief } = await import('../../apps/api/src/web/approval3d-maker-advice.js');
  const current = await request('Петли Hettich');
  assert.ok(current?.fittings?.items.length);
  assert.deepEqual(await visibleBrief(current, 'staff', provider), current);
  assert.equal(await visibleBrief(current, 'other', provider), undefined);
  assert.equal(await visibleBrief(current, 'staff', { ...provider, mode: 'pilot' }), undefined);
  assert.equal(await visibleBrief(current, 'staff', { ...provider, maker: undefined }), undefined);
  const tampered = structuredClone(current);
  tampered.fittings!.items[0].meshes++;
  assert.equal(await visibleBrief(tampered, 'staff', provider), undefined);
  let allowed = true;
  const revoked = { ...provider, maker: { allowed: () => allowed, read: async () => { allowed = false; return cards; } } };
  assert.equal(await visibleBrief(current, 'staff', revoked), undefined);
});

test('артикул и номинал после запятой уточняют предшествующую фурнитуру', async () => {
  const unknown = await request('Петли Hettich, код 9876532');
  assert.equal(unknown?.fittings?.status, 'noMatch');
  for (const phrase of ['Петли Hettich, артикул 9876531', 'Петли с артикулом 9876531']) {
    const exact = await request(phrase);
    assert.deepEqual(exact?.fittings?.items.map(i => i.code), [hinge.code]);
    assert.equal(exact?.fittings?.requested[0].code, true);
    assert.equal(exact?.fittings?.unresolved, undefined);
  }
  const both = await request('Скрытые направляющие, номинал 440 мм и петли Hettich');
  const i = both!.fittings!.items.findIndex(item => item.kind === 'concealed');
  assert.equal(both?.fittings?.items[i]?.nominal, 440);
  assert.deepEqual(both?.fittings?.requested[i], { brand: false, code: false, nominal: true });
  const partial = await request('Скрытые направляющие, номинал 447 мм и петли Hettich');
  assert.deepEqual(partial?.fittings?.items.map(i => i.kind), ['hinge']);
  assert.ok(partial?.fittings?.unresolved);
});

test('длина ограничивает направляющую независимо от порядка слов, глубина изделия исключается', async () => {
  for (const phrase of ['Направляющие скрытого монтажа, длина 447 мм', 'Направляющие для ящика скрытого монтажа 447 мм',
    'Скрытые направляющие BOYARD QA8371Ab/440 длина 412 мм']) {
    assert.equal((await request(phrase))?.fittings?.status, 'noMatch', phrase);
  }
  const valid = await request('Тумба глубина 530 мм направляющие скрытого монтажа 450 мм');
  assert.equal(valid?.fittings?.items[0].nominal, 450);
  assert.ok(valid?.fittings?.requested[0].nominal);
});

test('неизвестный и повреждённый код нельзя отбрасывать или сокращать до существующего', async () => {
  for (const code of ['0000123x', '97831', '9876531+', '9876531я', '9876531/произвольный', '9876531#']) {
    assert.equal((await request('Петли Hettich ' + code))?.fittings?.status, 'noMatch', code);
  }
});

test('артикул не отменяет запрет на механизм или производителя', async () => {
  for (const phrase of ['Петли не от Hettich', 'Не ставь петли Hettich 9876531', 'Без петель Hettich 9876531',
    'Ручки BOYARD QA7008 не ставить', 'Петли МаркаТест', 'Петли неизвестнаямарка', 'Ручки от Неизвестной']) {
    assert.equal((await request(phrase))?.fittings?.items.length ?? 0, 0, phrase);
  }
});

test('номера, скобки и кавычки сохраняют требование точного артикула', async () => {
  for (const token of ['№9876531', '#9876531', '№ 9876531', '(9876531)', '«9876531»', '"9876531"', '[9876531]',
    'с артикулом «9876531»', 'код №9876531', '“9876531”', '(№9876531)', '(«9876531»)']) {
    const exact = (await request('Петли Hettich ' + token))?.fittings;
    assert.equal(exact?.items[0]?.code, hinge.code, token);
    assert.ok(exact.requested[0].code, token);
    const missing = await request('Петли Hettich ' + token.replace('9876531', '9876532'));
    assert.equal(missing?.fittings?.status, 'noMatch', token);
  }
  for (const token of ['(9876531', '«9876531)', '№9876531+', '(9876531)я', '«9876531+»', '#9876531ю', '«МаркаТест»']) {
    assert.equal((await request('Петли Hettich ' + token))?.fittings?.items.length, 0, token);
  }
});

test('описание без механизма и кода не читает каталог независимо от числа частей', async () => {
  let reads = 0;
  const source = { ...provider, maker: { allowed: () => true, read: async () => { reads++; return cards; } } };
  const brief = await request('Стол, большой, светлый, прямой, дуб, лак, гладкий, строгий, глубина 610 мм', source);
  assert.equal(brief?.fittings, undefined);
  assert.equal(reads, 0);
});

test('для заданной направляющей в сводке нет случайных размеров короба и чужого хода', async () => {
  const panel = [2, 1, 3, 10, 0, 0, [0, 0, 0], [370, 10, 390], 370, 390] as const;
  const base = { id: 'a'.repeat(24), s: [0, 0, 1, 0, 1, [0]], h: [0, 0, 0, 0], r: 0, b: [1, 915, 840, 615] } as const;
  const box = {
    ...base, id: 'b'.repeat(24), s: [0, 0, 1, 0, 14, [0]], h: [16, 16, 0, 0],
    d: [3, 2, 0, 395, 120, 470, 17, 15, 85, 8, 11, 4, 4, 1, 1, 7.5, 7.5],
  } as const;
  const moving = {
    ...base, id: 'c'.repeat(24), s: box.s, h: box.h, p: [panel, panel, panel], f: [[0, 2 ** 7, []]],
    n: [3, 3, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    m: [[3, [0, 0, 0], [0, 0, 342], null, null, null, [0, 1, 2], [0]]],
  } as const;
  const local: KnowledgeProvider = { ...provider, read: async () => ({ mode: 'library', cards: [base, box, moving] }) };
  for (const phrase of ['направляющие BOYARD QA8371Ab/440', 'скрытые направляющие на 440 мм',
    'направляющие скрытого монтажа 441 мм']) {
    const brief = await request('Комод с ящиками, ' + phrase, local);
    assert.deepEqual(brief?.items.map(i => i.purpose), ['product']);
    assert.ok(brief?.items.every(i => !i.motion && !i.drawer));
  }
  const independent = await request('Комод с ящиками, петли Hettich 9876531', local);
  assert.ok(independent?.items.some(i => i.drawer));
  assert.equal(independent?.fittings?.items[0].kind, 'hinge');
});
