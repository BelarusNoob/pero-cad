import { BufferAttribute, BufferGeometry, Color, DoubleSide, Group, Matrix4, Mesh, MeshBasicMaterial, Plane, Vector3 } from 'three';
import type { Material, Object3D } from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import type { Scene, SectionPlane } from './types';
import { maxSectionSegments } from './viewer-section-fill';
import type { SectionFillBuffers, SectionFillRequest } from './viewer-section-fill';

const epsilon = 1e-8;
const floatPrecision = 2 ** -23;

interface SectionCut {
  plane: Plane;
  definition: SectionPlane;
}

interface SectionStack {
  cuts: SectionCut[];
  planes: Plane[];
  paints: Map<SectionCut, LineMaterial>;
  fills: Map<SectionCut, MeshBasicMaterial>;
}

interface GroupSections {
  planes: NonNullable<Scene['groupSectionPlanes']>;
  ancestors(partId: string): readonly string[];
}

interface SectionPart {
  cut: SectionCut;
  stack: SectionStack;
  members: SectionMesh[];
  version: number;
  cap?: Mesh<BufferGeometry, MeshBasicMaterial>;
}

interface SectionMesh {
  mesh: Mesh;
  cut: SectionCut;
  stack: SectionStack;
  matrix: Matrix4;
  complete: boolean;
  shown: boolean;
  segmentCount: number;
  part?: SectionPart;
  slice?: { positions: Float32Array; sides: Uint8Array; sideMask: number };
  truncated?: boolean;
  outline?: LineSegments2;
}

interface SectionWork {
  record: SectionMesh;
  plane: Plane;
  next: number;
  end: number;
  positions: Float32Array;
  written: number;
  drawOutline: boolean;
  sides?: Uint8Array;
  sideMask: number;
}

interface FillJob {
  part: SectionPart;
  version: number;
}

interface FillCopy extends FillJob {
  members: SectionMesh[];
  next: number;
  offset: number;
  request: SectionFillRequest;
}

export function createViewerSection(definition: SectionPlane | undefined, frame: Object3D,
  world: Object3D, visible: (object: Object3D) => boolean, groups?: GroupSections, wake?: () => void) {
  frame.updateWorldMatrix(true, false);
  const cutFor = (source: SectionPlane): SectionCut => ({
    plane: new Plane(new Vector3(...source.normal), source.constantMm * .001).applyMatrix4(frame.matrixWorld),
    definition: source,
  });
  function stackFrom(cuts: SectionCut[]): SectionStack {
    // У совпавших плоскостей одна крышка. Иначе в рентгене накладываются два полупрозрачных слоя.
    const distinct: SectionCut[] = [];
    for (const cut of cuts) {
      const index = distinct.findIndex(previous => previous.plane.equals(cut.plane));
      if (index < 0) distinct.push(cut);
      else if (!distinct[index].definition.fillColor && cut.definition.fillColor) distinct[index] = cut;
    }
    return { cuts: distinct, planes: distinct.map(cut => cut.plane), paints: new Map(), fills: new Map() };
  }
  const rootCut = definition && cutFor(definition);
  const rootStack = stackFrom(rootCut ? [rootCut] : []);
  const cutsByGroup = new Map(groups?.planes.map(source => [source.groupId, cutFor(source)]));
  const stacksByChain = new Map<string, SectionStack>();
  const stacksByPart = new Map<string, SectionStack>();
  const variants = new Map<Material, { copies: Map<SectionStack, Material>; release: () => void }>();
  const outlinePaints = new Set<LineMaterial>();
  const fillPaints = new Set<MeshBasicMaterial>();
  const contours = new Group();
  // Габариты модели измеряются по исходным мешам без декоративного контура.
  world.add(contours);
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
  let fillOpacity = 1;
  let parts: SectionPart[] = [];
  const dirtyParts = new Set<SectionPart>();
  let worker: Worker | undefined;
  let fillUnavailable = false;
  let copying: FillCopy | undefined;
  let requested: FillJob | undefined;
  let completed: { job: FillJob; fill?: SectionFillBuffers } | undefined;

  function stackFor(partId?: string) {
    if (!groups || !cutsByGroup.size || partId === undefined) return rootStack;
    const stored = stacksByPart.get(partId);
    if (stored) return stored;
    const keys = groups.ancestors(partId).filter(groupId => cutsByGroup.has(groupId));
    const chain = keys.join('\0');
    let stack = keys.length ? stacksByChain.get(chain) : rootStack;
    if (!stack) {
      stack = stackFrom([...rootStack.cuts, ...keys.map(groupId => cutsByGroup.get(groupId)!)]);
      stacksByChain.set(chain, stack);
    }
    stacksByPart.set(partId, stack);
    return stack;
  }

  function clipMaterial<T extends Material>(material: T, partId?: string): T {
    const stack = stackFor(partId);
    if (!stack.planes.length) return material;
    if (!cutsByGroup.size) {
      if (material.clippingPlanes !== stack.planes) {
        material.clippingPlanes = stack.planes;
        material.needsUpdate = true;
      }
      return material;
    }
    // У деталей с разными областями может быть один исходный материал.
    let entry = variants.get(material);
    if (!entry) {
      const copies = new Map<SectionStack, Material>();
      const release = () => {
        variants.delete(material);
        material.removeEventListener('dispose', release);
        for (const copy of copies.values()) copy.dispose();
      };
      entry = { copies, release };
      variants.set(material, entry);
      material.addEventListener('dispose', release);
    }
    const previous = entry.copies.get(stack) as T | undefined;
    if (previous) {
      // Общие материалы рёбер меняют цвет при переключении темы.
      if ('color' in previous && previous.color instanceof Color && 'color' in material && material.color instanceof Color)
        previous.color.copy(material.color);
      return previous;
    }
    const copy = material.clone();
    copy.onBeforeCompile = material.onBeforeCompile;
    copy.customProgramCacheKey = material.customProgramCacheKey;
    copy.clippingPlanes = stack.planes;
    copy.clipIntersection = false;
    copy.needsUpdate = true;
    entry.copies.set(stack, copy);
    return copy;
  }

  function clipMaterials(value: Material | Material[], partId: string): Material | Material[] {
    if (!Array.isArray(value)) return clipMaterial(value, partId);
    if (cutsByGroup.size) return stackFor(partId).planes.length ? value.map(material => clipMaterial(material, partId)) : value;
    for (const material of value) clipMaterial(material);
    return value;
  }

  function otherPlanes(stack: SectionStack, cut: SectionCut) {
    // Геометрия контура и заливки уже лежит на своей плоскости.
    return stack.planes.length > 1 ? stack.planes.filter(plane => plane !== cut.plane) : null;
  }

  function outlineMaterial({ stack, cut }: SectionMesh) {
    const existing = stack.paints.get(cut);
    if (existing) return existing;
    const paint = new LineMaterial({ color: cut.definition.lineColor, linewidth: cut.definition.lineWidthPx, toneMapped: false,
      transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
    paint.clippingPlanes = otherPlanes(stack, cut);
    stack.paints.set(cut, paint);
    outlinePaints.add(paint);
    return paint;
  }

  function applyFillOpacity(material: MeshBasicMaterial) {
    const transparent = fillOpacity > 0 && fillOpacity < 1;
    material.visible = fillOpacity > 0;
    material.opacity = fillOpacity;
    material.depthWrite = !transparent;
    if (material.transparent !== transparent) {
      material.transparent = transparent;
      material.needsUpdate = true;
    }
  }

  function fillMaterial({ stack, cut }: SectionPart) {
    const existing = stack.fills.get(cut);
    if (existing) return existing;
    const material = new MeshBasicMaterial({ color: cut.definition.fillColor, side: DoubleSide, toneMapped: false,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
    material.clippingPlanes = otherPlanes(stack, cut);
    applyFillOpacity(material);
    stack.fills.set(cut, material);
    fillPaints.add(material);
    return material;
  }

  function clearCap(part: SectionPart) {
    if (!part.cap) return;
    part.cap.removeFromParent();
    part.cap.geometry.dispose();
    part.cap = undefined;
  }

  function dirty(part: SectionPart | undefined) {
    if (!part) return;
    clearCap(part);
    part.version++;
    if (copying?.part === part) copying = undefined;
    if (!fillUnavailable) dirtyParts.add(part);
  }

  function clearOutline(record: SectionMesh) {
    segments -= record.segmentCount;
    record.segmentCount = 0;
    record.slice = undefined;
    record.truncated = false;
    if (!record.outline) return;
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
      dirty(record.part);
    }
    queue = records.filter(record => !record.complete);
    cursor = 0;
  }

  function begin(record: SectionMesh): SectionWork | undefined {
    const { mesh, matrix } = record;
    const { geometry } = mesh;
    const position = geometry.getAttribute('position');
    if (!position || !matrix.determinant()) return;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const bounds = geometry.boundingBox;
    if (!bounds || bounds.isEmpty()) return;

    const local = record.cut.plane.clone().applyMatrix4(matrix.clone().invert());
    bounds.getSize(extent).multiplyScalar(.5);
    const radius = Math.abs(local.normal.x) * extent.x + Math.abs(local.normal.y) * extent.y + Math.abs(local.normal.z) * extent.z;
    const distance = Math.abs(local.distanceToPoint(bounds.getCenter(middle)));
    const drawOutline = distance < radius - epsilon;
    const scale = Math.abs(local.constant) + Math.abs(local.normal.x) * (Math.abs(middle.x) + extent.x) +
      Math.abs(local.normal.y) * (Math.abs(middle.y) + extent.y) + Math.abs(local.normal.z) * (Math.abs(middle.z) + extent.z);
    const canFill = record.part && !fillUnavailable;
    if (!drawOutline && (!canFill || distance > radius + Math.max(epsilon, scale * floatPrecision))) return;

    const { start, count } = geometry.drawRange;
    const end = Math.min(start + count, geometry.index?.count ?? position.count);
    // Учитываем и рёбра на плоскости, которые не рисуются сами по себе, но могут замкнуть заливку.
    const budget = Math.min(maxSectionSegments - segments, Math.floor((end - start) / 3));
    if (budget <= 0) { record.truncated = true; return; }
    return { record, plane: local, next: start, end, positions: new Float32Array(budget * 6), written: 0, drawOutline, sideMask: 0,
      ...(canFill && { sides: new Uint8Array(budget) }) };
  }

  function appendTriangle(job: SectionWork) {
    const { mesh } = job.record;
    for (let i = 0; i < 3; i++) {
      const offset = job.next + i;
      const { x, y, z } = mesh.getVertexPosition(mesh.geometry.index?.getX(offset) ?? offset, triangle[i]);
      const distance = job.plane.distanceToPoint(triangle[i]);
      const normal = job.plane.normal;
      // Точность Float32 важна у касательной грани, где большие слагаемые взаимно сокращаются.
      const error = job.sides ? (Math.abs(x * normal.x) + Math.abs(y * normal.y) + Math.abs(z * normal.z) +
        Math.abs(job.plane.constant)) * floatPrecision : 0;
      distances[i] = Math.abs(distance) <= Math.max(epsilon, error) ? 0 : distance;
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
      if (job.sides) {
        const sides = Number(distances.some(value => value > 0)) | (Number(distances.some(value => value < 0)) << 1);
        job.sides[job.written / 6] = sides;
        job.sideMask |= sides;
      }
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
    const { record } = job;
    record.complete = true;
    record.truncated = job.next + 2 < job.end;
    if (!job.written) return;
    const positions = job.written === job.positions.length ? job.positions : job.positions.slice(0, job.written);
    record.segmentCount = job.written / 6;
    segments += record.segmentCount;
    if (job.sides) record.slice = { positions, sides: job.sides.subarray(0, record.segmentCount), sideMask: job.sideMask };
    if (!job.drawOutline) return;
    const outline = new LineSegments2(new LineSegmentsGeometry().setPositions(positions), outlineMaterial(record));
    // Углубления модели продолжают перекрывать дальние линии сечения.
    outline.renderOrder = 2;
    outline.matrixAutoUpdate = false;
    outline.matrix.copy(record.matrix);
    contours.add(outline);
    record.outline = outline;
  }

  function disposeWorker() {
    worker?.terminate();
    worker = undefined;
    requested = undefined;
    completed = undefined;
  }

  function discardWorker(error?: Event) {
    error?.preventDefault();
    disposeWorker();
    copying = undefined;
    dirtyParts.clear();
    fillUnavailable = true;
  }

  function sendFill(job: FillCopy) {
    try {
      if (!worker) {
        const instance = new Worker(new URL('./viewer-section-fill-worker.ts', import.meta.url), { type: 'module' });
        instance.addEventListener('message', ({ data }: MessageEvent<SectionFillBuffers | undefined>) => {
          if (worker !== instance || !requested) return;
          completed = { job: requested, fill: data };
          requested = undefined;
          // Пустой ответ тоже освобождает очередь для следующей заливки.
          wake?.();
        });
        instance.addEventListener('error', discardWorker);
        instance.addEventListener('messageerror', discardWorker);
        worker = instance;
      }
      requested = { part: job.part, version: job.version };
      const transfer = job.request.slices.flatMap(slice => [slice.positions.buffer, slice.sides.buffer]);
      worker.postMessage(job.request, transfer);
    } catch { discardWorker(); }
  }

  function prepareFill(deadline: number) {
    if (requested || fillUnavailable) return;
    let budget = 8192;
    while ((copying || dirtyParts.size) && budget && performance.now() < deadline) {
      if (!copying) {
        const part = dirtyParts.values().next().value!;
        dirtyParts.delete(part);
        if (part.members.some(record => record.shown && record.truncated)) continue;
        const members = part.members.filter(record => record.shown && record.slice);
        if (members.reduce((mask, record) => mask | record.slice!.sideMask, 0) !== 3) continue;
        const { normal, constant } = part.cut.plane;
        // Worker замыкает исходный контур. Остальные плоскости отсекают уже готовую крышку.
        copying = { part, members, version: part.version, next: 0, offset: 0,
          request: { plane: { normal: normal.toArray(), constant }, slices: [] } };
      }
      const job = copying;
      const member = job.members[job.next];
      const source = member.slice!;
      const target = job.request.slices[job.next] ?? { matrix: member.matrix.toArray(),
        positions: new Float32Array(source.positions.length), sides: new Uint8Array(source.sides.length) };
      job.request.slices[job.next] = target;
      // GPU продолжает читать исходный контур. Копируем порциями только данные одной заявки Worker.
      const end = Math.min(source.sides.length, job.offset + Math.min(256, budget));
      target.positions.set(source.positions.subarray(job.offset * 6, end * 6), job.offset * 6);
      target.sides.set(source.sides.subarray(job.offset, end), job.offset);
      budget -= end - job.offset;
      job.offset = end;
      if (end < source.sides.length) continue;
      job.offset = 0;
      if (++job.next < job.members.length) continue;
      copying = undefined;
      sendFill(job);
      break;
    }
  }

  function showFill() {
    if (!completed) return;
    const { job: { part, version }, fill: result } = completed;
    completed = undefined;
    if (version !== part.version || !result) return;
    const geometry = new BufferGeometry().setAttribute('position', new BufferAttribute(result.positions, 3));
    geometry.setIndex(new BufferAttribute(result.indices, 1));
    const cap = new Mesh(geometry, fillMaterial(part));
    cap.renderOrder = 1;
    contours.add(cap);
    part.cap = cap;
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
    for (const record of records) {
      if (!record.outline && !record.part) continue;
      const shown = visible(record.mesh);
      if (record.outline) record.outline.visible = shown;
      if (record.shown !== shown) dirty(record.part);
      record.shown = shown;
    }
    showFill();
    if (!work && cursor === queue.length) prepareFill(deadline);
  }

  function bind(meshes: readonly Mesh[], anchorFor: (mesh: Mesh) => Object3D = mesh => mesh, partIdFor?: (mesh: Mesh) => string) {
    for (const record of records) clearOutline(record);
    for (const part of parts) clearCap(part);
    dirtyParts.clear();
    copying = undefined;
    completed = undefined;
    if (requested) disposeWorker();
    const byAnchor = new Map<Object3D, Map<SectionStack, Map<SectionCut, SectionPart>>>();
    parts = [];
    records = meshes.flatMap(mesh => {
      const stack = stackFor(partIdFor?.(mesh));
      return stack.cuts.map(cut => {
        const record: SectionMesh = { mesh, cut, stack, matrix: mesh.matrixWorld.clone(), complete: false,
          shown: visible(mesh), segmentCount: 0 };
        if (cut.definition.fillColor && !fillUnavailable) {
          const anchor = anchorFor(mesh);
          let stacks = byAnchor.get(anchor);
          if (!stacks) { stacks = new Map(); byAnchor.set(anchor, stacks); }
          let cuts = stacks.get(stack);
          if (!cuts) { cuts = new Map(); stacks.set(stack, cuts); }
          let part = cuts.get(cut);
          if (!part) {
            part = { stack, cut, members: [], version: 0 };
            cuts.set(cut, part);
            parts.push(part);
          }
          part.members.push(record);
          record.part = part;
        }
        return record;
      });
    });
    for (const part of parts) dirtyParts.add(part);
    queue = [];
    cursor = 0;
    work = undefined;
    moved = true;
  }

  return {
    contains: (point: Vector3, partId?: string) => stackFor(partId).planes.every(plane => plane.distanceToPoint(point) >= -epsilon),
    setFillOpacity(opacity: number) {
      if (fillOpacity === opacity) return;
      fillOpacity = opacity;
      for (const material of fillPaints) applyFillOpacity(material);
    },
    clipMaterial,
    clipMaterials,
    bind,
    moved() { moved = true; },
    pending: () => moved || !!work || cursor < queue.length || !!completed || !requested && (!!copying || dirtyParts.size > 0),
    renderOutline,
    close() {
      bind([]);
      disposeWorker();
      contours.removeFromParent();
      for (const paint of outlinePaints) paint.dispose();
      for (const entry of variants.values()) entry.release();
      for (const material of fillPaints) material.dispose();
    },
  };
}
