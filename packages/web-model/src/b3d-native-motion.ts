import { framePoint } from './frames.js';
import { applyImportedMotion, importedMotionId, importedMotionTarget, maxImportedMotions,
  splitImportedMotionTracks } from './imported-motion.js';
import type { ImportedMotionChange } from './imported-motion.js';
import { nativeChild, nativeValue } from './native-artifact.js';
import type { NativeNode } from './native-artifact.js';
import { motionSchema } from './spec.js';
import type { Frame, Motion, Scene, Vec3 } from './spec.js';

export type B3dMotionSource = { id: string; parentId?: string; node: NativeNode; frame: Frame; intermediate?: boolean; approvalDelta?: Vec3 };
type KnownMotion = NonNullable<ImportedMotionChange['motion']>;
type NativeMotion = KnownMotion | { kind: 'unsupported' };
type MotionBranch = { targetId: string; motion: NativeMotion; intermediate?: boolean; children: MotionBranch[] };

const compensationToleranceMm = 1e-6;
const unsupported: NativeMotion = { kind: 'unsupported' };

function animationPoint(node: NativeNode | undefined): Vec3 | undefined {
  const [x, y, z] = ['x', 'y', 'z'].map(axis => nativeValue(node, axis));
  if (typeof x === 'number' && typeof y === 'number' && typeof z === 'number') return [x, y, z];
}

function readMotion(object: B3dMotionSource): NativeMotion | undefined {
  const animation = nativeChild(object.node, 'Anim');
  if (!animation) return;
  const start = animationPoint(nativeChild(animation, 'AxisStart'));
  const end = animationPoint(nativeChild(animation, 'AxisEnd'));
  if (!start || !end) return unsupported;
  const type = nativeValue(animation, 'AnimType');
  const limit = nativeValue(animation, 'Limit');
  const shift = nativeValue(animation, 'Shift');
  const duration = nativeValue(animation, 'Duration');
  if (duration !== undefined && (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0)) return unsupported;

  const samePoint = start.every((value, axis) => value === end[axis]);
  if (samePoint && (type === undefined || type === 0) &&
      (limit === undefined || limit === 0) && (shift === undefined || shift === 0) &&
      (duration === undefined || duration === 0)) return;
  if (type === 2 && samePoint && limit === undefined && shift === undefined) return;
  if (type === 1 && limit === 0 && (shift === undefined || shift === 0)) return;
  if (nativeValue(object.node, 'Type') !== 1005 || object.id !== `b3d-${nativeValue(object.node, 'ID')}` ||
      samePoint) return unsupported;

  const pivot = framePoint(object.frame, start);
  const endpoint = framePoint(object.frame, end);
  const offset: Vec3 = [endpoint[0] - pivot[0], endpoint[1] - pivot[1], endpoint[2] - pivot[2]];
  if (type === 1 && typeof limit === 'number' && (shift === undefined || shift === 0)) {
    return { kind: 'door', axis: offset, pivot, angleDegrees: limit };
  }
  // При сдвиге SDK задаёт перемещение вектором от начала оси к концу.
  if (type === 2 && shift === undefined && limit === undefined) return { kind: 'drawer', offset: object.approvalDelta ?? offset };
  return unsupported;
}

function motionBranches(objects: readonly B3dMotionSource[]) {
  const roots: MotionBranch[] = [];
  const nearest = new Map<string, MotionBranch>();
  for (const object of objects) {
    const ancestor = object.parentId ? nearest.get(object.parentId) : undefined;
    const motion = readMotion(object);
    if (!motion) {
      if (ancestor) nearest.set(object.id, ancestor);
      continue;
    }
    const branch: MotionBranch = { targetId: object.id, motion, intermediate: object.intermediate, children: [] };
    (ancestor?.children ?? roots).push(branch);
    nearest.set(object.id, branch);
  }
  return roots;
}

function compensatedParts(scene: Scene, branch: MotionBranch, stroke: Vec3) {
  const assigned = new Set<string>();
  const stages = new Map<string, { offset: Vec3; ids: Set<string> }>();
  const intermediate = branch.children.every(c => c.intermediate);
  for (const child of branch.children) {
    const compensation = child.motion;
    if (child.children.length || compensation.kind !== 'drawer') return;
    const remainingTravel = Math.hypot(...compensation.offset.map((coordinate, axis) => coordinate + stroke[axis]));
    let offset: Vec3 = [0, 0, 0];
    if (intermediate) {
      // Для промежуточного звена компенсация частичная. Перемещения в
      // мировых осях получены из двух Anim, длина не выводится из габаритов.
      offset = stroke.map((v, i) => v + compensation.offset[i]) as Vec3;
      const ratio = remainingTravel / Math.hypot(...stroke);
      if (!(ratio > 0 && ratio < 1) || offset.some((v, i) => Math.abs(v - ratio * stroke[i]) > compensationToleranceMm)) return;
    } else if (!(remainingTravel <= compensationToleranceMm)) return;
    const target = importedMotionTarget(scene, child.targetId);
    if (!target?.partIds.length || target.partIds.some(id => assigned.has(id))) return;
    // У парных профилей одинаковый ход может быть записан в отдельных группах.
    const key = JSON.stringify(offset);
    const stage = stages.get(key) ?? { offset, ids: new Set<string>() };
    for (const id of target.partIds) {
      assigned.add(id);
      stage.ids.add(id);
    }
    stages.set(key, stage);
  }
  return { assigned, stages: [...stages.values()] };
}

function materializeMotion(scene: Scene, branch: MotionBranch): Motion | undefined {
  const { motion, targetId } = branch;
  if (motion.kind === 'unsupported' || (motion.kind === 'door' && branch.children.length)) return;
  const compensation = motion.kind === 'drawer' ? compensatedParts(scene, branch, motion.offset) : undefined;
  if (motion.kind === 'drawer' && !compensation) return;

  let candidate: Motion | undefined;
  try {
    const updated = applyImportedMotion(scene, { targetId, motion });
    candidate = updated.motions?.find(item => item.id === importedMotionId(targetId));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID') return;
    throw error;
  }
  if (!candidate) return;
  if (compensation?.assigned.size) {
    const main = candidate.tracks[0];
    if (main?.type !== 'slide') return;
    const partIds = candidate.tracks.flatMap(track => track.partIds);
    const primary = partIds.filter(id => !compensation.assigned.has(id));
    if (partIds.length - primary.length !== compensation.assigned.size) return;
    candidate = { ...candidate, tracks: splitImportedMotionTracks([
      { ...main, partIds: primary },
      ...compensation.stages.map(({ offset, ids }) => ({ ...main, offset, partIds: partIds.filter(id => ids.has(id)) })),
    ]) };
  }
  const verified = motionSchema.safeParse(candidate);
  return verified.success ? verified.data : undefined;
}

export function readNativeB3dMotions(scene: Scene, objects: readonly B3dMotionSource[]): Motion[] {
  const motions: Motion[] = [];
  const assigned = new Set<string>();
  for (const branch of motionBranches(objects)) {
    if (motions.length === maxImportedMotions) break;
    const motion = materializeMotion(scene, branch);
    if (!motion) continue;
    const ids = motion.tracks.flatMap(track => track.partIds);
    if (ids.some(id => assigned.has(id))) continue;
    ids.forEach(id => assigned.add(id));
    motions.push(motion);
  }
  return motions;
}
