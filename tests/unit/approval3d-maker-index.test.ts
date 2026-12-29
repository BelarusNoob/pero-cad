import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseMakerIndex } from '../../apps/api/src/web/approval3d-maker-index.js';
import { test } from 'vitest';
import {
  isMakerQuery, isMakerReport, isMakerSummary, toMakerSummary, type MakerCard, type MakerSummary,
} from '../../scripts/approval3d/knowledge-maker.js';

const summary: MakerSummary = {
  brand: 'BOYARD', sourceClass: 'table', kind: 'runner', role: 'drawer', code: 'ZZ999Ax/630',
  nominal: 630, meshes: 11, axisDefinitions: 7, limits: ['mountingUnverified'],
  motion: { kind: 'extension', travel: 515.375, scope: 'drawer' },
  variants: { heightCode: 118, inner: true, plus: false, sync: true },
};
const card: MakerCard = {
  ...summary, id: 'B90001', format: 'fr3d', profile: '23.15',
  variants: { heightCode: 118, inner: true, plus: false, sync: true, guideLevel: 2 },
};

test('выдаёт сведения об одном образце без внутренних полей и уровня анимации', () => {
  assert.deepEqual(toMakerSummary(card), summary);
  assert.ok(isMakerSummary(summary));
  assert.ok(!isMakerSummary(card));
  assert.ok(!isMakerSummary({ ...summary, variants: card.variants }));
});

test('строго проверяет параметры запроса, обзор и ограниченную выдачу', () => {
  const valid = { version: 1, code: 'zz999ax/630', brand: 'HETTICH', limit: 6 };
  assert.ok(isMakerQuery({ version: 1 }));
  assert.ok(isMakerQuery(valid));
  for (const bad of [null, [], {}, { version: 2 }, { version: 1, limit: 1 }, { ...valid, limit: 7 },
    { ...valid, code: 'AAA' }, { ...valid, code: 'A..8' }, { ...valid, code: 'file1.json' },
    { ...valid, code: 'X1\n' }, { ...valid, code: '../../test2' }, { ...valid, nominal: 0 },
    { ...valid, kind: 'other' }, { ...valid, role: 'hinge' }, { ...valid, name: 'метка' }])
    assert.ok(!isMakerQuery(bad));
  const result = { version: 1, releaseAllowed: false, total: 3, matched: 1, items: [summary] };
  assert.ok(isMakerReport(result));
  for (const bad of [{ releaseAllowed: true }, { items: [card] }, { total: 0 }, { matched: 0 },
    { items: [] }, { items: Array(7).fill(summary), matched: 7, total: 8 }, { token: 'нет' }])
    assert.ok(!isMakerReport({ ...result, ...bad }));
});

const hinge: MakerCard = {
  id: 'H99999', brand: 'HETTICH', sourceClass: 'marked', kind: 'hinge', role: 'component',
  format: 'fr3d', profile: '23.15', code: '0000099', meshes: 3, axisDefinitions: 8,
  limits: ['mountingUnverified', 'partial'], motion: { kind: 'rotation', scope: 'cup', angle: 105 },
};

test('отличает маркировку петли от комплекта и не переносит ход направляющей другого производителя', () => {
  const marked = toMakerSummary(hinge);
  assert.ok(isMakerSummary(marked));
  for (const bad of [{ code: 'X123456' }, { code: '123' }, { limits: ['mountingUnverified'] },
    { sourceClass: 'table' }, { role: 'assembly' }, { nominal: 500 }, { motion: summary.motion },
    { motion: { ...hinge.motion, angle: 60 } }, { variants: { side: 'left' } }])
    assert.ok(!isMakerSummary({ ...marked, ...bad }));
  for (const bad of [{ code: undefined }, { role: 'pair' }, { limits: [] }, { variants: { ...summary.variants, raw: true } },
    { limits: ['mountingUnverified', 'motionUnconfirmed'] }, { motion: { ...summary.motion, travel: 1.2345 } }])
    assert.ok(!isMakerSummary({ ...summary, ...bad }));
});

function parse(...items: unknown[]) {
  return checked(Buffer.from(JSON.stringify({ version: 1, items })));
}

function checked(bytes: Buffer) {
  return parseMakerIndex(bytes, createHash('sha256').update(bytes).digest('hex'));
}

test('проверяет целостность и версию перед выдачей неизменяемого списка с обеими марками', () => {
  const valid = parse(card, hinge);
  assert.deepEqual(valid, [card, hinge]);
  for (const field of [valid, valid[0], valid[0].variants, valid[1].limits]) assert.ok(Object.isFrozen(field));
  const text = JSON.stringify({ version: 1, items: [card] });
  assert.throws(() => parseMakerIndex(Buffer.from(text), '0'.repeat(64)));
  for (const input of [
    '', '\uFEFF' + text, text.replace('version', 'extra'), text.replace('"version":1', '"version":1,"version":1'),
    text.replace('515.375', '515.37500000000001'), text.replace('630,"meshes"', '630.0,"meshes"'),
    text.replace('"sync":true', '"sync":false,"\\u0073ync":true'),
    text.replace('"version":1', '"version":1.000000000000000001'),
    text.replace('"version":1', '"version":1,"other":true'),
  ]) assert.throws(() => checked(Buffer.from(input)), /^Error: Сведения о фурнитуре недоступны\.$/);
  assert.throws(() => checked(Buffer.from([0xff])));
  assert.throws(() => parse());
  assert.throws(() => parse(card, card));
});

test('отвергает целиком индекс с посторонними полями, смешанным происхождением или неполным вариантом', () => {
  for (const bad of [
    { ...card, id: 'H99998' }, { ...card, raw: 'файл' }, { ...card, variants: summary.variants },
    { ...card, profile: '11.14' }, { ...hinge, profile: '25.17' }, { ...hinge, format: 'f3d' },
    { ...hinge, motion: { ...hinge.motion, x: 1 } }, { ...hinge, motion: null },
    { ...hinge, variants: { noPlate: true } }, { ...hinge, limits: ['mountingUnverified'] },
  ]) assert.throws(() => parse(bad), JSON.stringify(bad));
});

test('не принимает путь к файлу за артикул и пустые места в массиве отчёта за карточки', () => {
  for (const code of ['archive/v2/manual.txt', 'path1/script.js', 'data1.svg', 'file1.json/part'])
    assert.ok(!isMakerQuery({ version: 1, code }), code);
  const sparse = Array(1);
  assert.ok(!isMakerReport({ version: 1, releaseAllowed: false, matched: 1, total: 1, items: sparse }));
  const partial = Object.assign(['mountingUnverified'], { path: 'example' });
  assert.ok(!isMakerSummary({ ...summary, limits: partial }));
});
