import { Group, Matrix4, Plane, Vector3 } from 'three';
import type { Material, Mesh, Object3D } from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import type { Scene } from './types';

const epsilon = 1e-8;
// Одна грань SKP даёт не более одного отрезка контура. Предел совпадает с лимитом импорта.
const maxSegments = 800_000;

interface SectionMesh {
  mesh: Mesh;
  matrix: Matrix4;
  complete: boolean;
  outline?: LineSegments2;
}

interface SectionWork {
  record: SectionMesh;
  plane: Plane;
  next: number;
  end: number;
  positions: Float32Array;
  written: number;
}

export function createViewerSection(definition: NonNullable<Scene['sectionPlane']>, frame: Object3D,
  world: Object3D, visible: (object: Object3D) => boolean) {
  frame.updateWorldMatrix(true, false);
  const plane = new Plane(new Vector3(...definition.normal), definition.constantMm * .001).applyMatrix4(frame.matrixWorld);
  const clip = [plane];
  const contours = new Group();
  // Габариты модели измеряются по исходным мешам без декоративного контура.
  world.add(contours);
  const paint = new LineMaterial({ color: definition.lineColor, linewidth: definition.lineWidthPx, toneMapped: false,
    transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
  const middle = new Vector3();
  const extent = new Vector3();
  const triangle = [new Vector3(), new Vector3(), new Vector3()];
  const distances = [0, 0, 0];
  const candidate = new Vector3();
  const first = new Vector3();
  let records: SectionMesh[] = [];
  let queue: SectionMesh[] = [];
  let cursor = 0;
  let work: SectionWork | undefined;
  let segments = 0;
  let moved = false;

  function clearOutline(record: SectionMesh) {
    if (!record.outline) return;
    segments -= record.outline.geometry.getAttribute('instanceStart').count;
    record.outline.removeFromParent();
    record.outline.geometry.dispose();
    record.outline = undefined;
  }

  function arrange() {
    moved = false;
    frame.updateWorldMatrix(true, true);
    for (const record of records) {
      if (record.matrix.equals(record.mesh.matrixWorld)) continue;
      if (work?.record === record) work = undefined;
      clearOutline(record);
      record.matrix.copy(record.mesh.matrixWorld);
      record.complete = false;
    }
    queue = records.filter(record => !record.complete);
    cursor = 0;
  }

  function begin(record: SectionMesh): SectionWork | undefined {
    const { mesh, matrix } = record;
    const { geometry } = mesh;
    const position = geometry.getAttribute('position');
    if (!position || segments >= maxSegments || !matrix.determinant()) return;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const bounds = geometry.boundingBox;
    if (!bounds || bounds.isEmpty()) return;

    const local = plane.clone().applyMatrix4(matrix.clone().invert());
    bounds.getSize(extent).multiplyScalar(.5);
    const radius = Math.abs(local.normal.x) * extent.x + Math.abs(local.normal.y) * extent.y + Math.abs(local.normal.z) * extent.z;
    if (Math.abs(local.distanceToPoint(bounds.getCenter(middle))) >= radius - epsilon) return;

    const { start, count } = geometry.drawRange;
    const end = Math.min(start + count, geometry.index?.count ?? position.count);
    const budget = Math.min(maxSegments - segments, Math.floor((end - start) / 3));
    if (budget <= 0) return;
    return { record, plane: local, next: start, end, positions: new Float32Array(budget * 6), written: 0 };
  }

  function appendTriangle(job: SectionWork) {
    const { mesh } = job.record;
    for (let i = 0; i < 3; i++) {
      const offset = job.next + i;
      mesh.getVertexPosition(mesh.geometry.index?.getX(offset) ?? offset, triangle[i]);
      const distance = job.plane.distanceToPoint(triangle[i]);
      distances[i] = Math.abs(distance) <= epsilon ? 0 : distance;
    }
    if (distances.every(distance => distance === 0)) return;
    let found = false;
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3;
      const a = distances[i], b = distances[j];
      if (!a) candidate.copy(triangle[i]);
      else if (a * b < 0) candidate.lerpVectors(triangle[i], triangle[j], a / (a - b));
      else continue;
      if (!found) { first.copy(candidate); found = true; continue; }
      if (first.distanceToSquared(candidate) <= epsilon ** 2) continue;
      job.positions[job.written++] = first.x;
      job.positions[job.written++] = first.y;
      job.positions[job.written++] = first.z;
      job.positions[job.written++] = candidate.x;
      job.positions[job.written++] = candidate.y;
      job.positions[job.written++] = candidate.z;
      return;
    }
  }

  function finish(job: SectionWork) {
    job.record.complete = true;
    if (!job.written) return;
    const positions = job.written === job.positions.length ? job.positions : job.positions.slice(0, job.written);
    const outline = new LineSegments2(new LineSegmentsGeometry().setPositions(positions), paint);
    // Углубления модели продолжают перекрывать дальние линии сечения.
    outline.renderOrder = 2;
    outline.matrixAutoUpdate = false;
    outline.matrix.copy(job.record.matrix);
    contours.add(outline);
    job.record.outline = outline;
    segments += job.written / 6;
  }

  function renderOutline() {
    if (moved) arrange();
    const deadline = performance.now() + 3;
    let budget = 8192;
    while ((work || cursor < queue.length) && budget > 0) {
      if (!work) {
        const record = queue[cursor++];
        if (!record.complete) {
          work = begin(record);
          if (!work) record.complete = true;
        }
      }
      if (work) {
        // Пересчитываем контур небольшими порциями при первом показе и движении модели.
        const batchEnd = Math.min(work.next + Math.min(128, budget) * 3, work.end);
        while (work.next + 2 < batchEnd && work.written < work.positions.length) {
          appendTriangle(work);
          work.next += 3;
          budget--;
        }
        if (work.next + 2 >= work.end || work.written === work.positions.length) {
          finish(work);
          work = undefined;
        }
      }
      if (performance.now() >= deadline) break;
    }
    for (const record of records) if (record.outline) record.outline.visible = visible(record.mesh);
  }

  function bind(meshes: readonly Mesh[]) {
    for (const record of records) clearOutline(record);
    records = meshes.map(mesh => ({ mesh, matrix: new Matrix4().copy(mesh.matrixWorld), complete: false }));
    queue = [];
    cursor = 0;
    work = undefined;
    moved = true;
  }

  return {
    contains: (point: Vector3) => plane.distanceToPoint(point) >= -epsilon,
    clipMaterials(value: Material | Material[]) {
      for (const material of Array.isArray(value) ? value : [value]) if (material.clippingPlanes !== clip) {
        material.clippingPlanes = clip;
        material.needsUpdate = true;
      }
    },
    bind,
    moved() { moved = true; },
    pending: () => moved || !!work || cursor < queue.length,
    renderOutline,
    close() { bind([]); contours.removeFromParent(); paint.dispose(); },
  };
}
