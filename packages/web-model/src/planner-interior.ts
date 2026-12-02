import type { InteriorCatalogEntry, PlannerInteriorAnchor, PlannerInteriorItem } from './interior-catalog-types.js';
import type { PlannerBlockInstance } from './planner-layout-types.js';
import type { PlannerRoom } from './planner-room-schema.js';
import { plannerBlockFootprint, plannerBlockSpatialError, plannerFloorSpatialError, plannerPlacementWalls,
  plannerVolumesOverlap } from './planner-spatial.js';
import type { PlannerBlockFootprint } from './planner-spatial.js';

type Vec2 = PlannerBlockFootprint['corners'][number];
type Vec3 = PlannerBlockFootprint['origin'];

export interface InteriorPlacementFrame {
  footprint: PlannerBlockFootprint;
  dimensionsMm: Vec3;
  scale?: Vec3;
}

function dimensionsOf(entry: InteriorCatalogEntry): Vec3 {
  return [entry.dimensions.widthMm, entry.dimensions.heightMm, entry.dimensions.depthMm];
}

const towardRoom = (yawDegrees: number) => (yawDegrees + 360) % 360 - 180;

function wallBlock(item: PlannerInteriorItem, anchor: Extract<PlannerInteriorAnchor, { kind: 'wall' }>): PlannerBlockInstance {
  return { id: 'interior-' + item.id, templateId: 'base-door', templateVersion: 1, dimensions: item.asset.dimensions,
    wall: anchor.wallId, offsetMm: anchor.offsetMm, elevationMm: anchor.elevationMm };
}

function localFootprint(origin: Vec3, size: Vec3, yawDegrees: number): PlannerBlockFootprint {
  const radians = yawDegrees * Math.PI / 180;
  const c = Math.cos(radians), s = Math.sin(radians);
  const at = (u: number, v: number): Vec2 => [origin[0] + c * u + s * v, origin[2] - s * u + c * v];
  const [width, height, depth] = size;
  const corners: PlannerBlockFootprint['corners'] = [at(0, 0), at(width, 0), at(width, depth), at(0, depth)];
  const x = corners.map(point => point[0]), z = corners.map(point => point[1]);
  return { corners, origin, yawDegrees, min: [Math.min(...x), origin[1], Math.min(...z)],
    max: [Math.max(...x), origin[1] + height, Math.max(...z)] };
}

export function plannerInteriorFrame(room: PlannerRoom, item: PlannerInteriorItem): InteriorPlacementFrame | undefined {
  const dimensionsMm = dimensionsOf(item.asset);
  const [width, height, depth] = dimensionsMm;
  const { anchor } = item;
  if (anchor.kind === 'wall') {
    if (item.asset.kind !== 'object') return;
    const footprint = plannerBlockFootprint(room, wallBlock(item, anchor));
    if (!footprint) return;
    const [x, z] = footprint.corners[2];
    return { dimensionsMm, footprint: localFootprint([x, anchor.elevationMm, z], dimensionsMm, towardRoom(footprint.yawDegrees)) };
  }
  if (anchor.kind === 'floor') {
    if (item.asset.kind !== 'object') return;
    const radians = anchor.yawDegrees * Math.PI / 180;
    const c = Math.cos(radians), s = Math.sin(radians);
    const origin: Vec3 = [anchor.xMm - (c * width + s * depth) / 2, anchor.elevationMm,
      anchor.zMm - (-s * width + c * depth) / 2];
    return { dimensionsMm, footprint: localFootprint(origin, dimensionsMm, anchor.yawDegrees) };
  }
  const opening = room.openings.find(item => item.id === anchor.openingId);
  if (!opening || opening.kind !== item.asset.kind) return;
  const span = plannerPlacementWalls(room).find(item => item.id === opening.wall);
  if (!span) return;
  const [tx, tz] = span.tangent, [nx, nz] = span.outward;
  const yaw = towardRoom(-Math.atan2(tz, tx) * 180 / Math.PI);
  const outset = (room.wallThicknessMm + depth) / 2;
  const end = opening.offsetMm + opening.widthMm;
  const origin: Vec3 = [span.start.xMm + tx * end + nx * outset, opening.bottomMm,
    span.start.zMm + tz * end + nz * outset];
  const scale: Vec3 = [opening.widthMm / width, opening.heightMm / height, 1];
  return { dimensionsMm, scale, footprint: localFootprint(origin, [opening.widthMm, opening.heightMm, depth], yaw) };
}

export function plannerInteriorError(room: PlannerRoom, blocks: readonly PlannerBlockInstance[],
  item: PlannerInteriorItem, others: readonly PlannerInteriorItem[]): string | undefined {
  const frame = plannerInteriorFrame(room, item);
  if (!frame) return 'Выберите подходящее место для модели из каталога.';
  if (item.anchor.kind === 'opening') {
    const openingId = item.anchor.openingId;
    if (others.some(other => other.id !== item.id && other.anchor.kind === 'opening' && other.anchor.openingId === openingId))
      return 'Этот проём уже занят другой моделью из каталога.';
  }
  const trouble = item.anchor.kind === 'wall' ? plannerBlockSpatialError(room, wallBlock(item, item.anchor)) :
    item.anchor.kind === 'floor' ? plannerFloorSpatialError(room, frame.footprint) : undefined;
  if (trouble) return trouble;
  for (const block of blocks) {
    const volume = plannerBlockFootprint(room, block);
    if (volume && plannerVolumesOverlap(frame.footprint, volume)) return `«${item.asset.name}» пересекается с мебелью.`;
  }
  for (const other of others) {
    if (other.id === item.id) continue;
    const volume = plannerInteriorFrame(room, other);
    if (volume && plannerVolumesOverlap(frame.footprint, volume.footprint))
      return `Пересекаются «${item.asset.name}» и «${other.asset.name}».`;
  }
}
