import { describe, expect, it } from 'vitest';
import { line, rectangle } from '../src/contours.js';
import { createCuttingSource } from '../src/cutting-source.js';
import type { Scene, ScenePanel, Vec2 } from '../src/spec.js';

function panel(id: string, options: Partial<ScenePanel> = {}): ScenePanel {
  return { id, name: id, moduleId: 'm', materialId: 'oak', role: 'loose', plane: 'xy',
    min: [0, 0, 0], max: [400, 600, 18], holes: [], edges: [], ...options };
}
const scene = (panels: ScenePanel[]): Scene => ({
  name: 'Пробный набор', units: 'mm', modules: [{ id: 'm', name: 'Изделие' }], panels,
  materials: [
    { id: 'oak', name: 'Плита', kind: 'board', thickness: 18, color: '#b2a292', unit: 'м²' },
    { id: 'stick', name: 'Профиль', kind: 'board', thickness: 18, color: '#b2a292', unit: 'м', stockForm: 'linear-profile' },
  ], bounds: { min: [0, 0, 0], max: [1000, 1000, 600] },
});

describe('источник раскроя редакции', () => {
  it('берёт локальные размеры и номер с реальной повёрнутой рамки панели', () => {
    const model = scene([panel('rotated', { sourcePartNumber: '0007',
      frame: { origin: [400, 0, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], width: 600, height: 400, thickness: 18 },
      contours: [rectangle(600, 400)],
    })]);
    expect(createCuttingSource(model).parts).toEqual([{
      partId: 'rotated', name: 'rotated', number: '0007', materialId: 'oak', materialName: 'Плита',
      widthMm: 600, heightMm: 400, thicknessMm: 18, blankOnly: false,
    }]);
  });

  it('различает фигурную заготовку, гнутую деталь, неподтверждённый контур и погонаж', () => {
    const points: Vec2[] = [[0, 0], [300, 0], [300, 100], [140, 100], [140, 200], [0, 200]];
    const contour = points.map((point, index) => line(point, points[(index + 1) % points.length]));
    const model = scene([
      panel('figured', { max: [300, 200, 18], contours: [contour] }),
      panel('bent', { max: [200, 140, 200], bend: { center: [0, 0], outerRadius: 200,
        thickness: 8, startDegrees: 0, arcDegrees: 90 } }),
      panel('bad-contour', { contours: [] }),
      panel('linear', { materialId: 'stick' }),
      panel('wall', { moduleId: 'room-context', role: 'room-wall' }),
    ]);
    model.importWarnings = [{ partId: 'figured', code: 'UNSUPPORTED_B3D_MACHINING', count: 2 }];
    model.unresolvedB3dFasteners = 3;
    const result = createCuttingSource(model);
    expect(result.parts).toMatchObject([{ partId: 'figured', widthMm: 300, heightMm: 200, blankOnly: true }]);
    expect(result.excluded.map(({ partId, reason }) => [partId, reason])).toEqual([
      ['bent', 'bent-panel'], ['bad-contour', 'unconfirmed-board'], ['linear', 'unconfirmed-board'],
    ]);
    expect(result.notes.join(' ')).toMatch(/B3D/iu);
  });

  it('не строит заготовки из габаритов деталей просмотра SketchUp', () => {
    const model: Scene = { ...scene([]), previewParts: [{ ...panel('preview'), role: 'component', appearanceEditable: false }] };
    const result = createCuttingSource(model);
    expect(result).toMatchObject({ parts: [], excluded: [], previewOnly: true });
    expect(createCuttingSource(scene([])).previewOnly).toBe(false);
  });
});
