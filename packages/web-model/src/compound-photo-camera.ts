import { compoundPlaneEdge, type CompoundPhotoAnchor, type CompoundPhotoNode, type CompoundPhotoPerception,
  type CompoundPhotoPlane, type CompoundPhotoPoint } from './compound-photo-perception.js';
import type { FastImageSize } from './fast-perception.js';
import { fitLevelVanishing } from './compound-photo-vanishing.js';
import type { Vec3 } from './spec.js';
import type { CameraMatrix } from './verify-photo-projection.js';

type Point = CompoundPhotoPoint;
type Edge = [Point, Point];
export type CompoundAxis = 0 | 1 | 2;
type Basis = [Vec3, Vec3, Vec3];

export type CompoundCamera = { axes: Basis; origin: Vec3; center: Point; focal: number };

export const photoDot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const difference = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scaled = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const normalized = (a: Vec3) => scaled(a, 1 / Math.hypot(...a));
const euclidean = (a: Vec3): Point => [a[0] / a[2], a[1] / a[2]];
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);

type PhotoLine = { edge: Edge; normal: Vec3; center: Point; length: number };
function photoLine(edge: Edge, center: Point, span: number): PhotoLine {
  const point = (p: Point): Vec3 => [(p[0] - center[0]) / span, (p[1] - center[1]) / span, 1];
  const p = point(edge[0]), q = point(edge[1]), line = cross(p, q);
  return { edge, normal: scaled(line, 1 / Math.hypot(line[0], line[1])), center: [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2],
    length: distance(edge[0], edge[1]) / span };
}

function incidence(line: PhotoLine, vanishing: Vec3) {
  return Math.abs(photoDot(line.normal, vanishing)) / Math.hypot(vanishing[0] - line.center[0] * vanishing[2],
    vanishing[1] - line.center[1] * vanishing[2]);
}

function fitVanishing(seed: [PhotoLine, PhotoLine], pool: PhotoLine[]) {
  const initial = normalized(cross(seed[0].normal, seed[1].normal));
  if (!initial.every(Number.isFinite)) return;
  const available = [...seed, ...pool.filter(line => incidence(line, initial) < .055)].slice(0, 40);
  let best = initial, score = -Infinity;
  for (let i = 0; i < available.length - 1; i++) for (let j = i + 1; j < available.length; j++) {
    const proposal = normalized(cross(available[i].normal, available[j].normal));
    if (!proposal.every(Number.isFinite) || seed.some(line => incidence(line, proposal) > .05)) continue;
    const quality = available.reduce((sum, line) => {
      const residual = incidence(line, proposal);
      return sum + Math.max(0, 1 - residual / .028) * Math.sqrt(line.length);
    }, 0);
    if (quality > score) { best = proposal; score = quality; }
  }
  return best;
}

const faceBy = (node: CompoundPhotoNode, face: CompoundPhotoPlane['face']) => node.planes.find(plane => plane.face === face);
const treatedVisible = (plane: CompoundPhotoPlane, i: number) => !plane.hidden?.includes(i as 0 | 1 | 2 | 3) &&
  !plane.hidden?.includes((i + 1) % 4 as 0 | 1 | 2 | 3);

function observationEdges(observation: CompoundPhotoPerception) {
  const horizontal: Edge[] = [], vertical: Edge[] = [];
  for (const node of observation.assembly.nodes) {
    for (const plane of node.planes) for (const i of [0, 1, 2, 3] as const) {
      if (!treatedVisible(plane, i)) continue;
      const edge = compoundPlaneEdge(plane, i), target = plane.face === 'top' || i % 2 === 0 ? horizontal : vertical;
      if (node.kind === 'worktop' && plane.face !== 'top' || node.kind === 'screen' && (plane.face !== 'front' || i !== 2) || node.kind === 'support') continue;
      if (distance(...edge) >= 12) target.push(edge);
    }
    const drawers = node.facades?.filter(field => field.kind === 'drawer') ?? [];
    for (const drawer of drawers) {
      const [,, right, left] = drawer.quad;
      const same = drawers.some(field => field !== drawer && distance(field.quad[0], left) <= 1 && distance(field.quad[1], right) <= 1);
      if (same && distance(left, right) >= 70) horizontal.push([left, right]);
    }
  }
  return { horizontal, vertical };
}

function frameEdges(node: CompoundPhotoNode) {
  const top = faceBy(node, 'top'), front = faceBy(node, 'front'), side = faceBy(node, 'right') ?? faceBy(node, 'left');
  if (top && !top.hidden?.length) return {
    along: [[top.quad[0], top.quad[1]], [top.quad[3], top.quad[2]]] as [Edge, Edge],
    across: [[top.quad[3], top.quad[0]], [top.quad[2], top.quad[1]]] as [Edge, Edge],
  };
  if (front && side) return { along: [[front.quad[0], front.quad[1]], [front.quad[3], front.quad[2]]] as [Edge, Edge],
    across: [[side.quad[1], side.quad[0]], [side.quad[2], side.quad[3]]] as [Edge, Edge] };
}

function orthocenter(a: Point, b: Point, c: Point): Point | undefined {
  const r = [b[0] - c[0], b[1] - c[1]], s = [a[0] - c[0], a[1] - c[1]];
  const d = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(d) < 1e-7) return;
  const u = a[0] * r[0] + a[1] * r[1], v = b[0] * s[0] + b[1] * s[1];
  return [(u * s[1] - v * r[1]) / d, (r[0] * v - s[0] * u) / d];
}

function relativeTo(p: Point, center: Point, focal: number): Vec3 {
  return [(p[0] - center[0]) / focal, (p[1] - center[1]) / focal, 1];
}

function edgeOrientation(direction: Vec3, edge: Edge, center: Point, focal: number) {
  const p = relativeTo(edge[0], center, focal);
  const u = direction[0] - direction[2] * p[0], v = direction[1] - direction[2] * p[1];
  const x = edge[1][0] - edge[0][0], y = edge[1][1] - edge[0][1];
  return (u * x + v * y) / (Math.hypot(u, v) * Math.hypot(x, y));
}

function metricFrame(observation: CompoundPhotoPerception, owner: CompoundPhotoNode, size: FastImageSize) {
  const frame = frameEdges(owner) ?? observation.assembly.nodes.map(frameEdges).find(Boolean);
  if (!frame) return;
  const midpoint: Point = [size.width / 2, size.height / 2], span = Math.max(size.width, size.height);
  const edgeLines = (edges: [Edge, Edge]) => edges.map(edge => photoLine(edge, midpoint, span)) as [PhotoLine, PhotoLine];
  const { horizontal, vertical } = observationEdges(observation);
  const pool = horizontal.map(edge => photoLine(edge, midpoint, span));
  const vx = fitVanishing(edgeLines(frame.along), pool), vz = fitVanishing(edgeLines(frame.across), pool);
  if (!vx || !vz || Math.abs(vx[2]) < .006 || Math.abs(vz[2]) < .006) return;
  const pixels = (v: Vec3): Point => {
    const p = euclidean(v);
    return [p[0] * span + midpoint[0], p[1] * span + midpoint[1]];
  };
  let x = pixels(vx), z = pixels(vz);
  const steep = vertical.filter(([a, b]) => Math.abs(a[0] - b[0]) <= Math.abs(a[1] - b[1]) * .21)
    .sort((a, b) => distance(...b) - distance(...a));
  const alongY = steep[0];
  const opposite = alongY && steep.find(edge => Math.abs(edge[0][0] - alongY[0][0]) >= span * .09);
  const vy = opposite && fitVanishing(edgeLines([alongY, opposite]), steep.map(edge => photoLine(edge, midpoint, span)));
  const slopes = steep.map(([a, b]) => (b[0] - a[0]) / (b[1] - a[1])).sort((a, b) => a - b);
  const level = Math.abs(x[1] - z[1]) < span * .043 && slopes.every(slope => Math.abs(slope - slopes[Math.floor(slopes.length / 2)]) < .07) &&
    (!vy || Math.abs(vy[2]) < .16);
  let center = midpoint;
  if (level) {
    const fit = fitLevelVanishing([x, z], horizontal, size);
    const horizon = fit?.x[1] ?? (x[1] + z[1]) / 2;
    x = fit?.x ?? [x[0], horizon]; z = fit?.z ?? [z[0], horizon];
    center = [midpoint[0], horizon];
  } else if (vy && Math.abs(vy[2]) > .004) {
    const principal = orthocenter(x, z, pixels(vy));
    if (principal && distance(principal, midpoint) <= span * .65) center = principal;
  }
  const focal2 = -((x[0] - center[0]) * (z[0] - center[0]) + (x[1] - center[1]) * (z[1] - center[1]));
  if (focal2 < (span * .2) ** 2 || focal2 > (span * 28) ** 2) return;
  const focal = Math.sqrt(focal2);
  const directed = (at: Point, edge: Edge) => {
    const direction = normalized(relativeTo(at, center, focal));
    return edgeOrientation(direction, edge, center, focal) >= 0 ? direction : scaled(direction, -1);
  };
  let basisX = directed(x, frame.along[0]);
  const basisZ = directed(z, frame.across[0]);
  let basisY = normalized(cross(basisZ, basisX));
  if (edgeOrientation(basisY, [[midpoint[0], midpoint[1]], [midpoint[0], midpoint[1] - 50]], center, focal) < 0) {
    basisX = scaled(basisX, -1);
    basisY = scaled(basisY, -1);
  }
  return { axes: [basisX, basisY, basisZ] as Basis, center, focal };
}

export function compoundEdgeAxis(camera: Pick<CompoundCamera, 'axes' | 'center' | 'focal'>, edge: Edge, horizontal = false) {
  const choices = (horizontal ? [0, 2] : [0, 1, 2]) as CompoundAxis[];
  const options = choices.map(axis => ({ axis, score: edgeOrientation(camera.axes[axis], edge, camera.center, camera.focal) }));
  return options.sort((a, b) => Math.abs(b.score) - Math.abs(a.score))[0];
}

function metricEdge(camera: Pick<CompoundCamera, 'axes' | 'center' | 'focal'>, edge: Edge, lengthMm: number) {
  const aligned = compoundEdgeAxis(camera, edge);
  if (Math.abs(aligned.score) < .96) return;
  const a = relativeTo(edge[0], camera.center, camera.focal), b = relativeTo(edge[1], camera.center, camera.focal);
  const delta = scaled(camera.axes[aligned.axis], Math.sign(aligned.score) * lengthMm);
  const aa = photoDot(a, a), ab = photoDot(a, b), bb = photoDot(b, b), d = aa * bb - ab ** 2;
  if (d < .00001) return;
  const da = photoDot(delta, a), db = photoDot(delta, b);
  const pa = (ab * db - bb * da) / d, pb = (aa * db - ab * da) / d;
  if (pa <= 0 || pb <= 0) return;
  const start = scaled(a, pa), end = scaled(b, pb);
  if (Math.hypot(...difference(difference(end, start), delta)) > lengthMm * .055) return;
  return { start, end, axis: aligned.axis };
}

export function solveCompoundCamera(observation: CompoundPhotoPerception, owner: CompoundPhotoNode, anchor: CompoundPhotoAnchor, size: FastImageSize) {
  const face = faceBy(owner, anchor.face), frame = metricFrame(observation, owner, size);
  const edge = face && compoundPlaneEdge(face, anchor.edge);
  const metric = frame && edge && metricEdge(frame, edge, anchor.lengthMm);
  if (!metric || !frame || !edge) return;
  return { camera: { ...frame, origin: metric.start }, edge, axis: metric.axis };
}

export function cameraSignedEdge(camera: CompoundCamera, edge: Edge, lengthMm: number) {
  const result = metricEdge(camera, edge, lengthMm);
  if (!result) return;
  const world = (point: Vec3) => camera.axes.map(axis => photoDot(axis, difference(point, camera.origin))) as Vec3;
  return { from: world(result.start), to: world(result.end), axis: result.axis };
}

export function onCompoundPlane(camera: CompoundCamera, point: Point, axis: CompoundAxis, coordinate: number): Vec3 | undefined {
  const ray = relativeTo(point, camera.center, camera.focal);
  const normal = camera.axes[axis], cosine = photoDot(ray, normal);
  if (Math.abs(cosine) < .0005) return;
  const t = (coordinate + photoDot(camera.origin, normal)) / cosine;
  if (t <= 0 || t > 50_000) return;
  const position = difference(scaled(ray, t), camera.origin);
  return camera.axes.map(direction => photoDot(position, direction)) as Vec3;
}

export function shiftCompoundCamera(camera: CompoundCamera, y: number): CompoundCamera {
  return { ...camera, origin: camera.origin.map((value, i) => value + camera.axes[1][i] * y) as Vec3 };
}

export function compoundCameraMatrix(camera: CompoundCamera): CameraMatrix {
  const positions = [...camera.axes, camera.origin];
  return [positions.map(v => v[0] * camera.focal + v[2] * camera.center[0]),
    positions.map(v => v[1] * camera.focal + v[2] * camera.center[1]), positions.map(v => v[2])] as CameraMatrix;
}
