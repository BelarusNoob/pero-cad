import assert from 'node:assert/strict';
import { test } from 'vitest';
import { addEntry, changeFinish, initialSession, restoreSession, switchVersion } from '../../apps/frontend/src/session.js';

test('демонстрация начинается с одного дубового изделия без пометок', () => {
  assert.deepEqual(initialSession(), {
    current: 1,
    versions: [{
      id: 1, parent: null, finish: 'oak', accents: {}, targets: [], note: 'Первоначальный вариант',
    }],
    entries: [],
  });
});

test('для всего изделия создаётся новая редакция с выбранной отделкой', () => {
  const original = initialSession();
  const next = changeFinish(original, [], 'walnut', 'Комод в орехе');
  assert.equal(next.current, 2);
  assert.deepEqual(next.versions[1], {
    id: 2, parent: 1, finish: 'walnut', accents: {}, targets: [], note: 'Комод в орехе',
  });
  assert.deepEqual(original, initialSession());
});

test('отделка выделенных деталей не затрагивает остальные детали, опоры и прошлые редакции', () => {
  const first = changeFinish(initialSession(), ['top'], 'walnut', 'Крышка в орехе');
  const selected = ['drawer-1', 'drawer-2', 'legs', 'drawer-2', 'unknown'];
  const second = changeFinish(first, selected, 'sage', 'Верхние фасады');
  selected.length = 0;
  assert.deepEqual(second.versions[2], {
    id: 3, parent: 2, finish: 'oak', note: 'Верхние фасады',
    accents: { top: 'walnut', 'drawer-1': 'sage', 'drawer-2': 'sage' },
    targets: ['drawer-1', 'drawer-2'],
  });
  assert.deepEqual(first.versions[1].accents, { top: 'walnut' });
});

test('повтор отделки и выбор без окрашиваемых деталей не создают редакций', () => {
  const start = initialSession();
  assert.equal(changeFinish(start, [], 'oak', ''), start);
  const next = changeFinish(start, ['top'], 'ivory', 'Крышка');
  assert.equal(changeFinish(next, ['top'], 'ivory', ''), next);
  assert.equal(changeFinish(next, ['back'], 'oak', ''), next);
  assert.equal(changeFinish(next, ['legs', 'missing', '__proto__'], 'sage', ''), next);
});

test('возврат к основной отделке убирает акцент у детали, смена отделки изделия сбрасывает все акценты', () => {
  const accented = changeFinish(initialSession(), ['left', 'right'], 'ivory', 'Боковины');
  const one = changeFinish(accented, ['left'], 'oak', 'Левая в дубе');
  assert.deepEqual(one.versions[2].accents, { right: 'ivory' });
  const all = changeFinish(one, [], 'oak', 'Все детали в дубе');
  assert.deepEqual(all.versions[3].accents, {});
  assert.equal(changeFinish(all, [], 'oak', ''), all);
});

test('правка старой редакции создаёт независимую ветку и сохраняет обе версии', () => {
  const first = changeFinish(initialSession(), ['top'], 'sage', 'Первая крышка');
  const second = changeFinish(switchVersion(first, 1), ['left'], 'walnut', 'Ещё вариант');
  assert.equal(first.current, 2);
  assert.equal(second.current, 3);
  assert.equal(second.versions[2].parent, 1);
  assert.deepEqual(second.versions[2].accents, { left: 'walnut' });
  const returned = switchVersion(second, 2);
  assert.equal(returned.current, 2);
  assert.deepEqual(returned.versions[1], first.versions[1]);
  assert.equal(switchVersion(returned, 99), returned);
  assert.equal(switchVersion(returned, 1.5), returned);
});

test('пометка сохраняет адресатов и редакцию без изменения модели по тексту', () => {
  const selected = ['drawer-1', 'legs', 'legs', 'missing'];
  const first = addEntry(initialSession(), ' Сделай в орехе ', selected);
  selected.length = 0;
  assert.deepEqual(first.versions, initialSession().versions);
  const second = changeFinish(first, [], 'sage', 'Новый цвет');
  const noted = addEntry(second, 'Оставить как есть', []);
  assert.deepEqual(noted.entries, [
    { id: 1, revision: 1, text: 'Сделай в орехе', targets: ['drawer-1', 'legs'] },
    { id: 2, revision: 2, text: 'Оставить как есть', targets: [] },
  ]);
  assert.equal(first.entries.length, 1);
  assert.equal(addEntry(first, '  ', ['top']), first);
  assert.equal(addEntry(first, 'Уточнить', ['constructor']), first);
});

test('после открытия сохранённой сессии доступны ответвления, пометки и выбранная редакция', () => {
  const first = addEntry(initialSession(), 'Проверить опоры', ['legs']);
  const second = changeFinish(first, [], 'walnut', 'Первый вариант');
  const third = changeFinish(switchVersion(second, 1), ['top'], 'ivory', 'Второй вариант');
  const saved = switchVersion(third, 2);
  assert.deepEqual(restoreSession(JSON.stringify(saved)), saved);
  assert.deepEqual(restoreSession(null), initialSession());
  assert.deepEqual(restoreSession('{'), initialSession());
});

test('повреждённые редакции, пометки и ссылки на несуществующие объекты отклоняются целиком', () => {
  const valid = addEntry(changeFinish(initialSession(), ['top'], 'sage', 'Крышка'), 'Проверить', ['top']);
  const [root, revision] = valid.versions;
  const [entry] = valid.entries;
  const rejects = (broken: unknown) => {
    const json = JSON.stringify(broken);
    assert.deepEqual(restoreSession(json), initialSession(), json);
  };
  rejects(null);
  rejects({});
  rejects({ ...valid, current: 3 });
  rejects({ ...valid, entries: null });
  for (const fields of [
    { parent: 2 }, { id: 1 }, { finish: 'red' }, { accents: [] }, { accents: { legs: 'oak' } },
    { accents: { top: 'red' } }, { targets: ['toString'] }, { note: 123 },
  ]) {
    rejects({ ...valid, versions: [root, { ...revision, ...fields }] });
  }
  for (const fields of [{ revision: 3 }, { text: {} }, { targets: ['missing'] }, { id: -1 }]) {
    rejects({ ...valid, entries: [{ ...entry, ...fields }] });
  }
});
