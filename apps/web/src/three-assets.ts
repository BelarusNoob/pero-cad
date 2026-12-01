import { LoadingManager, Texture } from 'three';
import type { BufferGeometry, LineSegments, Material, Mesh, Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { Vec3 } from './types';

export interface CameraAngle {
  direction: Vec3;
  up: Vec3;
}

export async function loadLocalGlb(url: string, signal: AbortSignal, preloaded?: ArrayBuffer) {
  const address = new URL(url, window.location.href);
  if (address.origin !== window.location.origin) throw new Error('Файл модели должен находиться на сервере PERO.');
  let bytes = preloaded;
  if (!bytes) {
    const response = await fetch(address, { signal, mode: 'same-origin' });
    if (!response.ok) throw new Error('Не удалось загрузить GLB редакции.');
    bytes = await response.arrayBuffer();
  }
  signal.throwIfAborted();
  const signature = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 4));
  if (String.fromCharCode(...signature) !== 'glTF') throw new Error('Сервер вернул некорректный файл GLB.');
  const base = new URL('.', address);
  const manager = new LoadingManager();
  manager.setURLModifier(path => {
    const resolved = new URL(path, base);
    if (resolved.protocol === 'blob:' || resolved.protocol === 'data:' || !preloaded && resolved.origin === address.origin) return resolved.href;
    throw new Error('Ресурс модели недоступен на сервере PERO.');
  });
  return new GLTFLoader(manager).parseAsync(bytes, base.href);
}

export function disposeScene(root: Object3D, sharedMaterials?: ReadonlySet<Material>) {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const bitmaps = new Set<ImageBitmap>();
  root.traverse(node => {
    const object = node as Mesh & LineSegments;
    if (!object.isMesh && !object.isLineSegments) return;
    geometries.add(object.geometry);
    const collection: Material[] = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of collection) if (!sharedMaterials?.has(material)) materials.add(material);
  });
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) {
    for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
    material.dispose();
  }
  for (const texture of textures) {
    if (typeof ImageBitmap !== 'undefined' && texture.source.data instanceof ImageBitmap) bitmaps.add(texture.source.data);
    texture.dispose();
  }
  for (const data of bitmaps) data.close();
}
