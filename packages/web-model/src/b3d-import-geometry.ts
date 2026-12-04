import { area, distance, endpoint, offsetPath, projectedRange, sweep, transformPath } from './contours.js';
import { extrusionComponents, framePoint, framedPanelBounds, geometryBounds } from './frames.js';
import { clipToolSection } from './milling-profile.js';
import { validateMilling } from './milling.js';
import { badNative, nativeChild, nativeContour, nativeValue, type B3dImportProfile, type NativeNode } from './native-artifact.js';
import { validateContourTopology, validateOpenPathTopology, validatePanelHoles } from './scene-edits-panel.js';
import type { Edge, ExtrusionGeometry, Frame, Hole, Milling, ScenePanel, Segment, Solid, Vec2, Vec3 } from './spec.js';

const tolerance = 0.001;
const limitMm = 1_000_000;
const tau = Math.PI * 2;
const cutFields = ['Name', 'Sign', 'Elem', 'Thickness', 'Contour', 'Trajectory'];
const unsupportedSweep = new Error('В текущей модели просмотра нельзя построить эту фрезеровку.');

export type GeometryBudget = { segments: number; triangles: number; holeChecks: number; contourChecks: number };
type Ring = { segments: Segment[]; sourceIndices: number[] };
type PanelShape = Pick<ScenePanel, 'plane' | 'contours' | 'edges' | 'holes' | 'milling' | 'min' | 'max' | 'frame' | 'bend'>;
export type SolidShape = Pick<Solid, 'frame' | 'geometry' | 'min' | 'max' | 'b3dExtrusionCaps'>;
type Bounds = Pick<Solid, 'min' | 'max'>;
type Cut = { kind: 'hole'; hole: Hole } | { kind: 'milling'; milling: Milling };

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

function chargeContourChecks(budget: GeometryBudget, count: number) {
  budget.contourChecks -= count;
  if (budget.contourChecks < 0) badNative('слишком сложные контуры B3D для проверки.');
}

function reversed(segment: Segment): Segment {
  if (segment.type === 'circle') return segment;
  const points = { start: segment.end, end: segment.start };
  return segment.type === 'line' ? { ...segment, ...points } :
    { ...segment, ...points, clockwise: !segment.clockwise };
}

// В нативном файле участки могут идти в другом порядке и направлении.
// Индексы входных участков нужны для сопоставления кромки с контуром.
function assembleRings(segments: Segment[]): Ring[] {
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
  return rings;
}

export function readExtrusionReferenceRings(node: NativeNode, budget: GeometryBudget): Segment[][] {
  return assembleRings(curveList(node, 'Contour', budget)).map(ring => ring.segments);
}

function ringsOf(segments: Segment[], budget: GeometryBudget): Ring[] {
  const rings = assembleRings(segments);
  const paths = rings.map(ring => ring.segments);
  const vertices = paths.reduce((total, path) => total + vertexCount(path, .1), 0);
  if (vertices > 25_000) badNative('слишком сложная геометрия B3D для просмотра.');
  chargeContourChecks(budget, vertices);
  validateContourTopology(paths, badNative, count => chargeContourChecks(budget, count));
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

function circularHole(circle: Extract<Segment, { type: 'circle' }>, section: Segment[], thickness: number, offset: Vec2): Hole | undefined {
  if (section.length !== 4 || section.some(segment => segment.type !== 'line')) return;
  const [x0, x1] = projectedRange(section, [1, 0]), [low, high] = projectedRange(section, [0, 1]);
  if (Math.abs(x0) > tolerance || Math.abs(x1 - circle.radius) > tolerance) return;
  const corners: Vec2[] = [[x0, low], [x0, high], [x1, low], [x1, high]];
  const throughEntry = low <= tolerance, throughExit = high >= thickness - tolerance;
  if (!corners.every(corner => section.some(segment => near(endpoint(segment, false), corner)))) return;
  if ((!throughEntry && !throughExit) || high <= 0 || low >= thickness)
    return badNative('неподдерживаемое сечение обработки панели.');
  const center: Vec2 = [circle.center[0] - offset[0], circle.center[1] - offset[1]];
  const depth = Math.min(high, thickness) - Math.max(low, 0);
  return { center, depth, diameter: circle.radius * 2, face: throughEntry ? 'min' : 'max' };
}

function validateTrajectory(path: Segment[], budget: GeometryBudget): void {
  if (path.length === 1 && path[0].type === 'circle') return;
  if (path.some((segment, i) => segment.type === 'circle' ||
      (i > 0 && !near(endpoint(path[i - 1], true), endpoint(segment, false)))))
    badNative('соседние участки траектории обработки не соединены.');
  const vertices = vertexCount(path, .1);
  if (vertices > 25_000) badNative('слишком сложная траектория обработки.');
  chargeContourChecks(budget, vertices);
  const charge = (count: number) => chargeContourChecks(budget, count);
  if (near(endpoint(path[0], false), endpoint(path[path.length - 1], true)))
    validateContourTopology([path], badNative, charge);
  else validateOpenPathTopology(path, badNative, charge);
}

function polygon(points: Vec2[]): Segment[] {
  return points.map((start, i) => ({ type: 'line', start, end: points[(i + 1) % points.length] }));
}

function canBuildSweep(path: Segment[], profile: Vec2[], budget: GeometryBudget): boolean {
  const gap = distance(endpoint(path[0], false), endpoint(path[path.length - 1], true));
  const closed = gap < tolerance;
  // Сетка инструмента и смещение пути по-разному трактуют такой зазор.
  if (!closed && gap < .01) return false;
  const reject = (): never => { throw unsupportedSweep; };
  const charge = (count: number) => chargeContourChecks(budget, count);
  try {
    // При отсечении пластью корректное исходное сечение может распасться на несколько частей.
    validateContourTopology([polygon(profile)], reject, charge);
    const offsets = [...new Set(profile.map(([offset]) => offset))].sort((a, b) => a - b);
    charge((vertexCount(path, .1) + 1) * (offsets.length + 1));
    const axis = offsetPath(path, 0, reject);
    const segmentCount = axis.length - Number(!closed);
    let previous: Vec2[] | undefined;
    for (const offset of offsets) {
      const rail = offsetPath(path, offset, reject);
      for (let i = 0; i < segmentCount; i++) {
        const next = (i + 1) % axis.length;
        const [ax, ay] = axis[i], [bx, by] = axis[next];
        const [x0, y0] = rail[i], [x1, y1] = rail[next];
        if ((bx - ax) * (x1 - x0) + (by - ay) * (y1 - y0) <= 0) return false;
      }
      if (previous) {
        const loops = closed ? [polygon(previous), polygon(rail)].sort((a, b) => Math.abs(area(b)) - Math.abs(area(a)))
          : [polygon([...previous, ...rail.slice().reverse()])];
        validateContourTopology(loops, reject, charge);
      }
      previous = rail;
    }
    return true;
  } catch (error) {
    if (error === unsupportedSweep) return false;
    throw error;
  }
}

function readCut(cut: NativeNode, index: number, thickness: number, offset: Vec2, budget: GeometryBudget, importProfile: B3dImportProfile): Cut | undefined {
  const fields = new Set(cut.children.map(field => field.name));
  if (cut.name !== 'Cut' || cut.value !== undefined || fields.size !== cut.children.length ||
      cut.children.some(field => cutFields.includes(field.name) && field.children.length))
    return badNative('повреждена запись обработки панели.');
  const elem = fields.has('Elem') ? nativeValue(cut, 'Elem') : -1;
  const toolThickness = fields.has('Thickness') ? nativeValue(cut, 'Thickness') : 0;
  if (typeof elem !== 'number' || !Number.isSafeInteger(elem) || elem < -1)
    return badNative('некорректное поле «Elem» обработки панели.');
  if (!measured(toolThickness) || toolThickness < 0)
    return badNative('некорректное поле «Thickness» обработки панели.');
  if (['Name', 'Sign'].some(field => fields.has(field) && typeof nativeValue(cut, field) !== 'string'))
    return badNative('некорректное имя или обозначение обработки панели.');

  const storedPath = nativeValue(cut, 'Trajectory');
  if (importProfile !== '10.13' && Buffer.isBuffer(storedPath) && storedPath.length === 4 && storedPath.readUInt32LE(0) === 0) {
    ringsOf(curveList(cut, 'Contour', budget), budget);
    return;
  }
  const trajectory = curveList(cut, 'Trajectory', budget);
  const [section, ...otherRings] = ringsOf(curveList(cut, 'Contour', budget), budget);
  validateTrajectory(trajectory, budget);
  if (elem !== -1 || toolThickness !== 0 || [...fields].some(field => !cutFields.includes(field)) || otherRings.length) return;

  const first = trajectory[0];
  if (first.type === 'circle') {
    const hole = circularHole(first, section.segments, thickness, offset);
    return hole && { kind: 'hole', hole };
  }
  if (trajectory.some(segment => segment.type !== 'line') || section.segments.some(segment => segment.type !== 'line')) return;

  // В B3D высота сечения отсчитывается от нижней пласти, а поперечный размер — влево по траектории.
  const [low, high] = projectedRange(section.segments, [0, 1]);
  if (high <= 0 || low >= thickness) return badNative('сечение обработки не пересекает толщину панели.');
  const face = low <= 0 ? 'min' : high >= thickness ? 'max' : undefined;
  if (!face) return;
  const points = section.segments.map(segment => endpoint(segment, false));
  const profile = clipToolSection(points, thickness, near).map(([x, y]): Vec2 => [x, face === 'min' ? y : thickness - y]);
  if (profile.length < 3 || profile.length > 32 || trajectory.length > 120) return;
  const path = transformPath(trajectory, ([x, y]) => [x - offset[0], y - offset[1]]);
  if (!canBuildSweep(path, profile, budget)) return;
  return { kind: 'milling', milling: { id: 'cut-' + index, name: 'Фрезеровка ' + index, face, profile, path } };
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

const previewEdgeFields = new Set(['Elem', 'Mat', 'Thick', 'Width', 'Sign', 'Clip', 'Allowance', 'Overhung', 'Cut']);

type EdgeTreatment = Pick<Edge, 'allowanceMm' | 'overhangMm' | 'cutIndex'>;
type LocatedEdge = Omit<Edge, 'materialId'> & { node: NativeNode; sourceIndex: number };

function readPreviewEdgeTreatment(edge: NativeNode): EdgeTreatment {
  const fields = new Set(edge.children.map(field => field.name));
  const allowance = fields.has('Allowance') ? nativeValue(edge, 'Allowance') : 0;
  const overhang = fields.has('Overhung') ? nativeValue(edge, 'Overhung') : 0;
  const cut = fields.has('Cut') ? nativeValue(edge, 'Cut') : -1;
  if (edge.name !== 'Butt' || edge.value !== undefined || fields.size !== edge.children.length ||
      edge.children.some(field => field.children.length || !previewEdgeFields.has(field.name)) ||
      ['Mat', 'Sign'].some(name => fields.has(name) && typeof nativeValue(edge, name) !== 'string') ||
      !measured(allowance) || allowance < 0 || !measured(overhang) || overhang < 0 ||
      typeof cut !== 'number' || !Number.isSafeInteger(cut) || cut < -1 ||
      (fields.has('Width') && nativeValue(edge, 'Width') === undefined) ||
      ((fields.has('Clip') || allowance > 0 || overhang > 0 || cut >= 0) && nativeValue(edge, 'Clip') !== false)) {
    return badNative('неподдерживаемая обработка кромки.');
  }
  return {
    ...(allowance > 0 && { allowanceMm: allowance }),
    ...(overhang > 0 && { overhangMm: overhang }),
    ...(cut >= 0 && { cutIndex: cut }),
  };
}

function validateEdgeCutGroups(groups: ReadonlyMap<number, LocatedEdge[]>, occurrences: ReadonlyMap<number, number>,
  rings: Ring[]): void {
  for (const group of groups.values()) {
    const [first] = group;
    const material = nativeValue(first.node, 'Mat');
    const sign = nativeValue(first.node, 'Sign');
    const rawWidth = nativeValue(first.node, 'Width') ?? 0;
    if (typeof material !== 'string' || !material.trim() || group.some(edge =>
      occurrences.get(edge.sourceIndex) !== 1 || edge.contourIndex !== first.contourIndex ||
      edge.thickness !== first.thickness || edge.allowanceMm !== first.allowanceMm || edge.overhangMm !== first.overhangMm ||
      nativeValue(edge.node, 'Mat') !== material || nativeValue(edge.node, 'Sign') !== sign ||
      (nativeValue(edge.node, 'Width') ?? 0) !== rawWidth)) {
      badNative('неоднозначный отрез кромки.');
    }

    // У замкнутого контура один разрыв отделяет сплошной отрез от остальных участков.
    const ringLength = rings[first.contourIndex].segments.length;
    const indices = new Set(group.map(edge => edge.segmentIndex));
    const ends = group.filter(({ segmentIndex }) => !indices.has((segmentIndex + 1) % ringLength)).length;
    if (ends > 1) badNative('несмежные участки образуют отрез кромки.');
  }
}

function panelEdges(node: NativeNode, rings: Ring[], thickness: number,
  addMaterial: (edge: NativeNode, thickness: number) => string, profile: B3dImportProfile): {
    edges: Edge[]; unsupportedEdges: number;
  } {
  const location = new Map<number, { contourIndex: number; segmentIndex: number }>();
  rings.forEach((ring, contourIndex) => ring.sourceIndices.forEach((source, segmentIndex) =>
    location.set(source, { contourIndex, segmentIndex })));
  const records = nativeChild(node, 'Butts')?.children ?? [];
  const modern = profile !== '10.13';
  const occurrences = new Map<number, number>();
  const cutGroups = new Map<number, LocatedEdge[]>();
  const located: LocatedEdge[] = [];
  for (const entry of records) {
    const sourceIndex = nativeValue(entry, 'Elem');
    const pos = typeof sourceIndex === 'number' && (modern || !occurrences.has(sourceIndex)) ? location.get(sourceIndex) : undefined;
    if (!pos || typeof sourceIndex !== 'number') return badNative('кромка ссылается на неверный участок.');
    occurrences.set(sourceIndex, (occurrences.get(sourceIndex) ?? 0) + 1);
    if (!modern && (nativeValue(entry, 'Clip') === true || (nativeValue(entry, 'Allowance') ?? 0) !== 0 ||
        (nativeValue(entry, 'Overhung') ?? 0) !== 0))
      badNative('неподдерживаемая обработка кромки.');
    const treatment = modern ? readPreviewEdgeTreatment(entry) : undefined;
    const edgeThickness = positiveDimension(nativeValue(entry, 'Thick'), 'толщина кромки');
    const rawWidth = nativeValue(entry, 'Width');
    const width = positiveDimension(modern && rawWidth === 0 ? thickness : rawWidth ?? thickness, 'ширина кромки');
    const edge = { ...pos, node: entry, sourceIndex, thickness: edgeThickness, width, ...treatment };
    located.push(edge);
    if (edge.cutIndex !== undefined) {
      const group = cutGroups.get(edge.cutIndex) ?? [];
      group.push(edge);
      cutGroups.set(edge.cutIndex, group);
    }
  }

  validateEdgeCutGroups(cutGroups, occurrences, rings);
  const edges: Edge[] = [];
  let unsupportedEdges = 0;
  for (const { node: entry, sourceIndex, ...edge } of located) {
    if ((occurrences.get(sourceIndex) ?? 0) > 1) {
      unsupportedEdges++;
      continue;
    }
    edges.push({ ...edge, materialId: addMaterial(entry, edge.thickness) });
  }
  return { edges, unsupportedEdges };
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

export function isUnconfirmedArcSweep(node: NativeNode, budget: GeometryBudget): boolean {
  const source = nativeValue(node, 'Trajectory');
  if (!Buffer.isBuffer(source) || source.length < 5 || source.readUInt32LE(0) !== 1 || source[4] !== 18) return false;
  const path = curveList(node, 'Trajectory', budget);
  if (path[0].type !== 'arc') return false;
  validateTrajectory(path, budget);
  ringsOf(curveList(node, 'Contour', budget), budget);
  return true;
}

export function readPanelGeometry(node: NativeNode, world: Frame, budget: GeometryBudget,
  addEdgeMaterial: (edge: NativeNode, thickness: number) => string, profile: B3dImportProfile = '10.13'): {
    shape: PanelShape; unsupportedCuts: number; unsupportedEdges: number;
  } {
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
  const holes: Hole[] = [], milling: Milling[] = [];
  let unsupportedCuts = 0;
  for (const [index, cut] of cuts.entries()) {
    const decoded = readCut(cut, index + 1, thickness, offset, budget, profile);
    if (!decoded) unsupportedCuts++;
    else if (decoded.kind === 'hole') holes.push(decoded.hole);
    else milling.push(decoded.milling);
  }
  const { edges, unsupportedEdges } = panelEdges(node, rings, thickness, addEdgeMaterial, profile);
  const profileVertices = contours.reduce((total, ring) => total + vertexCount(ring, .1), 0);
  validatePockets(holes, contours, thickness, profileVertices, budget);
  let vertices = profileVertices + 40 * holes.length;
  if (milling.length) {
    if (milling.length > 24) badNative('слишком много профильных фрезеровок на одной панели.');
    for (const cut of milling) {
      const pathVertices = vertexCount(cut.path, .1) + 1;
      chargeContourChecks(budget, 6 * pathVertices * (profileVertices + holes.length) + cut.profile.length ** 2);
      vertices += 2 * pathVertices * cut.profile.length;
    }
    validateMilling(milling, contours, thickness, holes, 'Панель B3D');
  }
  const common = { plane: 'xy' as const, contours, holes, edges, ...(milling.length && { milling }) };
  if (nativeChild(node, 'Bent')) {
    const result = cylindricalPanel(node, world, thickness, width, height, offset, budget);
    const strips = Math.ceil(width / (2 * result.bend.outerRadius * subdivision(result.bend.outerRadius, .1)));
    chargeGeometry(budget, (4 * vertices + 4) * Math.max(strips, 1));
    checkImportBounds(result);
    return { shape: { ...common, ...result }, unsupportedCuts, unsupportedEdges };
  }
  const frame = { ...world, origin: framePoint(world, [u0, v0, 0]), thickness, width, height };
  const bounds = framedPanelBounds(contours, thickness, frame);
  chargeGeometry(budget, 4 * vertices + 4);
  checkImportBounds(bounds);
  return { shape: { ...common, frame, ...bounds }, unsupportedCuts, unsupportedEdges };
}

type ExtrusionCaps = NonNullable<Solid['b3dExtrusionCaps']>;
// В контрольных профилях 23.15 выход плоскостей за торец из-за округления меньше 0,000014 мм.
const capRoundoffMm = 0.00002;
const capNormalTolerance = 1e-6;
const unsupportedCaps = () => badNative('неподдерживаемая экструзия с секущими плоскостями.');

function extrusionCaps(planes: NativeNode[], contours: Segment[][], height: number): ExtrusionCaps {
  if (planes.length !== 2 || contours.some(loop => loop.some(segment => segment.type !== 'line'))) return unsupportedCaps();
  const parsed = planes.map(plane => {
    const fields = new Set(plane.children.map(field => field.name));
    if (plane.name !== '' || plane.value !== undefined || fields.size !== 4 || plane.children.length !== 4 ||
        plane.children.some(field => field.children.length) || !['x', 'y', 'z', 'd'].every(name => fields.has(name)))
      return unsupportedCaps();
    const x = nativeValue(plane, 'x'), y = nativeValue(plane, 'y'), z = nativeValue(plane, 'z'), d = nativeValue(plane, 'd');
    if (!measured(x) || !measured(y) || !measured(z) || !measured(d) ||
        Math.abs(Math.abs(x) - Math.SQRT1_2) > capNormalTolerance ||
        Math.abs(Math.abs(z) - Math.SQRT1_2) > capNormalTolerance ||
        Math.abs(y) > capNormalTolerance || Math.abs(Math.hypot(x, y, z) - 1) > capNormalTolerance) return unsupportedCaps();
    // У наблюдаемых торцевых плоскостей тело лежит в локальном полупространстве n·p + d >= 0.
    return { z, cap: { slope: [-x / z, y === 0 ? 0 : -y / z] as Vec2, offset: -d / z } };
  });
  const lower = parsed.find(plane => plane.z > 0)?.cap, upper = parsed.find(plane => plane.z < 0)?.cap;
  if (!lower || !upper || Math.sign(lower.slope[0]) === Math.sign(upper.slope[0])) return unsupportedCaps();
  const [outer] = contours;
  const [lowerMin, lowerMax] = projectedRange(outer, lower.slope);
  const [upperMin, upperMax] = projectedRange(outer, upper.slope);
  const [gapMin] = projectedRange(outer, [upper.slope[0] - lower.slope[0], upper.slope[1] - lower.slope[1]]);
  if (lowerMin + lower.offset < -capRoundoffMm || upperMax + upper.offset > height + capRoundoffMm ||
      lowerMax + lower.offset <= capRoundoffMm || upperMin + upper.offset >= height - capRoundoffMm ||
      gapMin + upper.offset - lower.offset <= capRoundoffMm) return unsupportedCaps();
  return { lower, upper };
}

function cappedExtrusionBounds(contours: Segment[][], height: number, frame: Frame, caps: ExtrusionCaps): Bounds {
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const ring of contours) for (const segment of ring) {
    const [u, v] = endpoint(segment, false);
    for (const { slope, offset } of [caps.lower, caps.upper]) {
      const z = Math.max(0, Math.min(height, u * slope[0] + v * slope[1] + offset));
      const point = framePoint(frame, [u, v, z]);
      for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis], point[axis]);
        max[axis] = Math.max(max[axis], point[axis]);
      }
    }
  }
  return { min, max };
}

function extrusionFrame(frame: Frame, thickness: number): Frame {
  return thickness < 0 ? { ...frame, origin: framePoint(frame, [0, 0, thickness]) } : frame;
}

export function readFilledB3dExtrusion(contours: Segment[][], componentStarts: number[], frame: Frame, thickness: number,
  budget: GeometryBudget): SolidShape {
  const geometry: ExtrusionGeometry = { kind: 'extrusion', height: Math.abs(thickness), contours, componentStarts };
  const vertices = contours.reduce((total, ring) => total + vertexCount(ring, .1), 0);
  if (vertices > 25_000) badNative('слишком сложная геометрия B3D для просмотра.');
  const charge = (count: number) => chargeContourChecks(budget, count);
  charge(vertices);
  for (const component of extrusionComponents(geometry)) validateContourTopology(component, badNative, charge);
  // В сечении с островом проверяем зазор между вырезом первой области и внешним контуром второй.
  if (componentStarts[1] === 2) validateContourTopology(contours.slice(1), badNative, charge);
  chargeGeometry(budget, 4 * (vertices + componentStarts.length));
  const solidFrame = extrusionFrame(frame, thickness);
  const bounds = geometryBounds(geometry, solidFrame);
  checkImportBounds(bounds);
  return { ...bounds, geometry, frame: solidFrame };
}

export function readSolidGeometry(node: NativeNode, type: number, frame: Frame, budget: GeometryBudget,
  profile: B3dImportProfile = '10.13'): SolidShape {
  const rings = ringsOf(curveList(node, 'Contour', budget), budget);
  let geometry: Solid['geometry'];
  let solidFrame = frame;
  let b3dExtrusionCaps: ExtrusionCaps | undefined;
  if (type === 2004) {
    const clips = nativeChild(node, 'ClipPlanes');
    const raw = nativeValue(node, 'Thickness');
    const signed = profile !== '10.13' && typeof raw === 'number' && raw < 0;
    if (clips?.value !== undefined || clips?.children.length && (profile === '10.13' || signed)) return unsupportedCaps();
    const height = positiveDimension(signed ? -raw : raw, 'высота экструзии');
    if (signed) solidFrame = extrusionFrame(frame, -height);
    const contours = rings.map(ring => ring.segments);
    chargeGeometry(budget, 4 * contours.reduce((total, ring) => total + vertexCount(ring, .1), 0) + 4);
    if (clips?.children.length) b3dExtrusionCaps = extrusionCaps(clips.children, contours, height);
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
  const bounds = b3dExtrusionCaps && geometry.kind === 'extrusion'
    ? cappedExtrusionBounds(geometry.contours, geometry.height, solidFrame, b3dExtrusionCaps)
    : geometryBounds(geometry, solidFrame);
  checkImportBounds(bounds);
  return { ...bounds, geometry, frame: solidFrame, ...(b3dExtrusionCaps && { b3dExtrusionCaps }) };
}
