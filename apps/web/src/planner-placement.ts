import type { PlannerBlockInstance } from '../../../packages/web-model/src/planner-layout-types';
import { plannerRoomSchema } from '../../../packages/web-model/src/planner-room-schema';
import type { PlannerRoom } from '../../../packages/web-model/src/planner-room-schema';
import { plannerBlockFootprint, plannerBlockSpatialError, plannerBlocksSpatialError } from '../../../packages/web-model/src/planner-spatial';
import type { PlannerWallSpan } from '../../../packages/web-model/src/planner-wall-graph';
import type { PlacementHint, PlacementTarget } from './planner-placement-editor-types';
import type { WallPoint } from './planner-wall-editor-types';
import type { Opening } from './planner-room-form';
import type { Scene } from './types';

export type Placeable = { kind: 'block'; value: PlannerBlockInstance } | { kind: 'opening'; value: Opening };

export function plannerObjects(room: Pick<PlannerRoom, 'openings'>, blocks: readonly PlannerBlockInstance[]): Placeable[] {
  return [...room.openings.map(value => ({ kind: 'opening' as const, value })), ...blocks.map(value => ({ kind: 'block' as const, value }))];
}

function itemKind(item: Placeable) { return item.kind === 'block' ? 'block' : item.value.kind; }
export const placeableKey = (item: Placeable) => itemKind(item) + '/' + item.value.id;
export const placementTargetKey = (target: PlacementTarget) => target.kind + '/' + target.id;

export function plannerPartPlacementTargets(scene: Scene, objects: readonly Placeable[], spans: readonly PlannerWallSpan[]) {
  const blockTargets = new Map(objects.filter(item => item.kind === 'block')
    .map(item => [item.value.id, placementTarget(item, spans)]));
  const openingTargets = new Map(objects.filter(item => item.kind === 'opening')
    .map(item => [item.value.id, placementTarget(item, spans)]));
  const groupTargets = new Map((scene.groups ?? []).flatMap(group => {
    const target = openingTargets.get(group.properties?.openingId ?? '');
    return target ? [[group.id, target] as const] : [];
  }));
  const partTargets = new Map<string, PlacementTarget>();
  for (const part of [...scene.panels, ...(scene.solids ?? []), ...(scene.previewParts ?? [])]) {
    const target = blockTargets.get(part.moduleId) ?? groupTargets.get(part.groupId ?? '');
    if (target) partTargets.set(part.id, target);
  }
  return partTargets;
}

function width(item: Placeable) {
  return item.kind === 'block' ? item.value.dimensions.widthMm : item.value.widthMm;
}

function elevation(item: Placeable) {
  return item.kind === 'block' ? { bottomMm: item.value.elevationMm, topMm: item.value.elevationMm + item.value.dimensions.heightMm } :
    { bottomMm: item.value.bottomMm, topMm: item.value.bottomMm + item.value.heightMm };
}

function wallPoint(span: PlannerWallSpan, offset: number, normal = 0): WallPoint {
  return { xMm: span.start.xMm + span.tangent[0] * offset + span.outward[0] * normal,
    zMm: span.start.zMm + span.tangent[1] * offset + span.outward[1] * normal };
}

export function placementTarget(item: Placeable, spans: readonly PlannerWallSpan[], catalog = false): PlacementTarget {
  const span = spans.find(wall => wall.id === item.value.wall);
  return { id: item.value.id, kind: catalog ? 'catalog' : itemKind(item),
    anchor: span && wallPoint(span, item.value.offsetMm + width(item) / 2) };
}

export function movePlannerObject(item: Placeable, wall: string, offsetMm: number): Placeable {
  if (item.kind === 'block') return { kind: 'block', value: { ...item.value, wall, offsetMm } };
  return { kind: 'opening', value: { ...item.value, wall, offsetMm } };
}

export function placementAt(hints: readonly PlacementHint[], point: WallPoint, tolerance: number) {
  for (const hint of [...hints].reverse()) {
    const outline = hint.outline;
    if (!hint.valid || !outline || outline.length !== 4) continue;
    const [a, b, , d] = outline;
    const along = (end: WallPoint) => {
      const x = end.xMm - a.xMm, z = end.zMm - a.zMm, length = Math.hypot(x, z);
      return { position: ((point.xMm - a.xMm) * x + (point.zMm - a.zMm) * z) / length, length };
    };
    if ([along(b), along(d)].every(({ position, length }) => position >= -tolerance && position <= length + tolerance))
      return hint.target;
  }
}

export function placementHint(room: PlannerRoom, spans: readonly PlannerWallSpan[], item: Placeable,
  target: PlacementTarget, reason?: string): PlacementHint {
  const { wall, offsetMm } = item.value;
  const span = spans.find(candidate => candidate.id === wall);
  if (!span) return { target, valid: false, reason: 'Выберите существующую стену.' };
  const end = offsetMm + width(item);
  const outline = item.kind === 'block'
    ? plannerBlockFootprint(room, item.value)?.corners.map(([xMm, zMm]) => ({ xMm, zMm }))
    : [wallPoint(span, offsetMm), wallPoint(span, end), wallPoint(span, end, room.wallThicknessMm),
      wallPoint(span, offsetMm, room.wallThicknessMm)];
  return { target, outline, ...elevation(item), valid: !reason, reason, wallId: wall, offsetMm };
}

function placementError(room: PlannerRoom, blocks: readonly PlannerBlockInstance[], item: Placeable) {
  if (item.kind === 'block') return plannerBlockSpatialError(room, item.value, blocks);
  const next = { ...room, openings: [...room.openings.filter(opening => opening.id !== item.value.id), item.value] };
  const parsed = plannerRoomSchema.safeParse(next);
  if (!parsed.success) return parsed.error.issues[0]?.message ?? 'Нельзя разместить проём здесь.';
  return plannerBlocksSpatialError(parsed.data, blocks);
}

export function resolvePlannerPlacement(room: PlannerRoom, spans: readonly PlannerWallSpan[],
  blocks: readonly PlannerBlockInstance[], item: Placeable, target: PlacementTarget, desired: WallPoint, toleranceMm: number): PlacementHint {
  const maximumDistance = Math.min(700, Math.max(220, toleranceMm * 4));
  let closest: { span: PlannerWallSpan; along: number; distance: number } | undefined;
  for (const span of spans) {
    const along = (desired.xMm - span.start.xMm) * span.tangent[0] + (desired.zMm - span.start.zMm) * span.tangent[1];
    const near = wallPoint(span, Math.max(0, Math.min(along, span.lengthMm)));
    const distance = Math.hypot(desired.xMm - near.xMm, desired.zMm - near.zMm);
    if (!closest || distance < closest.distance) closest = { span, along, distance };
  }
  if (!closest || closest.distance > maximumDistance) return { target, valid: false, reason: 'Подведите объект к стене.' };
  const { span, along } = closest;
  const size = width(item), limit = span.lengthMm - size;
  const raw = along - size / 2;
  let exact = Math.round(raw / 10) * 10;
  let snapDistance = Math.min(70, Math.max(20, toleranceMm));
  const vertical = elevation(item);
  const neighbours = [...blocks.map(value => ({ kind: 'block' as const, value })),
    ...room.openings.map(value => ({ kind: 'opening' as const, value }))];
  for (const neighbour of neighbours) {
    const { bottomMm, topMm } = elevation(neighbour);
    if (neighbour.value.id === item.value.id || neighbour.value.wall !== span.id ||
        Math.min(topMm, vertical.topMm) <= Math.max(bottomMm, vertical.bottomMm)) continue;
    for (const edge of [neighbour.value.offsetMm - size, neighbour.value.offsetMm + width(neighbour)]) {
      const gap = Math.abs(edge - raw);
      if (edge < 0 || edge > limit || gap > snapDistance) continue;
      exact = edge;
      snapDistance = gap;
    }
  }
  const candidate = movePlannerObject(item, span.id, Math.max(0, Math.min(limit, exact)));
  const reason = limit < 0 ? 'Объект длиннее выбранной стены.' : placementError(room, blocks, candidate);
  return placementHint(room, spans, candidate, target, reason);
}
