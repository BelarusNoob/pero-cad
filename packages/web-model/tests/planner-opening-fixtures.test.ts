import { describe, expect, it } from 'vitest';
import { framePoint } from '../src/frames.js';
import { makeGlb } from '../src/glb.js';
import { glbParts, readGlbArtifact } from '../src/glb-artifact.js';
import { buildPlannerScene } from '../src/planner-layout.js';
import { plannerFurnitureScene } from '../src/planner-export.js';
import { buildRoomScene, roomContextId } from '../src/planner-room.js';
import type { PlannerRoom } from '../src/planner-room.js';
import { plannerWallGraphFromRectangle } from '../src/planner-wall-graph.js';
import { verifyGlbParts } from '../src/verify-glb.js';

const rectangle: PlannerRoom = {
  widthMm: 4000, depthMm: 2400, heightMm: 2700, wallThicknessMm: 120,
  openings: [
    { id: 'window', wall: 'right', kind: 'window', offsetMm: 600, bottomMm: 900, widthMm: 1100, heightMm: 1200 },
    { id: 'door', wall: 'front', kind: 'door', offsetMm: 300, bottomMm: 0, widthMm: 900, heightMm: 2100 },
  ],
};

describe('Окна и двери в 3D-помещении', () => {
  it('показывает рамы, две застеклённые створки, деревянное полотно и ручку отдельными деталями', () => {
    const graph = plannerWallGraphFromRectangle(rectangle);
    graph.vertices.find(vertex => vertex.id === 'front-right')!.xMm = 2200;
    const scene = buildRoomScene('Косая стена', { ...rectangle, wallGraph: graph });
    const window = scene.groups?.find(group => group.properties?.openingId === 'window');
    const door = scene.groups?.find(group => group.properties?.openingId === 'door');
    expect(window?.name).toBe('Окно');
    expect(door?.name).toBe('Дверь');
    const windowParts = scene.solids!.filter(part => part.groupId === window!.id);
    const doorParts = scene.solids!.filter(part => part.groupId === door!.id);
    expect(windowParts.filter(part => part.role === 'room-window-frame')).toHaveLength(4);
    expect(windowParts.filter(part => part.role === 'room-window-glass')).toHaveLength(2);
    expect(windowParts.filter(part => part.role === 'room-window-sash')).toHaveLength(8);
    expect(doorParts.filter(part => part.role === 'room-door-frame')).toHaveLength(3);
    expect(doorParts.filter(part => part.role === 'room-door-handle')).toHaveLength(6);
    const leaf = doorParts.find(part => part.role === 'room-door-leaf');
    expect(scene.materials.find(material => material.id === leaf?.materialId)?.texture?.image).toBe('pale-oak-grain');
    const frame = windowParts[0].frame;
    const [x, , z] = framePoint(frame, [300, 0, 0]);
    expect(x - frame.origin[0]).toBeCloseTo(-180);
    expect(z - frame.origin[2]).toBeCloseTo(-240);
    const glb = makeGlb(scene);
    verifyGlbParts(glb, scene);
    const artifact = readGlbArtifact(glb);
    const glbIds = new Set([...glbParts(artifact)].map(part => part.id));
    expect([...windowParts, ...doorParts].every(part => glbIds.has(part.id))).toBe(true);
    expect(glb.includes(Buffer.from('"alphaMode":"BLEND"'))).toBe(true);
    expect(glb.includes(Buffer.from('pale-oak-grain'))).toBe(true);
  });

  it('не включает контекстные проёмы и отделку помещения в мебельный B3D', () => {
    const scene = buildPlannerScene('Контрольный шкаф', { schemaVersion: 1, room: rectangle, blocks: [{
      id: 'cabinet', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'back', offsetMm: 700, elevationMm: 0,
    }] });
    expect(scene.solids?.some(part => part.role === 'room-door-leaf')).toBe(true);
    const furniture = plannerFurnitureScene(scene);
    expect([...furniture.panels, ...(furniture.solids ?? [])].every(part => part.moduleId !== roomContextId)).toBe(true);
    expect(furniture.materials.every(material => !material.id.startsWith(roomContextId + '/'))).toBe(true);
    expect(furniture.panels.every(part => part.moduleId === 'cabinet')).toBe(true);
    expect(furniture.motions?.map(motion => motion.id)).toEqual(['cabinet/door-0']);
  });
});
