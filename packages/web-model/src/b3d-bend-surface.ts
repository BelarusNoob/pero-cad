import type { B3dMeshBudget, B3dMeshGeometry } from './b3d-triangle-mesh.js';
import { distance, projectedRange, sweep } from './contours.js';
import { framePoint } from './frames.js';
import { badNative, nativeChild, nativeContour, nativeValue, type NativeNode } from './native-artifact.js';
import { validateOpenPathTopology } from './scene-edits-panel.js';
import type { Frame, Segment, Vec2, Vec3 } from './spec.js';

const limitMm = 1_000_000;
const pointToleranceMm = 0.001;
const widthToleranceMm = 0.01;
const tangentTolerance = 1e-6;
const arcSagMm = 0.025;
const maxPathSegments = 64;
const maxStrips = 8192;
const bytesPerTriangle = 96;
const bytesPerBoundarySegment = 24;
const shapeFields = new Set(['Type', 'Thick', 'Bent', 'BentDirection', 'InterlayerThickness', 'Contour', 'BentContour']);

type PathSegment = Exclude<Segment, { type: 'circle' }>;
type PathSample = { point: Vec2; tangent: Vec2 };
type PathSpan = { length: number; steps: number; sample: (fraction: number) => PathSample };

function measured(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limitMm;
}

function near(a: Vec2, b: Vec2): boolean {
  return distance(a, b) <= pointToleranceMm;
}

function validateBendNode(node: NativeNode): void {
  const thickness = nativeValue(node, 'Thick');
  const direction = nativeChild(node, 'BentDirection');
  if (node.name !== 'Obj' || node.value !== undefined || nativeValue(node, 'Type') !== 4002 ||
    nativeValue(node, 'Bent') !== false || nativeValue(node, 'InterlayerThickness') !== 0 ||
    !measured(thickness) || thickness <= 0 || (direction && direction.value !== 1) ||
    new Set(node.children.map(child => child.name)).size !== node.children.length ||
    node.children.some(child => shapeFields.has(child.name) && child.children.length)) {
    badNative('неподдерживаемый тип гиба панели.');
  }
  for (const name of ['Cuts', 'Butts', 'Holes']) {
    const operation = nativeChild(node, name);
    if (operation && (operation.value !== undefined || operation.children.length))
      badNative('неподдерживаемая обработка гнутой панели.');
  }
}

function validateEncoding(node: NativeNode, field: string, countBytes: number): void {
  // Дополнительные поля после участков в проверенном варианте гиба отсутствуют.
  const block = nativeValue(node, field);
  if (!Buffer.isBuffer(block) || block.length !== countBytes) badNative('лишние данные ' + field + ' гнутой панели.');
}

function development(node: NativeNode): { width: number; vertical: Vec2 } {
  const outline = nativeContour(node, 'Contour', 4);
  const invalid = () => badNative('развёртка гнутой панели должна быть прямоугольной.');
  if (outline.length !== 4 || !outline.every(segment => segment.type === 'line')) return invalid();
  if (!outline.every(segment => segment.start.every(measured) && segment.end.every(measured))) return invalid();
  validateEncoding(node, 'Contour', 4 + 4 * 33);
  const [u0, u1] = projectedRange(outline, [1, 0]), [v0, v1] = projectedRange(outline, [0, 1]);
  const width = u1 - u0, height = v1 - v0;
  if (!measured(width) || !measured(height) || Math.min(width, height) <= 2 * pointToleranceMm) return invalid();
  const corners: Vec2[] = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
  const sides = outline.map(({ start, end }) => corners.findIndex((a, index) => {
    const b = corners[(index + 1) % corners.length];
    return near(start, a) && near(end, b) || near(start, b) && near(end, a);
  }));
  if (sides.includes(-1) || new Set(sides).size !== 4) return invalid();
  return { width, vertical: [v0, v1] };
}

function bendPath(node: NativeNode): PathSegment[] {
  const curves = nativeContour(node, 'BentContour', maxPathSegments);
  const invalid = () => badNative('некорректный участок траектории гиба панели.');
  if (!curves.every(curve => curve.type !== 'circle')) return invalid();
  if (!curves.every(curve => curve.start.every(measured) && curve.end.every(measured) && !near(curve.start, curve.end) &&
      (curve.type === 'line' || curve.center.every(measured)))) return invalid();
  if (!curves.some(curve => curve.type === 'arc') || near(curves[0].start, curves[curves.length - 1].end))
    return badNative('траектория гиба должна быть открытой и содержать дугу.');
  validateEncoding(node, 'BentContour', 4 + curves.reduce((bytes, curve) => bytes + (curve.type === 'line' ? 33 : 50), 0));
  return curves;
}

function span({ start, end, ...curve }: PathSegment): PathSpan {
  if (curve.type === 'line') {
    const length = distance(start, end);
    const tangent: Vec2 = [(end[0] - start[0]) / length, (end[1] - start[1]) / length];
    return { length, steps: 1, sample: fraction => ({ point: fraction === 0 ? start : end, tangent }) };
  }

  const arc = { ...curve, start, end }, { center } = arc;
  const radius = distance(center, start), endRadius = distance(center, end);
  const angle0 = Math.atan2(start[1] - center[1], start[0] - center[0]), change = sweep(arc);
  if (!measured(radius) || radius <= pointToleranceMm || Math.abs(radius - endRadius) > pointToleranceMm ||
      Math.abs(change) >= Math.PI * 2 - 1e-8) return badNative('некорректный радиус или угол гиба панели.');

  const length = radius * Math.abs(change);
  const halfStep = Math.acos(1 - Math.min(arcSagMm, radius / 8) / radius);
  const steps = Math.max(2, Math.ceil(Math.abs(change) / (2 * halfStep)));
  const sign = Math.sign(change);
  return { length, steps, sample: fraction => {
    const angle = angle0 + fraction * change, x = Math.cos(angle), y = Math.sin(angle);
    const point: Vec2 = fraction === 0 ? start : fraction === 1 ? end : [center[0] + radius * x, center[1] + radius * y];
    return { point, tangent: [-y * sign, x * sign] };
  } };
}

function checkPath(path: PathSegment[], spans: PathSpan[]): void {
  for (let index = 1; index < spans.length; index++) {
    const previous = spans[index - 1].sample(1), next = spans[index].sample(0);
    if (!near(previous.point, next.point) || distance(previous.tangent, next.tangent) > tangentTolerance)
      badNative('нарушено гладкое сопряжение участков траектории гиба панели.');
  }
  let comparisonsRemaining = 100_000;
  validateOpenPathTopology(path, message => badNative('траектория гиба панели: ' + message), comparisons => {
    comparisonsRemaining -= comparisons;
    if (comparisonsRemaining < 0) badNative('превышен лимит проверки траектории гиба панели.');
  });
}

function worldBounds(path: PathSegment[], vertical: Vec2, world: Frame): B3dMeshGeometry['boundsMm'] {
  const zero: Frame = { origin: [0, 0, 0], rotation: world.rotation };
  const x = framePoint(zero, [1, 0, 0]), y = framePoint(zero, [0, 1, 0]), z = framePoint(zero, [0, 0, 1]);
  const min: Vec3 = [0, 0, 0], max: Vec3 = [0, 0, 0];
  // Габарит учитывает экстремумы дуг между вершинами сетки и оба края вдоль локальной Y.
  for (let axis = 0; axis < 3; axis++) {
    const [low, high] = projectedRange(path, [x[axis], z[axis]]);
    const a = y[axis] * vertical[0], b = y[axis] * vertical[1];
    min[axis] = world.origin[axis] + low + Math.min(a, b);
    max[axis] = world.origin[axis] + high + Math.max(a, b);
  }
  if (!min.every(measured) || !max.every(measured) || max.some((end, axis) => end <= min[axis]))
    return badNative('некорректные или слишком большие габариты гиба панели.');
  return { min, max };
}

function surface(spans: PathSpan[], vertical: Vec2, length: number, strips: number): Omit<B3dMeshGeometry, 'boundsMm'> {
  const heights = vertical.map(value => Math.fround(value / 1000));
  if (heights[0] === heights[1]) return badNative('высота гиба теряется при построении поверхности.');
  const positions = new Float32Array(strips * 18), normals = new Float32Array(positions.length);
  const uv = new Float32Array(strips * 12), edges = new Float32Array((2 * strips + 2) * 6);

  type Vertex = { x: number; z: number; nx: number; nz: number; u: number };
  const vertex = ({ point, tangent }: PathSample, run: number): Vertex => ({
    x: Math.fround(point[0] / 1000), z: Math.fround(point[1] / 1000), nx: -tangent[1], nz: tangent[0], u: run / length,
  });

  let coordinate = 0, texture = 0, edgeCoordinate = 0;
  function writeVertex(v: Vertex, high: number) {
    positions.set([v.x, heights[high], v.z], coordinate);
    normals.set([v.nx, 0, v.nz], coordinate);
    uv.set([v.u, high], texture);
    coordinate += 3;
    texture += 2;
  }
  function writeEdge(a: Vertex, aHigh: number, b: Vertex, bHigh: number) {
    edges.set([a.x, heights[aHigh], a.z, b.x, heights[bHigh], b.z], edgeCoordinate);
    edgeCoordinate += 6;
  }

  let completed = 0, previous = vertex(spans[0].sample(0), 0);
  writeEdge(previous, 0, previous, 1);
  for (const span of spans) {
    for (let step = 1; step <= span.steps; step++) {
      const fraction = step / span.steps;
      const next = vertex(span.sample(fraction), completed + span.length * fraction);
      if (previous.x === next.x && previous.z === next.z) return badNative('нулевой участок поверхности гиба.');
      writeVertex(previous, 0);
      writeVertex(next, 0);
      writeVertex(previous, 1);
      writeVertex(previous, 1);
      writeVertex(next, 0);
      writeVertex(next, 1);
      writeEdge(previous, 0, next, 0);
      writeEdge(previous, 1, next, 1);
      previous = next;
    }
    completed += span.length;
  }
  writeEdge(previous, 0, previous, 1);
  return { primitives: [{ name: 'Поверхность гиба', positions, normals, uv }], edges };
}

export function readB3dBendSurface(node: NativeNode, world: Frame, budget: B3dMeshBudget): B3dMeshGeometry {
  validateBendNode(node);
  const quaternionLength = Math.hypot(...world.rotation);
  if (!world.origin.every(measured) || !Number.isFinite(quaternionLength) || Math.abs(quaternionLength - 1) > tangentTolerance)
    return badNative('некорректное положение гиба панели.');
  if (![budget.triangles, budget.edgeSegments, budget.bytes].every(value => Number.isSafeInteger(value) && value >= 0))
    return badNative('некорректный лимит сеток B3D.');

  const { width, vertical } = development(node);
  const path = bendPath(node);
  const spans = path.map(span);
  const length = spans.reduce((total, span) => total + span.length, 0);
  if (Math.abs(length - width) > widthToleranceMm) return badNative('развёртка панели не совпадает с траекторией гиба.');
  const strips = spans.reduce((total, span) => total + span.steps, 0);
  const triangles = strips * 2, boundarySegments = strips * 2 + 2;
  const bytes = bytesPerTriangle * triangles + bytesPerBoundarySegment * boundarySegments;
  if (strips > maxStrips || triangles > budget.triangles || boundarySegments > budget.edgeSegments || bytes > budget.bytes)
    return badNative('превышен лимит сетки гиба панели.');
  checkPath(path, spans);

  const boundsMm = worldBounds(path, vertical, world);
  const result = surface(spans, vertical, length, strips);
  budget.triangles -= triangles;
  budget.edgeSegments -= boundarySegments;
  budget.bytes -= bytes;
  return { ...result, boundsMm };
}
