import { createHash } from 'node:crypto';
import { types } from 'node:util';
import {
  checkJointGeometry, measuredJointMatches, uncheckedJointContacts,
  type GeometryResult, type JointMeasurement,
} from './approval-b3d-joint-geometry.js';
import { checkJointJob, type JointJob, type JointPlacement, type JointSample } from './approval-b3d-joint-job.js';
import { JointModelError, readJointModel, sameJointEntries, type JointModel } from './approval-b3d-joint-model.js';

type Failure = { status: 'different' | 'incomplete'; message: string };
type NameMatch = 'same' | 'different' | 'unknown';
type Result = JointSample & { sample: JointSample } & (Failure | {
  status: 'matched';
  measurement: JointMeasurement;
  hasMesh: boolean;
  materialNames: { face: NameMatch; edge: NameMatch };
});
export type JointReport = {
  status: Result['status'];
  message: string;
  releaseAllowed: false;
  physicalDrillingVerified: false;
  connectionsVerified: false;
  materialCompatibilityVerified: false;
  referenceSha256?: string;
  candidateSha256?: string;
  revisionId?: string;
  decisionId?: string;
  checked: number;
  expected: number;
  placements: Result[];
  uncheckedContacts: Pick<JointSample, 'faceUid' | 'edgeUid'>[];
};

const different = (message: string): Failure => ({ status: 'different', message });
const materialNotice = 'Пригодность выбранного крепежа для материала не подтверждена.';
const scope = 'Сверка охватывает только заданные крепления. Физическая присадка и монтажные связи не подтверждены. Выпуск закрыт.';

function verifyPlacements(a: JointModel, b: JointModel, job: JointJob): Result[] {
  const identical = sameJointEntries(a, b);
  const samples = new Map<number, GeometryResult>();
  const names = new Map<string, NameMatch>();
  function materialName(source: number, target: number): NameMatch {
    const pair = source + '/' + target;
    const saved = names.get(pair);
    if (saved) return saved;
    const left = a.materials.get(source), right = b.materials.get(target);
    const match = !left || !right ? 'unknown' : left === right ? 'same' : 'different';
    names.set(pair, match);
    return match;
  }
  function verify({ ownerUid, faceUid, edgeUid, entry, sample }: JointPlacement): Result {
    const target = { ownerUid, faceUid, edgeUid, sample };
    const sourceId = a.links.get(sample.ownerUid), id = b.links.get(ownerUid);
    if (!sourceId) return { ...target, ...different('Выбранный крепёж не найден в образце.') };
    if (!id) return { ...target, ...different('В проверяемой модели нет заданного крепежа.') };
    if (sourceId !== id || !identical.has(id))
      return { ...target, ...different('Идентификатор или запись каталога отличается от выбранного образца.') };

    // Задание уже исключило разные пары образца у одного и того же владельца.
    let before = samples.get(sample.ownerUid);
    if (!before) {
      before = checkJointGeometry(a.projection, sample);
      samples.set(sample.ownerUid, before);
    }
    if (before.status !== 'matched')
      return { ...target, status: before.status, message: 'Стык в образце не подтверждён. ' + before.message };
    const after = checkJointGeometry(b.projection, target, entry);
    if (after.status !== 'matched') return { ...target, ...after };
    if (!measuredJointMatches(before.measurement, after.measurement))
      return { ...target, ...different('Толщины панелей или участки осей отличаются от образца.') };
    const materialNames = { face: materialName(sample.faceUid, faceUid), edge: materialName(sample.edgeUid, edgeUid) };
    return { ...target, ...after, hasMesh: b.meshes.has(id), materialNames };
  }
  return job.placements.map(verify);
}

// Отдельный вид тех же байтов исключает подмену методов Buffer у вызывающей
// стороны. Память, доступную для параллельной записи, не принимаем.
function fileView(bytes: Buffer) {
  if (!types.isUint8Array(bytes) || Object.getPrototypeOf(bytes) !== Buffer.prototype ||
      ['buffer', 'byteOffset', 'byteLength'].some(key => Object.hasOwn(bytes, key)) ||
      types.isSharedArrayBuffer(bytes.buffer) || !bytes.byteLength || bytes.byteLength > 250 * 1024 * 1024) throw new Error();
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function compareApprovalJoints(reference: Buffer, candidate: Buffer, input: unknown): JointReport {
  const base: JointReport = {
    status: 'incomplete', releaseAllowed: false, physicalDrillingVerified: false, connectionsVerified: false,
    materialCompatibilityVerified: false, message: '', checked: 0, expected: 0, placements: [], uncheckedContacts: [],
  };
  const failed = (message: string): JointReport => ({ ...base, message: message + ' ' + materialNotice });
  let reason = 'Проверьте подтверждение и поля задания стыков.';
  try {
    const job = checkJointJob(input);
    base.expected = job.placements.length;
    reason = 'Проверьте размер и формат исходных файлов B3D.';
    const original = fileView(reference), current = fileView(candidate);
    base.referenceSha256 = createHash('sha256').update(original).digest('hex');
    base.candidateSha256 = createHash('sha256').update(current).digest('hex');
    if (base.referenceSha256 !== job.referenceSha256 || base.candidateSha256 !== job.candidateSha256)
      return failed('SHA-256 исходных файлов не совпадает с заданием.');
    if (job.revisionId) base.revisionId = job.revisionId;
    if (job.decisionId) base.decisionId = job.decisionId;

    reason = 'Не удалось прочитать образец B3D.';
    const a = readJointModel(original, job.placements.length);
    reason = 'Не удалось прочитать проверяемую модель B3D.';
    const b = readJointModel(current, job.placements.length);
    reason = 'Не удалось проверить все установки крепежа.';
    const placements = verifyPlacements(a, b, job);
    const requested = new Set(placements.map(p => p.ownerUid));
    const extra = [...b.links.keys()].filter(uid => !requested.has(uid));
    const matched = placements.filter(p => p.status === 'matched');
    const names = matched.flatMap(p => [p.materialNames.face, p.materialNames.edge]);
    const checked = placements.filter(p => p.status !== 'incomplete').length;
    reason = 'Не удалось получить полный список контактов панелей в пределах расчёта.';
    const uncheckedContacts = uncheckedJointContacts(b.projection, matched);
    const partial = [a.projection, b.projection].some(p =>
      p.coverage !== 'complete' || p.warnings.length || p.counts.uncertain || p.counts.missed);
    const status = extra.length || placements.some(p => p.status === 'different') ? 'different'
      : partial || checked < base.expected ? 'incomplete' : 'matched';
    const message = [
      status === 'matched' ? 'Проверенные участки осей совпали с образцами.'
        : status === 'different' ? 'Обнаружены отличия в установках крепежа.' : 'Сверка крепежа неполна.',
      extra.length && 'Число установок крепежа вне задания составляет ' + extra.length + '.',
      partial && 'Не все попадания осей подтверждены.',
      [...b.links.values()].some(id => !b.meshes.has(id)) &&
        'У крепежа без сетки доступны оси THole и заявленные границы. Физический габарит головки не проверен.',
      names.includes('different') && 'Названия материалов в образце и проверяемой модели различаются.',
      names.includes('unknown') && 'Не для всех панелей известны названия материалов.',
      materialNotice,
      scope,
    ].filter(Boolean).join(' ');
    const report: JointReport = { ...base, status, message, checked, placements, uncheckedContacts };
    return Buffer.byteLength(JSON.stringify(report)) <= 1024 * 1024 ? report : failed('Превышен размер отчёта о стыках.');
  } catch (error) {
    return failed(error instanceof JointModelError ? reason + ' ' + error.message : reason);
  }
}
