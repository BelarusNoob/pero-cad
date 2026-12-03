import { expect, it } from 'vitest';
import { makeCatalogMeshB3dFixture } from '../../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { importB3dWithNativeMeshes } from '../src/b3d-import.js';

it('показывает два экземпляра каталожной сетки с общими данными и отдельными положениями', () => {
  const { scene, nativeMeshes } = importB3dWithNativeMeshes(makeCatalogMeshB3dFixture(), 'Крепёж');
  expect(scene.panels).toEqual([]);
  expect(scene.previewParts).toMatchObject([
    { id: 'b3d-702', groupId: 'b3d-700', role: 'fastener', source: 'b3d', min: [0, 0, 0] },
    { id: 'b3d-703', groupId: 'b3d-704', role: 'fastener', source: 'b3d', min: [120, 0, 0] },
  ]);
  const expectedMax = [[100, 60, 20], [220, 60, 20]];
  scene.previewParts?.forEach((part, index) => {
    part.max.forEach((value, axis) => expect(value).toBeCloseTo(expectedMax[index][axis], 4));
  });
  expect(scene.unresolvedB3dFasteners).toBe(1);
  expect(nativeMeshes.map(mesh => [mesh.id, mesh.frame.origin])).toEqual([
    ['b3d-702', [0, 0, 0]], ['b3d-703', [120, 0, 0]],
  ]);
  expect(nativeMeshes[0].primitives).toBe(nativeMeshes[1].primitives);
  expect(nativeMeshes[0].edges).toBe(nativeMeshes[1].edges);
});

it('отклоняет ссылку 3001 при отсутствии её FastID в каталоге', () => {
  expect(() => importB3dWithNativeMeshes(makeCatalogMeshB3dFixture({ missingEntry: true }), 'Крепёж'))
    .toThrow(/FastID.*FurnList/iu);
});
