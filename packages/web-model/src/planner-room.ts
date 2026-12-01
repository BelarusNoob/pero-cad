import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { Scene, ScenePanel, Vec3 } from './spec.js';

const length = z.number().finite().min(100).max(100_000);
const walls = ['back', 'left', 'right', 'front'] as const;
type Wall = (typeof walls)[number];
const opening = z.object({
  id: z.string().trim().min(1).max(128),
  kind: z.enum(['door', 'window']),
  wall: z.enum(walls),
  offsetMm: z.number().finite().min(0).max(100_000),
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
}).strict();

export type PlannerRoom = z.infer<typeof roomShape>;
export type PlannerSnapshot = { schemaVersion: 1; room: PlannerRoom };
export const roomContextId = 'room-context';
type Opening = PlannerRoom['openings'][number];

type Aperture = { start: number; end: number; bottom: number; top: number };
const sum = (a: number, b: number) => new Decimal(a).plus(b).toNumber();
const difference = (a: number, b: number) => new Decimal(a).minus(b).toNumber();
const acrossX = (wall: Wall) => wall === 'back' || wall === 'front';
const wallLength = (room: PlannerRoom, wall: Wall) => acrossX(wall) ? room.widthMm : room.depthMm;

function aperture(room: PlannerRoom, item: Opening): Aperture {
  const end = sum(item.offsetMm, item.widthMm);
  const length = wallLength(room, item.wall);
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
  const previous = new Map<Wall, Aperture[]>();
  room.openings.forEach((item, index) => {
    function error(field: keyof Opening, message: string) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['openings', index, field], message });
    }
    if (ids.has(item.id)) error('id', 'Проёмы должны иметь разные идентификаторы.');
    ids.add(item.id);
    if (sum(item.offsetMm, item.widthMm) > wallLength(room, item.wall))
      error('widthMm', 'Проём выходит за длину стены.');
    if (sum(item.bottomMm, item.heightMm) > room.heightMm)
      error('heightMm', 'Проём выходит за высоту стены.');
    if (item.kind === 'door' && item.bottomMm !== 0)
      error('bottomMm', 'Дверной проём должен начинаться от пола.');
    if (item.kind === 'window' && item.bottomMm <= 0)
      error('bottomMm', 'Окно должно располагаться выше пола.');
    const region = aperture(room, item);
    const neighbours = previous.get(item.wall) ?? [];
    if (neighbours.some(other => Math.min(region.end, other.end) > Math.max(region.start, other.start) &&
      Math.min(region.top, other.top) > Math.max(region.bottom, other.bottom)))
      error('offsetMm', 'Проёмы на этой стене пересекаются.');
    neighbours.push(region);
    previous.set(item.wall, neighbours);
  });
});

const wallNames: Record<Wall, string> = {
  back: 'Задняя стена', left: 'Левая стена', right: 'Правая стена', front: 'Передняя стена',
};
const wallMaterial = roomContextId + '/wall';
const floorMaterial = roomContextId + '/floor';
const floorThickness = 10;

function wallPanels(room: PlannerRoom, wall: Wall, groupId: string): ScenePanel[] {
  const { widthMm: width, depthMm: depth, heightMm: height, wallThicknessMm: thickness } = room;
  const x = acrossX(wall);
  // Передняя и задняя стены занимают внешние углы. Боковые упираются в них.
  const start = x ? -thickness : 0;
  const end = x ? sum(width, thickness) : depth;
  const normalStart = wall === 'back' ? depth : wall === 'right' ? width : -thickness;
  const normalEnd = sum(normalStart, thickness);
  const apertures = room.openings.filter(item => item.wall === wall).map(item => aperture(room, item))
    .sort((a, b) => a.bottom - b.bottom || a.start - b.start);
  const cuts = [...new Set([start, end, ...apertures.flatMap(item => [item.start, item.end])])]
    .sort((a, b) => a - b);
  const panels: ScenePanel[] = [];

  function add(left: number, right: number, bottom: number, top: number) {
    if (bottom >= top) return;
    const min: Vec3 = x ? [left, bottom, normalStart] : [normalStart, bottom, left];
    const max: Vec3 = x ? [right, top, normalEnd] : [normalEnd, top, right];
    panels.push({
      id: groupId + '/' + (panels.length + 1), moduleId: roomContextId, groupId, name: wallNames[wall],
      materialId: wallMaterial, role: 'room-wall', plane: x ? 'xy' : 'yz', min, max, edges: [], holes: [],
    });
  }

  for (let i = 1; i < cuts.length; i++) {
    const left = cuts[i - 1], right = cuts[i];
    let bottom = 0;
    for (const cut of apertures) {
      if (cut.start > left || cut.end < right) continue;
      add(left, right, bottom, cut.bottom);
      bottom = cut.top;
    }
    add(left, right, bottom, height);
  }
  return panels;
}

export function buildRoomScene(name: string, input: PlannerRoom): Scene {
  const room = plannerRoomSchema.parse(input);
  const { widthMm: width, depthMm: depth, heightMm: height, wallThicknessMm: thickness } = room;
  const groups = walls.map(wall => ({ id: roomContextId + '/' + wall, moduleId: roomContextId, name: wallNames[wall] }));
  const floor: ScenePanel = {
    id: roomContextId + '/floor-panel', moduleId: roomContextId, name: 'Пол',
    materialId: floorMaterial, role: 'room-floor', plane: 'xz',
    min: [0, -floorThickness, 0], max: [width, 0, depth], edges: [], holes: [],
  };
  return {
    name, units: 'mm', referenceView: { direction: [1.05, 2.2, -1.4], flipDepth: false },
    modules: [{ id: roomContextId, name: 'Помещение' }], groups,
    materials: [
      { id: wallMaterial, name: 'Стены помещения', kind: 'component', color: '#efede6', thickness, unit: 'шт' },
      { id: floorMaterial, name: 'Пол помещения', kind: 'component', color: '#d9d4c8', thickness: floorThickness, unit: 'шт' },
    ],
    panels: [floor, ...walls.flatMap((wall, index) => wallPanels(room, wall, groups[index].id))],
    bounds: { min: [-thickness, -floorThickness, -thickness], max: [sum(width, thickness), height, sum(depth, thickness)] },
  };
}
