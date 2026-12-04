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

it.each([['23.15', false], ['10.13', true]] as const)('показывает корневой крепёж профиля %s после пересохранения', (_profile, legacy) => {
  const { scene, nativeMeshes } = importB3dWithNativeMeshes(makeCatalogMeshB3dFixture({ root: true, legacy }), 'Крепёж');
  expect(scene.panels.map(panel => panel.id)).toEqual(['b3d-400']);
  expect(scene.previewParts).toMatchObject([
    { id: 'b3d-702', role: 'fastener', min: [0, 0, 0] },
    { id: 'b3d-703', role: 'fastener', min: [150, 0, 0] },
  ]);
  expect(scene.previewParts?.every(part => part.groupId === undefined)).toBe(true);
  expect(nativeMeshes.map(mesh => [mesh.id, mesh.frame.origin])).toEqual([
    ['b3d-702', [0, 0, 0]], ['b3d-703', [150, 0, 0]],
  ]);
  expect(nativeMeshes[0].primitives).toBe(nativeMeshes[1].primitives);
  expect(nativeMeshes[0].primitives.reduce((faces, part) => faces + part.positions.length / 9, 0)).toBe(4);
  expect(nativeMeshes[0].edges).toBe(nativeMeshes[1].edges);
  const a = [0, 0, 0], b = [0.1, 0, 0], c = [0, 0.06, 0], d = [0, 0, 0.02];
  expect(nativeMeshes[0].edges).toEqual(new Float32Array([...(legacy ? b : a), ...(legacy ? a : b), ...b, ...c, ...c, ...d]));
});

it('проверяет число отрезков каталога 10.13 в полностью прочитанном Edges', () => {
  expect(() => importB3dWithNativeMeshes(makeCatalogMeshB3dFixture({ legacy: true, legacyEdgeCount: 2 }), 'Крепёж'))
    .toThrow(/число отрезков Edges/iu);
});

it('отклоняет незамкнутое кольцевое ребро каталога 10.13 при наличии корректного отрезка', () => {
  expect(() => importB3dWithNativeMeshes(makeCatalogMeshB3dFixture({ legacy: true, openRing: true }), 'Крепёж'))
    .toThrow(/незамкнутое кольцевое ребро/iu);
});

it('отклоняет корневую ссылку профиля 10.13 без указанной записи каталога', () => {
  expect(() => importB3dWithNativeMeshes(makeCatalogMeshB3dFixture({ legacy: true, missingEntry: true }), 'Крепёж'))
    .toThrow(/FastID.*FurnList/iu);
});
