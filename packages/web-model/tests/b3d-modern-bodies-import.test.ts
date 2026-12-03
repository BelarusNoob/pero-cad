import { expect, it } from 'vitest';
import { makeBendReferenceB3dFixture, makeDeferredProfileB3dFixture, makeSignedExtrusionB3dFixture } from '../../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { importB3dWithNativeMeshes } from '../src/b3d-import.js';

it('сохраняет мировой габарит подписанной и секущей экструзий профиля 23.15', () => {
  const { scene } = importB3dWithNativeMeshes(makeSignedExtrusionB3dFixture(), 'Профили');
  expect(scene.solids).toHaveLength(2);
  expect(scene.solids?.[0].frame.origin).toEqual([0, 0, -20]);
  scene.bounds.min.forEach((value, axis) => expect(value).toBeCloseTo([0, 0, -20][axis], 7));
  scene.bounds.max.forEach((value, axis) => expect(value).toBeCloseTo([60, 20, 30][axis], 7));
});

it('показывает подтверждённую поверхность гиба без догадки о стороне толщины', () => {
  const { scene, nativeMeshes } = importB3dWithNativeMeshes(makeBendReferenceB3dFixture(), 'Гиб');
  expect(scene.panels).toHaveLength(0);
  expect(scene.previewParts).toHaveLength(1);
  expect(scene.unresolvedB3dBendThickness).toBe(1);
  expect(nativeMeshes[0].id).toBe('b3d-902');
  scene.bounds.max.forEach((value, axis) => expect(value).toBeCloseTo([100, 80, 50][axis], 6));
  expect(scene.materials[0].doubleSided).toBe(true);
});

it('показывает панель при пустой траектории выемки и отмечает неподтверждённое тело по дуге', () => {
  const { scene } = importB3dWithNativeMeshes(makeDeferredProfileB3dFixture(), 'Частичная геометрия');
  expect(scene.panels).toHaveLength(1);
  expect(scene.unresolvedB3dSweepBodies).toBe(1);
  expect(scene.importWarnings).toEqual([{ partId: 'b3d-903', code: 'UNSUPPORTED_B3D_MACHINING', count: 1 }]);
});
