import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { createViewerOpaqueBatches, opaqueBatchSourceLayer } from '../../apps/web/src/viewer-opaque-batches.js';

function fixture() {
  const parent = new T.Group();
  const originals = new T.Group();
  parent.add(originals);
  const material = new T.MeshStandardMaterial({ color: '#b98a53' });
  const geometry = new T.BoxGeometry(1, 1, 1).toNonIndexed();
  geometry.clearGroups();
  const meshes = Array.from({ length: 10 }, (_, index) => {
    const mesh = new T.Mesh(geometry, material);
    mesh.position.x = index * 3;
    originals.add(mesh);
    return mesh;
  });
  const copies = () => {
    const result: T.Mesh[] = [];
    for (const child of parent.children) if (child !== originals) {
      child.traverse(object => { if ((object as T.Mesh).isMesh) result.push(object as T.Mesh); });
    }
    return result;
  };
  return { parent, material, geometry, meshes, copies };
}

it('рисует мелкие поверхности одним вызовом и сохраняет исходные объекты для луча', () => {
  const { parent, material, geometry, meshes, copies } = fixture();
  const batches = createViewerOpaqueBatches(parent, meshes);
  if (!batches) throw Error('Совместимые поверхности не объединены.');
  const camera = new T.PerspectiveCamera();
  batches.setEnabled(true);
  batches.flush();
  const [combined] = copies();
  expect(copies()).toHaveLength(1);
  expect(combined.material).toBe(material);
  expect(combined.geometry.drawRange.count).toBe(10 * geometry.getAttribute('position').count);
  expect(meshes.every(mesh => mesh.visible && !mesh.layers.test(camera.layers))).toBe(true);
  parent.updateMatrixWorld(true);
  const ray = new T.Raycaster(new T.Vector3(0, 0, 3), new T.Vector3(0, 0, -1));
  ray.layers.enable(opaqueBatchSourceLayer);
  expect(ray.intersectObjects(meshes, false)[0]?.object).toBe(meshes[0]);
  batches.close();
});

it('обновляет скрытие и материал по исходной детали и восстанавливает слои при отключении', () => {
  const { parent, material, geometry, meshes, copies } = fixture();
  const batches = createViewerOpaqueBatches(parent, meshes);
  if (!batches) throw Error('Совместимые поверхности не объединены.');
  const camera = new T.PerspectiveCamera();
  const [first, second] = meshes;
  const [combined] = copies();
  const borrowed = vi.spyOn(material, 'dispose');
  const owned = vi.spyOn(combined.geometry, 'dispose');
  batches.setEnabled(true);
  first.visible = false;
  second.material = new T.MeshStandardMaterial({ color: '#0a5834' });
  batches.update(first);
  batches.update(second);
  batches.flush();
  expect(combined.geometry.drawRange.count).toBe(8 * geometry.getAttribute('position').count);
  expect(second.layers.test(camera.layers)).toBe(true);
  expect(first.visible).toBe(false);
  batches.setEnabled(false);
  expect(visible(combined)).toBe(false);
  expect(meshes.every(mesh => mesh.layers.test(camera.layers))).toBe(true);
  batches.setEnabled(true);
  batches.flush();
  expect(visible(combined)).toBe(true);
  expect(combined.geometry.drawRange.count).toBe(8 * geometry.getAttribute('position').count);
  batches.close();
  expect(copies()).toHaveLength(0);
  expect(meshes.every(mesh => mesh.layers.test(camera.layers))).toBe(true);
  expect(owned).toHaveBeenCalledOnce();
  expect(borrowed).not.toHaveBeenCalled();
});

it('оставляет зеркальные, индексированные и прозрачные поверхности в исходном слое', () => {
  const { parent, material, geometry, meshes, copies } = fixture();
  meshes[0].scale.x = -1;
  meshes[1].geometry = new T.BoxGeometry(1, 1, 1);
  meshes[1].geometry.clearGroups();
  meshes[2].material = material.clone();
  meshes[2].material.transparent = true;
  meshes[2].material.opacity = .5;
  const batches = createViewerOpaqueBatches(parent, meshes);
  if (!batches) throw Error('Совместимые поверхности не объединены.');
  const camera = new T.PerspectiveCamera();
  batches.setEnabled(true);
  batches.flush();
  expect(copies()).toHaveLength(1);
  expect(copies()[0].geometry.drawRange.count).toBe(7 * geometry.getAttribute('position').count);
  expect(meshes.slice(0, 3).every(mesh => mesh.layers.test(camera.layers))).toBe(true);
  expect(meshes.slice(3).every(mesh => !mesh.layers.test(camera.layers))).toBe(true);
  batches.close();
});

function visible(object: T.Object3D) {
  for (let node: T.Object3D | null = object; node; node = node.parent) if (!node.visible) return false;
  return true;
}
