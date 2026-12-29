import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { codes, parseKnowledgeIndex, readKnowledgeIndex, type KnowledgeMode } from '../../apps/api/src/web/approval3d-knowledge-index.js';

const sample = {
  id: 'a'.repeat(24), s: [0, 0, 1, 0, 4, [1]], h: [2 ** 32, 0, 0, 0], r: 0,
  n: Array(12).fill(0), z: [1, 1],
};

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function parse(bytes: Buffer, mode: KnowledgeMode = 'library') {
  return parseKnowledgeIndex(bytes, { mode, sha256: digest(bytes) });
}

function encode(...cards: unknown[]) {
  return Buffer.from(JSON.stringify({ version: 1, cards }));
}

test('читает закреплённый индекс без потери старшего бита подсказок', () => {
  const bytes = encode(sample);
  assert.deepEqual(parse(bytes), { mode: 'library', cards: [sample] });
  assert.throws(() => parseKnowledgeIndex(bytes, { mode: 'library', sha256: '0'.repeat(64) }));
});

test('отклоняет весь файл при нарушении конверта или повторе ключей, включая экранированные', () => {
  const valid = encode(sample).toString();
  const oversized = Buffer.alloc(20 * 1024 ** 2 + 1, 32);
  oversized.write(valid);
  for (const bad of [
    encode(), encode(sample, sample), encode(...Array.from({ length: 6501 }, (_, i) => ({ ...sample, id: i.toString(16).padStart(24, '0') }))),
    Buffer.from(valid.replace('"version":1', '"version":2')),
    Buffer.from(valid.replace('"version":1', '"version":1,"version":1')),
    Buffer.from(valid.replace('"r":0', '"r":1,"\\u0072":0')),
    Buffer.from(valid.replace('"cards"', '"extra":null,"cards"')),
    Buffer.from(valid.replace('"cards"', '"extra":' + '['.repeat(32) + ']'.repeat(32) + ',"cards"')),
    Buffer.concat([Buffer.from([0xff]), encode(sample)]),
    oversized,
  ]) assert.throws(() => parse(bad), /^Error: Индекс недоступен$/);
});

test('проверяет коды, маски, профиль, связи и принадлежность к изолированному набору', () => {
  const { z, ...pilot } = sample;
  assert.deepEqual(parse(encode(pilot), 'pilot').cards, [pilot]);
  assert.throws(() => parse(encode(pilot)));
  assert.throws(() => parse(encode(sample), 'pilot'));
  const source = 'b'.repeat(20);
  assert.throws(() => parse(encode({ ...pilot, l: [[source]] }), 'pilot'));
  for (const bad of [
    { id: 'B'.repeat(24) }, { r: 32768 }, { r: '1' }, { r: 1.5 }, { note: 'текст' },
    { s: [0, 0, 1, 0, 15, [1]] }, { s: [0, 0, 1, 0, 1, [1, 1]] }, { h: [2 ** 33, 0, 0, 0] },
    { l: [[source, source]] }, { l: [[source], [source]] }, { z: [1, 2] }, { x: [] }, { t: [] },
  ]) assert.throws(() => parse(encode({ ...sample, ...bad })), JSON.stringify(bad));
});

test('сверяет геометрию, счётчики осей и ссылки движения с собственными панелями', () => {
  const size = [500, 16, 300];
  const origin = [0, 0, 0];
  const panel = [2, 1, 3, 16, 0, 0, origin, size, 500, 300];
  const axis = [5, 12, 1, 0, 1, 2, 3, 0];
  const part = {
    ...sample, b: [1, ...size], n: [1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 0, 1],
    p: [panel, panel], f: [[4, 0, [axis]]], m: [[3, origin, [0, 0, 15], null, 0, 1, [0], [0]]],
  };
  assert.deepEqual(parse(encode(part)).cards, [part]);
  for (const bad of [
    { b: [1, 0, -1, 0] }, { p: [] }, { p: [[...panel, 1]] }, { p: [[99, ...panel.slice(1)]] },
    { n: sample.n }, { f: [[4, 0, []]] }, { f: [[4, 0, [[...axis.slice(0, 7), 2]]]] },
    { f: [[4, 0, [[...axis.slice(0, 6), [1, 2, 3], 0]]]] },
    { f: [[4, 0, [axis], 10, ...origin, 0, 0, 0, 0]] }, { f: [[0, 0, [axis]]] },
    { m: [[3, origin, size, null, 0, 1, [1], [0]]] }, { m: [[0, origin, size, null, 0, 1, [], []]] },
    { d: [1, 0, 2, ...Array(14).fill(0)] },
  ]) assert.throws(() => parse(encode({ ...part, ...bad })), JSON.stringify(bad));
});

test('отделяет компоненты, локальные образцы и настройки с закрытыми перечислениями', () => {
  const base = { id: sample.id, r: 0, h: sample.h, z: sample.z };
  const component = { ...base, s: [0, 1, 3, 4, 2, []], b: [3, 3, 2, 1], l: [['1'.repeat(20)]] };
  const extra = {
    ...base, s: [1, 2, 4, 2, 0, [0]], x: [[1001, 1]],
    n: [1, 0, 0, null, null, null, null, 0, null, null, null, 0],
  };
  const template = { ...base, s: [2, 4, 5, 5, 0, []], t: ['BoardBox', null, [[0, 'ctNone']]] };
  for (const card of [component, extra, template]) assert.deepEqual(parse(encode(card)).cards, [card]);
  let tree: unknown = [];
  for (let i = 0; i < 7; i++) tree = [[0, tree]];
  for (const card of [
    { ...component, b: [1, 2, 3, 4] }, { ...component, n: sample.n }, { ...extra, x: [[99, 1]] },
    { ...extra, n: sample.n }, { ...template, t: ['BoardBox', null, [[0, 'текст']]] },
    { ...template, t: ['BoardBox', null, tree] }, { ...template, t: ['BoardBox', null, [[0, 1e10]]] },
  ]) assert.throws(() => parse(encode(card)), JSON.stringify(card));
});

test('переиспользует одну проверенную версию и отказывает после замены или удаления файла', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-'));
  try {
    const file = join(dir, 'index');
    const bytes = encode(sample);
    const config = { file, mode: 'library' as const, sha256: digest(bytes) };
    await writeFile(file, bytes);
    const [first, second] = await Promise.all([readKnowledgeIndex(config), readKnowledgeIndex(config)]);
    assert.deepEqual(first.cards, [sample]);
    assert.equal(first, second);
    assert.equal(first, await readKnowledgeIndex(config));
    await assert.rejects(readKnowledgeIndex({ ...config, mode: 'pilot' }));
    await assert.rejects(readKnowledgeIndex({ ...config, sha256: '0'.repeat(64) }));

    await readKnowledgeIndex(config);
    const replacement = encode({ ...sample, r: 1 });
    await writeFile(join(dir, 'next'), replacement);
    await rename(join(dir, 'next'), file);
    await assert.rejects(readKnowledgeIndex(config), /^Error: Индекс недоступен$/);
    const updated = { ...config, sha256: digest(replacement) };
    assert.equal((await readKnowledgeIndex(updated)).cards[0].r, 1);
    await rm(file);
    await assert.rejects(readKnowledgeIndex(updated), /^Error: Индекс недоступен$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('защищает общие карточки, их вложенные кортежи и словари от изменения', () => {
  const index = parse(encode(sample));
  const card = index.cards[0];
  assert.equal(Reflect.set(card, 'r', 0x7fff), false);
  assert.equal(card.r, 0);
  for (const value of [index, index.cards, card, card.s, card.s[5], codes, codes.hint]) {
    assert.ok(Object.isFrozen(value));
    assert.equal(Reflect.set(value, '0', 42), false);
  }
});

test('сохраняет дробные измерения, отклоняет округление версии, маски или индекса до целого', () => {
  const part = { ...sample, b: [1, 0.125, 1e-7, 42.875] };
  const bytes = encode(part);
  assert.deepEqual(parse(bytes).cards, [part]);
  for (const [before, after] of [
    ['"version":1', '"version":1.000000000000000001'],
    ['"r":0', '"r":1e-500'],
    ['"s":[0', '"s":[-9.3E-500'],
    ['"h":[4294967296', '"h":[4294967295.99999999999'],
    ['[1]]', '[10000000000000000001e-19]]'],
  ]) {
    const bad = bytes.toString().replace(before, after);
    assert.throws(() => parse(Buffer.from(bad)), after);
  }
});

test('локальная коробка компонента SketchUp недопустима у B3D в обоих режимах', () => {
  const { z, ...pilot } = sample;
  for (const mode of ['library', 'pilot'] as const) {
    const card = mode === 'pilot' ? pilot : sample;
    const valid = { ...card, b: [2, 1, 2, 3] };
    assert.deepEqual(parse(encode(valid), mode).cards, [valid]);
    assert.throws(() => parse(encode({ ...card, b: [3, 1, 2, 3] }), mode), mode);
  }
});

test('отказывает после добавления жёсткой ссылки и при первом чтении по ней', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-'));
  try {
    const file = join(dir, 'index');
    const alias = join(dir, 'alias');
    const bytes = encode(sample);
    const config = { file, mode: 'library' as const, sha256: digest(bytes) };
    await writeFile(file, bytes);
    await readKnowledgeIndex(config);
    await link(file, alias);
    await assert.rejects(readKnowledgeIndex(config), /^Error: Индекс недоступен$/);
    await assert.rejects(readKnowledgeIndex({ ...config, file: alias }), /^Error: Индекс недоступен$/);
    await rm(alias);
    assert.deepEqual((await readKnowledgeIndex(config)).cards, [sample]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('проверяет 15 значащих цифр дроби до округления и запись целых измерений', () => {
  const pattern = encode({ ...sample, b: [1, 0.125, 20, 30] }).toString();
  const box = (literal: string) => parse(Buffer.from(pattern.replace('0.125', literal))).cards[0].b;
  assert.deepEqual(box('0.00012345678901234500'), [1, 0.000123456789012345, 20, 30]);
  assert.deepEqual(box('123456789012345e-16'), [1, 0.0123456789012345, 20, 30]);
  assert.deepEqual(box('1.23456789012345E+2'), [1, 123.456789012345, 20, 30]);
  assert.deepEqual(box('42'), [1, 42, 20, 30]);
  for (const bad of [
    '1.25000000000000001', '0.1234567890123456', '1234567890123456e-16',
    '0.0001000000000000001E+3', '1.0', '1e0', '0.42e2',
  ]) assert.throws(() => box(bad), bad);
});
