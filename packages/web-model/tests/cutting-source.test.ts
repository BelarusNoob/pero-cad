import { describe, expect, it } from 'vitest';
import { line, rectangle, roundedRect } from '../src/contours.js';
import { planCutting } from '../src/cutting-layout.js';
import { createCuttingSource } from '../src/cutting-source.js';
import type { Edge, Scene, ScenePanel, Segment, Vec2 } from '../src/spec.js';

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

function edge(segmentIndex: number, fields: Partial<Edge> = {}): Edge {
  return { contourIndex: 0, segmentIndex, materialId: 'oak', thickness: 1.5, width: 20, ...fields };
}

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

  it('учитывает четыре неравных припуска по локальным сторонам и отдельно добавляет ручной припуск', () => {
    const corners: Vec2[] = [[575, 440], [575, 40], [-25, 40], [-25, 440]];
    const outer = corners.map((corner, index) => line(corner, corners[(index + 1) % corners.length]));
    const native = panel('offset-rotated', {
      frame: { origin: [400, 0, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], width: 600, height: 400, thickness: 18 },
      contours: [outer],
      edges: [4.5, .25, 1.5, 2.75].map((allowanceMm, segmentIndex) =>
        edge(segmentIndex, { allowanceMm, overhangMm: 18, cutIndex: 7 })),
    });
    const source = createCuttingSource(scene([native]));
    expect(source.parts[0]).toMatchObject({ widthMm: 606, heightMm: 403, thicknessMm: 18, blankOnly: false });
    expect(source.notes.join(' ')).toMatch(/включают подтверждённые припуски БАЗИС/u);
    const layout = planCutting(source, {
      kerfMm: 3, allowanceMm: 1.75, trimMm: 0, minOffcutMm: 0, grainByPart: {},
      stock: [{ id: 'stock', label: 'Лист', kind: 'sheet', materialId: 'oak', thicknessMm: 18,
        widthMm: 609.5, heightMm: 406.5, quantity: 1, grain: 'none' }],
    });
    expect(layout.unplacedPartIds).toEqual([]);
    expect(layout.sheets[0]?.placements[0]).toMatchObject({ widthMm: 609.5, heightMm: 406.5, rotation: 0 });
    expect(createCuttingSource(scene([native])).parts[0]).toEqual(source.parts[0]);
  });

  it('берёт максимальный припуск у одной стороны, поделённой на подтверждённые участки', () => {
    const corners: Vec2[] = [[0, 0], [120, 0], [600, 0], [600, 400], [0, 400]];
    const outer = corners.map((corner, index) => line(corner, corners[(index + 1) % corners.length]));
    const native = panel('split-edge', { contours: [outer],
      edges: [edge(0, { allowanceMm: 6 }), edge(0, { allowanceMm: 6 }),
        edge(1, { allowanceMm: 2 }), edge(3, { allowanceMm: 1 })] });
    const result = createCuttingSource(scene([native]));
    expect(result.parts[0]).toMatchObject({ widthMm: 600, heightMm: 407, blankOnly: false });
  });

  it('сохраняет размеры для кривых, неверных и конфликтующих обработок с предупреждением', () => {
    const rectangleOutline = [rectangle(600, 400)];
    const source = createCuttingSource(scene([
      panel('rounded', { contours: [roundedRect(300, 200, 25)], edges: [edge(0, { allowanceMm: 4 }), edge(1, { allowanceMm: 3 })] }),
      panel('incomplete', { contours: rectangleOutline, edges: [edge(0, { allowanceMm: 5 }), edge(44, { allowanceMm: 3 })] }),
      panel('conflict', { contours: rectangleOutline, edges: [edge(0, { allowanceMm: 5 }), edge(0, { allowanceMm: 3 })] }),
      panel('invalid-value', { contours: rectangleOutline, edges: [edge(0, { allowanceMm: 5 }), edge(1, { allowanceMm: NaN })] }),
      panel('old', { contours: rectangleOutline, edges: [edge(0, { overhangMm: 25, cutIndex: 6 })] }),
    ]));
    expect(source.parts.map(({ partId, widthMm, heightMm, blankOnly }) => [partId, widthMm, heightMm, blankOnly])).toEqual([
      ['rounded', 300, 200, true],
      ['incomplete', 600, 400, false],
      ['conflict', 600, 400, false],
      ['invalid-value', 600, 400, false],
      ['old', 600, 400, false],
    ]);
    expect(source.notes.join(' ')).toMatch(/ручная сверка припусков кромок БАЗИС.*4/u);
  });

  it('учитывает прямоугольный наружный контур панели с вырезом и требует сверки внутренней кромки', () => {
    const cutout: Segment = { type: 'circle', center: [100, 100], radius: 25 };
    const contours = [rectangle(600, 400), [cutout]];
    const outer = edge(1, { allowanceMm: 3 });
    const source = createCuttingSource(scene([
      panel('outer-only', { contours, edges: [outer] }),
      panel('inner-treatment', { contours, edges: [outer, edge(0, { contourIndex: 1, allowanceMm: 7 })] }),
    ]));
    expect(source.parts).toMatchObject([
      { partId: 'outer-only', widthMm: 603, heightMm: 400, blankOnly: true },
      { partId: 'inner-treatment', widthMm: 600, heightMm: 400, blankOnly: true },
    ]);
    expect(source.notes.join(' ')).toMatch(/ручная сверка припусков кромок БАЗИС.*1/u);
  });
});
