import { expect, it } from 'vitest';
import { quantity } from '../../apps/web/src/format.js';
import { collectPanelAreas, summarizePanelArea } from '../../apps/web/src/viewer-panel-area.js';
import type { Panel, Scene } from '../../apps/web/src/types.js';

function panel(id: string, values: Partial<Panel> = {}): Panel {
  return {
    id, name: id, moduleId: 'cabinet', materialId: 'board', plane: 'xy', min: [0, 0, 0], max: [400, 600, 18], ...values,
  };
}

function scene(...panels: Panel[]): Scene {
  return { name: 'Пробный набор', units: 'mm', panels, modules: [], materials: [] };
}

it('считает площадь одной пласти по локальным габаритам без вычитания вырезов и округления отдельных панелей', () => {
  const left = panel('left', {
    name: 'Левый фасад', sourcePartNumber: ' 001 ', max: [1609, 461, 18],
    frame: { origin: [1609, 0, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], width: 461, height: 1609, thickness: 18 },
    contours: [[
      { type: 'line', start: [0, 0], end: [461, 0] },
      { type: 'line', start: [461, 0], end: [461, 1609] },
      { type: 'line', start: [461, 1609], end: [0, 1609] },
      { type: 'line', start: [0, 1609], end: [0, 0] },
    ], [{ type: 'circle', center: [100, 800], radius: 25 }]],
    holes: [{ face: 'min', center: [150, 800], diameter: 10, depth: 18 }],
  });
  const right = panel('right', { name: 'Правый фасад', plane: 'yz', min: [12, 0, 0], max: [30, 469, 1609] });
  const areas = collectPanelAreas(scene(left, right));

  expect([...areas.values()]).toEqual([
    { id: 'left', name: 'Левый фасад', number: '001', widthMm: 461, heightMm: 1609, areaMm2: 741749 },
    { id: 'right', name: 'Правый фасад', number: '2', widthMm: 469, heightMm: 1609, areaMm2: 754621 },
  ]);
  const total = summarizePanelArea(new Set(['left', 'right', 'missing']), areas);
  expect(total).toEqual({ count: 2, areaMm2: 1496370 });
  expect(quantity(total.areaMm2 / 1_000_000)).toBe('1,4964');
});

it('использует оси пласти для ортогональных деталей и длину внешней дуги для гнутых', () => {
  const flat = panel('flat', { plane: 'xz', min: [20, 1, 200], max: [320, 19, 650] });
  const curved = panel('curved', {
    max: [900, 600, 900], min: [100, 200, 100],
    bend: { center: [0, 0], outerRadius: 500, thickness: 18, startDegrees: 90, arcDegrees: -90 },
  });
  const areas = collectPanelAreas(scene(flat, curved));

  expect(areas.get('flat')).toMatchObject({ widthMm: 300, heightMm: 450, areaMm2: 135000 });
  expect(areas.get('curved')?.widthMm).toBeCloseTo(250 * Math.PI);
  expect(areas.get('curved')).toMatchObject({ heightMm: 400 });
  expect(areas.get('curved')?.areaMm2).toBeCloseTo(100000 * Math.PI);
});

it('исключает обстановку, крепёж, объекты без пласти и панели с неподтверждённым размером', () => {
  const model = scene(
    panel('room-furniture', { moduleId: 'room-context' }),
    panel('wall', { role: 'room-wall' }),
    panel('floor', { role: 'room-floor' }),
    panel('fastener', { role: 'hardware' }),
    panel('zero-thickness', { max: [400, 600, 0] }),
    panel('unbounded', { max: [Infinity, 600, 18] }),
    panel('negative', { min: [500, 0, 0], max: [400, 600, 18] }),
    panel('unknown-plane', { plane: 'invalid' as Panel['plane'] }),
    panel('good'),
  );
  model.solids = [{ ...panel('solid'), frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 1] },
    geometry: { kind: 'revolution', height: 30, bottomRadius: 50, topRadius: 50 } }];
  model.previewParts = [{ ...panel('preview'), role: 'component', appearanceEditable: false }];

  const areas = collectPanelAreas(model);
  expect([...areas.values()]).toEqual([
    { id: 'good', name: 'good', number: '9', widthMm: 400, heightMm: 600, areaMm2: 240000 },
  ]);
  expect(summarizePanelArea(new Set(['wall', 'solid', 'preview']), areas)).toEqual({ count: 0, areaMm2: 0 });
  expect(collectPanelAreas(undefined).size).toBe(0);
});
