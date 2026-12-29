import { parseEnvelopeSelection, supportsManualEnvelope, type EnvelopeSelection } from './approval-b3d-assembly-envelope.js';
import { minimumTravel } from './approval-b3d-axes-clip.js';
import { coordinate } from './approval-b3d-bounds.js';
import { checkJointGeometry, measuredJointMatches } from './approval-b3d-joint-geometry.js';
import { checkJointPlacements, checkPlacementFields, type JointPlacement } from './approval-b3d-joint-job.js';
import { JointModelError, sameJointEntries, type JointModel } from './approval-b3d-joint-model.js';
import type { JointProjection } from './approval-b3d-joint-projection.js';
import { framePoint } from './frames.js';
import { nativeChild, nativeValue } from './native-artifact.js';
import type { Frame, Vec3 } from './spec.js';

type Bounds = { min: Vec3; max: Vec3 };
type Target = { model: JointModel; placements: readonly JointPlacement[] };

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new JointModelError('Сверьте выбранный образец, две оси и все назначения крепежа без сетки.');
}

function combined(a: Bounds, b: Bounds): Bounds {
  return {
    min: a.min.map((x, i) => Math.min(x, b.min[i])) as Vec3,
    max: a.max.map((x, i) => Math.max(x, b.max[i])) as Vec3,
  };
}

export function worldEnvelopeCorners(box: Bounds, frame: Frame) {
  const limits = [box.min, box.max];
  const corners: Vec3[] = [];
  for (const x of limits) for (const y of limits) for (const z of limits)
    corners.push(framePoint(frame, [x[0], y[1], z[2]]));
  return corners;
}

// В проекции №272 границы могут быть общими у нескольких владельцев одного
// FastID. Создаём собственную коробку для каждого назначения до проверки пар.
function expanded(p: JointProjection, owners: readonly number[], entered: Bounds) {
  const envelopes = new Map(p.envelopes);
  for (const uid of owners) {
    const box = p.envelopes.get(uid), frame = p.frames.get(uid);
    ensure(box && frame);
    const bounds = combined(box, entered);
    if (!worldEnvelopeCorners(bounds, frame).every(point => point.every(coordinate)))
      throw new JointModelError('Габарит крепежа выходит за допустимые пределы координат.');
    envelopes.set(uid, bounds);
  }
  return { ...p, envelopes };
}

export function projectEnvelopeGeometry(source: JointModel, selection: EnvelopeSelection, target?: Target) {
  const { sample, envelope: { diameterMm, projectionMm, insertionMm } } = parseEnvelopeSelection(selection);
  const id = source.links.get(sample.ownerUid);
  const catalog = source.projection.envelopes.get(sample.ownerUid);
  ensure(source.links.size <= 512 && id !== undefined && catalog && supportsManualEnvelope(source, sample));
  // В разрешённом профиле первая ось начинается в локальном нуле вдоль +X.
  // Введённый диаметр учитывается по всей длине, включая выступ головки.
  const r = diameterMm / 2;
  const entered: Bounds = { min: [0 - projectionMm, -r, -r], max: [insertionMm, r, r] };
  const reference = expanded(source.projection, [sample.ownerUid], entered);
  const original = checkJointGeometry(reference, sample);
  if (original.status !== 'matched') throw new JointModelError('Проверьте габарит крепежа в образце. ' + original.message);
  // Конец канала берём из второй нативной оси. Погрешность проекции
  // первой оси на стык не даёт разрешения удлинить канал.
  const second = nativeChild(source.catalog.get(id), 'Holes')?.children[1];
  const start = nativeValue(second, 'X'), depth = nativeValue(second, 'Depth');
  ensure(original.measurement.secondaryStart === 'edge' && coordinate(start) && coordinate(depth));
  if (insertionMm <= original.measurement.face.thicknessMm + minimumTravel || insertionMm > start + depth)
    throw new JointModelError('Уточните глубину крепежа от внешней пласти. Он должен входить в торец в пределах канала.');

  const localEnvelope = { entered, catalog, combined: reference.envelopes.get(sample.ownerUid)! };
  const issues: string[] = [];
  if (target === undefined) return { projection: reference, localEnvelope, issues };

  // Сопоставление владельцев и проверка контактов используют один снимок.
  checkPlacementFields(target, ['model', 'placements']);
  const { model } = target;
  const placements = checkJointPlacements(target.placements);
  const p = model.projection;
  ensure(placements.length === model.links.size &&
    placements.length === p.frames.size && placements.length === p.envelopes.size &&
    placements.length * (p.panels.length + p.axes.length + p.obstacles.length) <= 1_000_000 &&
    model.catalog.size === 1 && sameJointEntries(source, model).has(id));
  const owners = placements.map(({ ownerUid, sample: assigned }) => {
    ensure(model.links.get(ownerUid) === id && assigned.ownerUid === sample.ownerUid &&
      assigned.faceUid === sample.faceUid && assigned.edgeUid === sample.edgeUid);
    return ownerUid;
  });
  const projection = expanded(p, owners, entered);
  for (const placement of placements) {
    const result = checkJointGeometry(projection, placement, placement.entry);
    if (result.status !== 'matched') issues.push('Крепёж ' + placement.ownerUid + '. ' + result.message);
    else ensure(measuredJointMatches(original.measurement, result.measurement));
  }
  return { projection, localEnvelope, issues };
}
