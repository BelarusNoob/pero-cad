import { line } from './contours.js';
import { geometryBounds } from './frames.js';
import { plannerOpeningFixtures } from './planner-opening-fixtures.js';
import { acrossX, aperture, plannerRoomSchema, sum, walls } from './planner-room-schema.js';
import type { PlannerRoom, Wall } from './planner-room-schema.js';
import { plannerPlacementWalls } from './planner-spatial.js';
import { assertPlannerWallClearance, plannerWallFootprints, plannerWallPath } from './planner-wall-graph.js';
import type { PlannerWallGraph, PlannerWallSpan } from './planner-wall-graph.js';
import { sceneBounds } from './scene-edits.js';
import type { Frame, Scene, ScenePanel, Solid, Vec2, Vec3 } from './spec.js';

export { plannerRoomSchema };
export type { PlannerRoom, PlannerSnapshot } from './planner-room-schema.js';
export type { PlannerBlockInstance } from './planner-layout-types.js';
export type { PlannerWallGraph, PlannerWallVertex, PlannerWallEdge } from './planner-wall-graph.js';
export const roomContextId = 'room-context';

const wallNames: Record<Wall, string> = {
  back: 'Задняя стена', left: 'Левая стена', right: 'Правая стена', front: 'Передняя стена',
};
const wallMaterial = roomContextId + '/wall';
const floorMaterial = roomContextId + '/floor';
const floorThickness = 10;
const epsilon = 1e-6;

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

function alongWall(point: Vec2, span: PlannerWallSpan) {
  return (point[0] - span.start.xMm) * span.tangent[0] + (point[1] - span.start.zMm) * span.tangent[1];
}

function clipWall(polygon: Vec2[], span: PlannerWallSpan, boundary: number, sign: 1 | -1) {
  const clipped: Vec2[] = [];
  for (const [index, a] of polygon.entries()) {
    const b = polygon[(index + 1) % polygon.length];
    const from = sign * (alongWall(a, span) - boundary), to = sign * (alongWall(b, span) - boundary);
    if (from >= 0) clipped.push(a);
    if ((from >= 0) !== (to >= 0)) {
      const ratio = from / (from - to);
      clipped.push([a[0] + (b[0] - a[0]) * ratio, a[1] + (b[1] - a[1]) * ratio]);
    }
  }
  return clipped;
}

function roomPrism(polygon: Vec2[], bottom: number, top: number,
  part: Pick<Solid, 'id' | 'name' | 'role' | 'materialId' | 'groupId'>): Solid | undefined {
  const near = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= epsilon;
  const outline: Vec2[] = [];
  for (const point of polygon) {
    if (!outline.length || !near(outline[outline.length - 1], point)) outline.push(point);
  }
  if (outline.length > 1 && near(outline[0], outline[outline.length - 1])) outline.pop();
  if (outline.length < 3 || top <= bottom) return;
  const [x0, z0] = outline[0];
  // В локальной XY профиля ось V направлена к −Z, ось выдавливания — вверх.
  const local = outline.map(([x, z]): Vec2 => [x - x0, z0 - z]);
  const area = local.reduce((total, point, index) => {
    const next = local[(index + 1) % local.length];
    return total + point[0] * next[1] - point[1] * next[0];
  }, 0);
  if (Math.abs(area) <= epsilon) return;
  const frame: Frame = { origin: [x0, bottom, z0], rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] };
  const geometry: Solid['geometry'] = {
    kind: 'extrusion', height: top - bottom,
    contours: [local.map((point, index) => line(point, local[(index + 1) % local.length]))],
  };
  return { ...part, moduleId: roomContextId, frame, geometry, ...geometryBounds(geometry, frame) };
}

function graphWallPieces(room: PlannerRoom, span: PlannerWallSpan, polygon: Vec2[],
  groupId: string, label: string, footprintIndex: number) {
  const openings = room.openings.filter(opening => opening.wall === span.id).map(opening => ({
    start: opening.offsetMm, end: sum(opening.offsetMm, opening.widthMm),
    bottom: opening.bottomMm, top: sum(opening.bottomMm, opening.heightMm),
  })).sort((a, b) => a.start - b.start);
  const elevations = [...new Set([0, room.heightMm, ...openings.flatMap(opening => [opening.bottom, opening.top])])]
    .sort((a, b) => a - b);
  const coordinates = polygon.map(point => alongWall(point, span));
  const first = Math.min(...coordinates), last = Math.max(...coordinates);
  const solids: Solid[] = [];

  for (let band = 1; band < elevations.length; band++) {
    const bottom = elevations[band - 1], top = elevations[band];
    let start = first;
    function add(from: number, to: number) {
      if (to - from <= epsilon) return;
      const section = from === first && to === last ? polygon : clipWall(clipWall(polygon, span, from, 1), span, to, -1);
      const piece = roomPrism(section, bottom, top, {
        id: `${groupId}/strip-${footprintIndex + 1}-${solids.length + 1}`,
        name: label, groupId, role: 'room-wall', materialId: wallMaterial,
      });
      if (piece) solids.push(piece);
    }
    for (const opening of openings) {
      if (opening.bottom >= top || opening.top <= bottom) continue;
      add(start, Math.min(last, opening.start));
      start = Math.max(start, opening.end);
    }
    add(start, last);
  }
  return solids;
}

function buildGraphRoomScene(name: string, room: PlannerRoom, graph: PlannerWallGraph): Scene {
  const base: Pick<Scene, 'name' | 'units' | 'referenceView'> = {
    name, units: 'mm', referenceView: { direction: [1.05, 2.2, -1.4], flipDepth: false },
  };
  if (!graph.walls.length) return {
    ...base, modules: [], materials: [], panels: [],
    bounds: { min: [0, 0, 0], max: [room.widthMm, 0, room.depthMm] },
  };
  const groups = graph.walls.map(({ id }, index) => ({
    id: roomContextId + '/' + id, moduleId: roomContextId,
    name: Object.hasOwn(wallNames, id) ? wallNames[id as Wall] : `Стена ${index + 1}`,
  }));
  const byWall = new Map(graph.walls.map(({ id }, index) => [id, groups[index]]));
  const spans = new Map(plannerPlacementWalls(room).map(span => [span.id, span]));
  const path = plannerWallPath(graph);
  const footprints = plannerWallFootprints(graph, room.wallThicknessMm);
  assertPlannerWallClearance(path, footprints);
  const indices = new Map<string, number>();
  const solids = footprints.flatMap(({ wallId, polygon }) => {
    const group = byWall.get(wallId)!;
    const index = indices.get(wallId) ?? 0;
    indices.set(wallId, index + 1);
    return graphWallPieces(room, spans.get(wallId)!, polygon, group.id, group.name, index);
  });
  if (path.closed) {
    const floor = roomPrism(path.vertices.map(vertex => [vertex.xMm, vertex.zMm]), -floorThickness, 0, {
      id: roomContextId + '/floor-panel', name: 'Пол', role: 'room-floor', materialId: floorMaterial,
    });
    if (floor) solids.unshift(floor);
  }
  return {
    ...base, modules: [{ id: roomContextId, name: 'Помещение' }], groups,
    materials: [
      { id: wallMaterial, name: 'Стены помещения', kind: 'component', color: '#efede6', thickness: room.wallThicknessMm, unit: 'шт' },
      ...(path.closed ? [{ id: floorMaterial, name: 'Пол помещения', kind: 'component' as const, color: '#d9d4c8',
        thickness: floorThickness, unit: 'шт' as const }] : []),
    ],
    panels: [], solids, bounds: sceneBounds(solids),
  };
}

function buildRectangleRoomScene(name: string, room: PlannerRoom): Scene {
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

export function buildRoomScene(name: string, input: PlannerRoom): Scene {
  const room = plannerRoomSchema.parse(input);
  const context = room.wallGraph ? buildGraphRoomScene(name, room, room.wallGraph) : buildRectangleRoomScene(name, room);
  if (!room.openings.length) return context;
  const fixtures = plannerOpeningFixtures(room, plannerPlacementWalls(room), roomContextId);
  const solids = [...(context.solids ?? []), ...fixtures.solids];
  return { ...context, groups: [...(context.groups ?? []), ...fixtures.groups],
    materials: [...context.materials, ...fixtures.materials], solids,
    bounds: sceneBounds([...context.panels, ...solids]) };
}
