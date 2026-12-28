import assert from 'node:assert/strict';
import { it } from 'vitest';
import { jointJob, makeJointFixture } from '../../../scripts/acceptance/fixtures/approval-joints.mjs';
import { checkJointJob, parseJointJob, type JointJob } from '../src/approval-b3d-joint-job.js';
import { readApproval } from '../src/approval-b3d-model.js';
import { nativeChild, type NativeNode } from '../src/native-artifact.js';
import { compareApprovalJoints as compare } from '../src/approval-b3d-joints.js';

const bytes = makeJointFixture();
const source = jointJob(bytes);

it('проверяет строгую форму задания и возвращает независимый снимок', () => {
  const valid = { ...source, revisionId: '4c4a4466-020d-4c63-a9f9-d7af4565b17b', decisionId: '5282bc84-cc22-40d2-b13a-4979eb78be16' };
  const cloned = checkJointJob(valid);
  assert.deepEqual(cloned, valid);
  assert.notEqual(cloned.placements[0].entry, valid.placements[0].entry);
  assert.deepEqual(parseJointJob(JSON.stringify(valid)), valid);
  const position = source.placements[0];
  const repeated = { ...position, ownerUid: 703 };
  const many = Array.from({ length: 512 }, (_, i) => ({ ...position, ownerUid: 1000 + i }));
  assert.deepEqual(checkJointJob({ ...source, placements: many }).placements, many);
  for (const patch of [
    { version: 2 }, { confirmed: 1 }, { confirmed: false }, { extra: 'закрытое поле' },
    { decisionId: valid.decisionId }, { revisionId: 'abc' }, { revisionId: undefined },
    { referenceSha256: 'A'.repeat(64) }, { candidateSha256: 'a'.repeat(63) },
    ...[[], [{}], [...many, position], [position, position], [position, { ...repeated, sample: { ...position.sample, faceUid: 3 } }],
      ...[{ faceUid: 0 }, { ownerUid: 0x80000000 }, { edgeUid: 2.5 }, { faceUid: position.edgeUid }, { stray: 0 },
        { sample: { ...position.sample, edgeUid: position.sample.ownerUid } }, { entry: [0, 0, '0'] },
        { entry: [0, NaN, 0] }, { entry: [Infinity, 0, 0] }, { entry: [0, 0, -1000001] }, { entry: [0, 1] },
        { entry: new Array(3) }].map(p => [{ ...position, ...p }]),
    ].map(placements => ({ placements })),
  ]) assert.throws(() => checkJointJob({ ...source, ...patch }), /задан/iu);
  assert.throws(() => checkJointJob(Object.create(source)));
  assert.throws(() => checkJointJob({ ...source, get confirmed() { return true; } }));
});

it('отклоняет повторы ключей JSON, округление UID и превышение размера без вывода входных данных', () => {
  const json = JSON.stringify(source);
  const max = 256 * 1024;
  assert.deepEqual(parseJointJob(json.padEnd(max)), source);
  for (const text of [
    json.padEnd(max + 1), json.replace('"ownerUid":702', '"ownerUid":702.0000000000000000001'),
    json.replace('"ownerUid":702', '"ownerUid":702e0'),
    json.replace('"faceUid":400', '"faceUid":0,"\\u0066aceUid":400'),
    json.replace('"sample":{', '"sample":{"ownerUid":1,'), json.replace('"confirmed"', '"confirmed":false,"confirmed"'),
    '{секретный текст', json.replace('"entry":[52', '"entry":[1e456'),
  ]) assert.throws(() => parseJointJob(text), (error: Error) => /задан/iu.test(error.message) && !error.message.includes('секретный'));
});

const field = (node: NativeNode, name: string) => nativeChild(node, name)!;
const typeChange = makeJointFixture({ edit(_, catalog) {
  Object.assign(field(catalog.children[0], 'ParamOffset'), { real: true });
} });

it('различает целую и вещественную запись одного свойства в каталоге только при запросе типов', () => {
  function offsetType(file: Buffer) {
    const types = new WeakMap<NativeNode, number>();
    const model = readApproval(file, 'projection', undefined, types);
    const entry = [...model.catalog.values()][0];
    const prop = field(entry, 'ParamOffset');
    assert.equal(prop.value, 0);
    return types.get(prop);
  }
  assert.equal(offsetType(bytes), 4);
  assert.equal(offsetType(typeChange), 5);
  assert.deepEqual(readApproval(bytes, 'projection'), readApproval(typeChange, 'projection'));
});

function twice(distinct = false) {
  return makeJointFixture({ edit(model, catalog) {
    const next = structuredClone(model.children[2]);
    field(next, 'ID').value = 703;
    field(field(next, 'Trans'), 'X').value = 94;
    model.children.push(next);
    if (distinct) {
      const entry = structuredClone(catalog.children[0]);
      const id = 345;
      entry.name = 'F' + id;
      field(entry, 'FastID').value = field(next, 'FastID').value = id;
      field(field(entry, 'Holes').children[0], 'Radius').value = 2.5;
      catalog.children.push(entry);
    }
  } });
}

function pairJob(reference: Buffer, candidate: Buffer, distinct = false): JointJob {
  const job = jointJob(reference, candidate);
  const position = structuredClone(job.placements[0]);
  position.ownerUid = 703;
  position.entry[0] = 94;
  if (distinct) position.sample.ownerUid = 703;
  job.placements.unshift(position);
  return job;
}

it('сверяет по исходным байтам обе схемы и ограничивает утверждения отчёта', () => {
  for (const secondaryStart of ['face', 'edge'] as const) {
    const data = makeJointFixture({ secondaryStart });
    const copy = Buffer.from(data);
    const job = jointJob(data);
    const report = compare(data, data, job);
    assert.deepEqual(data, copy);
    assert.equal(report.status, 'matched', report.message);
    assert.equal(report.checked, 1);
    assert.equal(report.expected, 1);
    assert.equal(report.candidateSha256, job.candidateSha256);
    assert.equal(report.referenceSha256, job.referenceSha256);
    assert.deepEqual(report.uncheckedContacts, []);
    assert.deepEqual([report.releaseAllowed, report.connectionsVerified, report.physicalDrillingVerified], [false, false, false]);
    assert.match(report.message, /сетк/iu);
    assert.doesNotMatch(JSON.stringify(report), /Контрольн/);
    const position = report.placements[0];
    assert.equal(position.status, 'matched');
    const m = position.measurement;
    assert.deepEqual(m.entry, job.placements[0].entry);
    assert.deepEqual(m.direction, [0, 0, -1]);
    assert.equal(m.secondaryStart, secondaryStart);
    assert.deepEqual(m.face, { entry: [52, 40, 18], exit: [52, 40, 0], diameterMm: 6, depthMm: 18, thicknessMm: 18 });
    assert.equal(m.edge.diameterMm, 3.5);
    assert.ok(Math.abs(m.edge.depthMm - 22) < 1e-8);
    assert.equal(m.edge.thicknessMm, 18);
    assert.ok(Math.abs(m.edge.entry[2] - 9) < 1e-8 && Math.abs(m.edge.exit[1] - 22) < 1e-8);
  }
});

it('каждому владельцу назначается конкретный образец, один образец разрешено повторять', () => {
  for (const distinct of [true, false]) {
    const data = twice(distinct), reference = distinct ? data : bytes;
    const job = pairJob(reference, data, distinct);
    const result = compare(reference, data, job);
    assert.equal(result.status, 'matched', result.message);
    assert.deepEqual(result.placements.map(p => p.ownerUid), [703, 702]);
    job.placements[0].sample.ownerUid = 702;
    job.placements[0].entry[0] += distinct ? 0 : .000001;
    const bad = compare(reference, data, job);
    assert.equal(bad.status, 'different');
    assert.equal(bad.checked, 2);
    assert.deepEqual(bad.placements.map(p => p.status), ['different', 'matched']);
    assert.ok('message' in bad.placements[0] && bad.placements[0].message);
  }
});

it('отличает подмену записи каталога, порядка и типов полей при повторно вычисленном хеше', () => {
  const changes = [
    typeChange,
    makeJointFixture({ secondaryStart: 'face' }),
    makeJointFixture({ edit(_, { children: [entry] }) { entry.children.reverse(); } }),
    makeJointFixture({ edit(_, { children: [entry] }) { field(entry, 'Name').value = 'ЗакрытоеИмя'; } }),
    makeJointFixture({ edit(_, { children: [entry] }) { field(entry, 'MaxY').value = 4; } }),
    makeJointFixture({ edit(_, { children: [entry] }) { field(entry, 'Holes').children.reverse(); } }),
    makeJointFixture({ edit(_, { children: [entry] }) { field(field(entry, 'Holes').children[1], 'Radius').value = 1.8; } }),
  ];
  for (const candidate of changes) {
    const report = compare(bytes, candidate, jointJob(bytes, candidate));
    assert.equal(report.status, 'different');
    assert.equal(report.placements[0].status, 'different');
    assert.doesNotMatch(JSON.stringify(report), /ЗакрытоеИмя/);
  }
});

it('отклоняет отсутствие крепежа, лишние установки и неверный образец', () => {
  const empty = makeJointFixture({ edit(model) { model.children.pop(); } });
  for (const candidate of [empty, twice()]) {
    const report = compare(bytes, candidate, jointJob(bytes, candidate));
    assert.equal(report.status, 'different');
    assert.match(report.message, /креп[её]ж|установ/iu);
  }
  const incorrect = makeJointFixture({ edit({ children: [, edge] }) { field(field(edge, 'Trans'), 'Y').value = 30; } });
  assert.equal(compare(incorrect, bytes, jointJob(incorrect, bytes)).status, 'different');
  const job = jointJob(bytes);
  job.placements[0].sample.edgeUid = 901;
  assert.equal(compare(bytes, bytes, job).status, 'different');
});

it('оставляет отдельный список контактов без проверенного крепления', () => {
  const data = makeJointFixture({ edit(model) {
    const extra = structuredClone(model.children[1]);
    field(extra, 'Contour').value = Buffer.from(field(model.children[1], 'Contour').value as Buffer);
    field(extra, 'ID').value = 409;
    field(field(extra, 'Trans'), 'Y').value = 6;
    model.children.push(extra);
  } });
  const result = compare(bytes, data, jointJob(bytes, data));
  assert.equal(result.status, 'matched');
  assert.deepEqual(result.uncheckedContacts, [{ faceUid: 400, edgeUid: 409 }]);
});

it('закрывает прямой вызов при неверном задании, ошибке чтения, предупреждениях и посторонней обработке', () => {
  for (const patch of [{ confirmed: false }, { referenceSha256: '1'.repeat(64) }, { candidateSha256: '2'.repeat(64) }]) {
    const result = compare(bytes, bytes, { ...source, ...patch });
    assert.equal(result.status, 'incomplete');
    assert.deepEqual(result.placements, []);
  }
  for (const data of [
    Buffer.from('ЗакрытоеИмя'),
    makeJointFixture({ edit({ children: [, , owner] }, { children: [entry] }) { owner.children.push(field(entry, 'Holes')); } }),
    makeJointFixture({ edit({ children: [, , owner] }) { owner.children.push(field(owner, 'FastID')); } }),
    makeJointFixture({ edit({ children: [, , owner] }) { field(owner, 'FastID').value = 123456; } }),
    makeJointFixture({ edit({ children: [face] }) { face.children.push({ name: 'Cuts', value: true, children: [] }); } }),
    makeJointFixture({ edit(_, { children: [entry] }) { entry.children.push({ name: 'ЗакрытоеИмя', value: 1, children: [] }); } }),
    makeJointFixture({ edit(_, { children: [entry] }) { field(field(entry, 'Holes').children[0], 'DrillMode').value = 3; } }),
    makeJointFixture({ edit({ children: [, , owner] }) { field(field(owner, 'Trans'), 'X').value = 1; } }),
  ]) {
    const result = compare(data, data, jointJob(data));
    assert.equal(result.status, 'incomplete');
    assert.doesNotMatch(JSON.stringify(result), /ЗакрытоеИмя/);
  }
});

it('принимает только простые уникальные текстовые поля User и не переносит значения в отчёт', () => {
  const prop = (name: string, value?: NativeNode['value'], ...children: NativeNode[]): NativeNode => ({ name, value, children });
  const row = (name: string, value: NativeNode) => prop('Var', undefined, prop('Name', name), value);
  const text = prop('Value', 'ВнутреннееЗначение');
  const first = row('Описание', text);
  const withUser = (...vars: NativeNode[]) => makeJointFixture({ edit({ children: [, , owner] }) {
    field(owner, 'Params').children.push(prop('User', undefined, ...vars));
  } });
  const reference = withUser(first, row('Второе поле', text));
  const result = compare(reference, bytes, jointJob(reference, bytes));
  assert.equal(result.status, 'matched');
  assert.doesNotMatch(JSON.stringify(result), /ВнутреннееЗначение|Описание/);
  for (const data of [
    withUser(first, first), withUser(row('Название', prop('Value', 1))),
    withUser(row('Название', prop('Value', 'текст', prop('Holes')))),
    withUser(prop('Var', undefined, text, text)), withUser(prop('Holes')),
  ]) assert.equal(compare(data, data, jointJob(data)).status, 'incomplete');
});

it('не скрывает прошедшую проверку рядом с неоднозначным каналом и не засчитывает его как проверенный', () => {
  const candidate = makeJointFixture({ edit(model) {
    const next = structuredClone(model.children[2]);
    field(next, 'ID').value = 703;
    field(field(next, 'Trans'), 'X').value = 2;
    model.children.push(next);
  } });
  const job = pairJob(bytes, candidate);
  job.placements[0].entry[0] = 2;
  const result = compare(bytes, candidate, job);
  assert.equal(result.status, 'incomplete');
  assert.deepEqual(result.placements.map(p => p.status), ['incomplete', 'matched']);
  assert.equal(result.checked, 1);
  assert.equal(result.expected, 2);
});

it('ограничивает число сопоставлений панелей до расчёта контактов', () => {
  const large = makeJointFixture({ edit(model) {
    const panel = model.children[0];
    for (let i = 0; i < 1414; i++) model.children.push({ ...panel,
      children: panel.children.map(c => c.name === 'ID' ? { ...c, value: 5000 + i } : c) });
  } });
  const result = compare(bytes, large, jointJob(bytes, large));
  assert.equal(result.status, 'incomplete');
  assert.match(result.message, /предел/iu);
});

it('сравнивает все байты сетки при одинаковых каналах и заявленных габаритах', () => {
  const mesh = makeJointFixture({ mesh: true });
  const result = compare(mesh, mesh, jointJob(mesh));
  assert.equal(result.status, 'matched');
  const first = result.placements[0];
  assert.ok(first.status === 'matched' && first.hasMesh);
  const changed = makeJointFixture({ mesh: true, edit(_, { children: [entry] }) {
    const data = field(entry, 'TriData').value as Buffer;
    // Меняем флаг последнего треугольника, оставляя координаты прежними.
    data.writeUInt32LE(1, data.length - 4);
  } });
  assert.equal(compare(mesh, changed, jointJob(mesh, changed)).status, 'different');
  assert.equal(compare(mesh, bytes, jointJob(mesh, bytes)).status, 'different');
});

it('не допускает подмену содержимого между вычислением хеша и чтением документа', () => {
  const invalid: Buffer = Buffer.alloc(bytes.length);
  invalid.subarray = bytes.subarray.bind(bytes);
  const result = compare(bytes, invalid, jointJob(bytes, invalid));
  assert.equal(result.status, 'incomplete');
  Object.defineProperties(invalid, { buffer: { value: bytes.buffer }, byteOffset: { value: bytes.byteOffset } });
  assert.equal(compare(bytes, invalid, source).status, 'incomplete');
});

it('при разном обозначении материала показывает только результат сравнения по каждой панели', () => {
  for (const index of [0, 1]) {
    const changed = makeJointFixture({ edit(model) {
      field(model.children[index], 'Mat').value = 'Закрытый материал';
    } });
    const report = compare(bytes, changed, jointJob(bytes, changed));
    assert.equal(report.status, 'matched');
    assert.equal(report.materialCompatibilityVerified, false);
    assert.doesNotMatch(JSON.stringify(report), /Закрытый|Контрольная плита/iu);
    assert.match(report.message, /названи.*различ/iu);
    assert.match(report.message, /пригодность.*материал.*не подтверждена/iu);
    const placement = report.placements[0];
    assert.equal(placement.status, 'matched');
    assert.deepEqual(placement.materialNames, index === 0
      ? { face: 'different', edge: 'same' } : { face: 'same', edge: 'different' });
  }
  const same = compare(bytes, bytes, source);
  assert.equal(same.materialCompatibilityVerified, false);
  assert.match(same.message, /пригодность.*материал.*не подтверждена/iu);
  const empty = makeJointFixture({ edit(model) { field(model.children[0], 'Mat').value = ''; } });
  assert.equal(compare(bytes, empty, jointJob(bytes, empty)).status, 'incomplete');
  assert.equal(compare(bytes, bytes, {}).materialCompatibilityVerified, false);
});

it('сохраняет выбранный образец в каждой позиции, включая отказ при одном и том же FastID', () => {
  const data = twice();
  const job = pairJob(data, data, true);
  job.placements[0].sample.ownerUid = 702;
  job.placements[1].sample.ownerUid = 703;
  job.placements[1].entry[1] += 1;
  const samples = structuredClone(job.placements.map(p => p.sample));
  const result = compare(data, data, job);
  assert.deepEqual(result.placements.map(p => p.status), ['matched', 'different']);
  job.placements[0].sample.ownerUid = 99;
  assert.deepEqual(result.placements.map(p => p.sample), samples);
});

it('не принимает коды типа и идентификаторы, сохранённые как вещественные числа', () => {
  for (const [object, key] of [[0, 'Type'], [1, 'ID'], [2, 'ID'], [2, 'Type'], [2, 'FastID'], [3, 'FastID']] as const) {
    const data = makeJointFixture({ edit(model, catalog) {
      const row = object === 3 ? catalog.children[0] : model.children[object];
      Object.assign(field(row, key), { real: true });
    } });
    assert.equal(compare(data, data, jointJob(data)).status, 'incomplete', key);
  }
});

it('ограничивает названия материалов 4096 кодовыми единицами UTF-16 без вывода текста', () => {
  const withMaterial = (length: number) => makeJointFixture({ edit(model) {
    field(model.children[0], 'Mat').value = 'Закрытый материал'.padEnd(length, 'я');
  } });
  const max = withMaterial(4096);
  assert.equal(compare(max, max, jointJob(max)).status, 'matched');
  const over = withMaterial(4097);
  for (const [reference, candidate] of [[over, bytes], [bytes, over]]) {
    const result = compare(reference, candidate, jointJob(reference, candidate));
    assert.equal(result.status, 'incomplete');
    assert.match(result.message, /4096/);
    assert.doesNotMatch(JSON.stringify(result), /Закрытый материал/);
  }
});
