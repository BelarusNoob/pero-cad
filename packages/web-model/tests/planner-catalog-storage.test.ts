import { describe, expect, it } from 'vitest';
import { readGlbTriangles } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { plannerFurnitureScene } from '../src/planner-export.js';
import { buildPlannerScene } from '../src/planner-layout.js';
import type { PlannerBlockInstance } from '../src/planner-layout-types.js';
import type { PlannerRoom } from '../src/planner-room-schema.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const room: PlannerRoom = { widthMm: 14_000, depthMm: 3000, heightMm: 2800, wallThicknessMm: 100, openings: [] };
const vertices = [[0, 0], [3200, 2400], [5000, 0], [1800, -2400]].map(([xMm, zMm], i) => ({ id: 'v' + i, xMm, zMm }));
const wallGraph = { vertices, walls: ['slant', 'right', 'front', 'left'].map((id, i) => ({
  id, startVertexId: vertices[i].id, endVertexId: vertices[(i + 1) % vertices.length].id,
})) };
const sloped = { ...room, wallGraph };
const chest = (id: string, offsetMm: number, wall = 'back'): PlannerBlockInstance => ({
  id, templateId: 'chest-double', templateVersion: 1,
  dimensions: { widthMm: 1000, heightMm: 800, depthMm: 460 }, wall, offsetMm, elevationMm: 0,
});

describe('Подробные параметрические блоки', () => {
  it('ставит комод на косую стену и оставляет ящики независимыми', () => {
    const saved = buildPlannerScene('Комод', { schemaVersion: 1, room: sloped, blocks: [chest('chest', 200, 'slant')] });
    const furniture = plannerFurnitureScene(saved);
    const drawers = furniture.motions?.filter(motion => motion.kind === 'drawer') ?? [];
    expect(drawers).toHaveLength(6);
    expect(furniture.groups?.length).toBeGreaterThan(1);
    expect(furniture.panels.find(part => part.id === 'chest/side-l')?.frame?.thickness).toBe(16);
    const active = drawers[0], peer = drawers[1];
    const glb = makeGlb(furniture);
    const bounds = (parts: string[], pose: Map<string, number>) => [...readGlbTriangles(glb, furniture, pose, new Set(parts))]
      .flatMap(item => item.triangle);
    const opening = new Map([[active.id, 1]]);
    expect(bounds(active.tracks[0].partIds, opening)).not.toEqual(bounds(active.tracks[0].partIds, new Map()));
    expect(bounds(peer.tracks[0].partIds, opening)).toEqual(bounds(peer.tracks[0].partIds, new Map()));
    verifyGlbParts(glb, furniture);
  });

  it('собирает многосекционную расстановку и одну общую столешницу старого ряда', () => {
    const dressers = Array.from({ length: 10 }, (_, index) => chest('chest-' + index, index * 1000));
    const classic = ['simple-a', 'simple-b'].map((id, index) => ({ ...chest(id, index * 600, 'front'),
      templateId: 'base-door' as const, dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 } }));
    const saved = buildPlannerScene('Большая расстановка', { schemaVersion: 1, room, blocks: [...dressers, ...classic] });
    expect(saved.panels.filter(part => part.moduleId.startsWith('chest-')).length).toBeGreaterThan(200);
    expect(saved.panels.filter(part => part.role === 'countertop').map(part => part.moduleId)).toEqual(['planner-top-front-simple-a']);
    expect(saved.motions?.filter(motion => motion.id.startsWith('chest-'))).toHaveLength(60);
  });

  it('показывает первое столкновение дверцы подробного шкафа с соседним простым блоком', () => {
    const cabinet: PlannerBlockInstance = { id: 'mirror', templateId: 'wardrobe-mirror', templateVersion: 1,
      dimensions: { widthMm: 700, heightMm: 2140, depthMm: 600 }, wall: 'back', offsetMm: 200, elevationMm: 0 };
    const counter: PlannerBlockInstance = { id: 'left-counter', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'left', offsetMm: 1700, elevationMm: 0 };
    const saved = buildPlannerScene('Дверца у соседнего шкафа', { schemaVersion: 1, room: { ...room, widthMm: 5000 },
      blocks: [cabinet, counter] });
    const motion = saved.motions?.find(item => item.id.startsWith('mirror-'));
    const warning = saved.motionWarnings?.find(item => item.motionId === motion?.id);
    expect(warning?.againstId).toBe('left-counter/side-r');
    expect(warning?.at).toBeCloseTo(.174, 3);
  });

  it.skipIf(!hasB3dExporter)('выгружает изменённый комод на косой стене с исходными идентификаторами', () => {
    const initial = chest('chest', 200, 'slant');
    const resized = { ...initial, dimensions: { ...initial.dimensions, widthMm: 1100 } };
    const before = plannerFurnitureScene(buildPlannerScene('Комод', { schemaVersion: 1, room: sloped, blocks: [initial] }));
    const after = plannerFurnitureScene(buildPlannerScene('Комод', { schemaVersion: 1, room: sloped, blocks: [resized] }));
    expect(after.panels.map(part => part.id)).toEqual(before.panels.map(part => part.id));
    expect(after.motions?.map(motion => motion.id)).toEqual(before.motions?.map(motion => motion.id));
    verifyB3dParts(exportB3dBytesForTest(after), after);
  });
});
