import { describe, expect, it } from 'vitest';
import { nativeValue, readNativeArtifact } from '../src/native-artifact.js';
import { plannerFurnitureScene } from '../src/planner-export.js';
import { buildPlannerScene } from '../src/planner-layout.js';
import type { PlannerBlockInstance } from '../src/planner-layout-types.js';
import { roomContextId } from '../src/planner-room.js';
import type { PlannerRoom } from '../src/planner-room.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const room: PlannerRoom = { widthMm: 4000, depthMm: 3000, heightMm: 2800, wallThicknessMm: 100, openings: [] };
const size = { widthMm: 600, heightMm: 900, depthMm: 620 };

function block(id: string, wall: PlannerBlockInstance['wall'], offsetMm: number,
  changes: Partial<PlannerBlockInstance> = {}): PlannerBlockInstance {
  return { id, wall, offsetMm, templateId: 'base-door', templateVersion: 1,
    dimensions: { ...size }, elevationMm: 0, ...changes };
}

function kitchen() {
  return buildPlannerScene('Согласованная кухня', { schemaVersion: 1, room, blocks: [
    block('sink', 'back', 2600, { templateId: 'sink-base', dimensions: { ...size, widthMm: 800 } }),
    block('end', 'back', 3400),
    block('return', 'right', 620),
    block('room-context-return', 'right', 1220, { templateId: 'base-drawers' }),
  ] });
}

describe('Мебельная сцена сохранённого плана для B3D', () => {
  it('убирает геометрию помещения и пересчитывает габарит реальной мебели без перестроения', () => {
    const source = kitchen(), archived = structuredClone(source);
    const exported = plannerFurnitureScene(source);
    expect(source).toEqual(archived);
    expect(exported.panels).toEqual(source.panels.filter(item => item.moduleId !== roomContextId));
    expect(exported.solids).toEqual(source.solids?.filter(item => item.moduleId !== roomContextId));
    expect(exported.groups).toEqual(source.groups?.filter(item => item.moduleId !== roomContextId));
    expect(exported.modules).toEqual(source.modules.filter(item => item.id !== roomContextId));
    expect(exported.modules.some(item => item.id === 'room-context-return')).toBe(true);
    expect(exported.materials.map(item => item.id)).not.toContain('room-context/wall');
    expect(exported.materials.map(item => item.id)).not.toContain('room-context/floor');
    expect(exported.bounds).toEqual({ min: [2600, 0, 1180], max: [4000, 900, 3000] });
    expect(exported.panels.filter(item => item.role === 'countertop').map(item => item.contours?.length ?? 0))
      .toEqual([2, 0]);
  });

  it('сохраняет материал кромки и связанные основы отделки реально выгружаемых деталей', () => {
    const source = kitchen();
    const side = source.panels.find(part => part.id === 'sink/side-l')!;
    const board = source.materials.find(item => item.id === side.materialId)!;
    const edge = source.materials.find(item => item.id === side.edges[0].materialId)!;
    const baseId = 'room-context/retained-base';
    const edgeId = 'room-context/retained-edge';
    const coated = { ...board, id: 'cabinet-coating', baseMaterialId: baseId };
    const furnished = { ...source, materials: [...source.materials,
      { ...board, id: baseId }, coated, { ...edge, id: edgeId }],
      panels: source.panels.map(part => part.id !== side.id ? part : {
        ...part, materialId: coated.id, edges: [{ ...part.edges[0], materialId: edgeId }, ...part.edges.slice(1)],
      }),
    };
    const exported = plannerFurnitureScene(furnished);
    const ids = exported.materials.map(material => material.id);
    expect(ids).toEqual(expect.arrayContaining([baseId, edgeId, coated.id]));
    expect(ids).not.toContain('room-context/wall');
    expect(exported.panels.find(item => item.id === side.id)).toEqual(furnished.panels.find(item => item.id === side.id));
  });

  it('отклоняет выгрузку плана без мебели', () => {
    expect(() => plannerFurnitureScene(buildPlannerScene('Комната', { schemaVersion: 1, room })))
      .toThrow(expect.objectContaining({ code: 'MODEL_INVALID', message: expect.stringMatching(/нет мебели/i) }));
  });

  it.skipIf(!hasB3dExporter)('записывает нативный B3D с вырезом столешницы и боковиной 16 мм', () => {
    const exported = plannerFurnitureScene(kitchen());
    const archive = exportB3dBytesForTest(exported);
    verifyB3dParts(archive, exported);
    const parts = readNativeArtifact(archive);
    expect([...parts.keys()].sort()).toEqual([...exported.panels, ...(exported.solids ?? [])].map(part => part.id).sort());
    expect([...parts.keys()].some(id => id.startsWith(roomContextId + '/'))).toBe(false);
    const side = exported.panels.find(part => part.id === 'sink/side-l')!;
    expect(side.min[0]).toBe(2600);
    expect(side.max[0] - side.min[0]).toBe(16);
    expect(nativeValue(parts.get(side.id)?.node, 'Thick')).toBe(16);
  });
});
