import { checkImportBounds, readExtrusionReferenceRings, readFilledB3dExtrusion, type GeometryBudget,
  type SolidShape } from './b3d-import-geometry.js';
import type { B3dMeshBudget } from './b3d-triangle-mesh.js';
import { distance, endpoint, projectedRange, sampleAtSag } from './contours.js';
import { framePoint } from './frames.js';
import type { B3dImportProfile, NativeNode } from './native-artifact.js';
import type { Frame, Segment, Vec2, Vec3 } from './spec.js';

type ReferenceBudget = GeometryBudget & Pick<B3dMeshBudget, 'edgeSegments' | 'bytes'>;
type ExtrusionReference = { kind: 'lines'; edges: Float32Array; boundsMm: { min: Vec3; max: Vec3 } };
type ComplexExtrusion = ExtrusionReference | { kind: 'solid'; shape: SolidShape };
type Rectangle = [[number, number], [number, number]];
const joinToleranceMm = 1e-8;
const separationMm = .001;

function bounds2d(path: Segment[]): Rectangle {
  return [projectedRange(path, [1, 0]), projectedRange(path, [0, 1])];
}

function separated(first: Rectangle, second: Rectangle): boolean {
  return first.some(([lo, hi], axis) => hi < second[axis][0] - separationMm || lo > second[axis][1] + separationMm);
}

function simpleRing(path: Segment[], boxes: Rectangle[], budget: ReferenceBudget): boolean {
  budget.contourChecks -= path.length * (path.length - 1) / 2;
  if (budget.contourChecks < 0) return false;
  return boxes.every((first, i) => boxes.every((second, j) => {
    if (i >= j) return true;
    const join = j === i + 1 ? endpoint(path[i], true) : i === 0 && j === path.length - 1 ? endpoint(path[0], false) : undefined;
    if (!join) return separated(first, second);
    // У соседних участков точные проекции могут соприкасаться только в общей вершине.
    return first.every(([lo, hi], axis) => Math.abs(Math.max(lo, second[axis][0]) - join[axis]) <= joinToleranceMm &&
      Math.abs(Math.min(hi, second[axis][1]) - join[axis]) <= joinToleranceMm);
  }));
}

function concentricRings(rings: Segment[][]): boolean {
  if (rings.length !== 3 || rings.some(ring => ring.length !== 1 || ring[0].type !== 'circle')) return false;
  const [outside, middle, inside] = rings.map(ring => ring[0] as Extract<Segment, { type: 'circle' }>);
  return [middle, inside].every(circle => circle.center[0] === outside.center[0] && circle.center[1] === outside.center[1]) &&
    outside.radius - middle.radius > separationMm && middle.radius - inside.radius > separationMm;
}

function pointInLoop([x, y]: Vec2, loop: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const [u, v] = loop[i], [a, b] = loop[j];
    if ((v > y) !== (b > y) && x < u + (a - u) * (y - v) / (b - v)) inside = !inside;
  }
  return inside;
}

function disconnectedRings(rings: Segment[][], budget: ReferenceBudget): boolean {
  if (rings.length !== 2) return false;
  const curved = rings.find(path => path.some(segment => segment.type === 'arc') &&
    path.some(segment => segment.type === 'line') && path.every(segment => segment.type !== 'circle'));
  const linear = rings.find(path => path.every(segment => segment.type === 'line'));
  if (!curved || !linear) return false;
  const curveBoxes = curved.map(segment => bounds2d([segment]));
  const linearBox = bounds2d(linear);
  if (!curveBoxes.every(box => separated(box, linearBox)) || !simpleRing(curved, curveBoxes, budget) ||
      !simpleRing(linear, linear.map(segment => bounds2d([segment])), budget)) return false;
  // Точка второго контура отделена от точных габаритов всех дуг. Их замена хордами сохраняет проверку вложенности.
  return !pointInLoop(endpoint(linear[0], false), sampleAtSag(curved, .1));
}

function bounds3d(rings: Segment[][], frame: Frame, thickness: number): ExtrusionReference['boundsMm'] {
  const centered: Frame = { ...frame, origin: [0, 0, 0] };
  const u = framePoint(centered, [1, 0, 0]), v = framePoint(centered, [0, 1, 0]);
  const depth = framePoint(centered, [0, 0, thickness]);
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let axis = 0; axis < 3; axis++) for (const ring of rings) {
    const [lo, hi] = projectedRange(ring, [u[axis], v[axis]]);
    min[axis] = Math.min(min[axis], frame.origin[axis] + lo + Math.min(depth[axis], 0));
    max[axis] = Math.max(max[axis], frame.origin[axis] + hi + Math.max(depth[axis], 0));
  }
  return { min, max };
}

export function readB3dComplexExtrusion(node: NativeNode, frame: Frame, budget: ReferenceBudget,
  profile: B3dImportProfile): ComplexExtrusion | undefined {
  if (profile === '10.13' || node.name !== 'Obj' || node.value !== undefined) return;
  const fields = new Map(node.children.map(field => [field.name, field]));
  const type = fields.get('Type'), height = fields.get('Thickness'), outline = fields.get('Contour'), clips = fields.get('ClipPlanes');
  if (fields.size !== node.children.length || !type || type.value !== 2004 || !height || !outline || !clips ||
      [type, height, outline, clips].some(field => field.children.length) || clips.value !== undefined ||
      !Buffer.isBuffer(outline.value) || outline.value.length < 4) return;
  const thickness = height.value;
  if (typeof thickness !== 'number' || !Number.isFinite(thickness) || thickness === 0 || Math.abs(thickness) > 1_000_000 ||
      frame.origin.length !== 3 || frame.rotation.length !== 4 || ![...frame.origin, ...frame.rotation].every(Number.isFinite) ||
      Math.abs(Math.hypot(...frame.rotation) - 1) > 1e-6) return;

  const checked = { ...budget };
  try {
    const rings = readExtrusionReferenceRings(node, checked);
    const contourBytes = 4 + rings.reduce((total, ring) => total + ring.reduce((size, segment) =>
      size + (segment.type === 'circle' ? 25 : segment.type === 'line' ? 33 : 50), 0), 0);
    if (outline.value.length !== contourBytes || rings.some(ring => ring.some((segment, index) =>
      distance(endpoint(segment, true), endpoint(ring[(index + 1) % ring.length], false)) > joinToleranceMm))) return;
    const componentStarts = concentricRings(rings) ? [0, 2] : disconnectedRings(rings, checked) ? [0, 1] : undefined;
    if (!componentStarts) return;
    if (profile === '23.15') {
      const solidBudget = { ...checked };
      try {
        const shape = readFilledB3dExtrusion(rings, componentStarts, frame, thickness, solidBudget);
        Object.assign(budget, solidBudget);
        return { kind: 'solid', shape };
      } catch {
        // Если проверка заливки не прошла, показываем исходные контуры торцов.
      }
    }
    const boundsMm = bounds3d(rings, frame, thickness);
    checkImportBounds(boundsMm);
    const lines = rings.map(ring => sampleAtSag(ring, .1));
    const edgeCount = 2 * lines.reduce((total, line) => total + line.length, 0);
    const edgeBytes = edgeCount * 6 * Float32Array.BYTES_PER_ELEMENT;
    if (edgeCount > checked.edgeSegments || edgeBytes > checked.bytes) return;
    const edges = new Float32Array(edgeCount * 6);
    let offset = 0;
    for (const z of [0, thickness / 1000]) for (const line of lines) for (const [i, [u, v]] of line.entries()) {
      const [nextU, nextV] = line[(i + 1) % line.length];
      edges[offset++] = u / 1000;
      edges[offset++] = v / 1000;
      edges[offset++] = z;
      edges[offset++] = nextU / 1000;
      edges[offset++] = nextV / 1000;
      edges[offset++] = z;
    }
    checked.edgeSegments -= edgeCount;
    checked.bytes -= edgeBytes;
    Object.assign(budget, checked);
    return { kind: 'lines', edges, boundsMm };
  } catch {
    return undefined;
  }
}
