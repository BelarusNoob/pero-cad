import { expect, it } from 'vitest';
import { makeCatalogMeshB3dFixture } from '../../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { importB3dWithNativeMeshes } from '../src/b3d-import.js';
import { readB3dCatalogMeshGeometry } from '../src/b3d-triangle-mesh.js';
import { nativeChild, readNativePreviewModel } from '../src/native-artifact.js';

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

it.each([
  { profile: '23.15', referencePointCount: 0 },
  { profile: '10.13', referencePointCount: 0 },
  { profile: '10.13', referencePointCount: 4 },
])('показывает корневой крепёж $profile (число опорных точек $referencePointCount)', ({ profile, referencePointCount }) => {
  const legacy = profile === '10.13';
  const fixture = makeCatalogMeshB3dFixture({ root: true, legacy, legacyReferencePointCount: referencePointCount });
  const { scene, nativeMeshes } = importB3dWithNativeMeshes(fixture, 'Крепёж');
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

it.each([[0, 2], [4, 6]])('проверяет счётчик Edges каталога 10.13 с %s опорными точками', (legacyReferencePointCount, legacyEdgeCount) => {
  const fixture = makeCatalogMeshB3dFixture({ legacy: true, legacyReferencePointCount, legacyEdgeCount });
  expect(() => importB3dWithNativeMeshes(fixture, 'Крепёж')).toThrow(/число отрезков и опорных точек Edges/iu);
});

it('расходует геометрический бюджет каталога 10.13 на отрезки при наличии опорных точек', () => {
  const fixture = makeCatalogMeshB3dFixture({ legacy: true, legacyReferencePointCount: 4 });
  const entry = nativeChild(readNativePreviewModel(fixture).furnitureList, 'F800')!;
  const budget = { triangles: 4, edgeSegments: 3, bytes: 4 * 96 + 3 * 24 };
  expect(() => readB3dCatalogMeshGeometry(entry, { ...budget, edgeSegments: 2 }, '10.13')).toThrow(/лимит сегментов/u);

  const { edges } = readB3dCatalogMeshGeometry(entry, budget, '10.13');
  expect(edges).toHaveLength(18);
  expect(budget).toEqual({ triangles: 0, edgeSegments: 0, bytes: 0 });
});

it('отклоняет незамкнутое кольцевое ребро каталога 10.13 при наличии корректного отрезка', () => {
  expect(() => importB3dWithNativeMeshes(makeCatalogMeshB3dFixture({ legacy: true, openRing: true }), 'Крепёж'))
    .toThrow(/незамкнутое кольцевое ребро/iu);
});

it('отклоняет корневую ссылку профиля 10.13 без указанной записи каталога', () => {
  expect(() => importB3dWithNativeMeshes(makeCatalogMeshB3dFixture({ legacy: true, missingEntry: true }), 'Крепёж'))
    .toThrow(/FastID.*FurnList/iu);
});
