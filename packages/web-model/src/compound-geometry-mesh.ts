import initManifold, { type Manifold } from 'manifold-3d';
import { axes, flatPoint, rectangle } from './contours.js';
import { framePoint } from './frames.js';
import { readGlbTriangles, type WorldTriangle } from './glb-artifact.js';
import { diagnoseMotions } from './motion.js';
import { sceneBounds } from './scene-edits.js';
import { modelError, type Scene, type ScenePanel, type Vec2, type Vec3 } from './spec.js';
import type { CompoundAssembly } from './compound-geometry.js';

const kernel = await initManifold();
kernel.setup();

const tolerance = .1;
const axisIndex = { x: 0, y: 1, z: 2 } as const;
type Bounds = { min: Vec3; max: Vec3 };
type PartMesh = Bounds & { id: string; triangles: WorldTriangle[] };
type NodeGeometry = {
  parts: PartMesh[];
  summary: { partIds: string[]; motionIds: string[]; bounds: Bounds };
};
type Relation = CompoundAssembly['relations'][number];
type ContactFace = { partId: string; triangle: [Vec2, Vec2, Vec2] };
type RelationProof = Relation & { gapMm: number; areaMm2?: number; partIds?: string[]; patchCount?: number };
type ContactFailure = { reason: 'gap' } | { reason: 'area'; areaMm2: number };
export type CompoundContactDiagnostic = {
  kind: 'contact'; lowerId: string; upperId: string; axis: 'x' | 'y' | 'z'; gapMm: number; minAreaMm2: number;
} & ContactFailure;

function fail(message: string): never {
  throw modelError('MODEL_INVALID', message);
}

function surfaceMeshes(scene: Scene, glb: Buffer) {
  const expected = new Set([...scene.panels, ...(scene.solids ?? [])].map(part => part.id));
  const meshes = new Map<string, PartMesh>();
  for (const { partId, triangle } of readGlbTriangles(glb)) {
    if (!partId || !expected.has(partId)) fail('В GLB сборки обнаружена неизвестная деталь.');
    let mesh = meshes.get(partId);
    if (!mesh) {
      mesh = { id: partId, triangles: [], min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      meshes.set(partId, mesh);
    }
    for (const point of triangle) for (const [axis, coordinate] of point.entries()) {
      if (!Number.isFinite(coordinate)) fail('Деталь сборки имеет некорректную поверхность.');
      mesh.min[axis] = Math.min(mesh.min[axis], coordinate);
      mesh.max[axis] = Math.max(mesh.max[axis], coordinate);
    }
    mesh.triangles.push(triangle);
  }
  if (meshes.size !== expected.size) fail('В GLB сборки отсутствует деталь.');
  return meshes;
}

const area2 = ([ax, ay]: Vec2, [bx, by]: Vec2, [cx, cy]: Vec2) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);

function planeFaces(parts: readonly PartMesh[], axis: number, datum: number): ContactFace[] {
  return parts.flatMap(part => {
    if (datum < part.min[axis] - tolerance || datum > part.max[axis] + tolerance) return [];
    return part.triangles.flatMap(points => {
      if (!points.every(point => Math.abs(point[axis] - datum) <= tolerance)) return [];
      const triangle = points.map(point => point.filter((_, index) => index !== axis)) as ContactFace['triangle'];
      return Math.abs(area2(...triangle)) > 1e-8 ? [{ partId: part.id, triangle }] : [];
    });
  });
}

function polygonArea(points: Vec2[]) {
  return Math.abs(points.slice(1, -1).reduce((sum, point, i) => sum + area2(points[0], point, points[i + 2]), 0)) / 2;
}

function sharedArea(first: ContactFace['triangle'], second: ContactFace['triangle']) {
  let polygon: Vec2[] = first;
  const sign = Math.sign(area2(...second));
  for (const [index, a] of second.entries()) {
    const b = second[(index + 1) % 3], previous = polygon;
    polygon = [];
    for (const [i, end] of previous.entries()) {
      const start = previous[(i + previous.length - 1) % previous.length];
      const from = sign * area2(a, b, start), to = sign * area2(a, b, end);
      if ((from < 0) !== (to < 0)) {
        const t = from / (from - to);
        polygon.push([start[0] + (end[0] - start[0]) * t, start[1] + (end[1] - start[1]) * t]);
      }
      if (to >= 0) polygon.push(end);
    }
    if (polygon.length < 3) return 0;
  }
  return polygonArea(polygon);
}

function surfaceContact(first: PartMesh[], second: PartMesh[], axis: number, from: number, to: number) {
  const partIds = new Set<string>();
  let areaMm2 = 0;
  const lowerFaces = planeFaces(first, axis, from), upperFaces = planeFaces(second, axis, to);
  for (const a of lowerFaces) for (const b of upperFaces) {
    const area = sharedArea(a.triangle, b.triangle);
    if (area <= 1e-8) continue;
    areaMm2 += area;
    partIds.add(a.partId);
    partIds.add(b.partId);
  }
  return { areaMm2, partIds: [...partIds] };
}

/** Read physical bearing areas from the downloadable closed mesh for independently selected parts. */
export function readCompoundContactSurfaces(scene: Scene, glb: Buffer) {
  const meshes = surfaceMeshes(scene, glb);
  return (firstId: string, secondId: string, axis: number, direction: number) => {
    const first = meshes.get(firstId), second = meshes.get(secondId);
    if (!first || !second || first === second) return 0;
    const from = first[direction > 0 ? 'max' : 'min'][axis], to = second[direction > 0 ? 'min' : 'max'][axis];
    if (Math.abs(from - to) > tolerance) return 0;
    return surfaceContact([first], [second], axis, from, to).areaMm2;
  };
}

function compareRelation(relation: Relation, nodes: ReadonlyMap<string, NodeGeometry>): RelationProof {
  if (relation.kind === 'clearance') {
    const first = nodes.get(relation.firstId)!.summary.bounds, second = nodes.get(relation.secondId)!.summary.bounds;
    const gaps = first.min.map((low, i) => Math.max(0, second.min[i] - first.max[i], low - second.max[i]));
    const gapMm = relation.axis ? gaps[axisIndex[relation.axis]] : Math.hypot(...gaps);
    if (gapMm < relation.minMm - tolerance) fail(`Недостаточный зазор между «${relation.firstId}» и «${relation.secondId}».`);
    return { ...relation, gapMm };
  }

  if (relation.kind === 'ground') {
    const placed = nodes.get(relation.nodeId)!;
    const gapMm = placed.summary.bounds.min[1] - relation.y;
    const faces = planeFaces(placed.parts, 1, relation.y);
    const section = new kernel.CrossSection(faces.map(({ triangle }) => area2(...triangle) < 0 ? [...triangle].reverse() : triangle), 'Positive');
    const patches = section.decompose();
    try {
      const areaMm2 = section.area(), patchCount = patches.filter(patch => patch.area() >= .05).length;
      if (Math.abs(gapMm) > tolerance || areaMm2 < relation.minAreaMm2 || patchCount < relation.minPatches)
        fail(`Узел «${relation.nodeId}» не имеет заданной опорной поверхности на отметке ${relation.y} мм.`);
      return { ...relation, gapMm, areaMm2, patchCount, partIds: [...new Set(faces.map(face => face.partId))] };
    } finally {
      for (const patch of patches) patch.delete();
      section.delete();
    }
  }

  const lower = nodes.get(relation.lowerId)!, upper = nodes.get(relation.upperId)!;
  function witnesses(node: NodeGeometry, ids: string[] | undefined, owner: string) {
    if (!ids) return node.parts;
    const selected = node.parts.filter(part => ids.includes(part.id));
    if (selected.length !== ids.length) fail(`Грань стыка «${owner}» относится к неизвестной детали.`);
    return selected;
  }
  const axis = axisIndex[relation.axis];
  const lowerParts = witnesses(lower, relation.lowerPartIds, relation.lowerId);
  const upperParts = witnesses(upper, relation.upperPartIds, relation.upperId);
  const from = Math.max(...lowerParts.map(part => part.max[axis]));
  const to = Math.min(...upperParts.map(part => part.min[axis]));
  const gapMm = to - from;
  const diagnostic = { kind: relation.kind, lowerId: relation.lowerId, upperId: relation.upperId,
    axis: relation.axis, gapMm, minAreaMm2: relation.minAreaMm2 };
  const contactError = (message: string, result: ContactFailure) =>
    Object.assign(modelError('MODEL_INVALID', message), { compoundConstraint: { ...diagnostic, ...result } });
  if (Math.abs(gapMm) > tolerance)
    throw contactError(`Грани узлов «${relation.lowerId}» и «${relation.upperId}» расходятся по оси ${relation.axis.toUpperCase()}.`, { reason: 'gap' });
  const { areaMm2, partIds } = surfaceContact(lowerParts, upperParts, axis, from, to);
  if (areaMm2 < relation.minAreaMm2)
    throw contactError(`Узлы «${relation.lowerId}» и «${relation.upperId}» не соприкасаются на общей опорной поверхности.`, { reason: 'area', areaMm2 });
  return { ...relation, gapMm, areaMm2, partIds };
}

function intersects(a: Bounds, b: Bounds) {
  return a.min.every((min, i) => Math.min(a.max[i], b.max[i]) - Math.max(min, b.min[i]) > tolerance);
}

export function closedTriangleVolume(positions: Float32Array): Manifold | undefined {
  const mesh = new kernel.Mesh({ numProp: 3, vertProperties: positions,
    triVerts: Uint32Array.from({ length: positions.length / 3 }, (_, i) => i) });
  mesh.merge();
  const solid = new kernel.Manifold(mesh);
  let usable = false;
  try {
    usable = solid.status() === 'NoError' && !solid.isEmpty();
    return usable ? solid : undefined;
  } finally {
    if (!usable) solid.delete();
  }
}

export function closedVolumeIntersection(first: Manifold, second: Manifold): number | undefined {
  const overlap = kernel.Manifold.intersection(first, second);
  try { return overlap.status() === 'NoError' ? overlap.volume() : undefined; }
  finally { overlap.delete(); }
}

export function sameClosedVolume(first: Manifold, second: Manifold): boolean | undefined {
  const emptyDifference = (a: Manifold, b: Manifold) => {
    const difference = kernel.Manifold.difference(a, b);
    try { return difference.status() === 'NoError' ? difference.isEmpty() : undefined; }
    finally { difference.delete(); }
  };
  const forward = emptyDifference(first, second);
  return forward === true ? emptyDifference(second, first) : forward;
}

function toManifold(part: PartMesh) {
  return closedTriangleVolume(Float32Array.from(part.triangles.flat(2))) ??
    fail(`Невозможно проверить замкнутую геометрию детали «${part.id}».`);
}

/** Check a signed free opening against actual solid volume in the viewer artifact. */
export function readOccupiedCompoundBox(scene: Scene, glb: Buffer) {
  const meshes = surfaceMeshes(scene, glb);
  return (bounds: Bounds, ids: string[]) => {
    const extents = bounds.max.map((value, i) => value - bounds.min[i]) as Vec3;
    const cube = kernel.Manifold.cube(extents), box = cube.translate(bounds.min);
    try {
      return ids.filter(id => {
        const part = meshes.get(id);
        if (!part || !intersects(part, bounds)) return false;
        const stock = toManifold(part);
        try {
          const overlap = kernel.Manifold.intersection(stock, box);
          try {
            if (overlap.status() !== 'NoError') fail(`Невозможно проверить свободный проём рядом с деталью «${id}».`);
            return overlap.volume() > tolerance ** 3;
          } finally { overlap.delete(); }
        } finally { stock.delete(); }
      });
    } finally { box.delete(); cube.delete(); }
  };
}

/** Shared boundaries are permitted. Compare the solids when a concave or sloped outline crosses an AABB. */
function checkClosedIntersections(nodes: NodeGeometry[]) {
  const bodies = new Map<string, Manifold>();
  function meshBody(part: PartMesh) {
    let solid = bodies.get(part.id);
    if (solid) return solid;
    solid = toManifold(part);
    bodies.set(part.id, solid);
    return solid;
  }
  try {
    for (const [index, first] of nodes.entries()) for (const second of nodes.slice(index + 1)) {
      if (!intersects(first.summary.bounds, second.summary.bounds)) continue;
      for (const a of first.parts) for (const b of second.parts) {
        if (!intersects(a, b)) continue;
        const overlap = kernel.Manifold.intersection(meshBody(a), meshBody(b));
        try {
          if (overlap.status() !== 'NoError') fail(`Невозможно проверить пересечение деталей «${a.id}» и «${b.id}».`);
          if (overlap.volume() > tolerance ** 3) fail(`Детали разных узлов «${a.id}» и «${b.id}» пересекаются.`);
        } finally {
          overlap.delete();
        }
      }
    }
  } finally {
    for (const body of bodies.values()) body.delete();
  }
}

const separation = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function checkAnchor(anchor: NonNullable<CompoundAssembly['anchor']>, panel: ScenePanel, mesh: PartMesh) {
  const [u, v, n] = axes[panel.plane];
  const contour = panel.contours?.[0] ?? rectangle(panel.frame?.width ?? panel.max[u] - panel.min[u],
    panel.frame?.height ?? panel.max[v] - panel.min[v]);
  const segment = contour[anchor.segmentIndex];
  if (panel.bend || segment?.type !== 'line') fail('Размер сборки должен быть привязан к прямому наружному ребру панели.');
  const at = ([x, y]: Vec2, depth: number) => panel.frame ? framePoint(panel.frame, [x, y, depth]) :
    flatPoint(panel.plane, panel.min, x, y, depth);
  const thickness = panel.frame?.thickness ?? panel.max[n] - panel.min[n];
  const depth = at(segment.start, thickness)[1] > at(segment.start, 0)[1] ? thickness : 0;
  const start = at(segment.start, depth), end = at(segment.end, depth);
  const lengthMm = separation(start, end);
  if (Math.abs(lengthMm - anchor.lengthMm) > 1e-6)
    fail(`Размер наружного ребра «${panel.name}» составляет ${lengthMm.toFixed(2)} мм при заданных ${anchor.lengthMm} мм.`);

  const direction = end.map((coordinate, axis) => (coordinate - start[axis]) / lengthMm);
  function along(point: Vec3) {
    const projection = point.reduce((sum, coordinate, axis) => sum + (coordinate - start[axis]) * direction[axis], 0);
    const projected = start.map((coordinate, axis) => coordinate + direction[axis] * projection) as Vec3;
    return separation(point, projected) <= tolerance ? projection : undefined;
  }
  const spans = mesh.triangles.flatMap(triangle => triangle.flatMap((point, index): [number, number][] => {
    const a = along(point), b = along(triangle[(index + 1) % 3]);
    if (a === undefined || b === undefined) return [];
    const low = Math.min(a, b), high = Math.max(a, b);
    return high > low && low >= -tolerance && high <= lengthMm + tolerance ? [[low, high]] : [];
  })).sort(([a], [b]) => a - b);
  let reach = 0;
  for (const [low, high] of spans) {
    if (low > reach + tolerance) break;
    reach = Math.max(reach, high);
  }
  if (reach < lengthMm - tolerance) fail(`Размерное ребро «${panel.name}» не воспроизведено в GLB.`);
  return { ...anchor, partId: panel.id, start, end, lengthMm, meshLengthMm: reach - spans[0][0] };
}

export function readCompoundGeometry(assembly: CompoundAssembly, scene: Scene, glb: Buffer) {
  const meshes = surfaceMeshes(scene, glb), parts = [...scene.panels, ...(scene.solids ?? [])];
  const nodes = new Map<string, NodeGeometry>();
  for (const node of assembly.nodes) {
    const owned = parts.filter(part => part.moduleId === node.id).map(part => meshes.get(part.id)!);
    if (!owned.length) fail(`Узел «${node.name}» остался без собственной геометрии.`);
    const partIds = owned.map(part => part.id), partSet = new Set(partIds);
    const motionIds = (scene.motions ?? []).filter(motion => {
      const moving = motion.tracks.flatMap(track => track.partIds);
      if (!moving.some(id => partSet.has(id))) return false;
      if (!moving.every(id => partSet.has(id))) fail(`Ход «${motion.label}» затрагивает детали другого узла.`);
      return true;
    }).map(motion => motion.id);
    nodes.set(node.id, { parts: owned, summary: { partIds, motionIds, bounds: sceneBounds(owned) } });
  }
  if (parts.some(part => !nodes.has(part.moduleId))) fail('В сборке есть детали без заданного узла.');
  const signed = assembly.anchor;
  const anchor = signed && (() => {
    const panel = scene.panels.find(part => part.moduleId === signed.nodeId && part.id === `${signed.nodeId}/panel`);
    if (!panel) fail('Панель с размерным ребром отсутствует в сборке.');
    return checkAnchor(signed, panel, meshes.get(panel.id)!);
  })();
  const relations = assembly.relations.map(relation => compareRelation(relation, nodes));
  checkClosedIntersections([...nodes.values()]);
  const warning = diagnoseMotions(scene)[0];
  if (warning) fail(warning.message);
  return { nodes: Object.fromEntries([...nodes].map(([id, geometry]) => [id, geometry.summary])), relations, anchor };
}
