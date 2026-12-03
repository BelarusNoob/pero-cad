import * as T from 'three';

export const opaqueBatchSourceLayer = 1;
const minSources = 4;
const maxTriangles = 100;
const maxBytes = 6 * 1024 * 1024;
const maxUint16Vertices = 0xffff;

type Candidate = { mesh: T.Mesh; material: T.MeshStandardMaterial; position: Float32Array; normal: Float32Array;
  uv?: Float32Array; transform: T.Matrix4; normalTransform: T.Matrix3 };
type Source = { mesh: T.Mesh; geometry: T.BufferGeometry; layerMask: number; start: number; count: number;
  active: boolean; batch: Batch };
type Batch = { mesh: T.Mesh<T.BufferGeometry, T.MeshStandardMaterial>; sources: Source[]; index: T.BufferAttribute;
  indices: Uint16Array | Uint32Array; dirty: boolean };

export interface ViewerOpaqueBatches {
  setEnabled(enabled: boolean): void;
  update(mesh: T.Mesh): void;
  flush(): void;
  close(): void;
}

function supportsMaterial(material: T.Material | T.Material[]): material is T.MeshStandardMaterial {
  return material instanceof T.MeshStandardMaterial && material.type === 'MeshStandardMaterial' && material.visible &&
    !material.transparent && material.opacity === 1 && material.blending === T.NormalBlending && material.colorWrite &&
    material.depthTest && material.depthWrite && material.depthFunc === T.LessEqualDepth && !material.stencilWrite &&
    !material.alphaTest && !material.alphaHash && !material.alphaMap && !material.alphaToCoverage && !material.wireframe &&
    !material.vertexColors &&
    !material.displacementMap && !(material.normalMap && material.normalMapType === T.ObjectSpaceNormalMap) &&
    !material.clippingPlanes?.length && material.onBeforeCompile === T.Material.prototype.onBeforeCompile &&
    material.onBeforeRender === T.Material.prototype.onBeforeRender && material.customProgramCacheKey === T.Material.prototype.customProgramCacheKey;
}

function floatAttribute(attribute: T.BufferAttribute | T.InterleavedBufferAttribute | undefined, size: number) {
  if (attribute instanceof T.BufferAttribute && !(attribute instanceof T.InstancedBufferAttribute) &&
      !attribute.normalized && attribute.itemSize === size && attribute.gpuType === T.FloatType &&
      attribute.array instanceof Float32Array && attribute.array.length === attribute.count * size) return attribute.array;
}

function insideParent(mesh: T.Mesh, parent: T.Object3D, requireVisible: boolean) {
  for (let node: T.Object3D | null = mesh; node !== parent; node = node.parent) {
    if (!node || node instanceof T.LOD || node.renderOrder !== 0 || requireVisible && !node.visible) return false;
  }
  return true;
}

const finiteFloat = (value: number) => Number.isFinite(Math.fround(value));

function affine(matrix: T.Matrix4) {
  const e = matrix.elements;
  return e.every(finiteFloat) && e[3] === 0 && e[7] === 0 && e[11] === 0 && Math.abs(e[15] - 1) < 1e-10;
}

function supportedMesh(mesh: T.Mesh, parent: T.Object3D, fromWorld: T.Matrix4): Candidate | undefined {
  const { material, geometry } = mesh;
  if (mesh.constructor !== T.Mesh || mesh.layers.mask !== 1 || mesh.castShadow || mesh.receiveShadow ||
      mesh.onBeforeRender !== T.Object3D.prototype.onBeforeRender || mesh.onAfterRender !== T.Object3D.prototype.onAfterRender ||
      !supportsMaterial(material) || !insideParent(mesh, parent, false) || geometry instanceof T.InstancedBufferGeometry ||
      geometry.index || geometry.groups.length || Object.keys(geometry.morphAttributes).length || mesh.morphTargetInfluences?.length) return;

  const attributes = geometry.attributes;
  const position = floatAttribute(attributes.position, 3), normal = floatAttribute(attributes.normal, 3);
  const uv = floatAttribute(attributes.uv, 2);
  if (!position || !normal || !position.length || position.length % 9 || position.length >= maxTriangles * 9 ||
      normal.length !== position.length || Object.keys(attributes).length !== (uv ? 3 : 2) ||
      (uv && uv.length !== position.length / 3 * 2) ||
      geometry.drawRange.start !== 0 || ![Infinity, position.length / 3].includes(geometry.drawRange.count)) return;

  const transform = new T.Matrix4().multiplyMatrices(fromWorld, mesh.matrixWorld);
  if (!affine(transform) || !(transform.determinant() > 0)) return;
  const normalTransform = new T.Matrix3().getNormalMatrix(transform);
  if (!normalTransform.elements.every(finiteFloat) || !normal.every(Number.isFinite) || (uv && !uv.every(Number.isFinite))) return;
  const bound = position.reduce((maximum, value) => Math.max(maximum, Math.abs(value)), 0);
  const e = transform.elements;
  if (![0, 1, 2].every(row => finiteFloat((bound * (Math.abs(e[row]) + Math.abs(e[row + 4]) + Math.abs(e[row + 8])) +
      Math.abs(e[row + 12])) / e[15]))) return;
  return { mesh, material, position, normal, uv, transform, normalTransform };
}

function createBatch(candidates: readonly Candidate[], vertices: number): Batch {
  const positions = new Float32Array(vertices * 3);
  const normals = new Float32Array(vertices * 3);
  const uvs = candidates[0].uv ? new Float32Array(vertices * 2) : undefined;
  const indices = vertices <= maxUint16Vertices ? new Uint16Array(vertices) : new Uint32Array(vertices);
  const index = new T.BufferAttribute(indices, 1).setUsage(T.DynamicDrawUsage);
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new T.BufferAttribute(normals, 3));
  if (uvs) geometry.setAttribute('uv', new T.BufferAttribute(uvs, 2));
  geometry.setIndex(index);
  geometry.setDrawRange(0, 0);
  const mesh = new T.Mesh(geometry, candidates[0].material);
  mesh.visible = false;
  const batch: Batch = { mesh, sources: [], index, indices, dirty: false };
  const point = new T.Vector3();
  let start = 0;
  for (const candidate of candidates) {
    const count = candidate.position.length / 3;
    for (let offset = 0; offset < candidate.position.length; offset += 3) {
      const target = start * 3 + offset;
      point.fromArray(candidate.position, offset).applyMatrix4(candidate.transform).toArray(positions, target);
      point.fromArray(candidate.normal, offset).applyNormalMatrix(candidate.normalTransform).toArray(normals, target);
    }
    if (uvs && candidate.uv) uvs.set(candidate.uv, start * 2);
    batch.sources.push({ mesh: candidate.mesh, geometry: candidate.mesh.geometry, layerMask: candidate.mesh.layers.mask,
      start, count, active: false, batch });
    start += count;
  }
  geometry.computeBoundingSphere();
  return batch;
}

export function createViewerOpaqueBatches(parent: T.Object3D, meshes: readonly T.Mesh[]): ViewerOpaqueBatches | undefined {
  if (meshes.length < minSources || parent instanceof T.LOD || parent.renderOrder !== 0) return;
  parent.updateWorldMatrix(true, true);
  if (!affine(parent.matrixWorld) || !parent.matrixWorld.determinant()) return;
  const fromWorld = parent.matrixWorld.clone().invert();
  const materials = new Map<T.MeshStandardMaterial, Map<boolean, Candidate[]>>();
  for (const mesh of new Set(meshes)) {
    const candidate = supportedMesh(mesh, parent, fromWorld);
    if (!candidate) continue;
    const withUv = !!candidate.uv;
    const layouts = materials.get(candidate.material) ?? new Map<boolean, Candidate[]>();
    const group = layouts.get(withUv) ?? [];
    group.push(candidate);
    layouts.set(withUv, group);
    materials.set(candidate.material, layouts);
  }
  const batches: Batch[] = [];
  const sources = new Map<T.Mesh, Source>();
  let available = maxBytes;
  for (const layouts of materials.values()) for (const [withUv, group] of layouts) {
    const vertexBytes = (withUv ? 8 : 6) * Float32Array.BYTES_PER_ELEMENT;
    let vertices = 0, bytes = 0, count = 0;
    for (const candidate of group) {
      const next = vertices + candidate.position.length / 3;
      const nextBytes = next * (vertexBytes + (next <= maxUint16Vertices ? 2 : 4));
      if (nextBytes > available) break;
      vertices = next;
      bytes = nextBytes;
      count++;
    }
    if (count < minSources) continue;
    const batch = createBatch(group.slice(0, count), vertices);
    batches.push(batch);
    parent.add(batch.mesh);
    available -= bytes;
    for (const source of batch.sources) sources.set(source.mesh, source);
  }
  if (!batches.length) return;

  let enabled = false;
  let closed = false;
  function updateSource(source: Source) {
    const { mesh, batch } = source;
    const active = enabled && mesh.geometry === source.geometry && mesh.material === batch.mesh.material && insideParent(mesh, parent, true);
    if (active === source.active) return;
    source.active = active;
    if (active) mesh.layers.set(opaqueBatchSourceLayer);
    else mesh.layers.mask = source.layerMask;
    batch.dirty = true;
  }

  return {
    setEnabled(next) {
      if (closed || next === enabled) return;
      enabled = next;
      for (const batch of batches) {
        if (!enabled) batch.mesh.visible = false;
        for (const source of batch.sources) updateSource(source);
      }
    },
    update(mesh) {
      const source = sources.get(mesh);
      if (source) updateSource(source);
    },
    flush() {
      if (!enabled || closed) return;
      for (const batch of batches) {
        if (!batch.dirty) continue;
        let count = 0;
        for (const source of batch.sources) if (source.active) {
          const end = source.start + source.count;
          for (let vertex = source.start; vertex < end; vertex++) batch.indices[count++] = vertex;
        }
        if (count) {
          batch.index.clearUpdateRanges();
          batch.index.addUpdateRange(0, count);
          batch.index.needsUpdate = true;
        }
        batch.mesh.geometry.setDrawRange(0, count);
        batch.mesh.visible = count > 0;
        batch.dirty = false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      for (const source of sources.values()) source.mesh.layers.mask = source.layerMask;
      for (const batch of batches) {
        batch.mesh.removeFromParent();
        batch.mesh.geometry.dispose();
      }
      sources.clear();
      batches.length = 0;
    },
  };
}
