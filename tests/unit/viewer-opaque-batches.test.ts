import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { createViewerOpaqueBatches, opaqueBatchSourceLayer } from '../../apps/web/src/viewer-opaque-batches.js';

function fixture(large = false) {
  const parent = new T.Group();
  const originals = new T.Group();
  if (large) originals.matrixAutoUpdate = false;
  parent.add(originals);
  const material = new T.MeshStandardMaterial({ color: '#b98a53' });
  const segments = large ? 3 : 1;
  const geometry = new T.BoxGeometry(1, 1, 1, segments, segments, segments).toNonIndexed();
  geometry.clearGroups();
  const meshes = Array.from({ length: 10 }, (_, index) => {
    const mesh = new T.Mesh(geometry, material);
    mesh.position.x = index * 3;
    if (large) {
      mesh.updateMatrix();
      mesh.matrixAutoUpdate = false;
    }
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

it('рисует крупные копии общей геометрии, сохраняя исходные меши для выбора', () => {
  const { parent, material, geometry, meshes, copies } = fixture(true);
  const batches = createViewerOpaqueBatches(parent, meshes);
  if (!batches) throw Error('Крупные копии общей геометрии не объединены.');
  const [instanced] = copies();
  if (!(instanced instanceof T.InstancedMesh)) throw Error('Ожидался InstancedMesh.');
  const disposeBatch = vi.spyOn(instanced, 'dispose');
  const disposeGeometry = vi.spyOn(geometry, 'dispose');
  const disposeMaterial = vi.spyOn(material, 'dispose');
  expect(copies()).toHaveLength(1);
  expect(instanced.geometry).toBe(geometry);
  expect(instanced.material).toBe(material);
  batches.setEnabled(true);
  batches.flush();
  expect(instanced.count).toBe(10);
  expect(meshes.every(mesh => mesh.visible && mesh.layers.mask === 1 << opaqueBatchSourceLayer)).toBe(true);

  const ray = new T.Raycaster(new T.Vector3(3, 0, 3), new T.Vector3(0, 0, -1));
  ray.layers.enable(opaqueBatchSourceLayer);
  expect(ray.intersectObjects(meshes, false)[0]?.object).toBe(meshes[1]);

  meshes[0].visible = false;
  meshes[1].material = material.clone();
  batches.update(meshes[0]);
  batches.update(meshes[1]);
  batches.flush();
  expect(instanced.count).toBe(8);
  expect(meshes[0].visible).toBe(false);
  expect(meshes[1].layers.mask).toBe(1);

  batches.setEnabled(false);
  expect(instanced.visible).toBe(false);
  expect(meshes.every(mesh => mesh.layers.mask === 1)).toBe(true);
  batches.setEnabled(true);
  batches.flush();
  expect(instanced.count).toBe(8);
  batches.close();
  expect(copies()).toHaveLength(0);
  expect(meshes.every(mesh => mesh.layers.mask === 1)).toBe(true);
  expect(disposeBatch).toHaveBeenCalledOnce();
  expect(disposeGeometry).not.toHaveBeenCalled();
  expect(disposeMaterial).not.toHaveBeenCalled();
});

it('отсекает крупные копии при приближении камеры и не записывает прежний состав экземпляров заново', () => {
  const { parent, meshes, copies } = fixture(true);
  const batches = createViewerOpaqueBatches(parent, meshes);
  if (!batches) throw Error('Крупные копии общей геометрии не объединены.');
  const [instanced] = copies();
  if (!(instanced instanceof T.InstancedMesh)) throw Error('Ожидался InstancedMesh.');
  const camera = new T.OrthographicCamera(-14, 14, 14, -14, .1, 20);
  camera.position.set(12, 0, 3);
  batches.setEnabled(true);
  batches.flush(camera);
  expect(instanced.count).toBe(9);

  camera.zoom = 14;
  camera.updateProjectionMatrix();
  batches.flush(camera);
  expect(instanced.count).toBe(1);
  const matrix = new T.Matrix4();
  instanced.getMatrixAt(0, matrix);
  expect(new T.Vector3().setFromMatrixPosition(matrix).x).toBe(12);
  const visibleVersion = instanced.instanceMatrix.version;
  camera.position.x += .1;
  batches.flush(camera);
  expect(instanced.instanceMatrix.version).toBe(visibleVersion);
  camera.position.x = 15;
  batches.flush(camera);
  expect(instanced.instanceMatrix.version).toBeGreaterThan(visibleVersion);
  instanced.getMatrixAt(0, matrix);
  expect(new T.Vector3().setFromMatrixPosition(matrix).x).toBe(15);
  batches.close();
});

it('обновляет версию при смене исходных слоёв независимо от отсечения прокси', () => {
  const { parent, material, meshes, copies } = fixture(true);
  const batches = createViewerOpaqueBatches(parent, meshes);
  if (!batches) throw Error('Крупные копии общей геометрии не объединены.');
  const [instanced] = copies();
  if (!(instanced instanceof T.InstancedMesh)) throw Error('Ожидался InstancedMesh.');
  const wide = new T.OrthographicCamera(-14, 14, 14, -14, .1, 20);
  const closeup = new T.OrthographicCamera(-1, 1, 1, -1, .1, 20);
  wide.position.set(12, 0, 3);
  closeup.position.set(15, 0, 3);

  const initialVersion = batches.sourceLayerVersion;
  batches.setEnabled(true);
  expect(meshes.every(mesh => mesh.layers.mask === 1 << opaqueBatchSourceLayer)).toBe(true);
  const activeVersion = batches.sourceLayerVersion;
  expect(activeVersion).toBeGreaterThan(initialVersion);
  batches.flush(wide);
  expect(instanced.count).toBe(9);
  batches.flush(closeup);
  expect(instanced.count).toBe(1);
  batches.setEnabled(true);
  batches.setReceiveShadow(true);
  batches.update(meshes[0]);
  expect(batches.sourceLayerVersion).toBe(activeVersion);

  meshes[0].material = material.clone();
  batches.update(meshes[0]);
  const changedVersion = batches.sourceLayerVersion;
  expect(changedVersion).toBeGreaterThan(activeVersion);
  expect(meshes[0].layers.mask).toBe(1);
  batches.update(meshes[0]);
  expect(batches.sourceLayerVersion).toBe(changedVersion);
  meshes[0].material = material;
  batches.update(meshes[0]);
  expect(batches.sourceLayerVersion).toBeGreaterThan(changedVersion);
  expect(meshes[0].layers.mask).toBe(1 << opaqueBatchSourceLayer);

  const beforeDisable = batches.sourceLayerVersion;
  batches.setEnabled(false);
  expect(batches.sourceLayerVersion).toBeGreaterThan(beforeDisable);
  expect(meshes.every(mesh => mesh.layers.mask === 1)).toBe(true);
  batches.setEnabled(true);
  const beforeClose = batches.sourceLayerVersion;
  batches.close();
  const closedVersion = batches.sourceLayerVersion;
  expect(closedVersion).toBeGreaterThan(beforeClose);
  expect(meshes.every(mesh => mesh.layers.mask === 1)).toBe(true);
  batches.close();
  expect(batches.sourceLayerVersion).toBe(closedVersion);
});

it('оставляет крупные копии с зеркалом, сдвигом осей или отдельным ресурсом исходными мешами', () => {
  const { parent, material, geometry, meshes, copies } = fixture(true);
  meshes[0].scale.x = -1;
  meshes[0].updateMatrix();
  meshes[1].matrix.elements[4] = .25;
  meshes[2].geometry = geometry.clone();
  meshes[3].material = material.clone();
  const batches = createViewerOpaqueBatches(parent, meshes);
  if (!batches) throw Error('Крупные совместимые копии не объединены.');
  const [instanced] = copies();
  if (!(instanced instanceof T.InstancedMesh)) throw Error('Ожидался InstancedMesh.');
  batches.setEnabled(true);
  batches.flush();
  expect(instanced.count).toBe(6);
  expect(meshes.slice(0, 4).every(mesh => mesh.layers.mask === 1)).toBe(true);
  batches.close();
});

function visible(object: T.Object3D) {
  for (let node: T.Object3D | null = object; node; node = node.parent) if (!node.visible) return false;
  return true;
}
