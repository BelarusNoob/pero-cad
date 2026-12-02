import { describe, expect, it } from 'vitest';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';
import { framePoint } from '../src/frames.js';
import { makeGlb } from '../src/glb.js';
import { buildPlannerScene } from '../src/planner-layout.js';
import type { PlannerBlockInstance } from '../src/planner-layout-types.js';
import { plannerFurnitureScene } from '../src/planner-export.js';
import { plannerRoomSchema, type PlannerRoom } from '../src/planner-room-schema.js';
import { plannerBlockFootprint, plannerBlockSpatialError, plannerPlacementWalls } from '../src/planner-spatial.js';
import type { Vec2 } from '../src/spec.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';

const dimensions = { widthMm: 600, heightMm: 900, depthMm: 620 };

function room(points: Vec2[], ids: string[]): PlannerRoom {
  const vertices = points.map(([xMm, zMm], index) => ({ id: `v${index}`, xMm, zMm }));
  return {
    widthMm: 4000, depthMm: 3000, heightMm: 2800, wallThicknessMm: 100, openings: [],
    wallGraph: { vertices, walls: ids.map((id, index) => ({
      id, startVertexId: vertices[index].id, endVertexId: vertices[(index + 1) % vertices.length].id,
    })) },
  };
}

const oblique = () => room([[0, 0], [3200, 2400], [5000, 0], [1800, -2400]], ['back', 'right', 'front', 'left']);
const block = (id: string, offsetMm: number, extra: Partial<PlannerBlockInstance> = {}): PlannerBlockInstance => ({
  id, templateId: 'base-door', templateVersion: 1, dimensions, wall: 'back', offsetMm, elevationMm: 0, ...extra,
});

function scene(room: PlannerRoom, blocks: PlannerBlockInstance[]) {
  return buildPlannerScene('Кухня на косой стене', { schemaVersion: 1, room, blocks });
}

describe('Мебель на произвольных стенах', () => {
  it('поворачивает панели и ход ящика без зеркального отражения при развороте записи стены', () => {
    const graphRoom = oblique();
    const drawer = block('drawer', 100, { templateId: 'base-drawers' });
    const first = scene(graphRoom, [drawer]);
    const edge = graphRoom.wallGraph!.walls[0];
    [edge.startVertexId, edge.endVertexId] = [edge.endVertexId, edge.startVertexId];
    const second = scene(graphRoom, [drawer]);
    const side = first.panels.find(part => part.id === 'drawer/side-l')!;
    expect(side.plane).toBe('xy');
    expect(side.frame?.thickness).toBe(16);
    expect(side).toEqual(second.panels.find(part => part.id === side.id));
    const movement = first.motions?.find(motion => motion.id === 'drawer/drawer-0');
    const track = movement?.tracks[0];
    if (track?.type !== 'slide') throw Error('Нет выдвижного ящика.');
    const length = Math.hypot(...track.offset);
    expect(track.offset[0] / length).toBeCloseTo(.6, 8);
    expect(track.offset[2] / length).toBeCloseTo(-.8, 8);
    expect(first.motions).toEqual(second.motions);
    verifyGlbParts(makeGlb(first), first);
  });

  it('объединяет смежные столешницы при перекрытии только мировых габаритов', () => {
    const graphRoom = oblique();
    const first = block('left-block', 100);
    const second = block('right-block', 700);
    const model = scene(graphRoom, [first, second]);
    const tops = model.panels.filter(part => part.role === 'countertop');
    expect(tops).toHaveLength(1);
    expect(tops[0].frame).toMatchObject({ width: 1200, height: 620, thickness: 20 });
    expect(() => scene(graphRoom, [first, { ...second, offsetMm: 699 }])).toThrow(/пересекаются/iu);
    expect(() => scene(graphRoom, [first, { ...first, id: 'raised', elevationMm: 900 }])).not.toThrow();
    verifyGlbParts(makeGlb(model), model);
  });

  it('отклоняет мебель, пересекающую выемку контура между четырьмя допустимыми углами', () => {
    const notched = room([[0, 0], [1600, 0], [1600, 2100], [2000, 2100], [2000, 0],
      [4000, 0], [4000, 2600], [0, 2600]], ['a', 'b', 'c', 'd', 'e', 'f', 'back', 'g']);
    const crossing = block('crossing', 1400, { dimensions: { ...dimensions, widthMm: 800 } });
    expect(() => scene(notched, [crossing])).toThrow(/внутренние границы/iu);
  });

  it('проверяет проём по его отрезку и высоте и допускает касание по кромке', () => {
    const graphRoom = oblique();
    graphRoom.openings = [{ id: 'door', wall: 'back', kind: 'door', offsetMm: 700, widthMm: 900, bottomMm: 0, heightMm: 2000 }];
    expect(() => scene(graphRoom, [block('touch', 100)])).not.toThrow();
    expect(() => scene(graphRoom, [block('hits', 101)])).toThrow(/проём/iu);
    expect(() => scene(graphRoom, [block('above', 710, {
      templateId: 'wall-door', elevationMm: 2000, dimensions: { widthMm: 600, heightMm: 720, depthMm: 340 },
    })])).not.toThrow();
  });

  it('допускает открытую сторону и проверяет другую фактическую стену цепочки', () => {
    const open = room([[0, 0], [3200, 2400], [3800, 600]], ['back', 'right']);
    expect(() => scene(open, [block('fit', 100)])).not.toThrow();
    expect(() => scene(open, [block('at-end', 3400)])).toThrow(/границ|пересекает стену/iu);
  });

  it('использует один идентификатор косой стены для проёма, предпросмотра и сохранения', () => {
    const graphRoom = oblique(), wallId = 'wall:angled.1';
    graphRoom.wallGraph!.walls[0].id = wallId;
    graphRoom.openings = [{ id: 'window', wall: wallId, kind: 'window', offsetMm: 700, widthMm: 900, bottomMm: 1000, heightMm: 900 }];
    expect(plannerRoomSchema.safeParse(graphRoom).success).toBe(true);
    expect(plannerRoomSchema.safeParse({ ...graphRoom, wallGraph: undefined }).success).toBe(false);
    const wall = plannerPlacementWalls(graphRoom).find(span => span.id === wallId)!;
    expect(wall.tangent).toEqual([.8, .6]);
    const candidate = block('cabinet', 100, { wall: wallId });
    const footprint = plannerBlockFootprint(graphRoom, candidate)!;
    expect(footprint.corners).toEqual([[452, -436], [932, -76], [560, 420], [80, 60]]);
    expect(plannerBlockSpatialError(graphRoom, candidate, [block('neighbor', 700, { wall: wallId })])).toBeUndefined();
    expect(plannerBlockSpatialError(graphRoom, candidate, [block('neighbor', 699, { wall: wallId })])).toMatch(/пересекаются/iu);
    expect(plannerBlockSpatialError(graphRoom, { ...candidate, wall: 'back' })).toMatch(/существующую стену/iu);
    expect(() => scene(graphRoom, [candidate])).not.toThrow();
  });

  it('оставляет монтажные размеры локальными при размещении далеко от начала координат', () => {
    const graphRoom = oblique();
    for (const vertex of graphRoom.wallGraph!.vertices) { vertex.xMm += 50_000; vertex.zMm += 50_000; }
    graphRoom.heightMm = 50_000;
    const cabinet = block('cabinet', 100, { elevationMm: 40_000 });
    const saved = scene(graphRoom, [cabinet]);
    const panel = saved.panels.find(part => part.id === 'cabinet/side-l')!;
    expect(panel.frame?.thickness).toBe(16);
    expect(panel.min[0]).toBeGreaterThan(50_000);
    expect(panel.min[1]).toBeCloseTo(40_100, 8);
    verifyGlbParts(makeGlb(saved), saved);
  });

  it('проверяет отметку 120 м на наклонной стене длиной 140 м', () => {
    const graphRoom = room([[-56_000, -42_000], [56_000, 42_000]], ['inclined']);
    graphRoom.openings = [{ id: 'window', wall: 'inclined', kind: 'window', offsetMm: 120_000,
      widthMm: 900, bottomMm: 1400, heightMm: 900 }];
    const cabinet = block('cabinet', 120_000, { wall: 'inclined' });
    expect(plannerRoomSchema.safeParse(graphRoom).success).toBe(true);
    expect(plannerRoomSchema.safeParse({ ...graphRoom, widthMm: 100_001 }).success).toBe(false);
    expect(plannerRoomSchema.safeParse({ ...graphRoom, openings: [{ ...graphRoom.openings[0], offsetMm: 140_000 }] }).success).toBe(false);
    const saved = scene(graphRoom, [cabinet]);
    expect(saved.panels.find(part => part.id === 'cabinet/side-l')?.frame?.thickness).toBe(16);
    expect(plannerBlockFootprint(graphRoom, cabinet)?.origin).toEqual([40_372, 0, 29_504]);
    expect(() => scene(graphRoom, [{ ...cabinet, offsetMm: 140_000 }])).toThrow(/внутренние границы/iu);
    verifyGlbParts(makeGlb(saved), saved);
    if (hasB3dExporter) {
      const furniture = plannerFurnitureScene(saved);
      verifyB3dParts(exportB3dBytesForTest(furniture), furniture);
    }
  });

  it.skipIf(!hasB3dExporter)('сохраняет редактируемые панели и толщину из косой сцены в нативном B3D', () => {
    const sink = block('sink', 700, { templateId: 'sink-base', dimensions: { ...dimensions, widthMm: 800 } });
    const furniture = plannerFurnitureScene(scene(oblique(), [block('cabinet', 100), sink]));
    const panel = furniture.panels.find(part => part.id === 'cabinet/side-l')!;
    expect(panel.frame?.thickness).toBe(16);
    expect(framePoint(panel.frame!, [0, 0, 16])).not.toEqual(panel.frame!.origin);
    expect(furniture.panels.find(part => part.role === 'countertop')?.contours).toHaveLength(2);
    verifyGlbParts(makeGlb(furniture), furniture);
    verifyB3dParts(exportB3dBytesForTest(furniture), furniture);
  });
});
