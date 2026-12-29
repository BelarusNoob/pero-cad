import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { prepareApprovalSketch } from './approval3d-sketch.js';
import { attachApprovalMotions } from '../../../../packages/web-model/src/approval-b3d-motion.js';
import { compareApprovalJoints, type JointReport } from '../../../../packages/web-model/src/approval-b3d-joints.js';
import { verifyJointAssembly, writeJointAssembly } from '../../../../packages/web-model/src/approval-b3d-assembly.js';
import { fileView } from '../../../../packages/web-model/src/approval-b3d-assembly-codec.js';
import { checkNativeLegacyHeader } from '../../../../packages/web-model/src/native-artifact.js';
import { verifyAssemblyGeometry } from './approval3d-assembly-verify.js';
import { checkAssemblyInput, planAssembly, type AssemblyQuery, type AssemblySketch } from './approval3d-assembly-plan.js';
import { parseRequirements } from './approval3d-requirements.js';
import { B3dOutputError } from './export.js';
import { WebError, type WebRuntime } from './types.js';

export type AssemblyRevision = Parameters<typeof prepareApprovalSketch>[0] & {
  revisionId?: string;
  decisionId?: string;
  // Отпечаток проверенного решения входит только в снимок для хеша плана.
  requestHash?: string;
  localRevisionSha256?: string;
};
type Plan = ReturnType<typeof planAssembly>;
type SketchReport = AssemblySketch['report'];
export type AssemblyReport = Pick<Plan, 'samples' | 'pairs' | 'placements' | 'issues'> &
  Pick<SketchReport, 'dimensions' | 'parts' | 'motions'> & {
    version: 1;
    kind: 'approval-assembly';
    status: 'review' | 'incomplete' | 'different';
    referenceSha256: string;
    sketchSha256: string;
    revisionId?: string;
    decisionId?: string;
    planSha256?: string;
    candidateSha256?: string;
    envelope?: AssemblyQuery['envelope'];
    offsets?: AssemblyQuery['offsets'];
    joints?: JointReport;
    bounds?: ReturnType<typeof verifyAssemblyGeometry>['bounds'];
    controlDimensions?: Omit<NonNullable<SketchReport['controlDimensions']>[number], 'id' | 'label'>[];
    carcassThicknessMm: number;
    limitations: string[];
    releaseAllowed: false;
    physicalDrillingVerified: false;
    connectionsVerified: false;
    materialCompatibilityVerified: false;
  };

const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const maxBytes = 32 * 1024 * 1024;
const invalid = () => new WebError(422, 'Проверьте данные сохранённой редакции и файл образца.');

function snapshot(bytes: Buffer, fromExporter = false) {
  try {
    return Buffer.from(fileView(bytes));
  } catch {
    // У отклонённого объекта byteLength может быть подменён вычисляемым свойством.
    const tooLarge = types.isUint8Array(bytes) && Reflect.get(Uint8Array.prototype, 'byteLength', bytes) > maxBytes;
    const message = tooLarge ? 'Размер файла B3D превышает 32 МиБ.' : 'Проверьте файл B3D.';
    throw fromExporter ? new B3dOutputError(message, tooLarge) : new WebError(422, message);
  }
}

// Снимок до первого await. Учитываем только данные редакции, без вычисляемых
// свойств, общих изменяемых ссылок и зависимости отпечатка от порядка ключей.
function savedRevision(input: AssemblyRevision): AssemblyRevision {
  const revisionFields = ['spec', 'scene', 'recipe', 'requirements', 'revisionId', 'decisionId', 'requestHash', 'localRevisionSha256'];
  let budget = 3 * 1024 * 1024;
  const tooLarge = () => new WebError(413, 'Превышен допустимый размер данных редакции. Сократите текст или число деталей.');
  function copy(value: unknown, depth: number): unknown {
    if (--budget < 0) throw tooLarge();
    if (depth > 25) throw invalid();
    if (typeof value === 'string') {
      if ((budget -= value.length) < 0) throw tooLarge();
      return value;
    }
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
    if (typeof value !== 'object' || types.isProxy(value)) throw invalid();
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw invalid();
    if (array && value.length > budget) throw tooLarge();
    const keys = Reflect.ownKeys(value);
    if (keys.length > budget) throw tooLarge();
    if (array && keys.length !== value.length + 1) throw invalid();
    const fields: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (array && key === 'length') continue;
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== 'string' || !field?.enumerable || !('value' in field)) throw invalid();
      if ((budget -= key.length) < 0) throw tooLarge();
      if (!depth && (!revisionFields.includes(key) || field.value === undefined)) continue;
      fields[key] = copy(field.value, depth + 1);
    }
    if (array) return Array.from({ length: value.length }, (_, i) => {
      if (!Object.hasOwn(fields, i)) throw invalid();
      return fields[i];
    });
    return Object.fromEntries(Object.keys(fields).sort().map(key => [key, fields[key]]));
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const saved = copy(input, 0) as AssemblyRevision;
  if (saved.requestHash !== undefined && (!saved.revisionId || !saved.decisionId ||
      typeof saved.requestHash !== 'string' || !/^[a-f0-9]{64}$/u.test(saved.requestHash))) throw invalid();
  if (saved.localRevisionSha256 !== undefined && (saved.revisionId !== undefined || saved.decisionId !== undefined ||
      typeof saved.localRevisionSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(saved.localRevisionSha256))) throw invalid();
  return saved;
}

async function prepare(input: AssemblyRevision, original: Buffer, request: AssemblyQuery, exportB3d: WebRuntime['exportB3d']) {
  const reference = snapshot(original);
  try { checkNativeLegacyHeader(reference); }
  catch { throw new WebError(422, 'Проверьте заголовок образца. Для сборки нужен B3D 10.13.'); }
  if (digest(reference) !== request.referenceSha256) throw new WebError(422, 'Отпечаток образца B3D не совпал с заданием.');
  input = savedRevision(input);
  if (input.revisionId !== request.revisionId || input.decisionId !== request.decisionId)
    throw new WebError(422, 'Выберите ту же редакцию и решение сотрудника.');
  let values;
  try { values = parseRequirements(input.requirements); } catch { throw invalid(); }
  if (!values?.width || !values.height || !values.depth || !values.carcassThicknessMm)
    throw new WebError(422, 'Подтвердите ширину, высоту, глубину с ручками и толщину плит корпуса в форме.');
  const { width, height, depth } = values;
  const { sketch, staticBytes, source } = await prepareApprovalSketch(input, async scene => snapshot(await exportB3d(scene), true));
  // В size может стоять глубина без ручек. Полный габарит с выступами уже проверен
  // по крайним точкам B3D и замерам. Блокируем пустой запас за этими границами.
  const overall = [width, height, depth];
  if (sketch.incompleteSize && source.size.some((mm, i) => mm > overall[i] + .001))
    throw new WebError(422, 'Детали занимают только часть заявленного габарита. Уточните размеры в сохранённой редакции.');
  const { dimensions, parts, motions, controlDimensions, carcass, sha256: sketchSha256 } = sketch.report;
  if (!carcass || carcass.thicknessMm !== values.carcassThicknessMm) throw invalid();
  if (request.sketchSha256 && request.sketchSha256 !== sketchSha256)
    throw new WebError(422, 'Отпечаток эскиза B3D не совпал с заданием.');
  const { samples, pairs, placements, mounts, issues } = planAssembly(sketch, reference, request);
  const envelope = mounts.length ? request.envelope : undefined;
  const binding = request.revisionId ? { revisionId: request.revisionId, decisionId: request.decisionId } : {};
  const report: AssemblyReport = {
    version: 1, kind: 'approval-assembly', status: 'incomplete',
    referenceSha256: request.referenceSha256, sketchSha256, ...binding, samples, pairs, placements, issues,
    // Сверяем исходные отступы без допуска на пересчёт координат в мировую систему.
    ...(envelope && { envelope, offsets: request.offsets }),
    dimensions, parts, motions, carcassThicknessMm: carcass.thicknessMm,
    ...(controlDimensions && { controlDimensions: controlDimensions.map(({ id, label, ...measurement }) => measurement) }),
    releaseAllowed: false, physicalDrillingVerified: false, connectionsVerified: false, materialCompatibilityVerified: false,
    limitations: [
      'ПРОВЕРКА. Заданные соединения. До производства нужна проверка',
      'Для остальных стыков крепление не задано. Боковины, основания, кромку и остальную фурнитуру нужно проверить отдельно.',
      'Сверьте материалы обеих плит и применимость крепежа. Состав материалов и качество фактуры автоматически не проверяются.',
      ...(envelope ? ['В файле сохранены определения отверстий. Объёмная модель крепежа отсутствует. Учитывается габарит, введённый сотрудником.'] : []),
      'Границы крепежа учитывают геометрию B3D. Размеры реального изделия и прочность соединений нужно подтвердить отдельно.',
      motions ? 'В сборке движения групп передаются анимацией БАЗИСа. Проверьте механизмы, свободный ход и присадку.' :
        'Проверяется ход деталей эскиза возле крепежа. Движения сохранены в свойствах. Механизмы и присадку нужно проверить в БАЗИСе.',
    ],
  };
  return { report, mounts, sketch, staticBytes, source, reference, input, binding, requested: { width, height, depth } };
}

function bounded(report: AssemblyReport) {
  if (Buffer.byteLength(JSON.stringify(report)) > 4 * 1024 * 1024)
    throw new WebError(422, 'Размер отчёта о сборке превышает 4 МиБ.');
  return report;
}

function checkCandidate(prepared: Awaited<ReturnType<typeof prepare>>, request: AssemblyQuery): Buffer | undefined {
  const { report, mounts, sketch, staticBytes, source, reference, input, binding, requested } = prepared;
  const { issues, placements, referenceSha256 } = report;
  if (issues.length) return;
  const { targets, offsets, sample } = request;
  if (!targets || !offsets || !sample || !request.sketchSha256 || !mounts.length || mounts.length > 512 ||
      mounts.length !== placements.length || placements.length !== targets.length * (offsets.endMm === undefined ? 1 : 2) ||
      placements.some((p, i) => p.ownerUid !== mounts[i].ownerUid)) throw invalid();

  // Запись не получает общих изменяемых данных с независимой проверкой.
  const selection = request.envelope && { sample, envelope: request.envelope };
  let assembled: Buffer;
  try {
    assembled = writeJointAssembly(Buffer.from(staticBytes), Buffer.from(reference), structuredClone(mounts), structuredClone(selection));
  } catch {
    if (selection) throw new WebError(422, 'Не удалось перенести крепёж без сетки. Проверьте каталог, оси и подтверждённый габарит.');
    throw new WebError(422, 'Не удалось перенести крепёж. Проверьте обозначение в каталоге и объёмную сетку ' +
      'или выберите другой образец с теми же толщинами плит.');
  }
  if (!assembled.length || assembled.length > maxBytes) throw invalid();
  verifyJointAssembly(staticBytes, reference, mounts, assembled, selection);
  const bytes = report.motions ? attachApprovalMotions(Buffer.from(assembled), source, 'assembly') : assembled;
  if (bytes.length > maxBytes) throw invalid();
  const candidateSha256 = digest(bytes);
  const joints = compareApprovalJoints(reference, bytes, {
    version: 1, confirmed: true, referenceSha256, candidateSha256, ...binding, placements,
  });
  report.joints = joints;
  if (joints.status !== 'matched') {
    report.status = joints.status;
    for (const p of joints.placements) if (p.status !== 'matched')
      issues.push('Крепёж ' + p.ownerUid + '. ' + p.message);
    if (!issues.length) issues.push(joints.message);
    return;
  }
  if (joints.checked !== mounts.length || joints.placements.length !== mounts.length ||
      joints.placements.some((p, i) => p.status !== 'matched' || p.hasMesh !== (selection === undefined) ||
        p.ownerUid !== mounts[i].ownerUid))
    throw invalid();
  const measured = verifyAssemblyGeometry(bytes, source, sketch, requested,
    sketch.report.sectionAxes ? { recipe: input.recipe, confirmed: parseRequirements(input.requirements)?.sectionAxes } : undefined,
    selection && { reference, selection, placements });
  report.bounds = measured.bounds;
  if (measured.issues.length || measured.motionIssues.length) {
    issues.push(...measured.issues, ...measured.motionIssues);
    report.status = measured.issues.length ? 'different' : 'incomplete';
    return;
  }
  report.status = 'review';
  report.candidateSha256 = candidateSha256;
  report.planSha256 = digest(JSON.stringify({ revision: digest(JSON.stringify(input)), request, mounts, report: bounded(report) }));
  return bytes;
}

async function assemble(input: AssemblyRevision, reference: Buffer, request: AssemblyQuery, exportB3d: WebRuntime['exportB3d']) {
  try {
    const prepared = await prepare(input, reference, request, exportB3d);
    const bytes = checkCandidate(prepared, request);
    // Пояснение к выдаче не меняет отпечаток плана прежних локальных сборок.
    if (prepared.sketch.report.deskSupport)
      prepared.report.limitations.push('Опирание столешницы, прочность опор и крепление к стене требуют отдельной проверки.');
    return { report: bounded(prepared.report), bytes };
  } catch (error) {
    if (error instanceof WebError) throw error;
    throw new WebError(422, 'Не удалось подтвердить структуру, размещения и габариты проверочной сборки B3D.');
  }
}

export async function previewApprovalAssembly(input: AssemblyRevision, reference: Buffer, query: unknown,
    exportB3d: WebRuntime['exportB3d']): Promise<AssemblyReport> {
  const request = checkAssemblyInput(query, 'preview');
  return (await assemble(input, reference, request, exportB3d)).report;
}

export async function exportApprovalAssembly(input: AssemblyRevision, reference: Buffer, confirmation: unknown,
    exportB3d: WebRuntime['exportB3d']): Promise<{ bytes: Buffer; report: AssemblyReport }> {
  const { planSha256, confirmed, materialConfirmed, ...request } = checkAssemblyInput(confirmation, 'build');
  const { report, bytes } = await assemble(input, reference, request, exportB3d);
  if (!confirmed || !materialConfirmed || !bytes || report.status !== 'review' || report.planSha256 !== planSha256)
    throw new WebError(422, report.issues[0] ?? 'План изменился. Повторите проверку и подтвердите стыки и материалы.');
  return { report, bytes };
}
