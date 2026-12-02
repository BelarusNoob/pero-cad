import { z } from 'zod';

const wallId = z.string().regex(/^[A-Za-z0-9._~:-]{1,128}$/u);
const coordinate = z.number().finite().min(-100_000).max(100_000);
const vertexSchema = z.object({ id: wallId, xMm: coordinate, zMm: coordinate }).strict();
const wallSchema = z.object({ id: wallId, startVertexId: wallId, endVertexId: wallId }).strict();
const graphShape = z.object({
  vertices: z.array(vertexSchema).max(128),
  walls: z.array(wallSchema).max(128),
}).strict();

export type PlannerWallVertex = z.infer<typeof vertexSchema>;
export type PlannerWallEdge = z.infer<typeof wallSchema>;
export type PlannerWallGraph = z.infer<typeof graphShape>;
type Point = [number, number];
export interface PlannerWallPath {
  vertices: PlannerWallVertex[];
  walls: PlannerWallEdge[];
  closed: boolean;
}
export interface PlannerWallSpan {
  id: string;
  start: PlannerWallVertex;
  end: PlannerWallVertex;
  lengthMm: number;
  tangent: Point;
  outward: Point;
}
export interface PlannerWallFootprint {
  wallId: string;
  polygon: Point[];
}
export interface PlannerWallOpeningRange {
  startMm: number;
  endMm: number;
}

const epsilon = 1e-6;
const straightTurn = 1e-10;
const point = (vertex: PlannerWallVertex): Point => [vertex.xMm, vertex.zMm];
const subtract = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1]];
const cross = (a: Point, b: Point) => a[0] * b[1] - a[1] * b[0];
const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1];
const offset = (a: Point, direction: Point, distance: number): Point =>
  [a[0] + direction[0] * distance, a[1] + direction[1] * distance];

type Ends = { edge: PlannerWallEdge; start: PlannerWallVertex; end: PlannerWallVertex };

function orientation(a: Point, b: Point, c: Point) {
  const direction = subtract(b, a);
  const side = cross(direction, subtract(c, a));
  const tolerance = epsilon * Math.hypot(...direction);
  return Math.abs(side) <= tolerance ? 0 : Math.sign(side);
}

function withinSegment(a: Point, b: Point, p: Point) {
  return p.every((value, axis) => value >= Math.min(a[axis], b[axis]) - epsilon &&
    value <= Math.max(a[axis], b[axis]) + epsilon);
}

function edgesCross(a: Ends, b: Ends) {
  const shared = [a.start, a.end].find(vertex => vertex.id === b.start.id || vertex.id === b.end.id);
  if (shared) {
    const origin = point(shared);
    const first = subtract(point(shared.id === a.start.id ? a.end : a.start), origin);
    const second = subtract(point(shared.id === b.start.id ? b.end : b.start), origin);
    const length1 = Math.hypot(...first), length2 = Math.hypot(...second);
    // У общей вершины допустимо продолжение по прямой, но не возврат вдоль той же стены.
    const tolerance = Math.max(epsilon * Math.max(length1, length2), straightTurn * length1 * length2);
    return dot(first, second) > 0 && Math.abs(cross(first, second)) <= tolerance;
  }
  const [u, v, p, q] = [a.start, a.end, b.start, b.end].map(point);
  const [a1, a2, b1, b2] = [orientation(u, v, p), orientation(u, v, q), orientation(p, q, u), orientation(p, q, v)];
  return (a1 * a2 < 0 && b1 * b2 < 0) ||
    (a1 === 0 && withinSegment(u, v, p)) || (a2 === 0 && withinSegment(u, v, q)) ||
    (b1 === 0 && withinSegment(p, q, u)) || (b2 === 0 && withinSegment(p, q, v));
}

function analyseGraph(graph: PlannerWallGraph): PlannerWallPath | string {
  if (!graph.vertices.length && !graph.walls.length) return { vertices: [], walls: [], closed: false };
  const points = new Map(graph.vertices.map(vertex => [vertex.id, vertex]));
  if (points.size !== graph.vertices.length ||
      new Set(graph.vertices.map(vertex => JSON.stringify(point(vertex)))).size !== graph.vertices.length)
    return 'Вершины стен должны различаться.';
  if (new Set(graph.walls.map(wall => wall.id)).size !== graph.walls.length)
    return 'Идентификаторы стен должны различаться.';

  const incidents = new Map(graph.vertices.map(vertex => [vertex.id, [] as Ends[]]));
  const edges: Ends[] = [];
  for (const edge of graph.walls) {
    const start = points.get(edge.startVertexId), end = points.get(edge.endVertexId);
    if (!start || !end || Math.hypot(...subtract(point(start), point(end))) <= epsilon)
      return 'У каждой стены должны быть два разных конца.';
    const segment = { edge, start, end };
    edges.push(segment);
    incidents.get(start.id)!.push(segment);
    incidents.get(end.id)!.push(segment);
  }
  if (!edges.length || [...incidents.values()].some(list => !list.length || list.length > 2))
    return 'Соедините стены в одну цепочку без ветвлений и отдельных вершин.';
  for (let first = 0; first < edges.length; first++) {
    for (let next = first + 1; next < edges.length; next++) {
      if (edgesCross(edges[first], edges[next])) return 'Стены не должны пересекаться или идти поверх друг друга.';
    }
  }

  const ends = graph.vertices.filter(vertex => incidents.get(vertex.id)!.length === 1);
  const closed = ends.length === 0;
  if (!closed && ends.length !== 2) return 'Соедините стены в одну цепочку.';
  const first = ends[0] ?? graph.vertices[0], vertices = [first], walked: PlannerWallEdge[] = [];
  let current = first, prior: Ends | undefined;
  for (;;) {
    const segment = incidents.get(current.id)!.find(item => item !== prior);
    if (!segment) break;
    walked.push(segment.edge);
    current = segment.start.id === current.id ? segment.end : segment.start;
    if (current.id === first.id) break;
    vertices.push(current);
    prior = segment;
  }
  if (walked.length !== edges.length) return 'Все стены должны принадлежать одной цепочке.';

  if (closed) {
    const origin = point(vertices[0]);
    const area = vertices.reduce((total, vertex, index) =>
      total + cross(subtract(point(vertex), origin), subtract(point(vertices[(index + 1) % vertices.length]), origin)), 0);
    if (vertices.length < 3 || Math.abs(area) <= epsilon) return 'Замкнутый контур должен иметь ненулевую площадь.';
    if (area > 0) {
      vertices.splice(1, vertices.length - 1, ...vertices.slice(1).reverse());
      walked.reverse();
    }
  } else {
    const firstWall = graph.walls[0], index = walked.indexOf(firstWall);
    if (vertices[index].id !== firstWall.startVertexId) {
      vertices.reverse();
      walked.reverse();
    }
  }
  return { vertices, walls: walked, closed };
}

export const plannerWallGraphSchema = graphShape.superRefine((graph, ctx) => {
  const result = analyseGraph(graph);
  if (typeof result === 'string') ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['walls'], message: result });
});

/** У замкнутого обхода помещение справа. У открытого сторона задаётся первой стеной. */
export function plannerWallPath(graph: PlannerWallGraph): PlannerWallPath {
  const result = analyseGraph(graph);
  if (typeof result === 'string') throw new Error(result);
  return result;
}

function wallSpan(edge: PlannerWallEdge, walkStart: PlannerWallVertex, walkEnd: PlannerWallVertex): PlannerWallSpan {
  const direction = subtract(point(walkEnd), point(walkStart));
  const lengthMm = Math.hypot(...direction);
  const [x, z] = direction.map(value => value / lengthMm) as Point;
  const same = edge.startVertexId === walkStart.id;
  return {
    id: edge.id, start: same ? walkStart : walkEnd, end: same ? walkEnd : walkStart,
    lengthMm, tangent: same ? [x, z] : [-x, -z], outward: [-z, x],
  };
}

export function plannerWallSpans(graph: PlannerWallGraph): PlannerWallSpan[] {
  const { vertices, walls } = plannerWallPath(graph);
  const spans = new Map(walls.map((edge, index) =>
    [edge.id, wallSpan(edge, vertices[index], vertices[(index + 1) % vertices.length])]));
  return graph.walls.map(edge => spans.get(edge.id)!);
}

/** Полосы стен по внешнюю сторону проведённых внутренних граней. */
export function plannerWallFootprints(graph: PlannerWallGraph, thicknessMm: number): PlannerWallFootprint[] {
  const { vertices, walls, closed } = plannerWallPath(graph);
  const strips = walls.map((edge, index) => {
    const start = point(vertices[index]), end = point(vertices[(index + 1) % vertices.length]);
    const direction = subtract(end, start);
    const length = Math.hypot(...direction);
    const tangent: Point = [direction[0] / length, direction[1] / length];
    const normal: Point = [-tangent[1], tangent[0]];
    return {
      wallId: edge.id, start, end, length, tangent,
      outerStart: offset(start, normal, thicknessMm), outerEnd: offset(end, normal, thicknessMm),
    };
  });
  const bevels: PlannerWallFootprint[] = [];
  for (let index = closed ? 0 : 1; index < strips.length; index++) {
    const next = strips[index], prior = strips[(index + strips.length - 1) % strips.length];
    const turn = cross(prior.tangent, next.tangent);
    if (Math.abs(turn) <= straightTurn && dot(prior.tangent, next.tangent) > 0) {
      next.outerStart = prior.outerEnd;
      continue;
    }
    const along = cross(subtract(next.outerStart, prior.outerEnd), next.tangent) / turn;
    const joint = offset(prior.outerEnd, prior.tangent, along);
    const fromVertex = subtract(joint, next.start);
    const reach = Math.hypot(...fromVertex);
    if (turn < 0 && reach > 4 * thicknessMm) {
      bevels.push({ wallId: prior.wallId, polygon: [next.start, prior.outerEnd, next.outerStart] });
      continue;
    }
    // У вогнутого угла ограничиваем подрезку двумя соседними отрезками.
    const scale = turn > 0 ? Math.min(1, 4 * thicknessMm / reach,
      prior.length * .49 / Math.max(-dot(fromVertex, prior.tangent), epsilon),
      next.length * .49 / Math.max(dot(fromVertex, next.tangent), epsilon)) : 1;
    prior.outerEnd = next.outerStart = offset(next.start, fromVertex, scale);
  }
  return [
    ...strips.map(({ wallId, start, end, outerStart, outerEnd }) =>
      ({ wallId, polygon: [start, end, outerEnd, outerStart] })),
    ...bevels,
  ];
}

/** Участки полной толщины с отсчётом вдоль внутренней грани стены. */
export function plannerWallOpeningRanges(graph: PlannerWallGraph, thicknessMm: number): Map<string, PlannerWallOpeningRange | null> {
  const ranges = new Map<string, PlannerWallOpeningRange | null>();
  for (const { wallId, polygon } of plannerWallFootprints(graph, thicknessMm)) {
    if (polygon.length !== 4) continue;
    const [start, end, outerEnd, outerStart] = polygon;
    const [dx, dz] = subtract(end, start), length = Math.hypot(dx, dz);
    const tangent: Point = [dx / length, dz / length], outward: Point = [-tangent[1], tangent[0]];
    const beginning = subtract(outerStart, start), ending = subtract(outerEnd, start);
    const startMm = Math.max(0, dot(beginning, tangent)), endMm = Math.min(length, dot(ending, tangent));
    // Если подрезка сужает наружную грань, у прямого проёма нет участка полной толщины.
    const fullThickness = [beginning, ending].every(point => dot(point, outward) >= thicknessMm - epsilon);
    ranges.set(wallId, fullThickness && endMm - startMm > epsilon ? { startMm, endMm } : null);
  }
  return ranges;
}

function strictlyInside(value: Point, polygon: Point[]): boolean {
  let inside = false;
  for (const [index, a] of polygon.entries()) {
    const b = polygon[(index + 1) % polygon.length];
    if (orientation(a, b, value) === 0 && withinSegment(a, b, value)) return false;
    if ((a[1] > value[1]) !== (b[1] > value[1]) &&
      value[0] < a[0] + (b[0] - a[0]) * (value[1] - a[1]) / (b[1] - a[1])) inside = !inside;
  }
  return inside;
}

function penetratesRoom(wall: Point[], floor: Point[]): boolean {
  const center: Point = [wall.reduce((n, p) => n + p[0], 0) / wall.length, wall.reduce((n, p) => n + p[1], 0) / wall.length];
  if ([...wall, center].some(value => strictlyInside(value, floor)) || floor.some(value => strictlyInside(value, wall))) {
    return true;
  }
  return wall.some((a, index) => {
    const b = wall[(index + 1) % wall.length];
    return floor.some((c, next) => {
      const d = floor[(next + 1) % floor.length];
      return orientation(a, b, c) * orientation(a, b, d) < 0 && orientation(c, d, a) * orientation(c, d, b) < 0;
    });
  });
}

function wallPolygonsOverlap(a: Point[], b: Point[]): boolean {
  const separated = (polygon: Point[], other: Point[]) => polygon.some((point, index) => {
    const [dx, dz] = subtract(polygon[(index + 1) % polygon.length], point);
    const length = Math.hypot(dx, dz);
    if (length <= epsilon) return false;
    const normal: Point = [-dz / length, dx / length];
    const one = polygon.map(value => dot(value, normal)), two = other.map(value => dot(value, normal));
    return Math.min(Math.max(...one), Math.max(...two)) - Math.max(Math.min(...one), Math.min(...two)) <= epsilon;
  });
  return !separated(a, b) && !separated(b, a);
}

export function assertPlannerWallClearance(path: PlannerWallPath, footprints: readonly PlannerWallFootprint[]): void {
  const problem = () => new Error('Проверьте толщину стен в узкой части контура. Стены пересекаются или заходят внутрь помещения.');
  if (path.closed) {
    const inner = path.vertices.map(point);
    if (footprints.some(({ polygon }) => penetratesRoom(polygon, inner))) throw problem();
  }
  for (const [index, a] of footprints.entries()) {
    for (const b of footprints.slice(index + 1)) {
      if (wallPolygonsOverlap(a.polygon, b.polygon)) throw problem();
    }
  }
}

export function plannerWallGraphFromRectangle({ widthMm, depthMm }: { widthMm: number; depthMm: number }): PlannerWallGraph {
  const vertices = [
    { id: 'back-left', xMm: 0, zMm: depthMm },
    { id: 'back-right', xMm: widthMm, zMm: depthMm },
    { id: 'front-right', xMm: widthMm, zMm: 0 },
    { id: 'front-left', xMm: 0, zMm: 0 },
  ];
  return {
    vertices,
    walls: ['back', 'right', 'front', 'left'].map((id, index) => ({
      id, startVertexId: vertices[index].id, endVertexId: vertices[(index + 1) % vertices.length].id,
    })),
  };
}

export function plannerWallGraphMatchesRectangle({ widthMm, depthMm, wallGraph }:
  { widthMm: number; depthMm: number; wallGraph?: PlannerWallGraph }): boolean {
  if (!wallGraph) return true;
  if (wallGraph.vertices.length !== 4 || wallGraph.walls.length !== 4 ||
      !plannerWallGraphSchema.safeParse(wallGraph).success) return false;
  const measured = new Map(plannerWallSpans(wallGraph).map(span => [span.id, span]));
  const same = (left: PlannerWallVertex, right: PlannerWallVertex) => left.xMm === right.xMm && left.zMm === right.zMm;
  return plannerWallSpans(plannerWallGraphFromRectangle({ widthMm, depthMm })).every(expected => {
    const actual = measured.get(expected.id);
    return !!actual && same(actual.start, expected.start) && same(actual.end, expected.end);
  });
}
