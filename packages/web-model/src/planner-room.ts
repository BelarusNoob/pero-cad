import { acrossX, aperture, plannerRoomSchema, sum, walls } from './planner-room-schema.js';
import type { PlannerRoom, Wall } from './planner-room-schema.js';
import type { Scene, ScenePanel, Vec3 } from './spec.js';

export { plannerRoomSchema };
export type { PlannerRoom, PlannerSnapshot } from './planner-room-schema.js';
export type { PlannerBlockInstance } from './planner-layout-types.js';
export const roomContextId = 'room-context';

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
