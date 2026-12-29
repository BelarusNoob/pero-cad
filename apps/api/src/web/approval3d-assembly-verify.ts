import { isDeepStrictEqual } from 'node:util';
import type { EnvelopeSelection } from '../../../../packages/web-model/src/approval-b3d-assembly-envelope.js';
import { projectEnvelopeGeometry, worldEnvelopeCorners } from '../../../../packages/web-model/src/approval-b3d-joint-envelope.js';
import { checkPlacementFields, type JointPlacement } from '../../../../packages/web-model/src/approval-b3d-joint-job.js';
import { readJointModel } from '../../../../packages/web-model/src/approval-b3d-joint-model.js';
import { projectJointGeometry } from '../../../../packages/web-model/src/approval-b3d-joint-projection.js';
import { readApproval } from '../../../../packages/web-model/src/approval-b3d-model.js';
import { nativeProperties, nativeValue } from '../../../../packages/web-model/src/native-artifact.js';
import type { Vec3 } from '../../../../packages/web-model/src/spec.js';
import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { measureControlDimensions } from '../../../../scripts/approval3d/geometry-controls.mjs';
import type { SectionAxis } from '../../../../scripts/approval3d/section-axes.mjs';
import { measureSectionAxes } from './approval3d-section.js';
import type { AssemblySketch } from './approval3d-assembly-plan.js';
import { checkAssemblyMotion, type AssemblyBox } from './approval3d-assembly-motion.js';
import { sketchGeometry } from './approval3d-sketch-geometry.js';
import { measure } from './approval3d-sketch-verify.js';

type Bounds = Pick<AssemblyBox, 'min' | 'max'>;
const axes = [0, 1, 2] as const;
function ensure(valid: unknown): asserts valid {
  if (!valid) throw new Error('Проверьте состав, расположение и размеры деталей сборки.');
}

function union(boxes: readonly Bounds[]): Bounds {
  ensure(boxes.length);
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const box of boxes) for (const i of axes) {
    ensure(Number.isFinite(box.min[i]) && Number.isFinite(box.max[i]) && box.min[i] <= box.max[i]);
    min[i] = Math.min(min[i], box.min[i]);
    max[i] = Math.max(max[i], box.max[i]);
  }
  return { min, max };
}

type ManualEnvelope = { reference: Buffer; selection: EnvelopeSelection; placements: readonly JointPlacement[] };

function projectCandidate(candidate: Buffer, manual?: ManualEnvelope) {
  if (manual !== undefined) {
    checkPlacementFields(manual, ['reference', 'selection', 'placements']);
    const { reference, selection, placements } = manual;
    const model = readJointModel(candidate, placements.length);
    const source = readJointModel(reference, 1);
    return { model, ...projectEnvelopeGeometry(source, selection, { model, placements }) };
  }
  const model = readApproval(candidate, 'projection');
  for (const entry of model.catalog.values()) ensure(Buffer.isBuffer(nativeValue(entry, 'TriData')));
  return { model, projection: projectJointGeometry(model), localEnvelope: undefined, issues: [] as string[] };
}

export function verifyAssemblyGeometry(candidate: Buffer, source: ApprovalScene, sketch: AssemblySketch,
    requested: { width: number; height: number; depth: number },
    sections?: { recipe: unknown; confirmed?: SectionAxis[] }, manual?: ManualEnvelope) {
  const { model, projection: { frames, envelopes }, localEnvelope, issues } = projectCandidate(candidate, manual);
  const { carcass, controlDimensions } = sketch.report;
  ensure(carcass && frames.size > 0 && frames.size <= 512 && frames.size === envelopes.size);
  const { scene } = sketchGeometry(source, carcass.members);
  const originals = new Map(source.parts.map(p => [p.id, p]));
  const plates = new Map(carcass.members.map(p => [p.uid, p]));
  const movements = new Map(source.motions.map(m => [m.id, m]));
  const parts = [...scene.panels, ...scene.solids ?? []].map((part, i) => {
    const uid = 101 + i;
    const member = model.members.get(uid), original = originals.get(part.id);
    ensure(member?.world && original);
    const { node, world } = member;
    const panel = !('geometry' in part);
    ensure(nativeProperties(node).get(panel ? 'PERO_PANEL_ID' : 'PERO_SOLID_ID') === part.id);
    const plate = plates.get(uid);
    if (plate) ensure(panel && plate.partId === part.id && !original.motion &&
      nativeValue(node, 'Thick') === carcass.thicknessMm && isDeepStrictEqual(world, plate.world));
    const box = measure(node, part, world);
    ensure(axes.every(k => Math.abs(part.min[k] - box.min[k]) <= 1e-6 && Math.abs(part.max[k] - box.max[k]) <= 1e-6));
    return { uid, partId: part.id, ...box, handle: original.role === 'handle',
      ...(original.motion && { motionId: original.motion }) };
  });
  ensure(parts.length === source.parts.length &&
    model.members.size === parts.length + frames.size + (scene.groups?.length ?? 0) + 1);
  const measured = new Map(parts.map(p => [p.partId, p]));
  const controls = measureControlDimensions(source, measured);
  if (sections) ensure(isDeepStrictEqual(
    measureSectionAxes(sections.recipe, source, sections.confirmed, measured), sketch.report.sectionAxes));
  ensure(isDeepStrictEqual(controls, controlDimensions ?? []));
  const moving = parts.flatMap(part => {
    if (!part.motionId) return [];
    const motion = movements.get(part.motionId);
    ensure(motion);
    return [{ ...part, motion }];
  });
  const sketchBounds = union(parts);
  const body = union(parts.filter(p => !p.handle));
  const handles = parts.filter(p => p.handle);
  const mounts = Array.from(frames, ([uid, frame]) => {
    const envelope = envelopes.get(uid), member = model.members.get(uid);
    const fastId = nativeValue(member?.node, 'FastID');
    ensure(envelope && typeof fastId === 'number');
    const box = union(worldEnvelopeCorners(envelope, frame).map(point => ({ min: point, max: point })));
    for (const i of axes) {
      if (box.min[i] < sketchBounds.min[i] - .001 || box.max[i] > sketchBounds.max[i] + .001)
        issues.push('Крепёж ' + uid + ' выходит за габарит изделия по оси ' + 'XYZ'[i] + ' с учётом головки.');
    }
    return { uid, fastId, frame, ...box };
  });
  const assembly = union([sketchBounds, ...mounts]);
  const targets = [requested.width, requested.height, requested.depth];
  for (const i of axes) {
    const size = assembly.max[i] - assembly.min[i];
    if (Math.abs(assembly.min[i]) > .001 || Math.abs(assembly.max[i] - targets[i]) > .001 ||
        Math.abs(size - targets[i]) > .001 || Math.abs(size - (sketchBounds.max[i] - sketchBounds.min[i])) > .001)
      issues.push('Полный габарит сборки по оси ' + 'XYZ'[i] + ' расходится с замером или эскизом.');
  }
  const bounds = { sketch: sketchBounds, body, ...(handles.length && { handles: union(handles) }), assembly, parts, mounts,
    ...(localEnvelope && { localEnvelope }) };
  return { bounds, issues, motionIssues: checkAssemblyMotion(moving, mounts) };
}
