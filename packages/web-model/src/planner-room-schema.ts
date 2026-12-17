import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { PlannerBlockInstance } from './planner-layout-types.js';
import type { PlannerInteriorItem } from './interior-catalog-types.js';
import type { PlannerAiSourceRef } from './planner-ai-source-types.js';
import { plannerWallGraphSchema, plannerWallOpeningRanges } from './planner-wall-graph.js';

const length = z.number().finite().min(100).max(100_000);
// Вершины графа лежат в диапазоне от −100 000 до +100 000 мм по X и Z.
export const maxPlannerWallSpanMm = Math.hypot(200_000, 200_000);
export const walls = ['back', 'left', 'right', 'front'] as const;
export type Wall = (typeof walls)[number];
export const plannerWallIdSchema = z.string().regex(/^[A-Za-z0-9._~:-]{1,128}$/u);
export const isCardinalWall = (wall: string): wall is Wall => walls.some(value => value === wall);
const opening = z.object({
  id: z.string().trim().min(1).max(128),
  kind: z.enum(['door', 'window']),
  wall: plannerWallIdSchema,
  offsetMm: z.number().finite().min(0).max(maxPlannerWallSpanMm),
  widthMm: z.number().finite().min(1).max(100_000),
  bottomMm: z.number().finite().min(0).max(100_000),
  heightMm: z.number().finite().min(1).max(100_000),
}).strict();

const roomShape = z.object({
  widthMm: length,
  depthMm: length,
  heightMm: length,
  wallThicknessMm: z.number().finite().min(1).max(1_000),
  openings: z.array(opening).max(64),
  wallGraph: plannerWallGraphSchema.optional(),
}).strict();

export type PlannerRoom = z.infer<typeof roomShape>;
export type PlannerAppearanceChoice = { partId: string; decorId: string };
export type PlannerSnapshot = {
  schemaVersion: 1;
  product?: import('./product-design.js').ProductSession;
  room: PlannerRoom;
  blocks?: PlannerBlockInstance[];
  catalogItems?: PlannerInteriorItem[];
  sourceInputs?: PlannerAiSourceRef[];
  appearance?: PlannerAppearanceChoice[];
};
type Opening = PlannerRoom['openings'][number];

type Aperture = { start: number; end: number; bottom: number; top: number };
export const sum = (a: number, b: number) => new Decimal(a).plus(b).toNumber();
const difference = (a: number, b: number) => new Decimal(a).minus(b).toNumber();
const joinToleranceMm = 1e-6;
export const acrossX = (wall: string) => wall === 'back' || wall === 'front';
const wallLength = (room: PlannerRoom, wall: Wall) => acrossX(wall) ? room.widthMm : room.depthMm;

export function aperture(room: PlannerRoom, item: Opening): Aperture {
  const end = sum(item.offsetMm, item.widthMm);
  const length = acrossX(item.wall) ? room.widthMm : room.depthMm;
  // Отсчёт идёт по периметру: задняя слева, левая спереди, правая сзади, передняя справа.
  const reversed = item.wall === 'front' || item.wall === 'right';
  return {
    start: reversed ? difference(length, end) : item.offsetMm,
    end: reversed ? difference(length, item.offsetMm) : end,
    bottom: item.bottomMm, top: sum(item.bottomMm, item.heightMm),
  };
}

export const plannerRoomSchema = roomShape.superRefine((room, ctx) => {
  const ids = new Set<string>();
  const previous = new Map<string, Aperture[]>();
  const graphVertices = new Map(room.wallGraph?.vertices.map(vertex => [vertex.id, vertex]));
  const graphWalls = new Map(room.wallGraph?.walls.map(wall => [wall.id, wall]));
  const clearSpans = room.wallGraph && room.openings.length && room.wallThicknessMm >= 1 && room.wallThicknessMm <= 1000 &&
    plannerWallGraphSchema.safeParse(room.wallGraph).success ? plannerWallOpeningRanges(room.wallGraph, room.wallThicknessMm) : undefined;
  room.openings.forEach((item, index) => {
    function error(field: keyof Opening, message: string) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['openings', index, field], message });
    }
    if (ids.has(item.id)) error('id', 'Проёмы должны иметь разные идентификаторы.');
    ids.add(item.id);
    const graphWall = graphWalls.get(item.wall);
    const start = graphWall && graphVertices.get(graphWall.startVertexId);
    const end = graphWall && graphVertices.get(graphWall.endVertexId);
    const length = room.wallGraph
      ? start && end && Math.hypot(end.xMm - start.xMm, end.zMm - start.zMm)
      : isCardinalWall(item.wall) ? wallLength(room, item.wall) : undefined;
    const offsetEnd = sum(item.offsetMm, item.widthMm);
    const clear = clearSpans?.get(item.wall);
    if (length === undefined) error('wall', 'Для проёма отсутствует стена.');
    else if (offsetEnd > length)
      error('widthMm', 'Проём выходит за длину стены.');
    else if (clear === null || (clear && (item.offsetMm + joinToleranceMm < clear.startMm || offsetEnd > clear.endMm + joinToleranceMm)))
      error('offsetMm', 'Оставьте отступ от угла. Проём должен помещаться по всей толщине стены.');
    if (sum(item.bottomMm, item.heightMm) > room.heightMm)
      error('heightMm', 'Проём выходит за высоту стены.');
    if (item.kind === 'door' && item.bottomMm !== 0)
      error('bottomMm', 'Дверной проём должен начинаться от пола.');
    if (item.kind === 'window' && item.bottomMm <= 0)
      error('bottomMm', 'Окно должно располагаться выше пола.');
    const region = room.wallGraph
      ? { start: item.offsetMm, end: offsetEnd, bottom: item.bottomMm, top: sum(item.bottomMm, item.heightMm) }
      : aperture(room, item);
    const neighbours = previous.get(item.wall) ?? [];
    if (neighbours.some(other => Math.min(region.end, other.end) > Math.max(region.start, other.start) &&
      Math.min(region.top, other.top) > Math.max(region.bottom, other.bottom)))
      error('offsetMm', 'Проёмы на этой стене пересекаются.');
    neighbours.push(region);
    previous.set(item.wall, neighbours);
  });
});
