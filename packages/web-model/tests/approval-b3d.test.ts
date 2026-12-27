import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { deflateSync, inflateSync } from 'node:zlib';
import { it } from 'vitest';
import {
  makeWorkshopB3dFixture as fixture, makeCatalogMeshB3dFixture, makeEdgeTreatmentB3dFixture, makeSignedExtrusionB3dFixture,
} from '../../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { readNativePreviewModel } from '../src/native-artifact.js';
import { inspectApprovalB3d, compareApprovalB3d } from '../src/approval-b3d.js';

it('учитывает каждую установку общей записи и не обещает сверление панели', () => {
  const reference = fixture();
  const summary = inspectApprovalB3d(reference);
  assert.equal(summary.profile, '25.17');
  assert.equal(summary.objects, 5);
  assert.equal(summary.panels, 1);
  assert.equal(summary.cuts, 1);
  assert.equal(summary.placements, 2);
  assert.equal(summary.holeOwners, 2);
  assert.equal(summary.holes, 2);
  assert.equal(summary.worldAxes, 2);
  assert.equal(summary.physicalDrillingConfirmed, false);
  assert.equal(summary.panelHolesConfirmed, false);
  const check = compareApprovalB3d({ reference, candidate: fixture() });
  assert.equal(check.differences, 0);
  assert.equal(check.issues, 0);
  assert.deepEqual(check.findings, []);
});

it('не принимает два одинаково неполных файла за подтверждение фурнитуры', () => {
  for (const fault of ['missing-catalog', 'duplicate-catalog-entry', 'duplicate-catalog-list', 'unmatched-reference',
    'invalid-hole-direction', 'missing-transform', 'catalog-mesh', 'instance-mesh'] as const) {
    const reference = fixture({ fault });
    const check = compareApprovalB3d({ reference, candidate: reference });
    assert.ok(check.issues > 0, fault);
    assert.equal(check.differences, 0);
  }
  assert.ok(inspectApprovalB3d(fixture({ references: 0 })).issues > 0);
  assert.throws(() => inspectApprovalB3d(Buffer.from('не модель')));
});

// Меняем ровно одно значение в синтетической фикстуре. Файлы на диске не создаются.
function replaceOnce(bytes: Buffer, original: Buffer, replacement: Buffer) {
  const offset = bytes.indexOf(Buffer.of(1, 0, 0, 255, 1)) + 5;
  const body = inflateSync(bytes.subarray(offset)), at = body.indexOf(original);
  assert.ok(at >= 0);
  assert.equal(original.length, replacement.length);
  replacement.copy(body, at);
  return Buffer.concat([bytes.subarray(0, offset), deflateSync(body)]);
}

it('разрешает только исполненную замену Mat одной заданной панели, не выдаёт названий', () => {
  const reference = fixture({ panels: 2 });
  const from = 'Контрольная плита', expected = from.replace('Контрольная', 'Обновлённая');
  const material = { uid: 400, expected };
  const replace = (b: Buffer) => replaceOnce(b, Buffer.from(from, 'utf16le'), Buffer.from(expected, 'utf16le'));
  const candidate = replace(reference);
  const check = compareApprovalB3d({ reference, candidate, material });
  assert.equal(check.issues, 0);
  assert.equal(check.differences, 0);
  for (const result of [
    compareApprovalB3d({ reference, candidate }),
    compareApprovalB3d({ reference, candidate: reference, material }),
    compareApprovalB3d({ reference, candidate: replace(candidate), material }),
    compareApprovalB3d({ reference, candidate, material: { ...material, uid: 401 } }),
    compareApprovalB3d({ reference, candidate, material: { ...material, expected: expected + ' ' } }),
  ]) {
    assert.ok(result.differences > 0);
    assert.doesNotMatch(JSON.stringify(result), /плита|Контрольная|Обновлённая/);
  }
});

it('связывает снимок со всеми UID и числами операций именно их владельцев', () => {
  const reference = fixture(), candidate = fixture({ fault: 'nested-reference' });
  const result = compareApprovalB3d({ reference, candidate });
  const expected = (parent: number | null) => createHash('sha256').update(JSON.stringify([
    [100, 0, 0, 0, 0, null, null, null, []], [200, 0, 0, 0, 0, null, null, null, []],
    [400, 1, 0, 1, 0, 200, 18, 'Контрольная плита', []],
    [1000, 0, 0, 0, 1, parent, null, null, [[6, 14, 2, 0, 0, 0, 0, 0, -1]]],
    [1001, 0, 0, 0, 1, parent, null, null, [[6, 14, 2, 0, 0, 0, 0, 0, -1]]],
  ])).digest('hex');
  assert.deepEqual(result.identity, { before: expected(null), after: expected(200) });
  assert.ok(result.findings.some(f => f.code === 'B3D_PARENT' && f.uid === 1000));
  assert.ok(result.findings.some(f => f.field === 'WorldAxes' && f.uid === 1001));
});

it('различает производственную кромку и рёбра сетки, читает все три профиля', () => {
  const reference = makeEdgeTreatmentB3dFixture();
  const candidate = replaceOnce(reference, Buffer.from('К1', 'utf16le'), Buffer.from('К2', 'utf16le'));
  const check = compareApprovalB3d({ reference, candidate });
  assert.equal(check.before.profile, '23.15');
  assert.equal(check.before.butts, 4);
  assert.ok(check.findings.some(f => f.field === 'Butts' && f.uid === 400));
  const legacy = makeCatalogMeshB3dFixture({ legacy: true });
  const other = makeCatalogMeshB3dFixture({ legacy: true, legacyReferencePointCount: 1 });
  const edges = compareApprovalB3d({ reference: legacy, candidate: other });
  assert.equal(edges.before.profile, '10.13');
  assert.equal(edges.before.holes, 0);
  assert.ok(edges.issues > 0);
  assert.ok(edges.findings.some(f => f.code === 'B3D_CATALOG' && f.field === 'Edges'));
});

// Словарь полей и целочисленная запись принадлежат только тестовой фикстуре.
function editNumber(bytes: Buffer, name: string, from: number, to: number) {
  const offset = bytes.indexOf(Buffer.of(1, 0, 0, 255, 1)) + 5;
  const body = inflateSync(bytes.subarray(offset));
  let cursor = 4;
  for (let i = 0; i < body.readUInt32LE(); i++) {
    const length = body.readUInt32LE(cursor);
    cursor += 4;
    const field = body.subarray(cursor, cursor + length).toString('latin1');
    cursor += length;
    if (field !== name) continue;
    const record = Buffer.alloc(13);
    record.writeUInt32LE(i);
    record[8] = 4;
    record.writeInt32LE(from, 9);
    const next = Buffer.from(record);
    next.writeInt32LE(to, 9);
    return replaceOnce(bytes, record, next);
  }
  throw new Error('В фикстуре нет ожидаемого числа.');
}

it('связывает изменение радиуса, режима и положения отверстия со всеми владельцами', () => {
  const reference = fixture();
  for (const candidate of [editNumber(reference, 'Radius', 3, 5), editNumber(reference, 'DrillMode', 2, 1),
    editNumber(reference, 'Z', 0, 1), editNumber(reference, 'Depth', 14, 12)]) {
    const check = compareApprovalB3d({ reference, candidate });
    assert.equal(check.issues, 0);
    assert.equal(check.before.holes, check.after.holes);
    for (const uid of [1000, 1001])
      assert.ok(check.findings.some(f => f.uid === uid && f.code === 'B3D_HOLES'));
  }
  assert.equal(inspectApprovalB3d(editNumber(reference, 'DrillMode', 2, 255)).unknownModes, 2);
});

it('не пропускает потерянное размещение, повтор ID и постороннюю разницу в выборке', () => {
  const reference = fixture();
  const dropped = compareApprovalB3d({ reference, candidate: fixture({ references: 1 }) });
  assert.ok(dropped.findings.some(f => f.uid === 1001 && f.field === 'Removed'));
  assert.ok(inspectApprovalB3d(editNumber(reference, 'ID', 1001, 1000)).issues > 0);
  const candidate = fixture({ omittedCuts: 2 });
  assert.ok(compareApprovalB3d({ reference, candidate }).findings.some(f => f.field === 'Cuts'));
});

it('ограничивает список замечаний, сохраняя количество реальных отличий', () => {
  const result = compareApprovalB3d({ reference: fixture({ references: 90 }), candidate: fixture({ references: 1 }) });
  assert.ok(result.differences >= 89);
  assert.ok(result.findings.length <= 32);
});

it('не принимает скрытые операции, пустой крепёж и геометрическую подмену', () => {
  const reference = fixture();
  const hidden = replaceOnce(reference, Buffer.from('Hole'), Buffer.from('Qwer'));
  assert.ok(inspectApprovalB3d(hidden).issues > 0);
  const empty = replaceOnce(reference, Buffer.from('Holes'), Buffer.from('Other'));
  assert.equal(inspectApprovalB3d(empty).emptyPlacements, 2);
  const proxy = editNumber(reference, 'Type', 3001, 2004);
  const changed = compareApprovalB3d({ reference, candidate: proxy });
  assert.equal(changed.after.placements, 1);
  assert.ok(changed.differences > 0 && changed.issues > 0);
  const badMaterial = replaceOnce(reference, Buffer.from('Thick'), Buffer.from('Other'));
  assert.ok(inspectApprovalB3d(badMaterial).issues > 0);
});

it('различает неизвестные свойства без публикации их названий или текста', () => {
  const reference = replaceOnce(fixture(), Buffer.from('BazisFlags'), Buffer.from('PrivateKey'));
  const check = compareApprovalB3d({ reference, candidate: editNumber(reference, 'PrivateKey', 2, 4) });
  assert.ok(check.findings.some(f => f.field === 'Other'));
  assert.doesNotMatch(JSON.stringify(check), /PrivateKey|Контрольная/);
});

it('не подтверждает пропущенные части контура и выборки', () => {
  const reference = fixture();
  const renamed = replaceOnce(reference, Buffer.from('Trajectory'), Buffer.from('OtherValue'));
  assert.ok(inspectApprovalB3d(renamed).issues > 0);
  const contour = replaceOnce(reference, Buffer.from('Contour'), Buffer.from('Unknown'));
  assert.ok(inspectApprovalB3d(contour).issues > 0);
});

it('сохраняет запись нулевой толщины при подсчёте кромок и не подтверждает её назначение', () => {
  const reference = editNumber(makeEdgeTreatmentB3dFixture(), 'Thick', 1, 0);
  const check = compareApprovalB3d({ reference, candidate: reference });
  assert.equal(check.before.butts, 4);
  assert.equal(check.before.zeroThicknessButts, 1);
  assert.equal(check.differences, 0);
  assert.ok(check.findings.some(f => f.uid === 400 && f.field === 'ZeroThicknessButt'));
});

// В этой фикстуре последний дочерний узел заголовка — Version, документа — Model.
function repeatedSection(bytes: Buffer, header: boolean) {
  const marker = bytes.indexOf(Buffer.of(1, 0, 0, 255, 1));
  const section = header ? bytes.subarray(9, marker) : inflateSync(bytes.subarray(marker + 5));
  let cursor = 4;
  const keys: string[] = [];
  for (let i = 0; i < section.readUInt32LE(); i++) {
    const length = section.readUInt32LE(cursor);
    keys.push(section.subarray(cursor + 4, cursor + 4 + length).toString('latin1'));
    cursor += 4 + length;
  }
  const last = header ? cursor + 9 : section.indexOf(Buffer.of(keys.indexOf('Model'), 0, 0, 0, 4, 0, 0, 0, 0), cursor);
  assert.ok(last > cursor);
  const repeated = Buffer.concat([section, section.subarray(last)]);
  repeated.writeUInt32LE(section.readUInt32LE(cursor + 4) + 1, cursor + 4);
  return header ? Buffer.concat([bytes.subarray(0, 9), repeated, bytes.subarray(marker)])
    : Buffer.concat([bytes.subarray(0, marker + 5), deflateSync(repeated)]);
}

it('блокирует повтор Model, Version и вложенного свойства при прежнем результате просмотра', () => {
  const reference = fixture();
  for (const candidate of [repeatedSection(reference, false), repeatedSection(reference, true),
    replaceOnce(reference, Buffer.from('TexDir'), Buffer.from('Params'))]) {
    assert.equal(readNativePreviewModel(candidate).profile, '25.17');
    assert.ok(compareApprovalB3d({ reference, candidate }).issues > 0);
  }
});

it('различает список ClipPlanes и дубли свойств внутри каждой плоскости', () => {
  const original = makeSignedExtrusionB3dFixture();
  assert.equal(inspectApprovalB3d(original).duplicates, 0);
  const duplicate = replaceOnce(original, Buffer.from([1, 0, 0, 0, 121]), Buffer.from([1, 0, 0, 0, 120]));
  assert.ok(inspectApprovalB3d(duplicate).duplicates > 0);
  const unknown = replaceOnce(original, Buffer.from('ClipPlanes'), Buffer.from('OtherPlane'));
  assert.ok(inspectApprovalB3d(unknown).duplicates > 0);
});

it('в профилях 10.13 и 23.15 запрещает хвост после сжатого потока только при сверке', () => {
  for (const reference of [makeCatalogMeshB3dFixture({ legacy: true }), makeEdgeTreatmentB3dFixture()]) {
    const candidate = Buffer.concat([reference, Buffer.of(0)]);
    assert.equal(readNativePreviewModel(candidate).profile, readNativePreviewModel(reference).profile);
    assert.throws(() => compareApprovalB3d({ reference, candidate }), /B3D/);
  }
});

it('для 25.17 сохраняет паспорт и блокирует подтверждение при любом непрочитанном остатке', () => {
  const clean = fixture(), reference = Buffer.concat([clean, Buffer.of(1, 2)]);
  const same = compareApprovalB3d({ reference, candidate: reference });
  assert.equal(same.before.trailingBytes, 2);
  assert.equal(same.before.holes, 2);
  assert.equal(same.differences, 0);
  assert.ok(same.issues > 0);
  for (const candidate of [clean, Buffer.concat([clean, Buffer.of(1, 3)]), Buffer.concat([reference, Buffer.of(4)])]) {
    const check = compareApprovalB3d({ reference, candidate });
    assert.ok(check.issues > 0 && check.differences > 0);
    assert.ok(check.findings.some(f => f.field === 'TrailingBytes'));
  }
});

it('обнаруживает общую подмену материала, толщины и присадки в двух файлах по привязке к снимку', () => {
  const reference = fixture();
  const original = compareApprovalB3d({ reference, candidate: reference }).identity.before;
  const inputs = [
    replaceOnce(reference, Buffer.from('плита', 'utf16le'), Buffer.from('доска', 'utf16le')),
    editNumber(reference, 'Thick', 18, 19), editNumber(reference, 'DrillMode', 2, 1),
    editNumber(reference, 'Depth', 14, 12), editNumber(reference, 'Radius', 3, 5),
    editNumber(reference, 'X', 0, 1), editNumber(reference, 'DirZ', -1, 1),
  ];
  for (const altered of inputs) {
    const { identity, issues, differences } = compareApprovalB3d({ reference: altered, candidate: altered });
    assert.equal(issues + differences, 0);
    assert.equal(identity.before, identity.after);
    assert.notEqual(identity.before, original);
  }
});
