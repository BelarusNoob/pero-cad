import { expect, it } from 'vitest';
import { makeNativeMeshB3dFixture } from '../../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { importB3d } from '../src/b3d-import.js';
import { calculateProductionSheet } from '../src/production-sheet.js';

it('показывает сетку БАЗИСа в мировых габаритах и сохраняет её группу', () => {
  const scene = importB3d(makeNativeMeshB3dFixture(), 'Сетка');
  expect(scene.panels).toEqual([]);
  expect(scene.solids).toEqual([]);
  expect(scene.previewParts).toMatchObject([{ id: 'b3d-701', groupId: 'b3d-700', source: 'b3d', appearanceEditable: false }]);
  const expected = [[980, 10, 130], [1000, 110, 190]];
  [scene.bounds.min, scene.bounds.max].forEach((point, index) => {
    point.forEach((coordinate, axis) => expect(coordinate).toBeCloseTo(expected[index][axis], 7));
  });
  expect(calculateProductionSheet(scene)).toMatchObject({ status: 'unavailable', unavailableReason: 'preview-only', nonPanelCount: 1 });
});
