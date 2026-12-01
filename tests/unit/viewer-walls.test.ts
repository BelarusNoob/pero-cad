import { describe, expect, it } from 'vitest';
import { displayRoomWalls } from '../../apps/web/src/geometry.js';
import { buildPlannerScene } from '../../packages/web-model/src/planner-layout.js';
import type { PlannerBlockInstance } from '../../packages/web-model/src/planner-layout-types.js';
import { buildRoomScene } from '../../packages/web-model/src/planner-room.js';
import type { PlannerRoom } from '../../packages/web-model/src/planner-room-schema.js';

const room: PlannerRoom = {
  widthMm: 4000, depthMm: 3000, heightMm: 2800, wallThicknessMm: 100,
  openings: [{ id: 'window', kind: 'window', wall: 'left', offsetMm: 1000, widthMm: 900, bottomMm: 1200, heightMm: 1000 }],
};
const blocks: PlannerBlockInstance[] = [
  { id: 'back', templateId: 'base-door', templateVersion: 1, dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 },
    wall: 'back', offsetMm: 3400, elevationMm: 0 },
  { id: 'right', templateId: 'base-drawers', templateVersion: 1, dimensions: { widthMm: 700, heightMm: 900, depthMm: 620 },
    wall: 'right', offsetMm: 620, elevationMm: 0 },
];

describe('Отображение стен помещения в 3D', () => {
  it('показывает стены и пол в комнате без мебели', () => {
    const scene = buildRoomScene('Помещение', room);
    const walls = scene.panels.filter(part => part.role === 'room-wall');
    expect(walls.length).toBeGreaterThan(4);
    const hidden = new Set<string>();
    expect(displayRoomWalls(scene.panels, hidden)).toEqual({
      wallIds: new Set(walls.map(part => part.id)), wallsVisible: true, displayHidden: hidden,
    });
  });

  it('скрывает только стены Г-образной кухни и обратимо сочетает переключатель со скрытием отдельных деталей', () => {
    const scene = buildPlannerScene('Кухня', { schemaVersion: 1, room, blocks });
    const parts = [...scene.panels, ...(scene.solids ?? [])];
    const walls = new Set(scene.panels.filter(part => part.role === 'room-wall').map(part => part.id));
    const hidden = new Set(['back/side-l']);
    const initial = displayRoomWalls(parts, hidden);
    expect(initial.wallsVisible).toBe(false);
    expect(initial.displayHidden).toEqual(new Set([...hidden, ...walls]));
    expect(initial.displayHidden.has('room-context/floor-panel')).toBe(false);
    expect(initial.displayHidden.has('right/side-l')).toBe(false);
    expect(displayRoomWalls(parts, hidden, true)).toEqual({ wallIds: walls, wallsVisible: true, displayHidden: hidden });
    expect(displayRoomWalls(parts, hidden, false)).toEqual(initial);
    expect(hidden).toEqual(new Set(['back/side-l']));
  });

  it('не применяет переключатель к импортированным деталям с похожим именем или ролью', () => {
    const parts = [{ id: 'native-wall', moduleId: 'native', role: 'room-wall' },
      { id: 'native-other', moduleId: 'native', role: 'component' }];
    const hidden = new Set(['native-other']);
    expect(displayRoomWalls(parts, hidden)).toEqual({ wallIds: new Set(), wallsVisible: true, displayHidden: hidden });
  });
});
