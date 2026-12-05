import * as T from 'three';

export const opaqueBatchSourceLayer = 1;
const minSources = 4;
const maxTriangles = 100;
const maxBytes = 6 * 1024 * 1024;
const maxUint16Vertices = 0xffff;
const instanceMatrixBytes = 16 * Float32Array.BYTES_PER_ELEMENT;

type GeometryLayout = { position: Float32Array; normal: Float32Array; uv?: Float32Array; bound: number };
type Candidate = Omit<GeometryLayout, 'bound'> & { mesh: T.Mesh; material: T.MeshStandardMaterial;
  transform: T.Matrix4; normalTransform: T.Matrix3 };
type SourceState = { mesh: T.Mesh; geometry: T.BufferGeometry; layerMask: number; active: boolean };
type MergedSource = SourceState & { start: number; count: number; batch: MergedBatch };
type InstanceSource = SourceState & { transform: T.Matrix4; bounds: T.Sphere; batch: InstanceBatch };
type Source = MergedSource | InstanceSource;
type MergedBatch = { kind: 'merged'; mesh: T.Mesh<T.BufferGeometry, T.MeshStandardMaterial>; sources: MergedSource[];
  index: T.BufferAttribute; indices: Uint16Array | Uint32Array; dirty: boolean };
type InstanceBatch = { kind: 'instanced'; mesh: T.InstancedMesh<T.BufferGeometry, T.MeshStandardMaterial>;
  sources: InstanceSource[]; slots: InstanceSource[]; modelBounds: T.Sphere };
type Batch = MergedBatch | InstanceBatch;

export interface ViewerOpaqueBatches {
  readonly sourceLayerVersion: number;
  setEnabled(enabled: boolean): void;
  setReceiveShadow(receive: boolean): void;
  update(mesh: T.Mesh): void;
  flush(camera?: T.Camera): void;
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

function insideParent(mesh: T.Mesh, parent: T.Object3D, requireVisible: boolean, requireStatic = false) {
  for (let node: T.Object3D | null = mesh; node !== parent; node = node.parent) {
    if (!node || node instanceof T.LOD || node.renderOrder !== 0 || requireVisible && !node.visible ||
        requireStatic && node.matrixAutoUpdate) return false;
  }
  return true;
}

const finiteFloat = (value: number) => Number.isFinite(Math.fround(value));

function affine(matrix: T.Matrix4) {
  const e = matrix.elements;
  return e.every(finiteFloat) && e[3] === 0 && e[7] === 0 && e[11] === 0 && Math.abs(e[15] - 1) < 1e-10;
}

function geometryLayout(geometry: T.BufferGeometry): GeometryLayout | undefined {
  if (geometry instanceof T.InstancedBufferGeometry || geometry.index || geometry.groups.length ||
      Object.keys(geometry.morphAttributes).length) return;
  const attributes = geometry.attributes;
  const position = floatAttribute(attributes.position, 3), normal = floatAttribute(attributes.normal, 3);
  const uv = floatAttribute(attributes.uv, 2);
  if (!position || !normal || !position.length || position.length % 9 ||
      normal.length !== position.length || Object.keys(attributes).length !== (uv ? 3 : 2) ||
      (uv && uv.length !== position.length / 3 * 2) ||
      geometry.drawRange.start !== 0 || ![Infinity, position.length / 3].includes(geometry.drawRange.count) ||
      !normal.every(Number.isFinite) || (uv && !uv.every(Number.isFinite))) return;
  const bound = position.reduce((maximum, value) => Math.max(maximum, Math.abs(value)), 0);
  return { position, normal, uv, bound };
}

function supportedMesh(mesh: T.Mesh, parent: T.Object3D, fromWorld: T.Matrix4,
  sharedLayout?: GeometryLayout): Candidate | undefined {
  const { material, geometry } = mesh;
  if (mesh.constructor !== T.Mesh || mesh.layers.mask !== 1 || mesh.castShadow || mesh.receiveShadow ||
      mesh.onBeforeRender !== T.Object3D.prototype.onBeforeRender || mesh.onAfterRender !== T.Object3D.prototype.onAfterRender ||
      !supportsMaterial(material) || !insideParent(mesh, parent, false, sharedLayout !== undefined) ||
      mesh.morphTargetInfluences?.length) return;
  const layout = sharedLayout ?? geometryLayout(geometry);
  if (!layout) return;
  const transform = new T.Matrix4().multiplyMatrices(fromWorld, mesh.matrixWorld);
  if (!affine(transform) || !(transform.determinant() > 0)) return;
  const normalTransform = new T.Matrix3().getNormalMatrix(transform);
  if (!normalTransform.elements.every(finiteFloat)) return;
  const { position, normal, uv, bound } = layout;
  const e = transform.elements;
  if (![0, 1, 2].every(row => finiteFloat((bound * (Math.abs(e[row]) + Math.abs(e[row + 4]) + Math.abs(e[row + 8])) +
      Math.abs(e[row + 12])) / e[15]))) return;
  return { position, normal, uv, mesh, material, transform, normalTransform };
}

function supportsInstanceTransform(transform: T.Matrix4) {
  // Шейдер Three.js корректирует нормали экземпляра по длинам ортогональных осей.
  const x = new T.Vector3().setFromMatrixColumn(transform, 0);
  const y = new T.Vector3().setFromMatrixColumn(transform, 1);
  const z = new T.Vector3().setFromMatrixColumn(transform, 2);
  if (![x, y, z].every(axis => {
    const lengthSq = Math.fround(axis.lengthSq());
    return Number.isFinite(lengthSq) && lengthSq > 0;
  })) return false;
  x.normalize();
  y.normalize();
  z.normalize();
  return Math.abs(x.dot(y)) <= 1e-8 && Math.abs(y.dot(z)) <= 1e-8 && Math.abs(z.dot(x)) <= 1e-8;
}

function createBatch(candidates: readonly Candidate[], vertices: number): MergedBatch {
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
  const batch: MergedBatch = { kind: 'merged', mesh, sources: [], index, indices, dirty: false };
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

function createInstanceBatch(candidates: readonly Candidate[]): InstanceBatch | undefined {
  const { mesh: original, material } = candidates[0];
  const { geometry } = original;
  if (geometry.boundingSphere === null) geometry.computeBoundingSphere();
  const sphere = geometry.boundingSphere;
  if (!sphere || !Number.isFinite(sphere.radius) || sphere.radius < 0 ||
      !sphere.center.toArray().every(Number.isFinite)) return;
  const mesh = new T.InstancedMesh(geometry, material, candidates.length);
  mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  // Отсечение делается по исходным экземплярам до отправки буфера в WebGL.
  mesh.frustumCulled = false;
  mesh.count = 0;
  mesh.visible = false;
  const batch: InstanceBatch = { kind: 'instanced', mesh, sources: [], slots: [], modelBounds: sphere.clone() };
  for (const candidate of candidates) {
    batch.sources.push({ mesh: candidate.mesh, geometry, layerMask: candidate.mesh.layers.mask, transform: candidate.transform,
      bounds: sphere.clone().applyMatrix4(candidate.mesh.matrixWorld), active: false, batch });
  }
  return batch;
}

export function createViewerOpaqueBatches(parent: T.Object3D, meshes: readonly T.Mesh[]): ViewerOpaqueBatches | undefined {
  if (meshes.length < minSources || parent instanceof T.LOD || parent.renderOrder !== 0) return;
  parent.updateWorldMatrix(true, true);
  if (!affine(parent.matrixWorld) || !parent.matrixWorld.determinant()) return;
  const fromWorld = parent.matrixWorld.clone().invert();
  const materials = new Map<T.MeshStandardMaterial, Map<boolean, Candidate[]>>();
  const largeMeshes = new Map<T.BufferGeometry, Map<T.Material, T.Mesh[]>>();
  for (const mesh of new Set(meshes)) {
    if ((mesh.geometry.getAttribute('position')?.count ?? 0) >= maxTriangles * 3) {
      if (Array.isArray(mesh.material)) continue;
      const byMaterial = largeMeshes.get(mesh.geometry) ?? new Map<T.Material, T.Mesh[]>();
      const group = byMaterial.get(mesh.material) ?? [];
      group.push(mesh);
      byMaterial.set(mesh.material, group);
      largeMeshes.set(mesh.geometry, byMaterial);
      continue;
    }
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
  const instanceBatches: InstanceBatch[] = [];
  for (const [geometry, byMaterial] of largeMeshes) {
    if (![...byMaterial.values()].some(group => group.length >= minSources)) continue;
    const layout = geometryLayout(geometry);
    if (!layout) continue;
    for (const group of byMaterial.values()) {
      if (group.length < minSources || available < minSources * instanceMatrixBytes) continue;
      const candidates: Candidate[] = [];
      const capacity = Math.floor(available / instanceMatrixBytes);
      for (const mesh of group) {
        const candidate = supportedMesh(mesh, parent, fromWorld, layout);
        if (candidate && supportsInstanceTransform(candidate.transform)) candidates.push(candidate);
        if (candidates.length === capacity) break;
      }
      if (candidates.length < minSources) continue;
      const batch = createInstanceBatch(candidates);
      if (!batch) continue;
      batches.push(batch);
      instanceBatches.push(batch);
      parent.add(batch.mesh);
      available -= candidates.length * instanceMatrixBytes;
      for (const source of batch.sources) sources.set(source.mesh, source);
    }
  }
  if (!batches.length) return;

  const frustum = new T.Frustum();
  const projection = new T.Matrix4();
  const instanceParentWorld = parent.matrixWorld.clone();
  const sourceWorld = new T.Matrix4();
  let enabled = false;
  let receiveShadow = false;
  let closed = false;
  let sourceLayerVersion = 0;
  function setSourceMask(source: Source, mask: number) {
    if (source.mesh.layers.mask === mask) return;
    source.mesh.layers.mask = mask;
    sourceLayerVersion++;
  }

  function updateSource(source: Source) {
    const { mesh, batch } = source;
    const active = enabled && mesh.geometry === source.geometry && mesh.material === batch.mesh.material && insideParent(mesh, parent, true);
    if (active === source.active) return;
    source.active = active;
    setSourceMask(source, active ? 1 << opaqueBatchSourceLayer : source.layerMask);
    if (batch.kind === 'merged') batch.dirty = true;
  }

  function instanceFrustum(camera: T.Camera) {
    camera.updateWorldMatrix(true, false);
    parent.updateWorldMatrix(true, false);
    if (!instanceParentWorld.equals(parent.matrixWorld)) {
      instanceParentWorld.copy(parent.matrixWorld);
      for (const batch of instanceBatches) for (const source of batch.sources) {
        sourceWorld.multiplyMatrices(instanceParentWorld, source.transform);
        source.bounds.copy(batch.modelBounds).applyMatrix4(sourceWorld);
      }
    }
    projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    return frustum.setFromProjectionMatrix(projection, camera.coordinateSystem);
  }

  function flushInstances(batch: InstanceBatch, frame?: T.Frustum) {
    let count = 0, changed = false;
    for (const source of batch.sources) {
      if (!source.active || (frame && source.mesh.frustumCulled && !frame.intersectsSphere(source.bounds))) continue;
      if (batch.slots[count] !== source) {
        batch.slots[count] = source;
        batch.mesh.setMatrixAt(count, source.transform);
        changed = true;
      }
      count++;
    }
    if (changed) batch.mesh.instanceMatrix.needsUpdate = true;
    batch.mesh.count = count;
    batch.mesh.visible = count > 0;
  }

  return {
    get sourceLayerVersion() { return sourceLayerVersion; },
    setEnabled(next) {
      if (closed || next === enabled) return;
      enabled = next;
      for (const batch of batches) {
        if (!enabled) batch.mesh.visible = false;
        for (const source of batch.sources) updateSource(source);
      }
    },
    setReceiveShadow(receive) {
      if (receive === receiveShadow) return;
      receiveShadow = receive;
      for (const batch of batches) batch.mesh.receiveShadow = receive;
    },
    update(mesh) {
      const source = sources.get(mesh);
      if (source) updateSource(source);
    },
    flush(camera) {
      if (!enabled || closed) return;
      const frame = camera && instanceBatches.length ? instanceFrustum(camera) : undefined;
      for (const batch of batches) {
        if (batch.kind === 'instanced') {
          flushInstances(batch, frame);
          continue;
        }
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
      for (const source of sources.values()) setSourceMask(source, source.layerMask);
      for (const batch of batches) {
        batch.mesh.removeFromParent();
        if (batch.kind === 'instanced') batch.mesh.dispose();
        else batch.mesh.geometry.dispose();
      }
      sources.clear();
      batches.length = 0;
      instanceBatches.length = 0;
    },
  };
}
