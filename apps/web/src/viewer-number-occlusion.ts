import * as T from 'three';
import { opaqueBatchSourceLayer } from './viewer-opaque-batches';

const axes = ['x', 'y', 'z'] as const;
const maxMeshes = 16_384;
const maxBoxesPerFrame = 128;
const maxSplitsPerFrame = 32;
const maxSplitEntriesPerFrame = 2048;
const splitChunk = 256;
const frameBudgetMs = 1.5;
const leafSize = 8;
const maxBoxesPerRay = 256;
const maxTrianglesPerRay = 2048;
const maxTrianglesPerMesh = 1024;
const maxGroupsPerMesh = 64;
const maxVerticesWithoutBox = 512;
const sourceMask = 1 << opaqueBatchSourceLayer;
const { raycast: standardRaycast, getVertexPosition: standardVertexPosition } = T.Mesh.prototype;
const { onBeforeRender, onAfterRender } = T.Object3D.prototype;

type Camera = T.PerspectiveCamera | T.OrthographicCamera;
type Position = T.BufferAttribute | T.InterleavedBufferAttribute;
type MeshSource = { id: string; mesh: T.Mesh };
type GeometryState = MeshSource & { geometry: T.BufferGeometry; position: Position; positionVersion: number;
  index: T.BufferAttribute | null; indexVersion: number | undefined };
type Occluder = GeometryState & { box: T.Box3 };
type PartBox = { box: T.Box3; members: GeometryState[]; complete: boolean };
type BoundsNode = { box: T.Box3; start: number; end: number; left?: BoundsNode; right?: BoundsNode };
type Split = { node: BoundsNode; axis: typeof axes[number]; pivot: number; next: number; middle: number;
  left: T.Box3; right: T.Box3; collecting: boolean };

function version(position: Position) {
  return position instanceof T.InterleavedBufferAttribute ? position.data.version : position.version;
}

function standardMesh(mesh: T.Mesh) {
  return mesh.constructor === T.Mesh && mesh.raycast === standardRaycast && mesh.getVertexPosition === standardVertexPosition &&
    mesh.onBeforeRender === onBeforeRender && mesh.onAfterRender === onAfterRender && !Object.hasOwn(mesh, '_computeIntersections') &&
    !mesh.morphTargetInfluences?.length && !mesh.geometry.morphAttributes.position?.length && !(mesh.geometry instanceof T.InstancedBufferGeometry);
}

function geometryState({ id, mesh }: MeshSource): GeometryState | undefined {
  if (!standardMesh(mesh)) return;
  const { geometry, matrixWorld } = mesh;
  const position = geometry.getAttribute('position');
  if (!(position instanceof T.BufferAttribute || position instanceof T.InterleavedBufferAttribute) ||
      position instanceof T.InstancedBufferAttribute || position.itemSize !== 3 || !Number.isInteger(position.count) || position.count < 1) return;
  const elements = matrixWorld.elements;
  if (!elements.every(Number.isFinite) || elements[3] || elements[7] || elements[11] || elements[15] !== 1) return;
  const determinant = matrixWorld.determinant();
  if (!Number.isFinite(determinant) || determinant === 0) return;
  return { id, mesh, geometry, position, positionVersion: version(position), index: geometry.index, indexVersion: geometry.index?.version };
}

function current(state: GeometryState) {
  const { mesh, geometry, position, positionVersion, index, indexVersion } = state;
  return mesh.geometry === geometry && standardMesh(mesh) && geometry.getAttribute('position') === position && version(position) === positionVersion &&
    geometry.index === index && index?.version === indexVersion;
}

function worldBox(state: GeometryState, box: T.Box3, vertex: T.Vector3) {
  const { geometry, position, mesh } = state;
  if (geometry.boundingBox) box.copy(geometry.boundingBox);
  else {
    if (position.count > maxVerticesWithoutBox) return false;
    box.makeEmpty();
    for (let index = 0; index < position.count; index++) box.expandByPoint(vertex.fromBufferAttribute(position, index));
  }
  if (box.isEmpty()) return false;
  box.applyMatrix4(mesh.matrixWorld);
  return axes.every(axis => Number.isFinite(box.min[axis]) && Number.isFinite(box.max[axis]));
}

function visible(mesh: T.Mesh) {
  for (let node: T.Object3D | null = mesh; node; node = node.parent) if (!node.visible || node instanceof T.LOD) return false;
  return true;
}

function opaque(material: T.Material) {
  return (material instanceof T.MeshStandardMaterial || material instanceof T.MeshBasicMaterial) &&
    !(material instanceof T.MeshPhysicalMaterial && material.transmission !== 0) &&
    !(material instanceof T.MeshStandardMaterial && material.displacementMap) &&
    material.visible && !material.transparent && material.opacity === 1 && material.colorWrite &&
    material.depthWrite && material.depthTest && material.depthFunc === T.LessEqualDepth && material.blending === T.NormalBlending &&
    !material.alphaMap && !material.alphaTest && !material.alphaHash && !material.alphaToCoverage &&
    !material.wireframe && !material.stencilWrite && !material.clippingPlanes?.length &&
    (!material.polygonOffset || (material.polygonOffsetFactor === 1 && material.polygonOffsetUnits === 1)) &&
    material.onBeforeCompile === T.Material.prototype.onBeforeCompile && material.onBeforeRender === T.Material.prototype.onBeforeRender;
}

function wholeTriangles(count: number) {
  return Number.isSafeInteger(count) && count >= 0 && count % 3 === 0;
}

function raycastWork({ mesh, geometry, position, index }: Occluder): number {
  const { material } = mesh;
  const { start, count } = geometry.drawRange;
  if (!wholeTriangles(start) || !(count === Infinity || wholeTriangles(count))) return 0;
  const end = Math.min(index?.count ?? position.count, start + count);
  if (end <= start) return 0;

  let triangles = (end - start) / 3;
  if (Array.isArray(material)) {
    if (geometry.groups.length > maxGroupsPerMesh) return 0;
    let hasOpaque = false;
    triangles = 0;
    for (const group of geometry.groups) {
      const paint = group.materialIndex === undefined ? undefined : material[group.materialIndex];
      if (!paint || !wholeTriangles(group.start) || !wholeTriangles(group.count)) return 0;
      const length = Math.min(end, group.start + group.count) - Math.max(start, group.start);
      if (length <= 0) continue;
      triangles += length / 3;
      hasOpaque ||= opaque(paint);
    }
    if (!hasOpaque) return 0;
  } else if (!opaque(material)) return 0;
  // Three.js при первом raycast может просканировать вершины и для своей сферы.
  return triangles + (geometry.boundingSphere === null ? Math.ceil(position.count / 3) : 0);
}

function startSplit(node: BoundsNode): Split {
  const { box, start } = node;
  const width = box.max.x - box.min.x, height = box.max.y - box.min.y, depth = box.max.z - box.min.z;
  const axis = width >= height && width >= depth ? 'x' : height >= depth ? 'y' : 'z';
  return { node, axis, pivot: box.min[axis] + box.max[axis], next: start, middle: start,
    left: new T.Box3(), right: new T.Box3(), collecting: false };
}

function advanceSplit(split: Split, meshes: Occluder[], count: number) {
  const { node, axis, pivot, left, right, collecting } = split;
  const end = Math.min(split.next + count, node.end);
  const processed = end - split.next;
  while (split.next < end) {
    const at = split.next++;
    const candidate = meshes[at];
    if (collecting) {
      (at < split.middle ? left : right).union(candidate.box);
    } else if (candidate.box.min[axis] + candidate.box.max[axis] < pivot) {
      meshes[at] = meshes[split.middle];
      meshes[split.middle++] = candidate;
      left.union(candidate.box);
    } else {
      right.union(candidate.box);
    }
  }
  // Резервный сбалансированный разрез ограничивает глубину и при совпадающих габаритах.
  if (end === node.end && !collecting && Math.min(split.middle - node.start, end - split.middle) < (end - node.start) / 8) {
    split.collecting = true;
    split.middle = Math.floor((node.start + end) / 2);
    split.next = node.start;
    left.makeEmpty();
    right.makeEmpty();
  }
  return processed;
}

function rayEntry(ray: T.Ray, box: T.Box3, near: number, far: number) {
  for (const axis of axes) {
    const origin = ray.origin[axis], direction = ray.direction[axis];
    if (direction === 0) {
      if (origin < box.min[axis] || origin > box.max[axis]) return Infinity;
      continue;
    }
    const a = (box.min[axis] - origin) / direction, b = (box.max[axis] - origin) / direction;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (near > far) return Infinity;
  }
  return near;
}

export function createViewerNumberOcclusion(meshes: readonly MeshSource[], isBatchedSource?: (mesh: T.Mesh) => boolean) {
  const parts = new Map<string, PartBox>();
  const occluders: Occluder[] = [];
  const work: BoundsNode[] = [];
  const overall = new T.Box3(), scratch = new T.Box3();
  const vertex = new T.Vector3(), coords = new T.Vector2(), raycaster = new T.Raycaster();
  const stack: BoundsNode[] = [], hits: T.Intersection[] = [];
  let nextMesh = 0;
  let root: BoundsNode | undefined;
  let splitting: Split | undefined;
  let ready = meshes.length > maxMeshes;

  return {
    prepareFrame(): boolean {
      if (ready) return true;
      const deadline = performance.now() + frameBudgetMs;
      const end = Math.min(meshes.length, nextMesh + maxBoxesPerFrame);
      while (nextMesh < end) {
        const source = meshes[nextMesh++];
        let part = parts.get(source.id);
        if (!part) {
          part = { box: new T.Box3(), members: [], complete: true };
          parts.set(source.id, part);
        }
        const state = geometryState(source);
        if (state && worldBox(state, scratch, vertex)) {
          part.box.union(scratch);
          part.members.push(state);
          const count = state.index?.count ?? state.position.count;
          if (wholeTriangles(count) && count / 3 <= maxTrianglesPerMesh) {
            overall.union(scratch);
            occluders.push({ ...state, box: scratch.clone() });
          }
        } else part.complete = false;
        if (performance.now() >= deadline) break;
      }
      if (nextMesh < meshes.length) return false;
      if (!root && occluders.length) {
        root = { box: overall, start: 0, end: occluders.length };
        if (occluders.length > leafSize) work.push(root);
      }
      let splitEntries = maxSplitEntriesPerFrame;
      let splits = maxSplitsPerFrame;
      while ((splitting || work.length) && splitEntries > 0 && splits > 0 && performance.now() < deadline) {
        splitting ??= startSplit(work.pop()!);
        splitEntries -= advanceSplit(splitting, occluders, Math.min(splitChunk, splitEntries));
        const { node, next, middle, left, right } = splitting;
        if (next < node.end) continue;
        node.left = { box: left, start: node.start, end: middle };
        node.right = { box: right, start: middle, end: node.end };
        for (const child of [node.left, node.right]) if (child.end - child.start > leafSize) work.push(child);
        splitting = undefined;
        splits--;
      }
      ready = !splitting && work.length === 0;
      return ready;
    },
    isHidden(id: string, x: number, y: number, camera: Camera, width: number, height: number): boolean {
      const part = parts.get(id);
      if (!ready || !root || !part?.complete || !part.members.every(current) || !Number.isFinite(camera.near + camera.far) ||
          ![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 || x < 0 || x > width || y < 0 || y > height) return false;
      coords.set(2 * x / width - 1, 1 - 2 * y / height);
      raycaster.setFromCamera(coords, camera);
      const ray = raycaster.ray;
      const m = camera.matrixWorldInverse.elements;
      const depth = -(m[2] * ray.origin.x + m[6] * ray.origin.y + m[10] * ray.origin.z + m[14]);
      const perMetre = -(m[2] * ray.direction.x + m[6] * ray.direction.y + m[10] * ray.direction.z);
      if (!(perMetre > 0) || !Number.isFinite(depth + perMetre)) return false;
      const near = Math.max(0, (camera.near - depth) / perMetre);
      const far = (camera.far - depth) / perMetre;
      const own = rayEntry(ray, part.box, 0, far);
      if (!Number.isFinite(own)) return false;
      // Зазор исключает почти совпадающие поверхности и погрешность преобразования.
      const margin = Math.max(.0001, own * .00001);
      raycaster.near = near + margin;
      raycaster.far = own - margin;
      if (!(raycaster.far > raycaster.near)) return false;

      const distance = (box: T.Box3) => rayEntry(ray, box, raycaster.near, raycaster.far);
      stack.length = 0;
      if (distance(root.box) === Infinity) return false;
      stack.push(root);
      let boxesLeft = maxBoxesPerRay, trianglesLeft = maxTrianglesPerRay;
      while (stack.length && boxesLeft >= 2 && trianglesLeft > 0) {
        const node = stack.pop()!;
        if (node.left && node.right) {
          boxesLeft -= 2;
          const left = distance(node.left.box), right = distance(node.right.box);
          if (left <= right) {
            if (right < Infinity) stack.push(node.right);
            if (left < Infinity) stack.push(node.left);
          } else {
            if (left < Infinity) stack.push(node.left);
            if (right < Infinity) stack.push(node.right);
          }
          continue;
        }
        for (let at = node.start; at < node.end && boxesLeft > 0 && trianglesLeft > 0; at++) {
          const candidate = occluders[at];
          const { mesh } = candidate;
          boxesLeft--;
          if (candidate.id === id || distance(candidate.box) === Infinity || !current(candidate) || !visible(mesh)) continue;
          const batched = mesh.layers.mask === sourceMask && (camera.layers.mask & 1) && isBatchedSource?.(mesh);
          if (!camera.layers.test(mesh.layers) && !batched) continue;
          const cost = raycastWork(candidate);
          if (!cost || cost > trianglesLeft) continue;
          trianglesLeft -= cost;
          hits.length = 0;
          mesh.raycast(raycaster, hits);
          if (hits.some(hit => opaque(Array.isArray(mesh.material) ? mesh.material[hit.face!.materialIndex] : mesh.material))) return true;
        }
      }
      return false;
    },
  };
}
