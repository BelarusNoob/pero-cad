import { Texture } from 'three';
import type { BufferGeometry, Material, Mesh, Object3D } from 'three';

export type ArResources = {
  geometries: Set<BufferGeometry>;
  materials: Set<Material>;
  textures: Set<Texture>;
  bitmaps: Set<ImageBitmap>;
};

export function arResources(): ArResources {
  return { geometries: new Set(), materials: new Set(), textures: new Set(), bitmaps: new Set() };
}

export function recordArTexture(resources: ArResources, texture: Texture) {
  resources.textures.add(texture);
  const image = texture.source.data;
  for (const entry of Array.isArray(image) ? image : [image]) {
    if (typeof ImageBitmap !== 'undefined' && entry instanceof ImageBitmap) resources.bitmaps.add(entry);
  }
}

export function collectArResources(roots: readonly Object3D[], resources = arResources()): ArResources {
  for (const root of roots) root.traverse(object => {
    const renderable = object as Mesh;
    if (!renderable.geometry || !renderable.material) return;
    resources.geometries.add(renderable.geometry);
    for (const material of Array.isArray(renderable.material) ? renderable.material : [renderable.material]) {
      resources.materials.add(material);
      for (const value of Object.values(material)) if (value instanceof Texture) recordArTexture(resources, value);
    }
  });
  return resources;
}

export function releaseArResources(resources: ArResources, keep?: ArResources) {
  for (const geometry of resources.geometries) if (!keep?.geometries.has(geometry)) {
    resources.geometries.delete(geometry);
    geometry.dispose();
  }
  for (const material of resources.materials) if (!keep?.materials.has(material)) {
    resources.materials.delete(material);
    material.dispose();
  }
  for (const texture of resources.textures) if (!keep?.textures.has(texture)) {
    resources.textures.delete(texture);
    texture.dispose();
  }
  for (const bitmap of resources.bitmaps) if (!keep?.bitmaps.has(bitmap)) {
    resources.bitmaps.delete(bitmap);
    bitmap.close();
  }
}

/** У прерываемой операции освобождаем также результат загрузчика, вернувшийся после отмены. */
export function arAwait<T>(operation: Promise<T>, signal: AbortSignal, releaseLate: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let cancelled = false;
    const abort = () => {
      cancelled = true;
      reject(signal.reason ?? new DOMException('Подготовка AR отменена.', 'AbortError'));
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void operation.then(value => {
      signal.removeEventListener('abort', abort);
      if (cancelled) releaseLate(value);
      else resolve(value);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}
