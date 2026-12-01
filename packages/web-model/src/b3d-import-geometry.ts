import { area, distance, endpoint, projectedRange, sweep, transformPath } from './contours.js';
import { framePoint, framedPanelBounds, geometryBounds } from './frames.js';
import { badNative, nativeChild, nativeContour, nativeValue, type NativeNode } from './native-artifact.js';
import { validateContourTopology, validatePanelHoles } from './scene-edits-panel.js';
import type { Edge, Frame, Hole, ScenePanel, Segment, Solid, Vec2, Vec3 } from './spec.js';

const tolerance = 0.001;
const limitMm = 1_000_000;
const tau = Math.PI * 2;

export type GeometryBudget = { segments: number; triangles: number; holeChecks: number; contourChecks: number };
type Ring = { segments: Segment[]; sourceIndices: number[] };
type PanelShape = Pick<ScenePanel, 'plane' | 'contours' | 'edges' | 'holes' | 'min' | 'max' | 'frame' | 'bend'>;
type SolidShape = Pick<Solid, 'frame' | 'geometry' | 'min' | 'max'>;
type Bounds = Pick<Solid, 'min' | 'max'>;

function measured(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limitMm;
}

function positiveDimension(value: unknown, name: string): number {
  if (!measured(value) || value <= 0) return badNative('некорректное поле «' + name + '».');
  return value;
}

export function checkImportBounds(bounds: Bounds): void {
  if (![...bounds.min, ...bounds.max].every(measured) || bounds.max.some((size, i) => size <= bounds.min[i]))
    badNative('некорректные или слишком большие габариты детали.');
}

function curveList(node: NativeNode, field: string, budget: GeometryBudget): Segment[] {
  const segments = nativeContour(node, field, Math.min(1024, budget.segments));
  budget.segments -= segments.length;
  for (const segment of segments) {
    if (segment.type === 'circle') {
      positiveDimension(segment.radius, 'радиус окружности');
      if (!segment.center.every(measured)) badNative('недопустимый центр окружности.');
      continue;
    }
    if (![...segment.start, ...segment.end].every(measured))
      badNative('некорректные координаты участка контура.');
    if (segment.type === 'line') {
      if (distance(segment.start, segment.end) <= 1e-8) badNative('нулевая длина участка контура.');
      continue;
    }
    const radius = distance(segment.start, segment.center);
    if (!segment.center.every(measured) || radius <= 1e-8 || radius > limitMm ||
        Math.abs(distance(segment.end, segment.center) - radius) > tolerance)
      badNative('некорректный радиус дуги.');
  }
  return segments;
}

function near(a: Vec2, b: Vec2) {
  return distance(a, b) <= tolerance;
}

function reversed(segment: Segment): Segment {
  if (segment.type === 'circle') return segment;
  const points = { start: segment.end, end: segment.start };
  return segment.type === 'line' ? { ...segment, ...points } :
    { ...segment, ...points, clockwise: !segment.clockwise };
}

// В нативном файле участки могут идти в другом порядке и направлении.
// Индексы входных участков нужны для сопоставления кромки с контуром.
function ringsOf(segments: Segment[], budget: GeometryBudget): Ring[] {
  const used = new Set<number>(), rings: Ring[] = [];
  for (const [index, segment] of segments.entries()) {
    if (used.has(index)) continue;
    const ring: Ring = { segments: [segment], sourceIndices: [index] };
    used.add(index);
    const start = endpoint(segment, false);
    let tail = endpoint(segment, true);
    while (!near(start, tail)) {
      const next = segments.findIndex((entry, i) => !used.has(i) && entry.type !== 'circle' &&
        (near(tail, entry.start) || near(tail, entry.end)));
      if (next < 0) return badNative('контур детали не замкнут.');
      const entry = near(tail, endpoint(segments[next], false)) ? segments[next] : reversed(segments[next]);
      used.add(next);
      ring.segments.push(entry);
      ring.sourceIndices.push(next);
      tail = endpoint(entry, true);
    }
    if (Math.abs(area(ring.segments)) <= 1e-8) badNative('контур детали не имеет площади.');
    rings.push(ring);
  }
  rings.sort((a, b) => Math.abs(area(b.segments)) - Math.abs(area(a.segments)));
  const paths = rings.map(ring => ring.segments);
  const vertices = paths.reduce((total, path) => total + vertexCount(path, .1), 0);
  if (vertices > 25_000) badNative('слишком сложная геометрия B3D для просмотра.');
  function charge(count: number) {
    budget.contourChecks -= count;
    if (budget.contourChecks < 0) badNative('слишком сложные контуры B3D для проверки.');
  }
  charge(vertices);
  validateContourTopology(paths, badNative, charge);
  return rings;
}

function subdivision(radius: number, precision: number) {
  return Math.acos(1 - Math.min(precision, radius / 8) / radius);
}

function vertexCount(path: Segment[], precision: number) {
  return path.reduce((count, segment) => {
    if (segment.type === 'line') return count + 1;
    if (segment.type === 'circle')
      return count + Math.max(12, Math.ceil(Math.PI / subdivision(segment.radius, precision)));
    const halfStep = subdivision(distance(segment.start, segment.center), precision);
    return count + Math.min(1024, Math.max(2, Math.ceil(Math.abs(sweep(segment)) / (2 * halfStep))));
  }, 0);
}

function chargeGeometry(budget: GeometryBudget, expectedTriangles: number) {
  budget.triangles -= expectedTriangles;
  if (budget.triangles < 0) badNative('слишком сложная геометрия B3D для просмотра.');
}

function circularHole(cut: NativeNode, thickness: number, offset: Vec2, budget: GeometryBudget): Hole {
  const [circle, ...other] = curveList(cut, 'Trajectory', budget);
  const [section, ...otherRings] = ringsOf(curveList(cut, 'Contour', budget), budget);
  const elem = nativeValue(cut, 'Elem') ?? -1, toolThickness = nativeValue(cut, 'Thickness') ?? 0;
  const path = section.segments;
  if (circle.type !== 'circle' || other.length || otherRings.length || path.length !== 4 ||
      path.some(segment => segment.type !== 'line') || elem !== -1 || toolThickness !== 0)
    return badNative('неподдерживаемая обработка панели.');
  const [x0, x1] = projectedRange(path, [1, 0]), [low, high] = projectedRange(path, [0, 1]);
  const corners: Vec2[] = [[x0, low], [x0, high], [x1, low], [x1, high]];
  const throughEntry = low <= tolerance, throughExit = high >= thickness - tolerance;
  if (Math.abs(x0) > tolerance || Math.abs(x1 - circle.radius) > tolerance ||
      !corners.every(corner => path.some(segment => near(endpoint(segment, false), corner))) ||
      (!throughEntry && !throughExit) || high <= 0 || low >= thickness)
    return badNative('неподдерживаемое сечение обработки панели.');
  const center: Vec2 = [circle.center[0] - offset[0], circle.center[1] - offset[1]];
  const depth = Math.min(high, thickness) - Math.max(low, 0);
  return { center, depth, diameter: circle.radius * 2, face: throughEntry ? 'min' : 'max' };
}

function validatePockets(holes: Hole[], contours: Segment[][], thickness: number,
  profileVertices: number, budget: GeometryBudget): void {
  if (!holes.length) return;
  budget.holeChecks -= holes.length * (profileVertices + holes.length);
  if (budget.holeChecks < 0) badNative('слишком много участков и выборок для проверки геометрии B3D.');
  validatePanelHoles(holes, contours, thickness, badNative);
  const depths = holes.map(({ face, depth }) => face === 'min'
    ? { low: 0, high: depth } : { low: thickness - depth, high: thickness });
  for (let i = 0; i < holes.length; i++) {
    for (let j = i + 1; j < holes.length; j++) {
      if (depths[i].high + tolerance < depths[j].low || depths[j].high + tolerance < depths[i].low) continue;
      if (distance(holes[i].center, holes[j].center) <= (holes[i].diameter + holes[j].diameter) / 2 + tolerance)
        badNative('отверстия на одной панели пересекаются.');
    }
  }
}

function panelEdges(node: NativeNode, rings: Ring[], thickness: number,
  addMaterial: (edge: NativeNode, thickness: number) => string): Edge[] {
  const used = new Set<number>();
  const location = new Map<number, { contourIndex: number; segmentIndex: number }>();
  rings.forEach((ring, contourIndex) => ring.sourceIndices.forEach((source, segmentIndex) =>
    location.set(source, { contourIndex, segmentIndex })));
  return (nativeChild(node, 'Butts')?.children ?? []).map(edge => {
    const source = nativeValue(edge, 'Elem');
    const pos = typeof source === 'number' && !used.has(source) ? location.get(source) : undefined;
    if (!pos || typeof source !== 'number') return badNative('кромка ссылается на неверный участок.');
    used.add(source);
    if (nativeValue(edge, 'Clip') === true || (nativeValue(edge, 'Allowance') ?? 0) !== 0 ||
        (nativeValue(edge, 'Overhung') ?? 0) !== 0)
      badNative('неподдерживаемая обработка кромки.');
    const edgeThickness = positiveDimension(nativeValue(edge, 'Thick'), 'толщина кромки');
    const width = positiveDimension(nativeValue(edge, 'Width') ?? thickness, 'ширина кромки');
    return { ...pos, materialId: addMaterial(edge, edgeThickness), thickness: edgeThickness, width };
  });
}

function cylindricalPanel(node: NativeNode, frame: Frame, thickness: number, width: number, height: number,
  offset: Vec2, budget: GeometryBudget): Bounds & { bend: NonNullable<ScenePanel['bend']> } {
  const path = curveList(node, 'BentContour', budget);
  const first = path[0];
  const normalUp = framePoint({ ...frame, origin: [0, 0, 0] }, [0, 1, 0]);
  if (first.type !== 'arc' || nativeValue(node, 'Bent') !== false ||
      (nativeValue(node, 'InterlayerThickness') ?? 0) !== 0 || Math.abs(offset[0]) > tolerance ||
      Math.hypot(normalUp[0], normalUp[1] - 1, normalUp[2]) > 1e-6)
    return badNative('неподдерживаемый тип гиба панели.');
  const radius = distance(first.start, first.center);
  let end = first.start, angle = 0;
  for (const arc of path) {
    if (arc.type !== 'arc' || arc.clockwise || !near(first.center, arc.center) || !near(end, arc.start) ||
        Math.abs(distance(arc.start, arc.center) - radius) > tolerance)
      return badNative('неподдерживаемая траектория гиба панели.');
    angle += sweep(arc);
    end = arc.end;
  }
  if (radius <= thickness || angle >= tau - 1e-8 || Math.abs(radius * angle - width) > 0.01)
    return badNative('развёртка панели не совпадает с траекторией гиба.');
  const localHeight = offset[1];
  const center3 = framePoint(frame, [first.center[0], localHeight, first.center[1]]);
  const start3 = framePoint(frame, [first.start[0], localHeight, first.start[1]]);
  const center: Vec2 = [center3[0], center3[2]];
  const start = Math.atan2(start3[2] - center[1], start3[0] - center[0]);
  const at = (radial: number, radians: number): Vec2 =>
    [center[0] + radial * Math.cos(radians), center[1] + radial * Math.sin(radians)];
  const arcs: Segment[] = [radius, radius - thickness].map(radial =>
    ({ type: 'arc', center, start: at(radial, start), end: at(radial, start + angle), clockwise: false }));
  const [lowX, highX] = projectedRange(arcs, [1, 0]), [lowZ, highZ] = projectedRange(arcs, [0, 1]);
  return {
    bend: { center, outerRadius: radius, thickness, startDegrees: start * 180 / Math.PI, arcDegrees: angle * 180 / Math.PI },
    min: [lowX, center3[1], lowZ], max: [highX, center3[1] + height, highZ],
  };
}

export function readPanelGeometry(node: NativeNode, world: Frame, budget: GeometryBudget,
  addEdgeMaterial: (edge: NativeNode, thickness: number) => string): PanelShape {
  const thickness = positiveDimension(nativeValue(node, 'Thick'), 'толщина панели');
  const rings = ringsOf(curveList(node, 'Contour', budget), budget);
  const outline = rings[0].segments;
  const [u0, u1] = projectedRange(outline, [1, 0]), [v0, v1] = projectedRange(outline, [0, 1]);
  const width = u1 - u0, height = v1 - v0;
  const offset: Vec2 = [u0, v0];
  const contours = rings.map(ring => transformPath(ring.segments, ([u, v]) => [u - u0, v - v0]));
  const cutList = nativeChild(node, 'Cuts'), holeList = nativeChild(node, 'Holes');
  const cuts = cutList?.children ?? [];
  if (cuts.length > 1024 || cutList?.value !== undefined || holeList?.children.length || holeList?.value !== undefined)
    return badNative('неподдерживаемый состав обработок панели.');
  const holes = cuts.map(cut => circularHole(cut, thickness, offset, budget));
  const edges = panelEdges(node, rings, thickness, addEdgeMaterial);
  const profileVertices = contours.reduce((total, ring) => total + vertexCount(ring, .1), 0);
  validatePockets(holes, contours, thickness, profileVertices, budget);
  const vertices = profileVertices + 40 * holes.length;
  if (nativeChild(node, 'Bent')) {
    const result = cylindricalPanel(node, world, thickness, width, height, offset, budget);
    const strips = Math.ceil(width / (2 * result.bend.outerRadius * subdivision(result.bend.outerRadius, .1)));
    chargeGeometry(budget, (4 * vertices + 4) * Math.max(strips, 1));
    checkImportBounds(result);
    return { plane: 'xy', contours, holes, edges, ...result };
  }
  const frame = { ...world, origin: framePoint(world, [u0, v0, 0]), thickness, width, height };
  const bounds = framedPanelBounds(contours, thickness, frame);
  chargeGeometry(budget, 4 * vertices + 4);
  checkImportBounds(bounds);
  return { plane: 'xy', contours, holes, edges, frame, ...bounds };
}

export function readSolidGeometry(node: NativeNode, type: number, frame: Frame, budget: GeometryBudget): SolidShape {
  const rings = ringsOf(curveList(node, 'Contour', budget), budget);
  let geometry: Solid['geometry'];
  if (type === 2004) {
    const clips = nativeChild(node, 'ClipPlanes');
    if (clips?.children.length || clips?.value !== undefined)
      return badNative('экструзия с секущими плоскостями пока не поддерживается.');
    const height = positiveDimension(nativeValue(node, 'Thickness'), 'высота экструзии');
    const contours = rings.map(ring => ring.segments);
    chargeGeometry(budget, 4 * contours.reduce((total, ring) => total + vertexCount(ring, .1), 0) + 4);
    geometry = { kind: 'extrusion', height, contours };
  } else {
    const [orbit, ...other] = curveList(node, 'Trajectory', budget);
    if (orbit.type !== 'circle' || other.length || !near(orbit.center, [0, 0]) || rings.length !== 1)
      return badNative('неподдерживаемая траектория тела вращения.');
    const profile = transformPath(rings[0].segments, ([inset, depth]) => [orbit.radius - inset, depth], true);
    const [min, max] = projectedRange(profile, [1, 0]);
    if (min < -1e-8 || max <= 0) return badNative('сечение тела пересекает ось вращения.');
    const divisions = Math.max(20, Math.ceil(Math.PI / subdivision(max, .045)));
    chargeGeometry(budget, 2 * divisions * vertexCount(profile, .045));
    geometry = { kind: 'turned', profile };
  }
  const bounds = geometryBounds(geometry, frame);
  checkImportBounds(bounds);
  return { ...bounds, geometry, frame };
}
