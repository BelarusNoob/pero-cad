import * as T from 'three';

const boxStride = 6;
const maxBoxesPerFrame = 128;
const frameBudgetMs = 1.5;
const maxVerticesWithoutBox = 512;
const { raycast: standardRaycast, getVertexPosition: standardVertexPosition } = T.Mesh.prototype;

function finiteBox({ min, max }: T.Box3) {
  return Number.isFinite(min.x) && Number.isFinite(min.y) && Number.isFinite(min.z) &&
    Number.isFinite(max.x) && Number.isFinite(max.y) && Number.isFinite(max.z) &&
    min.x <= max.x && min.y <= max.y && min.z <= max.z;
}

function worldBox(mesh: T.Mesh, box: T.Box3, vertex: T.Vector3) {
  const { geometry, matrixWorld } = mesh;
  if (mesh.constructor !== T.Mesh || mesh.raycast !== standardRaycast ||
      mesh.getVertexPosition !== standardVertexPosition || Object.hasOwn(mesh, '_computeIntersections') ||
      mesh.morphTargetInfluences?.length || geometry.morphAttributes.position?.length ||
      geometry instanceof T.InstancedBufferGeometry) return false;

  const position = geometry.getAttribute('position');
  if (!(position instanceof T.BufferAttribute || position instanceof T.InterleavedBufferAttribute) ||
      position instanceof T.InstancedBufferAttribute || position.itemSize < 3 ||
      !Number.isInteger(position.count) || position.count < 1) return false;
  const elements = matrixWorld.elements;
  if (!elements.every(Number.isFinite) || elements[3] || elements[7] || elements[11] || elements[15] !== 1) return false;
  const determinant = matrixWorld.determinant();
  if (!Number.isFinite(determinant) || determinant === 0) return false;

  if (geometry.boundingBox) box.copy(geometry.boundingBox);
  else {
    if (position.count > maxVerticesWithoutBox) return false;
    box.makeEmpty();
    for (let index = 0; index < position.count; index++) box.expandByPoint(vertex.fromBufferAttribute(position, index));
  }
  if (!finiteBox(box)) return false;
  box.applyMatrix4(matrixWorld);
  if (!finiteBox(box)) return false;
  // Запас от погрешности при касании ребра, включая вырожденные по одной оси боксы.
  const margin = 1e-8 * Math.max(1, Math.abs(box.min.x), Math.abs(box.min.y), Math.abs(box.min.z),
    Math.abs(box.max.x), Math.abs(box.max.y), Math.abs(box.max.z));
  return finiteBox(box.expandByScalar(margin));
}

export function createViewerRayCandidates(meshes: readonly T.Mesh[]) {
  const boxes = new Float64Array(meshes.length * boxStride);
  const box = new T.Box3();
  const vertex = new T.Vector3();
  let prepared = 0;

  return {
    // Вызывать после отрисовки, когда матрицы уже соответствуют устойчивой исходной позе.
    prepareFrame() {
      if (prepared === meshes.length) return true;
      const deadline = performance.now() + frameBudgetMs;
      const end = Math.min(meshes.length, prepared + maxBoxesPerFrame);
      while (prepared < end) {
        const offset = prepared * boxStride;
        if (worldBox(meshes[prepared], box, vertex)) {
          box.min.toArray(boxes, offset);
          box.max.toArray(boxes, offset + 3);
        } else boxes[offset] = NaN;
        prepared++;
        if (performance.now() >= deadline) break;
      }
      return prepared === meshes.length;
    },
    candidates(ray: T.Ray, visible: (mesh: T.Mesh) => boolean) {
      const result: T.Mesh[] = [];
      for (let index = 0; index < meshes.length; index++) {
        const offset = index * boxStride;
        if (index < prepared && !Number.isNaN(boxes[offset])) {
          box.min.fromArray(boxes, offset);
          box.max.fromArray(boxes, offset + 3);
          if (!ray.intersectsBox(box)) continue;
        }
        // Сохраняем исходный порядок для совпадающих пересечений.
        if (visible(meshes[index])) result.push(meshes[index]);
      }
      return result;
    },
  };
}
