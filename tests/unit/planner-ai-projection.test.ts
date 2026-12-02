import { describe, expect, it } from 'vitest';
import { projectPlannerScene } from '../../apps/api/src/web/cad-planner-projection.js';
import { defaultDecorCatalog } from '../../packages/web-model/src/decor-catalog.js';
import type { PlannerSnapshot } from '../../packages/web-model/src/planner-room-schema.js';
import { plannerWallGraphFromRectangle } from '../../packages/web-model/src/planner-wall-graph.js';

describe('3D-предпросмотр команды ИИ', () => {
  it('сохраняет штатный дуб и новый декор при создании мебели из пустой сцены', async () => {
    const empty: PlannerSnapshot = { schemaVersion: 1, room: { widthMm: 3900, depthMm: 2800, heightMm: 2600,
      wallThicknessMm: 100, openings: [], wallGraph: { vertices: [], walls: [] } } };
    const archived = await projectPlannerScene('Новый проект', empty);
    const room = { ...empty.room, wallGraph: plannerWallGraphFromRectangle(empty.room) };
    const filled: PlannerSnapshot = { schemaVersion: 1, room, blocks: [{
      id: 'cabinet', templateId: 'base-door', templateVersion: 1, wall: 'back', offsetMm: 700, elevationMm: 0,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 },
    }] };
    const decor = defaultDecorCatalog().entries()[0];
    expect(decor).toBeDefined();
    const choice = { partId: 'cabinet/side-l', decorId: decor.id };
    const projected = await projectPlannerScene('Новый проект', filled, archived, undefined, [choice]);
    expect(projected.snapshot.appearance).toEqual([choice]);
    expect(projected.glb.includes(Buffer.from('oak-veneer'))).toBe(true);
    expect(projected.glb.includes(Buffer.from(decor.id))).toBe(true);
  });
});
