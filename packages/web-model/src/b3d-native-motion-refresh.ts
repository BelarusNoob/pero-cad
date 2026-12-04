import { canonicalHash } from '@bazis/contracts';
import { importedMotionId, importedMotionTarget } from './imported-motion.js';
import { motionSchema } from './spec.js';
import type { Motion, Scene, Vec3 } from './spec.js';

type Part = Scene['panels'][number] | NonNullable<Scene['solids']>[number] | NonNullable<Scene['previewParts']>[number];
type LocatedPart = { part: Part; kind: 'panel' | 'solid' | 'preview' };

function partIndex(scene: Scene) {
  const parts = new Map<string, LocatedPart | null>();
  function add(items: readonly Part[], kind: LocatedPart['kind']) {
    for (const part of items) parts.set(part.id, parts.has(part.id) ? null : { part, kind });
  }
  add(scene.panels, 'panel');
  add(scene.solids ?? [], 'solid');
  add(scene.previewParts ?? [], 'preview');
  return parts;
}

function sameVector(left: Vec3, right: Vec3) {
  return Array.isArray(left) && Array.isArray(right) && left.length === 3 && right.length === 3 &&
    left.every((value, axis) => Number.isFinite(value) && value === right[axis]);
}

function samePlacement(previous: LocatedPart | null | undefined, decoded: LocatedPart | null | undefined) {
  if (!previous || !decoded || previous.kind !== decoded.kind) return false;
  const a = previous.part, b = decoded.part;
  if (a.moduleId !== b.moduleId || a.groupId !== b.groupId || !sameVector(a.min, b.min) || !sameVector(a.max, b.max)) return false;
  const frameA = 'frame' in a ? a.frame : undefined;
  const frameB = 'frame' in b ? b.frame : undefined;
  return canonicalHash(frameA ?? null) === canonicalHash(frameB ?? null) &&
    ('primitive' in a ? a.primitive : undefined) === ('primitive' in b ? b.primitive : undefined);
}

export function compatibleNativeMotionAdditions(scene: Scene, decoded: Scene) {
  const motions = scene.motions ?? [];
  const usedParts = new Set(motions.flatMap(motion => motion.tracks.flatMap(track => track.partIds)));
  const usedMotions = new Set(motions.map(motion => motion.id));
  const estimates = new Set(decoded.estimatedMotionIds);
  const oldParts = partIndex(scene), decodedParts = partIndex(decoded);
  const prefix = importedMotionId('');
  const additions: { targetId: string; motion: Motion }[] = [];

  for (const value of decoded.motions ?? []) {
    const parsed = motionSchema.safeParse(value);
    if (!parsed.success) continue;
    const motion = parsed.data;
    if (!motion.id.startsWith(prefix) || estimates.has(motion.id) || usedMotions.has(motion.id)) continue;
    const targetId = motion.id.slice(prefix.length);
    const ids = motion.tracks.flatMap(track => track.partIds);
    const members = new Set(ids);
    if (members.size !== ids.length || ids.some(id => usedParts.has(id) || !samePlacement(oldParts.get(id), decodedParts.get(id)))) continue;
    const oldTarget = importedMotionTarget(scene, targetId);
    const newTarget = importedMotionTarget(decoded, targetId);
    if (!oldTarget || !newTarget || [oldTarget, newTarget].some(target =>
      target.partIds.length !== members.size || target.partIds.some(id => !members.has(id)))) continue;

    additions.push({ targetId, motion });
    usedMotions.add(motion.id);
    ids.forEach(id => usedParts.add(id));
  }
  return additions;
}
