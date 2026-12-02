import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { nativeChild, nativeContour, nativeProperties, nativeValue, readNativeArtifact, readNativeModel }
  from '../../../packages/web-model/src/native-artifact.ts';
import { roomContextId } from '../../../packages/web-model/src/planner-room.ts';

const staging = 'https://cad-staging.peromebel.by';
const revisionPattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const movementToleranceMm = .0001;
const rotationTolerance = 1e-7;
const panelGeometry = ['Contour', 'Bent', 'BentContour', 'Butts', 'Cuts', 'Holes'];
const solidGeometry = ['Contour', 'Thickness', 'ClipPlanes', 'Trajectory'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function browserFurnitureEvidence(text, revision, digest, originalSha256) {
  assert(revisionPattern.test(revision) && digestPattern.test(digest), 'Укажите полный SHA ревизии staging и digest образа.');
  const records = text.split(/\r?\n/u).flatMap((line, index) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line.trim())]; }
    catch { throw Error(`Строка ${index + 1} журнала не является JSON.`); }
  });
  const releases = records.filter(record => record?.scenario === 'cad-staging-release');
  assert(releases.length === 1 && releases[0].status === 'passed' && releases[0].base === staging &&
    releases[0].revision === revision && releases[0].digest === digest, 'В журнале должен быть один подтверждённый точный релиз staging.');

  const browser = records.filter(record => record?.scenario === 'cad-vision-furniture' &&
    record.status === 'passed' && record.base === staging && record.b3dSha256 === originalSha256);
  assert(browser.length === 1 && uuid.test(browser[0].project) && uuid.test(browser[0].revision),
    'В журнале должен быть один успешный браузерный сценарий с SHA-256 исходного B3D и идентификаторами проекта и редакции.');
  return { project: browser[0].project, revision: browser[0].revision };
}

function roomId(id) {
  return id === roomContextId || id?.startsWith(roomContextId + '/');
}

function assertFurnitureOnly(bytes, parts) {
  assert(![...parts.keys()].some(roomId), 'В выгрузке присутствует контекст помещения.');
  const groups = [...readNativeModel(bytes, 200_000).children];
  while (groups.length) {
    const node = groups.pop();
    const children = nativeChild(node, 'Objs')?.children;
    if (!children) continue;
    assert(!roomId(nativeProperties(node).get('PERO_MODULE_ID')), 'В выгрузке присутствует контекст помещения.');
    for (const child of children) groups.push(child);
  }
}

function materialProperties(part) {
  return Object.fromEntries([...part.properties].filter(([key]) => key.startsWith('PERO_MATERIAL_') || key.startsWith('PERO_TEXTURE_')));
}

function partTranslation(before, after, id) {
  const sameType = before.kind === after.kind && nativeValue(before.node, 'Type') === nativeValue(after.node, 'Type');
  assert(sameType, `Изменился нативный тип детали «${id}».`);
  const originalStock = materialProperties(before), editedStock = materialProperties(after);
  const materialName = nativeValue(before.node, 'Mat');
  assert(originalStock.PERO_MATERIAL_ID && typeof materialName === 'string' && materialName.trim() &&
    nativeValue(after.node, 'Mat') === materialName && isDeepStrictEqual(originalStock, editedStock),
  `Изменился или потерян материал детали «${id}».`);

  if (before.kind === 'panel') {
    const thickness = nativeValue(before.node, 'Thick');
    assert(nativeValue(before.node, 'Type') === 4002 && Number.isFinite(thickness) && thickness > 0 &&
      nativeValue(after.node, 'Thick') === thickness, `Изменилась толщина или редактируемый тип панели «${id}».`);
    nativeContour(before.node, 'Contour');
    assert(panelGeometry.every(key => isDeepStrictEqual(nativeChild(before.node, key), nativeChild(after.node, key))),
      `Изменились контур, кромка или обработка панели «${id}».`);
  } else {
    assert(solidGeometry.every(key => isDeepStrictEqual(nativeChild(before.node, key), nativeChild(after.node, key))),
      `Изменилась геометрия тела «${id}».`);
  }

  const oldPose = before.world.elements, newPose = after.world.elements;
  assert(oldPose.every(Number.isFinite) && newPose.every(Number.isFinite), `Положение детали «${id}» не является конечным.`);
  assert(oldPose.every((value, index) => (index >= 12 && index <= 14) || Math.abs(value - newPose[index]) <= rotationTolerance),
    `Изменилась ориентация детали «${id}».`);
  return oldPose.slice(12, 15).map((value, axis) => newPose[axis + 12] - value);
}

export function verifyCadFurnitureCopy({ original, edited, browser, revision, digest,
  movedPanel, translationMm, minimumThicknessMm = 16 }) {
  assert(Number.isFinite(minimumThicknessMm) && minimumThicknessMm > 0, 'Укажите положительную минимальную толщину панели.');
  if (translationMm !== undefined) assert(Array.isArray(translationMm) && translationMm.length === 3 && translationMm.every(Number.isFinite),
    'Укажите ожидаемый перенос тремя конечными числами X,Y,Z в миллиметрах.');
  const originalSha256 = sha256(original), editedSha256 = sha256(edited);
  const browserCase = browserFurnitureEvidence(browser, revision, digest, originalSha256);
  const before = readNativeArtifact(original), after = readNativeArtifact(edited);
  assertFurnitureOnly(original, before);
  assertFurnitureOnly(edited, after);
  assert(before.size > 0 && before.size === after.size, 'Изменился состав деталей B3D.');
  const motions = [];
  let panels = 0;
  for (const [id, part] of before) {
    const copy = after.get(id);
    assert(copy, `Потерян идентификатор детали «${id}».`);
    const delta = partTranslation(part, copy, id);
    assert(delta.every(Number.isFinite), `Перенос детали «${id}» не является конечным.`);
    if (part.kind === 'panel') panels++;
    if (Math.hypot(...delta) > movementToleranceMm) motions.push({ id, part, delta });
  }
  assert(motions.length === 1 && motions[0].part.kind === 'panel', 'Копия должна содержать перенос ровно одной редактируемой панели.');
  const [{ id, part, delta }] = motions;
  assert(Math.hypot(...delta) >= 1, 'Наблюдаемый перенос должен составлять не менее 1 мм.');
  assert(movedPanel === undefined || movedPanel === id, 'Перенесена другая панель.');
  assert(translationMm === undefined || Math.hypot(...delta.map((value, i) => value - translationMm[i])) <= movementToleranceMm,
    'Перенос отличается от ожидаемого.');
  const thicknessMm = nativeValue(part.node, 'Thick');
  assert(thicknessMm >= minimumThicknessMm, 'Толщина перенесённой панели меньше ожидаемой.');
  return { scenario: 'cad-furniture-copy', status: 'passed', release: { revision, digest }, browser: browserCase,
    originalSha256, editedSha256, partCount: before.size, panelCount: panels, minimumThicknessMm, movementToleranceMm,
    movedPanel: { id, translationMm: delta, thicknessMm, materialId: part.properties.get('PERO_MATERIAL_ID') } };
}

async function main() {
  const { values } = parseArgs({ options: { original: { type: 'string' }, edited: { type: 'string' }, 'browser-log': { type: 'string' },
    revision: { type: 'string' }, digest: { type: 'string' }, 'moved-panel': { type: 'string' }, translation: { type: 'string' },
    'minimum-thickness': { type: 'string' }, out: { type: 'string' } } });
  assert(values.original && values.edited && values['browser-log'] && values.revision && values.digest,
    'Укажите --original, --edited, --browser-log, --revision и --digest.');
  const inputs = { original: resolve(values.original), edited: resolve(values.edited), browser: resolve(values['browser-log']) };
  const [original, edited, log] = await Promise.all(Object.values(inputs).map(path => readFile(path)));
  const translationMm = values.translation?.split(',').map(value => value.trim() ? Number(value) : NaN);
  const result = verifyCadFurnitureCopy({ original, edited, browser: log.toString('utf8'), revision: values.revision, digest: values.digest,
    movedPanel: values['moved-panel'], translationMm, minimumThicknessMm: Number(values['minimum-thickness'] ?? 16) });
  const proof = { ...result, files: {
    original: { path: inputs.original, sha256: result.originalSha256, bytes: original.length },
    edited: { path: inputs.edited, sha256: result.editedSha256, bytes: edited.length },
    browser: { path: inputs.browser, sha256: sha256(log), bytes: log.length },
  } };
  if (values.out) await writeFile(resolve(values.out), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(proof));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await main(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
