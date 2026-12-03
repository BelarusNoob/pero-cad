import { BufferAttribute, Group, LoadingManager, RepeatWrapping, SRGBColorSpace, Texture, TextureLoader } from 'three';
import type { BufferGeometry, LineSegments, Material, Mesh, Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { applyGlbProjectiveTextures } from './three-projective-texture';
import type { Vec3 } from './types';

export interface CameraAngle {
  direction: Vec3;
  up: Vec3;
}

export function isPrimaryGlbPrimitive(gltf: GLTF, mesh: Mesh): boolean {
  // В GLB PERO примитив с индексом 0 содержит основную поверхность детали.
  // Загрузчик Three.js хранит индекс каждой отдельной сетки в ассоциациях.
  const reference = gltf.parser.associations.get(mesh);
  return !!reference && 'primitives' in reference && reference.primitives === 0;
}

export type GlbNativeEdges = ReadonlyMap<Object3D, BufferAttribute | null>;

const maxNativeGlbBytes = 96 * 1024 * 1024;
const nativePositionBytes = Float32Array.BYTES_PER_ELEMENT * 3;

function invalidNativeEdges(): never {
  throw new Error('В GLB повреждены данные нативных рёбер.');
}

function indexValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function nativeEdgeCount(gltf: GLTF, index: number) {
  const document = gltf.parser.json;
  const accessor = Array.isArray(document?.accessors) ? document.accessors[index] : undefined;
  if (!accessor || accessor.componentType !== 5126 || accessor.type !== 'VEC3' ||
      !indexValue(accessor.count) || accessor.count < 2 || accessor.count % 2 !== 0 ||
      accessor.count * nativePositionBytes > maxNativeGlbBytes || accessor.sparse !== undefined ||
      accessor.normalized !== undefined && accessor.normalized !== false || !indexValue(accessor.bufferView)) invalidNativeEdges();
  const view = Array.isArray(document.bufferViews) ? document.bufferViews[accessor.bufferView] : undefined;
  const buffer = Array.isArray(document.buffers) ? document.buffers[0] : undefined;
  const inView = accessor.byteOffset === undefined ? 0 : accessor.byteOffset;
  const inBuffer = view?.byteOffset === undefined ? 0 : view.byteOffset;
  // Рёбра PERO хранятся в плотно упакованном BIN самого GLB, без загрузки отдельных файлов.
  if (!view || view.buffer !== 0 || view.extensions !== undefined ||
      view.byteStride !== undefined && view.byteStride !== nativePositionBytes ||
      !buffer || buffer.uri !== undefined || !indexValue(buffer.byteLength) || buffer.byteLength > maxNativeGlbBytes ||
      !indexValue(view.byteLength) || !indexValue(inView) || !indexValue(inBuffer) || inView % 4 !== 0 || inBuffer % 4 !== 0 ||
      inBuffer + view.byteLength > buffer.byteLength || inView + accessor.count * nativePositionBytes > view.byteLength) invalidNativeEdges();
  return accessor.count;
}

export async function readGlbNativeEdges(gltf: GLTF, signal: AbortSignal): Promise<GlbNativeEdges> {
  signal.throwIfAborted();
  const nodes = new Map<Object3D, number | null>();
  const parts = new Set<string>();
  gltf.scene.traverse(node => {
    if (!Object.hasOwn(node.userData, 'peroNativeEdges')) return;
    const id: unknown = node.userData.partId;
    const index: unknown = node.userData.peroNativeEdges;
    if (typeof id !== 'string' || !id || parts.has(id) || index !== null && !indexValue(index)) invalidNativeEdges();
    parts.add(id);
    nodes.set(node, index);
  });
  const native = new Map<Object3D, BufferAttribute | null>();
  const attributes = new Map<number, BufferAttribute>();
  for (const [node, index] of nodes) {
    if (index === null) { native.set(node, null); continue; }
    signal.throwIfAborted();
    let attribute = attributes.get(index);
    if (!attribute) {
      const count = nativeEdgeCount(gltf, index);
      const read: unknown = await gltf.parser.getDependency('accessor', index);
      signal.throwIfAborted();
      if (!(read instanceof BufferAttribute) || !(read.array instanceof Float32Array) || read.itemSize !== 3 ||
          read.count !== count || read.normalized || !read.array.every(Number.isFinite)) invalidNativeEdges();
      attribute = read;
      attributes.set(index, attribute);
    }
    native.set(node, attribute);
  }
  return native;
}

const reviewTextureLoader = new TextureLoader();

export async function loadReviewTexture(url: string): Promise<Texture | undefined> {
  const address = new URL(url);
  if (address.protocol !== 'blob:' || address.origin !== window.location.origin) return;
  const texture = await reviewTextureLoader.loadAsync(address.href);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  texture.flipY = false;
  texture.needsUpdate = true;
  return texture;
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
  const asset = await new GLTFLoader(manager).parseAsync(bytes, base.href);
  const roots = [...new Set([asset.scene, ...asset.scenes])];
  try {
    signal.throwIfAborted();
    applyGlbProjectiveTextures(roots);
    return asset;
  } catch (error) {
    disposeScene(new Group().add(...roots));
    throw error;
  }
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
