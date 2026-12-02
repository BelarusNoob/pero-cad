import { Ray, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { makeGlb } from '../src/glb.js';
import { readGlbTriangles } from '../src/glb-artifact.js';
import { buildRoomScene, plannerRoomSchema, roomContextId } from '../src/planner-room.js';
import type { PlannerRoom } from '../src/planner-room.js';
import {
  plannerWallFootprints, plannerWallGraphFromRectangle, plannerWallGraphMatchesRectangle, plannerWallGraphSchema,
  plannerWallPath, plannerWallSpans,
} from '../src/planner-wall-graph.js';
import type { PlannerWallGraph } from '../src/planner-wall-graph.js';
import type { Scene, Vec2, Vec3 } from '../src/spec.js';
import { verifyGlbParts } from '../src/verify-glb.js';

const room: PlannerRoom = { widthMm: 4000, depthMm: 2400, heightMm: 2800, wallThicknessMm: 100, openings: [] };
function graphOf(points: Vec2[], closed = false): PlannerWallGraph {
  const vertices = points.map(([xMm, zMm], index) => ({ id: 'v' + index, xMm, zMm }));
  const count = closed ? vertices.length : vertices.length - 1;
  const walls = Array.from({ length: count }, (_, index) => ({
    id: 'w' + index, startVertexId: vertices[index].id, endVertexId: vertices[(index + 1) % vertices.length].id,
  }));
  return { vertices, walls };
}
function raysThrough(scene: Scene) {
  const bytes = makeGlb(scene);
  verifyGlbParts(bytes, scene);
  const triangles = [...readGlbTriangles(bytes)].map(({ triangle }) => triangle.map(point => new Vector3(...point)));
  return (origin: Vec3, direction: Vec3) => {
    const ray = new Ray(new Vector3(...origin), new Vector3(...direction));
    return triangles.some(([a, b, c]) => ray.intersectTriangle(a, b, c, false, new Vector3()));
  };
}

describe('Цепочка произвольных стен', () => {
  it('отклоняет почти обратное продолжение, при котором исчезает полоса стены', () => {
    const reverse = graphOf([[-50, 0], [0, 0], [-99_999, .000005]]);
    expect(plannerWallGraphSchema.safeParse(reverse).success).toBe(false);
    const forward = graphOf([[-50, 0], [0, 0], [99_999, .000005]]);
    expect(plannerWallGraphSchema.safeParse(forward).success).toBe(true);
    expect(plannerWallFootprints(forward, 100)).toHaveLength(2);
  });

  it('проверяет толщину стен в узкой вогнутой нише по всему контуру', () => {
    const wallGraph = graphOf([[0, 0], [1000, 0], [1000, 1000], [530, 1000], [530, 200],
      [470, 200], [470, 1000], [0, 1000]], true);
    expect(plannerWallGraphSchema.safeParse(wallGraph).success).toBe(true);
    expect(() => buildRoomScene('Узкая ниша', { ...room, wallGraph })).toThrow(/толщин/iu);
    const thin = buildRoomScene('Тонкие стены ниши', { ...room, wallGraph, wallThicknessMm: 20 });
    expect(raysThrough(thin)([550, 1700, 900], [0, -1, 0])).toBe(true);
  });

  it('сохраняет точные старые линии и направления при переводе прямоугольника', () => {
    const wallGraph = plannerWallGraphFromRectangle(room);
    const spans = plannerWallSpans(wallGraph);
    expect(spans.map(({ id, start, end, lengthMm }) => [id, start.xMm, start.zMm, end.xMm, end.zMm, lengthMm])).toEqual([
      ['back', 0, 2400, 4000, 2400, 4000], ['right', 4000, 2400, 4000, 0, 2400],
      ['front', 4000, 0, 0, 0, 4000], ['left', 0, 0, 0, 2400, 2400],
    ]);
    expect(spans[0].outward.map(value => value + 0)).toEqual([0, 1]);
    expect(plannerWallGraphMatchesRectangle(room)).toBe(true);
    expect(plannerWallGraphMatchesRectangle({ ...room, wallGraph })).toBe(true);
    const renamed = {
      vertices: wallGraph.vertices.map(vertex => ({ ...vertex, id: 'renamed-' + vertex.id })).reverse(),
      walls: wallGraph.walls.map(wall => ({
        ...wall, startVertexId: 'renamed-' + wall.startVertexId, endVertexId: 'renamed-' + wall.endVertexId,
      })).reverse(),
    };
    expect(plannerWallGraphMatchesRectangle({ ...room, wallGraph: renamed })).toBe(true);
    renamed.vertices[0].xMm += 1;
    expect(plannerWallGraphMatchesRectangle({ ...room, wallGraph: renamed })).toBe(false);
    expect(plannerWallGraphMatchesRectangle({ ...room, wallGraph: { vertices: [], walls: [] } })).toBe(false);
    const scene = buildRoomScene('Перевод старого плана', { ...room, wallGraph });
    expect(scene.bounds.min.map(value => Math.round(value))).toEqual([-100, -10, -100]);
    expect(scene.bounds.max.map(value => Math.round(value))).toEqual([4100, 2800, 2500]);
    raysThrough(scene);
  });

  it('строит открытую угловую цепочку без пола и держит общий стык', () => {
    const wallGraph = graphOf([[0, 0], [3000, 0], [4800, 2400]]);
    expect(plannerWallPath(wallGraph).closed).toBe(false);
    expect(plannerWallSpans(wallGraph).map(span => span.lengthMm)).toEqual([3000, 3000]);
    const [first, second] = plannerWallFootprints(wallGraph, room.wallThicknessMm);
    expect(first.polygon[1]).toEqual(second.polygon[0]);
    expect(first.polygon[2]).toEqual(second.polygon[3]);
    const edited = buildRoomScene('Незамкнутая цепочка', { ...room, wallGraph });
    expect(edited.solids?.map(part => part.role)).toEqual(['room-wall', 'room-wall']);
    expect(edited.solids?.every(part => part.moduleId === roomContextId)).toBe(true);
    expect(raysThrough(edited)([1500, 1000, 300], [0, -1, 0])).toBe(false);
  });

  it('отклоняет наложение соседних полос, сохраняя стыки с общей гранью', () => {
    const wallGraph = graphOf([[0, 0], [1000, 0], [300, 20]]);
    expect(plannerWallGraphSchema.safeParse(wallGraph).success).toBe(true);
    expect(() => buildRoomScene('Наложение соседних стен', { ...room, wallGraph })).toThrow(/толщин/iu);
  });

  it('вырезает окно на наклонной старой стене и строит пол по замкнутому контуру', () => {
    const wallGraph = plannerWallGraphFromRectangle(room);
    wallGraph.vertices.find(vertex => vertex.id === 'front-right')!.xMm = 2200;
    const wall = plannerWallSpans(wallGraph).find(span => span.id === 'right')!;
    expect(wall.lengthMm).toBe(3000);
    expect(wall.tangent).toEqual([-.6, -.8]);
    expect(wall.outward).toEqual([.8, -.6]);
    const openings: PlannerRoom['openings'] = [
      { id: 'window', wall: 'right', kind: 'window', offsetMm: 600, widthMm: 900, bottomMm: 750, heightMm: 900 },
    ];
    const input = { ...room, wallGraph, openings };
    expect(plannerRoomSchema.safeParse(input).success).toBe(true);
    expect(plannerRoomSchema.safeParse({ ...input, openings: [{ ...openings[0], offsetMm: 2200 }] }).success).toBe(false);
    const model = buildRoomScene('Наклонная стена и окно', input);
    const hit = raysThrough({ ...model, solids: model.solids?.filter(part =>
      part.role === 'room-wall' || part.role === 'room-floor') });
    expect(model.solids?.some(part => part.role === 'room-floor')).toBe(true);
    expect(hit([3060, 1100, 1980], [.8, 0, -.6])).toBe(false);
    expect(hit([3060, 700, 1980], [.8, 0, -.6])).toBe(true);
    expect(hit([3060, 1800, 1980], [.8, 0, -.6])).toBe(true);
    expect(hit([1400, 1000, 800], [0, -1, 0])).toBe(true);
  });

  it('проверяет полный проём по наружной грани вогнутого стыка', () => {
    const graph = graphOf([[0, 4000], [4000, 4000], [4000, 2000], [2000, 2000], [2000, 0], [0, 0]], true);
    const opening = { id: 'window', wall: 'w2', kind: 'window', offsetMm: 1200, widthMm: 800, bottomMm: 750, heightMm: 900 } as const;
    const input = { ...room, wallGraph: graph, wallThicknessMm: 120 };
    const checked = plannerRoomSchema.safeParse({ ...input, openings: [opening] });
    expect(checked.success).toBe(false);
    if (!checked.success) expect(checked.error.issues[0]?.message).toMatch(/отступ.+угла/iu);
    expect(plannerRoomSchema.safeParse({ ...input, openings: [{ ...opening, offsetMm: 1080 }] }).success).toBe(true);
    expect(plannerRoomSchema.safeParse({ ...input, openings: [{ ...opening, offsetMm: 1080.01 }] }).success).toBe(false);
    expect(plannerRoomSchema.safeParse({ ...input, openings: [{ ...opening, wall: 'w3', offsetMm: 119.99 }] }).success).toBe(false);
    expect(plannerRoomSchema.safeParse({ ...input, openings: [{ ...opening, wall: 'w3', offsetMm: 120 }] }).success).toBe(true);
    const edge = graph.walls[2];
    [edge.startVertexId, edge.endVertexId] = [edge.endVertexId, edge.startVertexId];
    expect(plannerRoomSchema.safeParse({ ...input, openings: [opening] }).success).toBe(false);
    expect(plannerRoomSchema.safeParse({ ...input, openings: [{ ...opening, offsetMm: 1080 }] }).success).toBe(true);
  });

  it('сохраняет проёмы до конца прямых стен и возвращает ошибку для разорванного графа', () => {
    const opening = { id: 'window', wall: 'front', kind: 'window', offsetMm: 3200, widthMm: 800, bottomMm: 750, heightMm: 900 } as const;
    expect(plannerRoomSchema.safeParse({ ...room, openings: [opening] }).success).toBe(true);
    expect(plannerRoomSchema.safeParse({ ...room, wallGraph: plannerWallGraphFromRectangle(room), openings: [opening] }).success).toBe(true);
    const open = graphOf([[0, 0], [2400, 1800]]);
    expect(plannerRoomSchema.safeParse({ ...room, wallGraph: open,
      openings: [{ ...opening, wall: 'w0', offsetMm: 2200 }] }).success).toBe(true);
    open.vertices.push({ id: 'isolated', xMm: 20, zMm: 30 });
    expect(plannerRoomSchema.safeParse({ ...room, wallGraph: open,
      openings: [{ ...opening, wall: 'w0', offsetMm: 2200 }] }).success).toBe(false);
  });

  it('делает ограниченный скос у острого стыка без длинного выступа', () => {
    const wallGraph = graphOf([[0, 0], [1000, 0], [10, -80]]);
    const footprints = plannerWallFootprints(wallGraph, 100);
    expect(footprints.map(item => item.polygon.length)).toEqual([4, 4, 3]);
    expect(footprints[2].polygon.every(([x, z]) => Math.hypot(x - 1000, z) <= 100.0001)).toBe(true);
    raysThrough(buildRoomScene('Острый стык', { ...room, wallGraph }));
  });

  it('держит вогнутый пол внутри контура и двусторонний ввод одного плана', () => {
    const wallGraph = graphOf([[0, 0], [0, 2000], [1000, 2000], [1000, 1000], [2000, 1000], [2000, 0]], true);
    const flipped = {
      vertices: [...wallGraph.vertices].reverse(),
      walls: wallGraph.walls.map(wall => ({ ...wall, startVertexId: wall.endVertexId, endVertexId: wall.startVertexId })),
    };
    expect(plannerWallPath(flipped).closed).toBe(true);
    expect(plannerWallSpans(flipped).map(span => span.outward))
      .toEqual(plannerWallSpans(wallGraph).map(span => span.outward));
    const model = buildRoomScene('Вогнутое помещение', { ...room, wallGraph });
    const hit = raysThrough(model);
    expect(hit([500, 300, 1500], [0, -1, 0])).toBe(true);
    expect(hit([1500, 300, 1500], [0, -1, 0])).toBe(false);
  });

  it('отклоняет самопересечение, обратную стену, одинаковые вершины, ветку и разрыв', () => {
    const branch = graphOf([[0, 0], [2000, 0], [2000, 2000]]);
    branch.vertices.push({ id: 'leaf', xMm: 2500, zMm: -200 });
    branch.walls.push({ id: 'branch', startVertexId: 'v1', endVertexId: 'leaf' });
    const disconnect = graphOf([[0, 0], [1000, 0], [2000, 0], [2000, 800]]);
    disconnect.walls.splice(1, 1);
    const candidates = [
      graphOf([[0, 0], [1800, 1200], [0, 1200], [1800, 0]], true),
      graphOf([[0, 0], [1000, 0], [900, 0]]),
      graphOf([[0, 0], [1000, 0], [1000, 0]]),
      graphOf([[0, 0]]),
      branch, disconnect,
    ];
    for (const wallGraph of candidates) {
      expect(plannerWallGraphSchema.safeParse(wallGraph).success).toBe(false);
      expect(plannerRoomSchema.safeParse({ ...room, wallGraph }).success).toBe(false);
    }
    expect(plannerWallGraphSchema.safeParse(graphOf([[0, 0], [1000, 0], [1200, 0]])).success).toBe(true);
  });
});
