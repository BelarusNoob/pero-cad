import { arc, area, axes, distance, endpoint, flatPoint, inLoop, line, projectedRange, rectangle, sample, sweep, transformPath } from './contours.js';
import { framedPanelBounds, framePoint } from './frames.js';
import { size } from './geometry-schema.js';
import { validateMilling, validatePath } from './milling.js';
import type { PanelEdit } from './scene-edits-schema.js';
import { modelError, type Edge, type Hole, type Scene, type ScenePanel, type Segment, type Vec2, type Vec3 } from './spec.js';

const EPS = .01;
const sides = ['bottom', 'right', 'top', 'left'] as const;
const sideNames = ['снизу', 'справа', 'сверху', 'слева'];
const corners = ['bottom-left', 'bottom-right', 'top-right', 'top-left'] as const;

function fail(panel: ScenePanel, reason: string): never {
  throw modelError('MODEL_INVALID', `«${panel.name}» — ${reason}`);
}

function dimensions(panel: ScenePanel): Vec3 {
  if (panel.bend) return [panel.bend.outerRadius * panel.bend.arcDegrees * Math.PI / 180, panel.max[1] - panel.min[1], panel.bend.thickness];
  if (panel.frame) return [panel.frame.width, panel.frame.height, panel.frame.thickness];
  const [u, v, t] = axes[panel.plane];
  return [panel.max[u] - panel.min[u], panel.max[v] - panel.min[v], panel.max[t] - panel.min[t]];
}

function boundary(panel: ScenePanel): Segment[][] {
  const [u, v] = dimensions(panel);
  return panel.contours ?? [rectangle(u, v)];
}

function range(outer: Segment[]) {
  return [projectedRange(outer, [1, 0]), projectedRange(outer, [0, 1])] as const;
}

type Straight = Extract<Segment, { type: 'line' }>;
function sideOf(segment: Straight, [[loU, hiU], [loV, hiV]]: ReturnType<typeof range>) {
  const on = (axis: 0 | 1, coordinate: number) =>
    Math.abs(segment.start[axis] - coordinate) < EPS && Math.abs(segment.end[axis] - coordinate) < EPS;
  return [on(1, loV), on(0, hiU), on(1, hiV), on(0, loU)].findIndex(Boolean);
}

function rectangleSides(panel: ScenePanel, loops: Segment[][]): number[] {
  const [u, v] = dimensions(panel);
  const outer = loops[0];
  if (panel.bend || outer?.length !== 4 || outer.some(segment => segment.type !== 'line'))
    fail(panel, 'для этой правки нужен плоский прямоугольный внешний контур. Сложный контур можно заменить отдельно.');
  validatePath(outer, panel.name, true);
  const limits = range(outer);
  if (Math.abs(limits[0][0]) >= EPS || Math.abs(limits[1][0]) >= EPS ||
      Math.abs(limits[0][1] - u) >= EPS || Math.abs(limits[1][1] - v) >= EPS)
    fail(panel, 'границы прямоугольного контура не совпадают с локальными габаритами панели.');
  const result = outer.map(segment => sideOf(segment as Straight, limits));
  if (result.includes(-1) || new Set(result).size !== 4 || Math.abs(Math.abs(area(outer)) - u * v) > EPS * Math.max(u + v, 1))
    fail(panel, 'нельзя однозначно определить четыре стороны прямоугольника.');
  return result;
}

function changeEdge(scene: Scene, panel: ScenePanel, loops: Segment[][], edit: Extract<PanelEdit, { action: 'setEdge' }>): ScenePanel {
  const selection = edit.selector;
  const contourIndex = selection.kind === 'segment' ? selection.contourIndex ?? 0 : 0;
  const loop = loops[contourIndex];
  if (!loop?.length) fail(panel, `контур ${contourIndex} для установки кромки отсутствует.`);
  let segmentIndex: number;
  if (selection.kind === 'segment') {
    segmentIndex = selection.segmentIndex;
  } else {
    const side = sides.indexOf(selection.side);
    const limits = range(loop);
    const candidates = loop.flatMap((segment, index) => segment.type === 'line' && sideOf(segment, limits) === side ? [index] : []);
    if (candidates.length !== 1) fail(panel, `кромку ${sideNames[side]} нельзя привязать однозначно. Укажите номер участка контура.`);
    segmentIndex = candidates[0];
  }
  if (!loop[segmentIndex]) fail(panel, `участок ${segmentIndex} контура ${contourIndex} для кромки отсутствует.`);
  const matches = (edge: Edge) => (edge.contourIndex ?? 0) === contourIndex && edge.segmentIndex === segmentIndex;
  const index = panel.edges.findIndex(matches);
  const edge = edit.edge;
  if (!edge) return index < 0 ? panel : { ...panel, edges: panel.edges.filter(item => !matches(item)) };
  if (scene.materials.find(material => material.id === edge.materialId)?.kind !== 'edge')
    fail(panel, `материал «${edge.materialId}» отсутствует в списке кромок проекта.`);
  const t = dimensions(panel)[2];
  if (contourIndex === 0 && panel.milling?.some(operation => operation.boundary === 'edge-open') &&
      validateMilling(panel.milling, loops, t, panel.holes, panel.name).has(segmentIndex))
    fail(panel, 'участок кромки занят открытой торцевой выборкой.');
  const width = edge.width ?? Math.max(19, t + 2);
  if (width < t - EPS) fail(panel, 'ширина кромки меньше толщины панели.');
  const edges = [...panel.edges];
  edges[index < 0 ? edges.length : index] = { ...edge, contourIndex, segmentIndex, width };
  return { ...panel, edges };
}

function polygonEdges(points: Vec2[], loop: number, closed: boolean) {
  const starts = closed ? points : points.slice(0, -1);
  return starts.map((a, index) => {
    const b = points[(index + 1) % points.length];
    return { a, b, index, loop, count: points.length, left: Math.min(a[0], b[0]), right: Math.max(a[0], b[0]),
      bottom: Math.min(a[1], b[1]), top: Math.max(a[1], b[1]) };
  });
}

const cross = (a: Vec2, b: Vec2, c: Vec2) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const tolerance = 1e-7;
function crosses(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const on = (p: Vec2, q: Vec2, r: Vec2) => Math.abs(cross(p, q, r)) < tolerance &&
    r.every((value, axis) => value >= Math.min(p[axis], q[axis]) - tolerance && value <= Math.max(p[axis], q[axis]) + tolerance);
  if (on(a, b, c) || on(a, b, d) || on(c, d, a) || on(c, d, b)) return true;
  return cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0;
}

function validateContours(panel: ScenePanel, loops: Segment[][]) {
  if (!loops.length) fail(panel, 'укажите внешний контур панели.');
  for (const loop of loops) {
    if (loop.length === 0) fail(panel, 'задан пустой контур.');
    validatePath(loop, panel.name, true);
    if (Math.abs(area(loop)) < EPS) fail(panel, 'контур не имеет площади.');
  }
  validateContourTopology(loops, reason => fail(panel, reason));
}

function validatePathEdges(shapes: Vec2[][], closed: boolean, reject: (reason: string) => never,
  charge?: (comparisons: number) => void): void {
  const segments = shapes.flatMap((points, loop) => polygonEdges(points, loop, closed)).sort((a, b) => a.left - b.left);
  function follows(first: (typeof segments)[number], second: (typeof segments)[number]) {
    return first.index + 1 === second.index || (closed && first.index + 1 === first.count && second.index === 0);
  }
  let active: typeof segments = [];
  for (const edge of segments) {
    charge?.(2 * active.length);
    active = active.filter(item => item.right >= edge.left - tolerance);
    for (const other of active) {
      if (other.top < edge.bottom - tolerance || edge.top < other.bottom - tolerance) continue;
      if (edge.loop === other.loop && (follows(edge, other) || follows(other, edge))) {
        const [first, second] = follows(edge, other) ? [edge, other] : [other, edge];
        const sameLine = Math.abs(cross(first.a, first.b, second.b)) < tolerance;
        const reverses = (first.a[0] - first.b[0]) * (second.b[0] - first.b[0]) + (first.a[1] - first.b[1]) * (second.b[1] - first.b[1]) > 0;
        if (sameLine && reverses) reject('соседние участки контура перекрываются.');
      } else if (crosses(edge.a, edge.b, other.a, other.b)) {
        reject(edge.loop === other.loop ? 'контур пересекает сам себя.' : 'контуры пересекаются или соприкасаются.');
      }
    }
    active.push(edge);
  }
}

export function validateOpenPathTopology(path: Segment[], reject: (reason: string) => never,
  charge?: (comparisons: number) => void): void {
  validatePathEdges([[...sample(path), endpoint(path[path.length - 1], true)]], false, reject, charge);
}

export function validateContourTopology(loops: Segment[][], reject: (reason: string) => never,
  charge?: (comparisons: number) => void): void {
  const shapes = loops.map(sample);
  validatePathEdges(shapes, true, reject, charge);
  const [outside, ...inside] = shapes;
  const outsideLimits = range(loops[0]);
  for (let index = 0; index < inside.length; index++) {
    const shape = inside[index];
    const limits = range(loops[index + 1]);
    charge?.(outside.length);
    if (!inLoop(shape[0], outside) || limits.some(([lo, hi], axis) => lo <= outsideLimits[axis][0] || hi >= outsideLimits[axis][1]))
      reject('вырез должен целиком находиться внутри внешнего контура, с зазором от торца.');
    if (inside.some(other => {
      if (other === shape) return false;
      charge?.(other.length);
      return inLoop(shape[0], other);
    })) reject('вырезы не могут быть вложены друг в друга.');
  }
}

function distanceTo(point: Vec2, segment: Segment) {
  if (segment.type === 'line') {
    const dx = segment.end[0] - segment.start[0], dy = segment.end[1] - segment.start[1];
    const numerator = (point[0] - segment.start[0]) * dx + (point[1] - segment.start[1]) * dy;
    const t = Math.max(0, Math.min(1, numerator / (dx * dx + dy * dy)));
    return distance(point, [segment.start[0] + t * dx, segment.start[1] + t * dy]);
  }
  const r = distance(point, segment.center);
  if (segment.type === 'circle') return Math.abs(r - segment.radius);
  const radius = distance(segment.start, segment.center);
  if (!r) return radius;
  const start = Math.atan2(segment.start[1] - segment.center[1], segment.start[0] - segment.center[0]);
  const angle = Math.atan2(point[1] - segment.center[1], point[0] - segment.center[0]);
  const sweepAngle = sweep(segment);
  const period = 2 * Math.PI;
  const offset = ((Math.sign(sweepAngle) * (angle - start) % period) + period) % period;
  return offset <= Math.abs(sweepAngle) + tolerance || period - offset < tolerance
    ? Math.abs(r - radius) : Math.min(distance(point, segment.start), distance(point, segment.end));
}

export function validatePanelHoles(holes: readonly Hole[], contours: Segment[][], thickness: number,
  reject: (reason: string) => never): void {
  if (!holes.length) return;
  const [outer, ...inner] = contours.map(sample);
  for (const hole of holes) {
    const name = 'name' in hole && typeof hole.name === 'string' ? ` «${hole.name}»` : ` (${hole.center.join(', ')} мм)`;
    if (hole.depth > thickness + .001) reject(`глубина отверстия${name} больше толщины панели.`);
    if (!inLoop(hole.center, outer) || inner.some(loop => inLoop(hole.center, loop)) ||
        contours.some(loop => loop.some(segment => distanceTo(hole.center, segment) <= hole.diameter / 2 + EPS)))
      reject(`отверстие${name} выходит на торец панели или пересекает вырез.`);
  }
}

function validateMachining(panel: ScenePanel, contours: Segment[][], thickness: number) {
  validatePanelHoles(panel.holes, contours, thickness, reason => fail(panel, reason));
  if (panel.milling?.length) validateMilling(panel.milling, contours, thickness, panel.holes, panel.name);
}

function planarBounds(panel: ScenePanel, contours: Segment[][], [u, v, t]: Vec3, shift: Vec3) {
  if (panel.frame) {
    const frame = { ...panel.frame, origin: framePoint(panel.frame, shift), width: u, height: v, thickness: t };
    return { frame, ...framedPanelBounds(contours, t, frame) };
  }
  const min = flatPoint(panel.plane, panel.min, ...shift);
  return { min, max: flatPoint(panel.plane, min, u, v, t) };
}

function checkedPanel(panel: ScenePanel, contours: Segment[][], dimensions: Vec3, shift: Vec3, edges: Edge[]): ScenePanel {
  const move = ([u, v]: Vec2): Vec2 => [u - shift[0], v - shift[1]];
  const inPlane = shift[0] !== 0 || shift[1] !== 0;
  const result: ScenePanel = {
    ...panel, ...planarBounds(panel, contours, dimensions, shift), contours, edges,
    holes: inPlane ? panel.holes.map(hole => ({ ...hole, center: move(hole.center) })) : panel.holes,
    ...(inPlane && panel.milling && { milling: panel.milling.map(operation => ({ ...operation, path: transformPath(operation.path, move) })) }),
  };
  validateMachining(result, contours, dimensions[2]);
  return result;
}

function remapSides(panel: ScenePanel, oldSides: number[], indices: number[]): Edge[] {
  return panel.edges.map(edge => {
    if ((edge.contourIndex ?? 0) !== 0) return edge;
    const side = oldSides[edge.segmentIndex];
    if (indices[side] === undefined) fail(panel, `после обработки кромке ${sideNames[side] ?? ''} не хватает прямого участка.`);
    return { ...edge, contourIndex: 0, segmentIndex: indices[side] };
  });
}

function resize(panel: ScenePanel, loops: Segment[][], edit: Extract<PanelEdit, { action: 'resizePanel' }>) {
  const sideMap = rectangleSides(panel, loops);
  const before = dimensions(panel);
  const after: Vec3 = [edit.size.u ?? before[0], edit.size.v ?? before[1], edit.size.thickness ?? before[2]];
  if (after.every((value, index) => value === before[index])) return panel;
  if (after[2] > 150) fail(panel, 'толщина плоской панели должна быть не больше 150 мм.');
  if (after[2] !== before[2] && panel.edges.some(edge => edge.width < after[2] - EPS))
    fail(panel, 'после изменения толщины ширины существующей кромки не хватит. Укажите подходящую кромку.');
  const fraction = edit.anchor === 'center' ? .5 : edit.anchor === 'max' ? 1 : 0;
  const shift = before.map((value, index) => (value - after[index]) * fraction) as Vec3;
  const cuts = loops.slice(1).map(loop => transformPath(loop, ([u, v]) => [u - shift[0], v - shift[1]]));
  const contours = [rectangle(after[0], after[1]), ...cuts];
  validateContours(panel, contours);
  return checkedPanel(panel, contours, after, shift, remapSides(panel, sideMap, [0, 1, 2, 3]));
}

function treat(panel: ScenePanel, loops: Segment[][], edit: Extract<PanelEdit, { action: 'treatCorners' }>) {
  const sideMap = rectangleSides(panel, loops);
  const dims = dimensions(panel);
  const [u, v] = dims;
  const offsets = corners.map(corner => edit.corners.includes(corner) ? edit.size : 0);
  const [bl, br, tr, tl] = offsets;
  const points: { start: Vec2; end: Vec2; center: Vec2 }[] = [
    { start: [0, bl], end: [bl, 0], center: [bl, bl] },
    { start: [u - br, 0], end: [u, br], center: [u - br, br] },
    { start: [u, v - tr], end: [u - tr, v], center: [u - tr, v - tr] },
    { start: [tl, v], end: [0, v - tl], center: [tl, v - tl] },
  ];
  const contour: Segment[] = [];
  const sideIndices: number[] = [];
  const existing = new Map(panel.edges.filter(edge => (edge.contourIndex ?? 0) === 0).map(edge => [sideMap[edge.segmentIndex], edge]));
  const around: Edge[] = [];
  for (let side = 0; side < 4; side++) {
    const next = (side + 1) % 4;
    const remaining = (side % 2 ? v : u) - offsets[side] - offsets[next];
    if (remaining < -EPS) fail(panel, `обработка углов ${sideNames[side]} пересекается. Уменьшите размер.`);
    if (remaining > EPS) {
      sideIndices[side] = contour.length;
      contour.push(line(points[side].end, points[next].start));
    }
    if (!offsets[next]) continue;
    const { start, end, center } = points[next];
    const previousEdge = existing.get(side), nextEdge = existing.get(next);
    // A continuous band can follow a new corner when both adjoining sides use the same tape.
    if (previousEdge && nextEdge && previousEdge.materialId === nextEdge.materialId && previousEdge.width === nextEdge.width &&
      previousEdge.thickness === nextEdge.thickness) around.push({ ...previousEdge, contourIndex: 0, segmentIndex: contour.length });
    contour.push(edit.treatment === 'round' ? arc(start, end, center) : line(start, end));
  }
  const contours = [contour, ...loops.slice(1)];
  validateContours(panel, contours);
  return checkedPanel(panel, contours, dims, [0, 0, 0], [...remapSides(panel, sideMap, sideIndices), ...around]);
}

function sameSegment(a: Segment, b: Segment): boolean {
  if (a.type === 'circle' || b.type === 'circle') return a.type === 'circle' && b.type === 'circle' &&
    distance(a.center, b.center) < EPS && Math.abs(a.radius - b.radius) < EPS;
  if (a.type !== b.type) return false;
  const direct = distance(a.start, b.start) < EPS && distance(a.end, b.end) < EPS;
  const reversed = distance(a.start, b.end) < EPS && distance(a.end, b.start) < EPS;
  if (a.type === 'line' || b.type === 'line') return direct || reversed;
  return distance(a.center, b.center) < EPS && (direct && a.clockwise === b.clockwise || reversed && a.clockwise !== b.clockwise);
}

function replaceContours(panel: ScenePanel, old: Segment[][], edit:Extract<PanelEdit,{action:'replaceContours'}>) {
  const replacement=edit.contours;
  if (panel.bend) fail(panel, 'замена контура доступна для плоских панелей. Для гнутой детали укажите параметры гиба.');
  validateContours(panel, replacement);
  const [[loU, hiU], [loV, hiV]] = range(replacement[0]);
  const u = hiU - loU, v = hiV - loV;
  if (!size.safeParse(u).success || !size.safeParse(v).success) fail(panel, 'проверьте габариты нового контура.');
  const mapped=new Map<string,[number,number][]>(),assigned=new Set<string>();
  for(const entry of edit.edgeMap??[]){
    const key=entry.from.join('/');
    if(mapped.has(key)||!entry.to.length)fail(panel,'повтор или пустой список при переносе кромки.');
    mapped.set(key,entry.to);
  }
  const edges = panel.edges.flatMap(edge => {
    const key=(edge.contourIndex??0)+'/'+edge.segmentIndex;
    const explicit=mapped.get(key);
    mapped.delete(key);
    const source = old[edge.contourIndex ?? 0]?.[edge.segmentIndex];
    const targets = explicit?.map(([contourIndex,segmentIndex])=>({contourIndex,segmentIndex}))??
      (source ? replacement.flatMap((loop, contourIndex) => loop.flatMap((segment, segmentIndex) =>
        sameSegment(source, segment) ? [{ contourIndex, segmentIndex }] : [])) : []);
    if (!explicit&&targets.length!==1)throw Object.assign(modelError('MODEL_INVALID',
      '«'+panel.name+'» — кромка участка '+edge.segmentIndex+' контура '+(edge.contourIndex??0)+
      ' не переносится однозначно. Укажите адреса торцов в edgeMap для переноса ленты.'),{edgeTarget:panel.id});
    return targets.map(target=>{
      const address=target.contourIndex+'/'+target.segmentIndex;
      if(!replacement[target.contourIndex]?.[target.segmentIndex]||assigned.has(address))
        fail(panel,'повтор или неизвестный участок назначения кромки '+address+'.');
      assigned.add(address);
      return {...edge,...target};
    });
  });
  if(mapped.size)fail(panel,'на указанном исходном участке нет кромки.');
  const contours = replacement.map(loop => transformPath(loop, ([x, y]) => [x - loU, y - loV]));
  return checkedPanel(panel, contours, [u, v, dimensions(panel)[2]], [loU, loV, 0], edges);
}

export function applyPanelEdit(scene: Scene, panel: ScenePanel, edit: PanelEdit): ScenePanel {
  if (edit.target.id !== panel.id) fail(panel, 'правка назначена другой панели.');
  const contours = boundary(panel);
  switch (edit.action) {
    case 'setEdge': return changeEdge(scene, panel, contours, edit);
    case 'resizePanel': return resize(panel, contours, edit);
    case 'treatCorners': return treat(panel, contours, edit);
    case 'replaceContours': return replaceContours(panel, contours, edit);
    case 'addHole':
    case 'replaceHoles': {
      const holes: Hole[] = edit.action === 'addHole' ? [...panel.holes, edit.hole] : edit.holes;
      const next = { ...panel, holes };
      validateMachining(next, contours, dimensions(panel)[2]);
      return next;
    }
    case 'addMilling':
    case 'replaceMilling': {
      const milling = edit.action === 'addMilling' ? [...(panel.milling ?? []), edit.operation] : edit.operations;
      const opened = validateMilling(milling, contours, dimensions(panel)[2], panel.holes, panel.name);
      const edges = panel.edges.filter(edge => (edge.contourIndex ?? 0) !== 0 || !opened.has(edge.segmentIndex));
      return { ...panel, milling, edges };
    }
  }
}
