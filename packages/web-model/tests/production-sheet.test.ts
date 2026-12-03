import { describe, expect, it } from 'vitest';
import { line, rectangle, transformPath } from '../src/contours.js';
import { calculateProductionSheet } from '../src/index.js';
import { compileScene } from '../src/scene.js';
import { materialOptions, webSpecSchema, type Hole, type Milling, type Scene, type ScenePanel } from '../src/spec.js';

const opening = transformPath(rectangle(100, 100), ([x, y]) => [x + 150, y + 150]);
const edge = (contourIndex: number, segmentIndex: number) => ({
  contourIndex, segmentIndex, materialId: 'edge-oak', thickness: 1, width: 20,
});
const drill = (center: Hole['center'], depth = 18, face: Hole['face'] = 'min'): Hole =>
  ({ center, diameter: 20, depth, face });

function panel(overrides: Partial<ScenePanel> = {}): ScenePanel {
  return {
    id: 'p1', moduleId: 'm1', name: 'Столешница', materialId: 'board-oak', role: 'countertop',
    plane: 'xy', min: [0, 0, 0], max: [1000, 500, 18], edges: [], holes: [], ...overrides,
  };
}

function scene(panels: ScenePanel[]): Scene {
  return {
    name: 'Контроль ведомости', units: 'mm', modules: [{ id: 'm1', name: 'Тумба' }],
    materials: materialOptions(), bounds: { min: [0, 0, 0], max: [1000, 500, 18] }, panels,
  };
}

const groove: Milling = {
  id: 'groove', name: 'Паз', face: 'max',
  path: [line([400, 100], [500, 100])],
  profile: [[-3, 0], [3, 0], [3, 18], [-3, 18]],
};
const blindGroove: Milling = { ...groove, profile: [[-3, 0], [3, 0], [3, 12], [-3, 12]] };

describe('производственная ведомость', () => {
  it('считает контур с проёмом, сквозное сверление и назначенные кромки', () => {
    const model = scene([panel({
      sourcePartNumber: '0017', groupId: 'g1',
      contours: [rectangle(1000, 500), opening], edges: [edge(0, 0), edge(1, 1)],
      holes: [drill([80, 80]), drill([800, 400], 12, 'max')],
    })]);
    const expected = structuredClone(model);
    const sheet = calculateProductionSheet(model);
    expect(sheet.status).toBe('ready');
    expect(sheet.panels[0]).toMatchObject({
      partId: 'p1', number: '0017', name: 'Столешница', moduleId: 'm1', groupId: 'g1',
      materialId: 'board-oak', widthMm: 1000, heightMm: 500, thicknessMm: 18, areaMm2: 490_000,
      edgeLengthMm: 1100, holeCount: 2, millingCount: 0, bent: false, warnings: [],
    });
    expect(sheet.panels[0].finishedAreaMm2).toBeCloseTo(489_685.84, 2);
    expect(sheet.totals).toMatchObject({ panelCount: 1, areaMm2: 490_000, edgeLengthMm: 1100 });
    expect(sheet.totals.finishedAreaMm2).toBe(sheet.panels[0].finishedAreaMm2);
    expect(sheet.materials).toEqual([{ ...sheet.totals, materialId: 'board-oak',
      materialName: model.materials.find(material => material.id === 'board-oak')!.name }]);
    expect(model).toEqual(expected);
  });

  it('суммирует длину нарезки отдельно от контура и учитывает подтверждённый ноль', () => {
    const model = scene([
      panel({ max: [400, 250, 18], edges: [
        { ...edge(0, 0), cutLengthIncreaseMm: 2 }, { ...edge(0, 1), cutLengthIncreaseMm: 2 },
      ] }),
      panel({ id: 'zero', max: [400, 250, 18], materialId: 'front-oak',
        edges: [{ ...edge(0, 1), cutLengthIncreaseMm: 0 }] }),
      panel({ id: 'bare' }),
    ]);
    const sheet = calculateProductionSheet(model);
    expect(sheet.panels[0]).toMatchObject({ edgeLengthMm: 650, edgeCutLengthMm: 654 });
    expect(sheet.panels[1]).toMatchObject({ edgeLengthMm: 250, edgeCutLengthMm: 250 });
    expect(sheet.panels[2]).not.toHaveProperty('edgeCutLengthMm');
    expect(sheet.materials).toMatchObject([
      { materialId: 'board-oak', edgeLengthMm: 650, edgeCutLengthMm: 654 },
      { materialId: 'front-oak', edgeLengthMm: 250, edgeCutLengthMm: 250 },
    ]);
    expect(sheet.totals).toMatchObject({ edgeLengthMm: 900, edgeCutLengthMm: 904 });
  });

  it('оставляет нарезку неизвестной для старой кромки и смешанного итога', () => {
    const model = scene([
      panel({ max: [400, 250, 18], edges: [{ ...edge(0, 0), cutLengthIncreaseMm: 2 }] }),
      panel({ id: 'legacy', max: [400, 250, 18], materialId: 'front-oak',
        edges: [{ ...edge(0, 0), cutLengthIncreaseMm: 2 }, { ...edge(0, 1), allowanceMm: 5 }] }),
    ]);
    const sheet = calculateProductionSheet(model);
    expect(sheet.status).toBe('ready');
    expect(sheet.panels[0]).toMatchObject({ edgeLengthMm: 400, edgeCutLengthMm: 402 });
    expect(sheet.panels[1].edgeLengthMm).toBe(650);
    expect(sheet.panels[1]).not.toHaveProperty('edgeCutLengthMm');
    expect(sheet.materials[0].edgeCutLengthMm).toBe(402);
    expect(sheet.materials[1]).not.toHaveProperty('edgeCutLengthMm');
    expect(sheet.totals.edgeLengthMm).toBe(1050);
    expect(sheet.totals).not.toHaveProperty('edgeCutLengthMm');
  });

  it('оставляет итог нарезки неизвестным для пропущенных кромок импорта', () => {
    const model = scene([
      panel({ max: [400, 250, 18], edges: [{ ...edge(0, 0), cutLengthIncreaseMm: 2 }] }),
      panel({ id: 'incomplete' }),
    ]);
    model.importWarnings = [{ partId: 'incomplete', code: 'UNSUPPORTED_B3D_EDGE_TREATMENTS', count: 1 }];
    const sheet = calculateProductionSheet(model);
    expect(sheet.panels[0].edgeCutLengthMm).toBe(402);
    expect(sheet.materials[0]).not.toHaveProperty('edgeCutLengthMm');
    expect(sheet.totals).not.toHaveProperty('edgeCutLengthMm');
  });

  it('сохраняет порядок деталей и раздельные итоги материалов при неполной обработке', () => {
    const model = scene([
      panel({ sourcePartNumber: 'P-002', holes: [drill([150, 100], 17.9999)] }),
      panel({ id: 'p2', milling: [groove] }),
      panel({ id: 'p3', materialId: 'front-oak', max: [500, 400, 18] }),
    ]);
    const sheet = calculateProductionSheet(model);
    expect(sheet.status).toBe('partial');
    expect(sheet.panels.map(row => row.number)).toEqual(['P-002', '2', '3']);
    expect(sheet.panels[0].finishedAreaMm2).toBe(500_000);
    expect(sheet.panels[1]).toMatchObject({ millingCount: 1, areaMm2: 500_000 });
    expect(sheet.panels[1].finishedAreaMm2).toBeUndefined();
    expect(sheet.panels[1].warnings.join(' ')).toMatch(/фрезеров/iu);
    expect(sheet.materials).toMatchObject([
      { materialId: 'board-oak', panelCount: 2, areaMm2: 1_000_000 },
      { materialId: 'front-oak', panelCount: 1, areaMm2: 200_000, finishedAreaMm2: 200_000 },
    ]);
    expect(sheet.materials[0]).not.toHaveProperty('finishedAreaMm2');
    expect(sheet.totals).not.toHaveProperty('finishedAreaMm2');
    expect(sheet.totals.areaMm2).toBe(1_200_000);
  });

  it('подтверждает глухой паз с ограниченной профилем глубиной', () => {
    const sheet = calculateProductionSheet(scene([panel({ milling: [blindGroove], holes: [drill([80, 80])] })]));
    expect(sheet.status).toBe('ready');
    expect(sheet.panels[0].millingCount).toBe(1);
    expect(sheet.panels[0].finishedAreaMm2).toBeCloseTo(500_000 - 100 * Math.PI, 7);
  });

  it('требует раздельности фрезеровок и отверстий перед расчётом чистой площади', () => {
    const sheet = calculateProductionSheet(scene([
      panel({ milling: [blindGroove], holes: [drill([450, 113])] }),
      panel({ id: 'p2', milling: [blindGroove, {
        ...blindGroove, id: 'opposing-groove', name: 'Паз с другой пласти', face: 'min',
      }] }),
    ]));
    expect(sheet.status).toBe('partial');
    for (const row of sheet.panels) {
      expect(row.areaMm2).toBe(500_000);
      expect(row.finishedAreaMm2).toBeUndefined();
      expect(row.warnings.join(' ')).toMatch(/фрезеров/iu);
    }
  });

  it.each([
    ['пересечение сверлений с двух сторон', [drill([100, 100], 12), drill([110, 100], 12, 'max')]],
    ['повтор сквозного отверстия', [drill([100, 100]), drill([100, 100], 18, 'max')]],
    ['отверстие на вырезе контура', [drill([200, 200])]],
    ['отверстие с выходом за торец', [drill([5, 120])]],
  ] as const)('оставляет чистую площадь пустой при условии «%s»', (_, holes) => {
    const sheet = calculateProductionSheet(scene([panel({ contours: [rectangle(1000, 500), opening], holes: [...holes] })]));
    expect(sheet.status).toBe('partial');
    expect(sheet.panels[0].areaMm2).toBe(490_000);
    expect(sheet.panels[0].finishedAreaMm2).toBeUndefined();
    expect(sheet.panels[0].warnings.join(' ')).toMatch(/отверсти/iu);
    expect(sheet.totals).not.toHaveProperty('finishedAreaMm2');
  });

  it('указывает пропущенную при импорте обработку', () => {
    const model = scene([panel()]);
    model.importWarnings = [{ partId: 'p1', code: 'UNSUPPORTED_B3D_MACHINING', count: 2 }];
    const sheet = calculateProductionSheet(model);
    expect(sheet.status).toBe('partial');
    expect(sheet.panels[0].areaMm2).toBe(500_000);
    expect(sheet.panels[0].finishedAreaMm2).toBeUndefined();
    expect(sheet.panels[0].warnings.join(' ')).toMatch(/обработок.*2/iu);
  });

  it('сохраняет подтверждённые панели без выдачи чистой площади при неподтверждённом крепеже', () => {
    const model = scene([
      panel({ holes: [drill([80, 80])], edges: [edge(0, 0)] }),
      panel({ id: 'p2', max: [200, 300, 18] }),
    ]);
    expect(calculateProductionSheet(model).status).toBe('ready');
    const partial = calculateProductionSheet({ ...model, unresolvedB3dFasteners: 10 });
    expect(partial).toMatchObject({
      status: 'partial', unresolvedB3dFasteners: 10, nonPanelCount: 0,
      totals: { panelCount: 2, areaMm2: 560_000, edgeLengthMm: 1000 },
      panels: [
        { widthMm: 1000, heightMm: 500, thicknessMm: 18, holeCount: 1 },
        { widthMm: 200, heightMm: 300, thicknessMm: 18, holeCount: 0 },
      ],
    });
    for (const summary of [partial.totals, ...partial.materials, ...partial.panels])
      expect(summary).not.toHaveProperty('finishedAreaMm2');
  });

  it('использует аналитическую площадь круглых контуров и длину кромки', () => {
    const sheet = calculateProductionSheet(scene([panel({
      max: [200, 200, 18], contours: [
        [{ type: 'circle', center: [100, 100], radius: 100 }],
        [{ type: 'circle', center: [100, 100], radius: 20 }],
      ], edges: [edge(0, 0), edge(1, 0)],
    })]));
    expect(sheet.panels[0].areaMm2).toBeCloseTo(Math.PI * (100 ** 2 - 20 ** 2), 8);
    expect(sheet.panels[0].edgeLengthMm).toBeCloseTo(240 * Math.PI, 8);
    expect(sheet.status).toBe('ready');
  });

  it('измеряет дугу аналитически и замечает наложение двух вырезов', () => {
    const semicircle: ScenePanel['contours'] = [[
      { type: 'arc', start: [20, 0], end: [0, 0], center: [10, 0], clockwise: false },
      line([0, 0], [20, 0]),
    ]];
    const sheet = calculateProductionSheet(scene([
      panel({ contours: semicircle, max: [20, 10, 18], edges: [edge(0, 0)] }),
      panel({ id: 'p2', contours: [rectangle(1000, 500), opening, opening] }),
    ]));
    expect(sheet.panels[0].areaMm2).toBeCloseTo(50 * Math.PI, 8);
    expect(sheet.panels[0].edgeLengthMm).toBeCloseTo(10 * Math.PI, 8);
    expect(sheet.panels[1].finishedAreaMm2).toBeUndefined();
    expect(sheet.panels[1].warnings.join(' ')).toMatch(/контур/iu);
    expect(sheet.status).toBe('partial');
  });

  it('берёт ширину и площадь гиба по наружной развёртке', () => {
    const model = compileScene(webSpecSchema.parse({
      version: 1, name: 'Гнутый фасад',
      panels: [{ id: 'bend', name: 'Дуга', plane: 'xy', uSize: 300, vSize: 140,
        thickness: 8, materialId: 'front-oak', bend: { outerRadius: 200, startDegrees: 20, arcDegrees: 90 } }],
    }));
    const [row] = calculateProductionSheet(model).panels;
    expect(row).toMatchObject({ heightMm: 140, thicknessMm: 8, bent: true });
    expect(row.widthMm).toBeCloseTo(100 * Math.PI, 8);
    expect(row.areaMm2).toBeCloseTo(14_000 * Math.PI, 8);
    expect(row.finishedAreaMm2).toBe(row.areaMm2);
  });

  it('сообщает об отсутствии панельных данных для геометрии просмотра', () => {
    const model = scene([]);
    model.previewParts = [{ ...panel(), role: 'component', appearanceEditable: false }];
    expect(calculateProductionSheet(model)).toEqual({
      status: 'unavailable', unavailableReason: 'preview-only', panels: [], materials: [],
      totals: { panelCount: 0, areaMm2: 0, edgeLengthMm: 0 }, nonPanelCount: 1,
    });
    expect(calculateProductionSheet(scene([]))).toMatchObject({ status: 'unavailable', unavailableReason: 'no-panels' });
  });
});
