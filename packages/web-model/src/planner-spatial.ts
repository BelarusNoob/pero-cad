import type { z } from 'zod';
import type { vec2, vec3 } from './geometry-schema.js';
import type { PlannerBlockInstance } from './planner-layout-types.js';
import { sum, type PlannerRoom } from './planner-room-schema.js';
import { plannerWallFootprints, plannerWallGraphFromRectangle, plannerWallPath, plannerWallSpans } from './planner-wall-graph.js';
import type { PlannerWallSpan } from './planner-wall-graph.js';

type Vec2 = z.infer<typeof vec2>;
type Vec3 = z.infer<typeof vec3>;
type PlacementRoom = Pick<PlannerRoom, 'widthMm' | 'depthMm' | 'wallGraph'>;
type Interval = [number, number];
const contact = 1e-6;
const dot = (a: Vec2, b: Vec2) => a[0] * b[0] + a[1] * b[1];
const difference = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
const advance = (point: Vec2, axis: Vec2, distance: number): Vec2 => [point[0] + axis[0] * distance, point[1] + axis[1] * distance];
const overlap = (a: Interval, b: Interval) => Math.min(a[1], b[1]) - Math.max(a[0], b[0]) > contact;

export interface PlannerBlockFootprint {
  corners: [Vec2, Vec2, Vec2, Vec2];
  origin: Vec3;
  yawDegrees: number;
  min: Vec3;
  max: Vec3;
}

/** Сохраняет физическое направление отсчёта при перестановке концов стены. */
export function plannerPlacementWalls(room: PlacementRoom): PlannerWallSpan[] {
  return plannerWallSpans(room.wallGraph ?? plannerWallGraphFromRectangle(room)).map(span => {
    const tangent: Vec2 = [span.outward[1], -span.outward[0]];
    return dot(tangent, span.tangent) > 0 ? { ...span, tangent }
      : { ...span, tangent, start: span.end, end: span.start };
  });
}

type Footprint = PlannerBlockFootprint & { axes: [Vec2, Vec2]; dimensions: Vec2 };

function footprint(wall: PlannerWallSpan, block: PlannerBlockInstance): Footprint {
  const { widthMm, depthMm, heightMm } = block.dimensions;
  const [u, v] = [wall.tangent, wall.outward];
  const first = [wall.start.xMm, wall.start.zMm] as Vec2;
  const backLeft = advance(first, u, block.offsetMm);
  const backRight = advance(first, u, sum(block.offsetMm, widthMm));
  const frontLeft = advance(backLeft, v, -depthMm);
  const frontRight = advance(backRight, v, -depthMm);
  const corners: PlannerBlockFootprint['corners'] = [frontLeft, frontRight, backRight, backLeft];
  const x = corners.map(point => point[0]), z = corners.map(point => point[1]);
  return {
    corners, origin: [frontLeft[0], block.elevationMm, frontLeft[1]],
    axes: [u, v], dimensions: [widthMm, depthMm], yawDegrees: -Math.atan2(u[1], u[0]) * 180 / Math.PI || 0,
    min: [Math.min(...x), block.elevationMm, Math.min(...z)],
    max: [Math.max(...x), sum(block.elevationMm, heightMm), Math.max(...z)],
  };
}

export function plannerBlockFootprint(room: PlacementRoom, block: PlannerBlockInstance): PlannerBlockFootprint | undefined {
  const wall = plannerPlacementWalls(room).find(span => span.id === block.wall);
  if (wall) return footprint(wall, block);
}

function pointInRoom(point: Vec2, boundary: Vec2[]) {
  let inside = false;
  for (const [index, a] of boundary.entries()) {
    const b = boundary[(index + 1) % boundary.length];
    const [dx, dz] = difference(b, a), [x, z] = difference(point, a);
    const length = Math.hypot(dx, dz);
    if (Math.abs(dx * z - dz * x) <= contact * length &&
        x * dx + z * dz >= -contact * length && x * dx + z * dz <= length * (length + contact)) return true;
    if ((a[1] > point[1]) !== (b[1] > point[1]) && point[0] < a[0] + z * dx / dz) inside = !inside;
  }
  return inside;
}

function wallInterval(box: Footprint, wall: PlannerWallSpan, inset: number): Interval | undefined {
  const start = difference([wall.start.xMm, wall.start.zMm], box.corners[0]);
  let min = 0, max = wall.lengthMm;
  for (const [index, axis] of box.axes.entries()) {
    const position = dot(start, axis), speed = dot(wall.tangent, axis);
    const low = inset, high = box.dimensions[index] - inset;
    if (Math.abs(speed) < 1e-12) {
      const tolerance = inset ? 0 : contact;
      if (position < low - tolerance || position > high + tolerance) return;
      continue;
    }
    const a = (low - position) / speed, b = (high - position) / speed;
    min = Math.max(min, Math.min(a, b));
    max = Math.min(max, Math.max(a, b));
    if (max - min <= contact) return;
  }
  return [min, max];
}

function footprintOverlap(a: Footprint, b: Footprint) {
  if (!overlap([a.min[1], a.max[1]], [b.min[1], b.max[1]])) return false;
  return [...a.axes, ...b.axes].every(axis => {
    const first = a.corners.map(point => dot(point, axis));
    const second = b.corners.map(point => dot(point, axis));
    return overlap([Math.min(...first), Math.max(...first)], [Math.min(...second), Math.max(...second)]);
  });
}

function openWallOverlap(box: Footprint, polygon: Vec2[]) {
  let clipped = polygon.map(point => {
    const delta = difference(point, box.corners[0]);
    return box.axes.map(axis => dot(delta, axis)) as Vec2;
  });
  for (const axis of [0, 1]) for (const [sign, bound] of [[1, contact], [-1, box.dimensions[axis] - contact]]) {
    clipped = clipped.flatMap((a, index): Vec2[] => {
      const b = clipped[(index + 1) % clipped.length];
      const from = (a[axis] - bound) * sign, to = (b[axis] - bound) * sign;
      if ((from >= 0) === (to >= 0)) return from >= 0 ? [a] : [];
      const hit = advance(a, difference(b, a), from / (from - to));
      return from >= 0 ? [a, hit] : [hit];
    });
  }
  const area = clipped.reduce((total, point, index) => {
    const next = clipped[(index + 1) % clipped.length];
    return total + point[0] * next[1] - point[1] * next[0];
  }, 0);
  return Math.abs(area) > contact;
}

function spatialContext(room: PlannerRoom) {
  const graph = room.wallGraph ?? plannerWallGraphFromRectangle(room);
  const path = plannerWallPath(graph);
  const walls = plannerPlacementWalls(room);
  return {
    walls, byId: new Map(walls.map(wall => [wall.id, wall])),
    boundary: path.closed ? path.vertices.map(({ xMm, zMm }): Vec2 => [xMm, zMm]) : undefined,
    openWalls: path.closed ? [] : plannerWallFootprints(graph, room.wallThicknessMm),
  };
}

type SpatialContext = ReturnType<typeof spatialContext>;
type Placed = { block: PlannerBlockInstance; box: Footprint };

function fromCorners(box: PlannerBlockFootprint): Footprint {
  const [a, b, , d] = box.corners;
  const u = difference(b, a), v = difference(d, a);
  const width = Math.hypot(...u), depth = Math.hypot(...v);
  return { ...box, dimensions: [width, depth], axes: [[u[0] / width, u[1] / width], [v[0] / depth, v[1] / depth]] };
}

export function plannerVolumesOverlap(a: PlannerBlockFootprint, b: PlannerBlockFootprint) {
  return footprintOverlap(fromCorners(a), fromCorners(b));
}

function crossesRoomBoundary(box: Footprint, context: SpatialContext) {
  const boundary = context.boundary;
  return boundary && (box.corners.some(point => !pointInRoom(point, boundary)) ||
    context.walls.some(span => wallInterval(box, span, contact)));
}

function obstructsOpening(room: PlannerRoom, context: SpatialContext, box: Footprint) {
  return room.openings.some(opening => {
    if (!overlap([box.min[1], box.max[1]], [opening.bottomMm, sum(opening.bottomMm, opening.heightMm)])) return false;
    const span = context.byId.get(opening.wall);
    const inWall = span && wallInterval(box, span, 0);
    return !!inWall && overlap(inWall, [opening.offsetMm, sum(opening.offsetMm, opening.widthMm)]);
  });
}

export function plannerFloorSpatialError(room: PlannerRoom, volume: PlannerBlockFootprint) {
  const context = spatialContext(room);
  if (!context.boundary) return 'Для свободной расстановки замкните контур помещения.';
  const box = fromCorners(volume);
  if (box.min[1] < -contact || box.max[1] > room.heightMm + contact || crossesRoomBoundary(box, context))
    return 'Объект выходит за внутренние границы помещения.';
  if (obstructsOpening(room, context, box)) return 'Объект перекрывает проём в стене.';
}

function placement(room: PlannerRoom, context: SpatialContext, block: PlannerBlockInstance): Placed | string {
  const wall = context.byId.get(block.wall);
  if (!wall) return 'Выберите существующую стену для блока.';
  const { dimensions: { widthMm, heightMm, depthMm }, offsetMm, elevationMm } = block;
  if (![widthMm, heightMm, depthMm, offsetMm, elevationMm].every(Number.isFinite) ||
      Math.min(widthMm, heightMm, depthMm) <= 0 || offsetMm < 0 || elevationMm < 0) return 'Проверьте размеры и положение блока.';
  const box = footprint(wall, block);
  if (sum(offsetMm, widthMm) > wall.lengthMm + contact || box.max[1] > room.heightMm + contact)
    return 'Блок выходит за внутренние границы помещения.';
  if (crossesRoomBoundary(box, context)) return 'Блок выходит за внутренние границы помещения.';
  if (!context.boundary && context.openWalls.some(({ wallId, polygon }) => wallId !== wall.id && openWallOverlap(box, polygon)))
    return 'Блок пересекает стену.';

  if (obstructsOpening(room, context, box)) return 'Блок перекрывает проём в стене.';
  return { block, box };
}

export function plannerBlockSpatialError(room: PlannerRoom, block: PlannerBlockInstance,
  others: readonly PlannerBlockInstance[] = []): string | undefined {
  const context = spatialContext(room);
  const candidate = placement(room, context, block);
  if (typeof candidate === 'string') return candidate;
  for (const other of others) {
    const wall = context.byId.get(other.wall);
    if (wall && other.id !== block.id && footprintOverlap(candidate.box, footprint(wall, other)))
      return `Пересекаются блоки «${block.id}» и «${other.id}».`;
  }
}

export function plannerBlocksSpatialError(room: PlannerRoom, blocks: readonly PlannerBlockInstance[]): string | undefined {
  const context = spatialContext(room);
  const placed: Placed[] = [];
  for (const block of blocks) {
    const candidate = placement(room, context, block);
    if (typeof candidate === 'string') return candidate;
    const other = placed.find(item => footprintOverlap(candidate.box, item.box));
    if (other) return `Пересекаются блоки «${block.id}» и «${other.block.id}».`;
    placed.push(candidate);
  }
}
