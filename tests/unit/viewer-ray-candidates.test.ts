import * as T from 'three';
import { expect, it } from 'vitest';
import { createViewerRayCandidates } from '../../apps/web/src/viewer-ray-candidates.js';

it('сохраняет порядок совпавших попаданий после отражения и пропускает нестандартный raycast к Three.js', () => {
  const root = new T.Group();
  root.scale.x = -1;
  const geometry = new T.BoxGeometry(.4, .4, .4);
  const material = new T.MeshBasicMaterial();
  const custom = new T.Mesh(geometry, material);
  custom.raycast = () => {};
  const meshes = [custom, ...Array.from({ length: 4 }, () => new T.Mesh(geometry, material))];
  const [unindexed, far, first, equal, hidden] = meshes;
  unindexed.position.x = 9;
  far.position.x = 8;
  first.position.x = equal.position.x = hidden.position.x = 1;
  hidden.visible = false;
  root.add(...meshes);
  root.updateMatrixWorld(true);

  const cache = createViewerRayCandidates(meshes);
  for (let frame = 0; frame < meshes.length && !cache.prepareFrame(); frame++) { /* Ограниченные порции. */ }
  expect(cache.prepareFrame()).toBe(true);
  const visible = (mesh: T.Mesh) => mesh.visible;
  const raycaster = new T.Raycaster(new T.Vector3(-1, 0, 3), new T.Vector3(0, 0, -1));
  const narrowed = cache.candidates(raycaster.ray, visible);
  expect(narrowed).toEqual([unindexed, first, equal]);
  expect(raycaster.intersectObjects(narrowed, false)).toEqual(raycaster.intersectObjects(meshes.filter(visible), false));
  expect(geometry.boundingBox).toBeNull();
});

it('передаёт последние меши в исходную проверку до завершения подготовки', () => {
  const root = new T.Group();
  const geometry = new T.BoxGeometry(1, 1, 1);
  const material = new T.MeshBasicMaterial();
  const meshes = Array.from({ length: 130 }, (_, index) => {
    const mesh = new T.Mesh(geometry, material);
    mesh.position.x = index + 10;
    return mesh;
  });
  root.add(...meshes);
  root.updateMatrixWorld(true);
  const cache = createViewerRayCandidates(meshes);
  const ray = new T.Ray(new T.Vector3(0, 0, 3), new T.Vector3(0, 0, -1));
  expect(cache.prepareFrame()).toBe(false);
  expect(cache.candidates(ray, () => true)).toContain(meshes.at(-1));
  for (let frame = 0; frame < meshes.length && !cache.prepareFrame(); frame++) { /* Остальные порции. */ }
  expect(cache.prepareFrame()).toBe(true);
  expect(cache.candidates(ray, () => true)).toEqual([]);
});
