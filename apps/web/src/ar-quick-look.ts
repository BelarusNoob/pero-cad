import { BufferAttribute, BufferGeometry, Group, Matrix4, Mesh, MeshStandardMaterial } from 'three';
import { USDZExporter } from 'three/addons/exporters/USDZExporter.js';
import { createArProjectiveBaker } from './ar-projective-textures';
import type { ArModel } from './ar-types';
import { hasProjectiveTexture } from './three-projective-texture';

const usdzMediaType = 'model/vnd.usdz+zip';
const reflection = new Matrix4().makeScale(-1, 1, 1);

export function supportsQuickLook(): boolean {
  try { return typeof document !== 'undefined' && document.createElement('a').relList.supports('ar'); }
  catch { return false; }
}

function reverseFaces(geometry: BufferGeometry) {
  const index = geometry.getIndex();
  if (index) {
    for (let vertex = 0; vertex < index.count; vertex += 3) {
      const second = index.getX(vertex + 1);
      index.setX(vertex + 1, index.getX(vertex + 2));
      index.setX(vertex + 2, second);
    }
  } else {
    const count = geometry.getAttribute('position').count;
    const indices = count > 65536 ? new Uint32Array(count) : new Uint16Array(count);
    for (let vertex = 0; vertex < count; vertex += 3) {
      indices[vertex] = vertex;
      indices[vertex + 1] = vertex + 2;
      indices[vertex + 2] = vertex + 1;
    }
    geometry.setIndex(new BufferAttribute(indices, 1));
  }
}

function copyGeometry(source: BufferGeometry, reflected: boolean, copies: Map<BufferGeometry, BufferGeometry>) {
  let geometry = copies.get(source);
  if (geometry) return geometry;
  geometry = source.clone();
  copies.set(source, geometry);
  if (reflected) {
    geometry.applyMatrix4(reflection);
    reverseFaces(geometry);
  }
  if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
  return geometry;
}

export async function renderArUsdZ(model: ArModel, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted();
  const copies = new Map<BufferGeometry, BufferGeometry>();
  const reflectedCopies = new Map<BufferGeometry, BufferGeometry>();
  const baker = createArProjectiveBaker(signal);
  try {
    const snapshot = model.group.clone();
    snapshot.updateMatrixWorld(true);
    const scene = new Group();
    const meshes: Mesh<BufferGeometry, MeshStandardMaterial>[] = [];
    snapshot.traverseVisible(object => {
      if (!(object instanceof Mesh)) return;
      if (!(object.material instanceof MeshStandardMaterial)) throw new Error('В модели есть материал без поддержки Quick Look.');
      if (object.material.visible) meshes.push(object as Mesh<BufferGeometry, MeshStandardMaterial>);
    });
    const prepared = new Map<typeof meshes[number], Awaited<ReturnType<typeof baker.prepare>>>();
    for (const object of meshes) {
      if (hasProjectiveTexture(object.material)) prepared.set(object, await baker.prepare(object.geometry, object.material));
    }
    await baker.finish();
    for (const object of meshes) {
      const reflected = object.matrixWorld.determinant() < 0;
      const parts = prepared.get(object) ?? [object];
      for (const part of parts) {
        const geometry = reflected ? copyGeometry(part.geometry, true, reflectedCopies)
          : part.geometry.getAttribute('normal') ? part.geometry : copyGeometry(part.geometry, false, copies);
        const mesh = new Mesh(geometry, part.material);
        mesh.matrixAutoUpdate = false;
        mesh.matrix.copy(object.matrixWorld);
        // Перенос отражения в вершины сохраняет итоговое положение без отрицательного масштаба USDZ.
        if (reflected) mesh.matrix.multiply(reflection);
        scene.add(mesh);
      }
    }
    if (!scene.children.length) throw new Error('В модели нет видимых деталей для Quick Look.');
    scene.updateMatrixWorld(true);
    const bytes = await new USDZExporter().parseAsync(scene, {
      quickLookCompatible: true, maxTextureSize: baker.maxTextureSize(),
    });
    signal.throwIfAborted();
    const { buffer, byteOffset, byteLength } = bytes;
    const data = buffer instanceof ArrayBuffer && !byteOffset && buffer.byteLength === byteLength ? buffer : Uint8Array.from(bytes);
    return new Blob([data], { type: usdzMediaType });
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    for (const geometry of copies.values()) geometry.dispose();
    for (const geometry of reflectedCopies.values()) geometry.dispose();
    baker.dispose();
  }
}
