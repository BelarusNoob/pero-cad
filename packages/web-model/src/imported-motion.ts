import { z } from 'zod';
import { vec3 } from './geometry-schema.js';
import { sceneBounds } from './scene-edits.js';
import { modelError, motionSchema, type Motion, type MotionTrack, type Scene, type Vec3 } from './spec.js';

export const maxImportedMotions = 100;
const maxPartsPerTrack = 200;
const maxTravelMm = 12_000;
const hingeClearanceMm = 50;
const worldCoordinate = z.number().finite().min(-1_000_000).max(1_000_000);

export const importedMotionChangeSchema = z.object({
  targetId: z.string().regex(/^[A-Za-z0-9._~:/-]{1,1024}$/u),
  motion: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('drawer'), offset: vec3.refine(offset => {
      const length = Math.hypot(...offset);
      return length >= .01 && length <= maxTravelMm;
    }) }).strict(),
    z.object({
      kind: z.literal('door'),
      axis: vec3.refine(axis => {
        const length = Math.hypot(...axis);
        return Number.isFinite(length) && length >= 1e-8;
      }),
      pivot: z.tuple([worldCoordinate, worldCoordinate, worldCoordinate]),
      angleDegrees: z.number().finite().min(-360).max(360).refine(angle => Math.abs(angle) >= .1),
    }).strict(),
  ]).nullable(),
}).strict();

export type ImportedMotionChange = z.infer<typeof importedMotionChangeSchema>;
export const importedMotionId = (targetId: string) => 'import-motion-' + targetId;

export function splitImportedMotionTracks(tracks: readonly MotionTrack[]): MotionTrack[] {
  return tracks.flatMap(track => {
    if (track.partIds.length <= maxPartsPerTrack) return [track];
    const chunkCount = Math.ceil(track.partIds.length / maxPartsPerTrack);
    return Array.from({ length: chunkCount }, (_, index) => {
      const start = index * maxPartsPerTrack;
      return { ...track, partIds: track.partIds.slice(start, start + maxPartsPerTrack) };
    });
  });
}

function partsOf(scene: Scene) {
  return [...scene.panels, ...(scene.solids ?? []), ...(scene.previewParts ?? [])];
}

export function importedMotionTarget(scene: Scene, targetId: string) {
  const parts = partsOf(scene);
  const leaf = parts.find(part => part.id === targetId);
  if (leaf) return { name: leaf.name, partIds: [leaf.id] };
  const groups = scene.groups ?? [];
  const root = groups.find(group => group.id === targetId);
  if (!root) return undefined;
  const byParent = new Map<string, string[]>();
  for (const group of groups) {
    if (!group.parentId || group.moduleId !== root.moduleId) continue;
    const siblings = byParent.get(group.parentId) ?? [];
    siblings.push(group.id);
    byParent.set(group.parentId, siblings);
  }
  const descendants = new Set<string>();
  const pending = [root.id];
  while (pending.length) {
    const next = pending.pop()!;
    if (descendants.has(next)) continue;
    descendants.add(next);
    pending.push(...(byParent.get(next) ?? []));
  }
  return {
    name: root.name,
    partIds: parts.filter(part => part.moduleId === root.moduleId && part.groupId && descendants.has(part.groupId)).map(part => part.id),
  };
}

function slideTracks(partIds: string[], offset: Vec3, existing?: Motion): MotionTrack[] {
  if (existing?.kind !== 'drawer') return [{ type: 'slide', partIds, offset }];
  const first = existing.tracks[0];
  const full = first?.type === 'slide' ? first.offset : undefined;
  const length = full && Math.hypot(...full);
  if (!full || !length || !Number.isFinite(length))
    throw modelError('MODEL_INVALID', 'В сохранённом движении ящика отсутствует основной ход.');
  const axis = full.map(value => value / length);
  return existing.tracks.map((track, i) => {
    if (track.type !== 'slide') throw modelError('MODEL_INVALID', 'Сохранённые профили ящика движутся по разным осям.');
    if (i === 0) return { ...track, offset };
    if (track.offset.every(value => value === 0)) return track;
    const projection = track.offset.reduce((total, value, i) => total + value * axis[i], 0);
    const ratio = projection / length;
    if (!(ratio > 0 && ratio <= 1 + 1e-9) ||
        track.offset.some((value, i) => Math.abs(value - full[i] * ratio) > 1e-6))
      throw modelError('MODEL_INVALID', 'Сохранённые профили ящика движутся по разным осям.');
    return { ...track, offset: offset.map(value => value * Math.min(ratio, 1)) as Vec3 };
  });
}

function lineIntersectsBox(axis: Vec3, pivot: Vec3, box: Scene['bounds']): boolean {
  let first = -Infinity, last = Infinity;
  for (let i = 0; i < 3; i++) {
    const minimum = box.min[i] - hingeClearanceMm - pivot[i];
    const maximum = box.max[i] + hingeClearanceMm - pivot[i];
    if (Math.abs(axis[i]) < 1e-10) {
      if (minimum > 0 || maximum < 0) return false;
      continue;
    }
    const near = minimum / axis[i], far = maximum / axis[i];
    first = Math.max(first, Math.min(near, far));
    last = Math.min(last, Math.max(near, far));
    if (first > last) return false;
  }
  return true;
}

type DoorChange = Extract<NonNullable<ImportedMotionChange['motion']>, { kind: 'door' }>;

function hingeTrack(scene: Scene, partIds: string[], { axis: requestedAxis, pivot, angleDegrees }: DoorChange): MotionTrack {
  const length = Math.hypot(...requestedAxis);
  const axis = requestedAxis.map(value => value / length) as Vec3;
  const selected = new Set(partIds);
  const box = sceneBounds(partsOf(scene).filter(part => selected.has(part.id)));
  if (!lineIntersectsBox(axis, pivot, box))
    throw modelError('MODEL_INVALID', 'Поместите ось поворота рядом с выбранной деталью или группой.');

  // Расстояние от углов до линии ограничивает перемещение любой точки детали при всём повороте.
  let radius = 0;
  for (const x of [box.min[0], box.max[0]]) for (const y of [box.min[1], box.max[1]]) for (const z of [box.min[2], box.max[2]]) {
    const delta = [x - pivot[0], y - pivot[1], z - pivot[2]];
    const along = delta.reduce((sum, coordinate, i) => sum + coordinate * axis[i], 0);
    radius = Math.max(radius, Math.hypot(...delta.map((coordinate, i) => coordinate - along * axis[i])));
  }
  const reach = 2 * radius * Math.sin(Math.min(Math.abs(angleDegrees), 180) * Math.PI / 360);
  const size = Math.hypot(...scene.bounds.max.map((value, i) => value - scene.bounds.min[i]));
  if (reach > 2 * (size + hingeClearanceMm))
    throw modelError('MODEL_INVALID', 'Поворот слишком велик для габаритов модели.');
  return { type: 'hinge', partIds, axis, pivot, angleDegrees };
}

export function applyImportedMotion(scene: Scene, change: ImportedMotionChange): Scene {
  const parsed = importedMotionChangeSchema.safeParse(change);
  if (!parsed.success) throw modelError('MODEL_INVALID', 'Проверьте параметры движения детали или группы.');
  const { targetId, motion } = parsed.data;
  const target = importedMotionTarget(scene, targetId);
  if (!target) throw modelError('MODEL_INVALID', 'Деталь или группа не найдена в редакции модели.');
  if (!target.partIds.length) throw modelError('MODEL_INVALID', 'В выбранной группе нет деталей.');

  const id = importedMotionId(targetId);
  const previous = scene.motions?.find(item => item.id === id);
  const other = (scene.motions ?? []).filter(item => item.id !== id);
  const estimates = scene.estimatedMotionIds?.filter(key => key !== id);
  const warnings = scene.motionWarnings?.filter(warning => warning.motionId !== id);
  const updated = { ...scene, motions: other,
    estimatedMotionIds: estimates?.length ? estimates : undefined,
    motionWarnings: warnings?.length ? warnings : undefined,
  };
  if (!motion) {
    if (other.some(item => item.requiresOpen?.includes(id)))
      throw modelError('MODEL_INVALID', 'От этого движения зависит другая деталь.');
    return previous ? updated : scene;
  }
  if (!previous && other.length >= maxImportedMotions)
    throw modelError('MODEL_INVALID', 'В одной модели слишком много движений.');

  const { partIds } = target;
  const edited = motion.kind === 'drawer' ? slideTracks(partIds, motion.offset, previous)
    : [hingeTrack(scene, partIds, motion)];
  const split = splitImportedMotionTracks(edited);
  // Ранее сохранённые крупные движения остаются редактируемыми.
  const tracks = motionSchema.shape.tracks.safeParse(split).success ? split : edited;
  const existingParts = new Set(partsOf(scene).map(part => part.id));
  const moving = new Set<string>();
  for (const track of tracks) for (const partId of track.partIds) {
    if (!existingParts.has(partId) || moving.has(partId))
      throw modelError('MODEL_INVALID', 'Детали сохранённого движения не совпадают с моделью.');
    moving.add(partId);
  }
  if (partIds.some(partId => !moving.has(partId)))
    throw modelError('MODEL_INVALID', 'Детали сохранённого движения не совпадают с группой.');
  if (other.some(item => item.tracks.some(track => track.partIds.some(partId => moving.has(partId)))))
    throw modelError('MODEL_INVALID', 'Деталь уже участвует в другом движении.');

  const next: Motion = { ...previous, id, label: previous?.label ?? target.name, kind: motion.kind,
    base: previous?.kind === motion.kind ? previous.base : 0, tracks };
  const motions = previous ? scene.motions!.map(item => item.id === id ? next : item) : [...other, next];
  return { ...updated, motions };
}
