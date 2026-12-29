import { createHash } from 'node:crypto';
import { types } from 'node:util';
import type { JointMount } from '../../../../packages/web-model/src/approval-b3d-assembly.js';
import { fileView } from '../../../../packages/web-model/src/approval-b3d-assembly-codec.js';
import { supportsManualEnvelope } from '../../../../packages/web-model/src/approval-b3d-assembly-envelope.js';
import { roundoff } from '../../../../packages/web-model/src/approval-b3d-axes-clip.js';
import { projectEnvelopeGeometry } from '../../../../packages/web-model/src/approval-b3d-joint-envelope.js';
import { checkJointGeometry, type JointMeasurement } from '../../../../packages/web-model/src/approval-b3d-joint-geometry.js';
import type { JointPlacement, JointSample } from '../../../../packages/web-model/src/approval-b3d-joint-job.js';
import { JointModelError, readJointModel, type JointModel } from '../../../../packages/web-model/src/approval-b3d-joint-model.js';
import { checkNativeLegacyHeader } from '../../../../packages/web-model/src/native-artifact.js';
import type { Vec3 } from '../../../../packages/web-model/src/spec.js';
import { checkAssemblyInput, type AssemblyQuery, type AssemblyTarget } from './approval3d-assembly-input.js';
import { mountFrame, sketchContacts } from './approval3d-assembly-plan-geometry.js';
import type { exportApprovalSketch } from './approval3d-sketch.js';
import { WebError } from './types.js';

export { checkAssemblyInput, parseAssemblyInput,
  type AssemblyQuery, type AssemblyTarget, type AssemblyConfirmation } from './approval3d-assembly-input.js';
export type AssemblySketch = Awaited<ReturnType<typeof exportApprovalSketch>>;
type Materials = { faceMaterial: string; edgeMaterial: string };
export type AssemblySample = JointSample & Materials & {
  fastId: number; entry: Vec3;
  hasMesh: boolean; acceptsEnvelope?: true; faceMm: number; edgeMm: number; throughDiameterMm: number;
  edgeDiameterMm: number; edgeDepthMm: number; secondaryStart: 'face' | 'edge';
};
export type AssemblyPair = AssemblyTarget & Materials & {
  faceUid: number; edgeUid: number; faceRole: 'left' | 'right'; edgeRole: 'base' | 'top'; lengthMm: number;
};
type Plan = {
  samples: AssemblySample[]; pairs: AssemblyPair[]; placements: JointPlacement[]; mounts: JointMount[]; issues: string[];
};

// Внешний Mat может содержать имя заказчика и контакты. Показываем только
// известный тип основы с необязательной толщиной, без свободных дополнений.
function referenceMaterial(value: string | undefined) {
  const technical = /^(?:ЛДСП|ДСП|МДФ|ХДФ|ДВП|ЛДВП|MDF|HDF|OSB|ОСП|фанера|сосна|дуб|бук|бер[её]за|ясень)(?: [1-9]\d{0,2}(?:[.,]\d{1,3})?(?: ?мм)?)?$/iu;
  return value && technical.test(value) ? value : 'Сверьте в БАЗИСе';
}

function checkedSamples(source: JointModel) {
  const { projection: p, links, meshes, materials } = source;
  if (links.size > 512 || links.size * (p.panels.length + p.axes.length + p.obstacles.length) > 1_000_000)
    throw new WebError(422, 'Превышен предел числа проверок крепежа в образце.');
  const samples: AssemblySample[] = [];
  const measurements = new Map<number, JointMeasurement>();
  let failure: string | undefined;
  // Пересечения дают лишь кандидатов. При вложенных каналах через
  // первую панель проходят обе оси. Торец ищем среди остальных панелей.
  for (const [ownerUid, id] of links) {
    const first = p.axes.find(a => a.ownerUid === ownerUid && a.mode === 1);
    const hits = p.hits.filter(h => h.ownerUid === ownerUid && h.kind === 'crossing');
    const faceUid = hits.find(h => h.index === first?.index)?.panelUid;
    const edgeUid = hits.find(h => h.index !== first?.index && h.panelUid !== faceUid)?.panelUid;
    if (!faceUid || !edgeUid) continue;
    const sample = { ownerUid, faceUid, edgeUid };
    const result = checkJointGeometry(p, sample);
    if (result.status !== 'matched') {
      failure ??= result.message;
      continue;
    }
    const { face, edge, secondaryStart } = result.measurement;
    const hasMesh = meshes.has(id);
    samples.push({ ...sample, fastId: id, entry: result.measurement.entry,
      hasMesh, ...(!hasMesh && supportsManualEnvelope(source, sample) && { acceptsEnvelope: true as const }),
      faceMm: face.thicknessMm, edgeMm: edge.thicknessMm,
      throughDiameterMm: face.diameterMm, edgeDiameterMm: edge.diameterMm, edgeDepthMm: edge.depthMm, secondaryStart,
      faceMaterial: referenceMaterial(materials.get(faceUid)), edgeMaterial: referenceMaterial(materials.get(edgeUid)) });
    measurements.set(ownerUid, result.measurement);
  }
  return { samples, measurements, failure };
}

function propose(sketch: AssemblySketch, reference: Buffer, query: AssemblyQuery): Plan {
  const { sample, offsets, targets, envelope } = query;
  const source = readJointModel(reference, 0);
  const { samples, measurements, failure } = checkedSamples(source);
  const { choices, maxUid, thicknessMm } = sketchContacts(sketch);
  const issues: string[] = [];
  const plan: Plan = { samples, pairs: choices.map(c => c.pair), issues, placements: [], mounts: [] };
  const selected = samples.find(s => s.ownerUid === sample?.ownerUid &&
    s.faceUid === sample.faceUid && s.edgeUid === sample.edgeUid);
  if (!samples.length) issues.push('В образце нет подходящих проверенных установок.' + (failure ? ' ' + failure : ''));
  else if (!sample) issues.push('Выберите установку крепежа в образце.');
  else if (!selected) issues.push('В образце не подтверждено указанное сочетание крепежа, пласти и торца.');
  else if (selected.hasMesh && envelope)
    issues.push('В образце есть объёмная сетка крепежа. Уберите ручной габарит и повторите проверку.');
  else if (!selected.hasMesh && !selected.acceptsEnvelope)
    issues.push('Для выбранного образца без сетки не удалось подтвердить тип крепежа. Выберите другой образец.');
  else if (!selected.hasMesh && !envelope)
    issues.push('В образце нет сетки крепежа. Подтвердите охватывающий диаметр, выступ и глубину от наружной пласти.');
  else if (selected.faceMm !== thicknessMm || selected.edgeMm !== thicknessMm)
    issues.push('Толщина пласти или торца не совпадает с толщиной плит выбранного образца.');
  if (!choices.length) issues.push('В корпусе нет доступных стыков боковин с дном или крышкой.');
  else if (!targets) issues.push('Выберите стыки плит корпуса.');
  if (!offsets) issues.push('Укажите отступы от границ общего участка плит.');
  if (!selected || !sample || !targets || !offsets || issues.length) return plan;

  if (envelope) projectEnvelopeGeometry(source, { sample, envelope });
  const measurement = measurements.get(sample.ownerUid)!;
  const frame = source.projection.frames.get(sample.ownerUid)!;
  const edge = source.projection.panels.find(p => p.uid === sample.edgeUid)!;
  const fastId = source.links.get(sample.ownerUid)!;
  const placements: JointPlacement[] = [], mounts: JointMount[] = [];
  for (const [index, target] of targets.entries()) {
    const contact = choices.find(({ pair }) => pair.cabinetId === target.cabinetId &&
      pair.faceId === target.faceId && pair.edgeId === target.edgeId);
    const label = 'Стык ' + (index + 1) + '. ';
    if (!contact) {
      issues.push(label + 'Выберите боковину и дно или крышку одного корпуса с подтверждённым контактом.');
      continue;
    }
    const { pair: { lengthMm, faceUid, edgeUid }, rear, depth, direction } = contact;
    const { startMm, endMm } = offsets;
    const positions = endMm === undefined ? [startMm] : [startMm, lengthMm - endMm];
    if (positions.some(v => v <= roundoff || lengthMm - v <= roundoff) ||
        (positions.length === 2 && Math.abs(positions[1] - positions[0]) <= roundoff)) {
      issues.push(label + 'Проверьте отступы. Точки должны различаться и находиться внутри общего участка плит.');
      continue;
    }
    for (const distance of positions) {
      const entry = rear.clone().addScaledVector(depth, distance).toArray();
      const ownerUid = maxUid + placements.length + 1;
      placements.push({ ownerUid, faceUid, edgeUid, entry, sample: { ...sample } });
      mounts.push({ ownerUid, fastId, frame: mountFrame(frame, edge, measurement.entry, measurement.direction,
        contact.edge, entry, direction) });
    }
  }
  return issues.length ? plan : { ...plan, placements, mounts };
}

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Эскиз только из exportApprovalSketch текущей редакции. После записи
// позиции независимо проверяются по готовым байтам в compareApprovalJoints.
export function planAssembly(sketch: AssemblySketch, reference: Buffer, query: AssemblyQuery): Plan {
  try {
    const job = checkAssemblyInput(query, !types.isProxy(query) && Object.hasOwn(query, 'confirmed') ? 'build' : 'preview');
    const bytes = fileView(sketch.bytes), original = fileView(reference);
    if (hash(original) !== job.referenceSha256 || hash(bytes) !== sketch.report.sha256 ||
        job.sketchSha256 && job.sketchSha256 !== sketch.report.sha256)
      throw new WebError(422, 'SHA-256 образца или эскиза не совпал с заданием.');
    try {
      checkNativeLegacyHeader(original);
      checkNativeLegacyHeader(bytes);
    } catch {
      throw new WebError(422, 'Проверьте заголовки образца и эскиза. Для сборки нужен B3D 10.13.');
    }
    return propose({ ...sketch, bytes }, original, job);
  } catch (error) {
    if (error instanceof WebError) throw error;
    if (error instanceof JointModelError) throw new WebError(422, error.message);
    throw new WebError(422, 'Не удалось проверить состав, контуры и положения деталей эскиза или образца B3D.');
  }
}
