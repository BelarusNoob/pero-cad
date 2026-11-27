import type { CompoundAssemblyInput } from './compound-geometry.js';
import { compoundCameraMatrix, compoundEdgeAxis, onCompoundPlane, photoDot, type CompoundAxis, type CompoundCamera } from './compound-photo-camera.js';
import { fitCabinetPhotoBox } from './compound-photo-box.js';
import { compoundAnchorAxis, type CompoundPhotoAnchor, type CompoundPhotoNode, type CompoundPhotoPlane, type CompoundPhotoPoint } from './compound-photo-perception.js';
import { rectifyPhotoQuad } from './photo-dimension-scale.js';
import type { Vec3 } from './spec.js';

type AssemblyCasework = Extract<CompoundAssemblyInput['nodes'][number], { kind: 'casework' }>;
type Bay = AssemblyCasework['block']['bays'][number];
type Zone = Bay['zones'][number];
type Front = NonNullable<Zone['front']>;
type Facade = NonNullable<CompoundPhotoNode['facades']>[number];
type Field = { source: Facade; left: number; right: number; lower: number; upper: number };
export type AnchoredPhotoEdge = { source: CompoundPhotoAnchor; from: Vec3; to: Vec3; axis: CompoundAxis };

export const metric = (value: number) => Math.round(value * 1000) / 1000;
const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const midpoint = (a: number, b: number) => (a + b) / 2;
const clamp = (value: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, value));

function clusterFields(fields: Field[]) {
  const columns: Field[][] = [];
  for (const field of [...fields].sort((a, b) => a.left - b.left)) {
    const match = columns.find(column => {
      const { left, right } = column[0], shared = Math.min(field.right, right) - Math.max(field.left, left);
      return shared >= Math.max(right - left, field.right - field.left) * .61;
    });
    if (match) match.push(field);
    else columns.push([field]);
  }
  return columns.sort((a, b) => a[0].left - b[0].left);
}

const frontKind = { door: 'doors', drawer: 'drawers', fixed: 'fixed', open: 'open', flap: 'flap', mirror: 'mirror' } as const;
const frontName = { door: 'Отделение с дверью', drawer: 'Выдвижные ящики', fixed: 'Глухой фасад', open: 'Открытое отделение',
  flap: 'Откидной фасад', mirror: 'Зеркальная дверь' } as const;

function zonesFromFields(column: Field[], height: number, readPoint: (p: CompoundPhotoPoint) => [number, number] | undefined,
  shelves: CompoundPhotoNode['shelves']) {
  const fields = [...column].sort((a, b) => a.lower - b.lower);
  if (fields.some((field, i) => i && field.lower < fields[i - 1].upper - Math.min(field.upper - field.lower, fields[i - 1].upper - fields[i - 1].lower) * .3))
    return;
  const cut = (index: number) => index === 0 ? 0 : index === fields.length ? height :
    metric(midpoint(fields[index - 1].upper, fields[index].lower));
  const zones: Zone[] = [];
  for (let from = 0; from < fields.length;) {
    const seed = fields[from], kind = seed.source.kind;
    let to = from + 1;
    if (kind === 'drawer') while (to < fields.length && fields[to].source.kind === kind) to++;
    const bottom = cut(from), top = cut(to);
    if (top - bottom < 24) return;
    const casing: Front = { kind: frontKind[kind] };
    if (kind === 'drawer') {
      casing.count = to - from;
      if (casing.count > 12) return;
      if (casing.count > 1) casing.drawerHeights = fields.slice(from, to).map((_, i) => metric(cut(from + i + 1) - cut(from + i)));
    }
    const toPull = (field: Field): NonNullable<Front['pull']> | undefined => {
      const source = field.source.pull, a = source && readPoint(source.edge[0]), b = source && readPoint(source.edge[1]);
      if (!source || !a || !b) return;
      const du = Math.abs(a[0] - b[0]), dy = Math.abs(a[1] - b[1]);
      const length = metric(Math.max(du, dy));
      if (length < 8) return;
      return { kind: source.kind, length, orientation: dy > du ? 'vertical' : 'horizontal',
        side: midpoint(a[0], b[0]) <= midpoint(field.left, field.right) ? 'left' : 'right' };
    };
    if (kind === 'drawer') {
      const pulls = fields.slice(from, to).map(field => toPull(field) ?? null);
      if (pulls.some(Boolean)) casing.drawerPulls = pulls;
    } else if (kind === 'door' || kind === 'mirror' || kind === 'flap') casing.pull = toPull(seed);
    const levels = kind === 'open' ? (shelves ?? []).flatMap(shelf => {
      if (shelf.faceId !== seed.source.id) return [];
      const a = readPoint(shelf.edge[0]), b = readPoint(shelf.edge[1]);
      const y = a && b && metric(midpoint(a[1], b[1]) - bottom);
      return y && y > 19 && y < top - bottom - 19 ? [y] : [];
    }) : [];
    zones.push({ id: seed.source.id, name: frontName[kind], height: metric(top - bottom), front: casing,
      shelves: [...new Set(levels)].sort((a, b) => a - b) });
    from = to;
  }
  return zones;
}

export function photoCaseworkGround(camera: CompoundCamera, node: CompoundPhotoNode, anchor: AnchoredPhotoEdge) {
  const front = node.planes.find(plane => plane.face === 'front');
  if (!front) return;
  if (anchor.source.face !== 'front') {
    const side = node.planes.find(plane => plane.face === anchor.source.face);
    const transverse = compoundEdgeAxis(camera, [front.quad[3], front.quad[2]], true).axis;
    const sideFront = side?.quad[3];
    if (!sideFront || anchor.source.face === 'top') return;
    return onCompoundPlane(camera, sideFront, transverse, anchor.from[transverse])?.[1];
  }
  const transverse = compoundEdgeAxis(camera, [front.quad[3], front.quad[2]], true).axis === 0 ? 2 : 0;
  const left = onCompoundPlane(camera, front.quad[3], transverse, anchor.from[transverse]);
  const right = onCompoundPlane(camera, front.quad[2], transverse, anchor.from[transverse]);
  return left && right ? midpoint(left[1], right[1]) : undefined;
}

function photoCaseworkDepth(camera: CompoundCamera, side: CompoundPhotoPlane | undefined, top: CompoundPhotoPlane | undefined,
  front: CompoundPhotoPlane, dimensions: { axis: 0 | 2; normal: 0 | 2; datum: number; elevation: number; height: number }) {
  const { axis, normal, datum, elevation, height } = dimensions;
  const distance = (a: CompoundPhotoPoint, b: CompoundPhotoPoint) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const length = distance(front.quad[2], front.quad[3]);
  const estimate = (plane: CompoundPhotoPlane, near: 0 | 1 | 3, far: 1 | 2 | 3,
    joint: 0 | 1 | 2 | 3, y: number) => {
    if (plane.hidden?.includes(near) || plane.hidden?.includes(far) || front.hidden?.includes(joint)) return;
    const a = plane.quad[near], b = plane.quad[far], ruler = compoundEdgeAxis(camera, [a, b], true);
    if (distance(a, front.quad[joint]) > Math.max(5, length * .075) || ruler.axis !== normal || Math.abs(ruler.score) < .965) return;
    const from = onCompoundPlane(camera, a, 1, y), to = onCompoundPlane(camera, b, 1, y);
    if (!from || !to) return;
    const along = Math.abs(to[axis] - from[axis]), across = to[normal] - from[normal], depth = to[normal] - datum;
    if (Math.abs(across) < 35 || Math.abs(depth) < 35 || along > Math.max(15, Math.abs(across) * .26) ||
        Math.sign(depth) !== Math.sign(across) || Math.abs(from[normal] - datum) > Math.max(22, Math.abs(across) * .22)) return;
    return depth;
  };
  if (side) {
    const bottom = estimate(side, 3, 2, side.face === 'right' ? 2 : 3, elevation);
    const upper = estimate(side, 0, 1, side.face === 'right' ? 1 : 0, elevation + height);
    if (bottom !== undefined) return bottom;
    if (upper !== undefined) return upper;
  }
  if (!top) return;
  const left = estimate(top, 0, 3, 0, elevation + height), right = estimate(top, 1, 2, 1, elevation + height);
  if (left !== undefined && right !== undefined) {
    if (Math.sign(left) !== Math.sign(right) || Math.abs(left - right) > Math.max(30, Math.min(Math.abs(left), Math.abs(right)) * .27)) return;
    return midpoint(left, right);
  }
  return left ?? right;
}

function caseworkFacades(node: CompoundPhotoNode, width: number, height: number,
  readPoint: (p: CompoundPhotoPoint) => [number, number] | undefined) {
  if (!node.facades?.length) return;
  const fields = node.facades.flatMap(source => {
    const points = source.quad.map(readPoint);
    if (!points.every((p): p is [number, number] => !!p)) return [];
    const edgeA = midpoint(points[0][0], points[3][0]), edgeB = midpoint(points[1][0], points[2][0]);
    const left = clamp(Math.min(edgeA, edgeB), 0, width), right = clamp(Math.max(edgeA, edgeB), 0, width);
    const lower = clamp(midpoint(points[2][1], points[3][1]), 0, height), upper = clamp(midpoint(points[0][1], points[1][1]), 0, height);
    return right - left > 22 && upper - lower > 22 ? [{ source, left, right, lower, upper }] : [];
  });
  if (fields.length !== node.facades.length) return;
  const columns = clusterFields(fields);
  const cuts = columns.slice(1).map((column, index) => metric(midpoint(average(columns[index].map(field => field.right)),
    average(column.map(field => field.left)))));
  const board = node.finish.color && /^#[0-5][0-9a-f][0-5][0-9a-f][0-5][0-9a-f]$/iu.test(node.finish.color) ? 'board-graphite-16-sketch' : 'board-oak';
  const finishes = board === 'board-graphite-16-sketch'
    ? { boardMaterial: board, frontMaterial: board, edgeMaterial: 'edge-graphite-sketch' } : undefined;
  const bays: Bay[] = [];
  for (const [index, column] of columns.entries()) {
    const left = cuts[index - 1] ?? 0, right = cuts[index] ?? width;
    const zones = zonesFromFields(column, height, readPoint, node.shelves);
    if (!zones || right - left < 48) return;
    bays.push({ id: column[0].source.id, name: frontName[column[0].source.kind], width: metric(right - left), zones });
  }
  return {bays,finishes};
}

type ClosedPose = Required<Pick<AssemblyCasework['block'], 'x' | 'y' | 'z' | 'width' | 'height' | 'depth' | 'yaw'>>;

/** Keep the visible façade arrangement when signed construction datums fix the surrounding cabinet. */
export function lowerRectifiedPhotoCasework(node: CompoundPhotoNode, pose: ClosedPose, mirror: boolean): AssemblyCasework | undefined {
  const front = node.planes.find(plane => plane.face === 'front');
  const local = front && rectifyPhotoQuad(front.quad);
  if (!local) return;
  const read = (p: CompoundPhotoPoint): [number,number] | undefined => {
    const uv = local(p);
    return uv ? [(mirror?1-uv[0]:uv[0])*pose.width,(1-uv[1])*pose.height] : undefined;
  };
  const parts = caseworkFacades(node,pose.width,pose.height,read);
  if (!parts) return;
  return {id:node.id,name:node.name,kind:'casework',...(node.finish.color && {appearance:{color:node.finish.color}}),
    block:{...pose,...parts,flushFacades:true}};
}

export function lowerPhotoCasework(node: CompoundPhotoNode, camera: CompoundCamera, anchors: AnchoredPhotoEdge[], floorY: number,
  grounded: boolean, assumptions: string[], authored: Partial<Record<'width'|'height'|'depth'|'elevation', number>> = {}): AssemblyCasework | undefined {
  const front = node.planes.find(plane => plane.face === 'front');
  const side = node.planes.find(plane => plane.face === 'right') ?? node.planes.find(plane => plane.face === 'left');
  const top = node.planes.find(plane => plane.face === 'top');
  if (!front || !node.facades?.length) return;
  const widthAxis = compoundEdgeAxis(camera, [front.quad[3], front.quad[2]], true);
  if (Math.abs(widthAxis.score) < (authored.width !== undefined && authored.height !== undefined && authored.depth !== undefined ? .92 : .97)) return;
  const axis = widthAxis.axis as 0 | 2, normal = axis === 0 ? 2 : 0;
  const normalAnchor = anchors.find(anchor => anchor.source.face === 'front');
  const detectedElevation = authored.elevation ?? (grounded ? floorY : normalAnchor && photoCaseworkGround(camera, node, normalAnchor));
  if (detectedElevation === undefined) return;
  let elevation = detectedElevation;
  const from = onCompoundPlane(camera, front.quad[3], 1, elevation), to = onCompoundPlane(camera, front.quad[2], 1, elevation);
  if (!from || !to) return;
  let datum = normalAnchor && !grounded && authored.elevation === undefined ? normalAnchor.from[normal] : midpoint(from[normal], to[normal]);
  const faceWorld = (p: CompoundPhotoPoint) => onCompoundPlane(camera, p, normal, datum);
  const lower = front.quad.slice(2).map(faceWorld), upper = front.quad.slice(0, 2).map(faceWorld);
  if (lower.some(value => !value) || upper.some(value => !value)) return;
  const topY = Math.max(...upper.flatMap((value, i) => front.hidden?.includes(i as 0 | 1) ? [] : [value![1]]),
    ...side?.quad.slice(0, 1).map(faceWorld).flatMap(point => point ? [point[1]] : []) ?? []);
  const signed = (axis: 'width' | 'height' | 'depth') => authored[axis] ?? anchors.find(anchor => compoundAnchorAxis(anchor.source) === axis)?.source.lengthMm;
  let width = metric(signed('width') ?? Math.abs(to[axis] - from[axis]));
  let height = metric(signed('height') ?? (topY - elevation));
  if (!(width >= 100 && width <= 12000 && height >= 100 && height <= 12000)) return;
  const depthEdge = photoCaseworkDepth(camera, side, top, front, { axis, normal, datum, elevation, height });
  const depthSign = depthEdge === undefined && signed('depth') !== undefined ? Math.sign(datum + photoDot(camera.axes[normal], camera.origin)) :
    depthEdge === undefined ? 0 : Math.sign(depthEdge);
  if (!depthSign) return;
  let depth = metric(signed('depth') ?? Math.abs(depthEdge!));
  if (!(depth >= 60 && depth <= 12000)) return;
  const depthPositive = depthSign > 0;
  const yaw = axis === 0 ? depthPositive ? 0 : 180 : depthPositive ? 90 : 270;
  const localPositive = yaw === 0 || yaw === 270;
  let start = localPositive ? Math.min(from[axis], to[axis]) : Math.max(from[axis], to[axis]);
  const frontLow = depthPositive ? 0 : 1, leftLow = from[axis] <= to[axis] ? 0 : 1;
  type Corner = [0 | 1, 0 | 1, 0 | 1];
  const corner = (u: 0 | 1, y: 0 | 1, v: 0 | 1): Corner => axis === 0 ? [u, y, v] : [v, y, u];
  const other = (edge: 0 | 1) => edge === 0 ? 1 : 0;
  const pins = new Map<string, { corner: Corner; image: CompoundPhotoPoint }>();
  const add = (plane: typeof front, corners: Corner[]) => {
    for (const [i, point] of plane.quad.entries()) {
      if (plane.hidden?.includes(i as 0 | 1 | 2 | 3)) continue;
      const c = corners[i], key = c.join('');
      if (!pins.has(key)) pins.set(key, { corner: c, image: point });
    }
  };
  const rightLow = other(leftLow), back = other(frontLow);
  add(front, [corner(leftLow,1,frontLow), corner(rightLow,1,frontLow), corner(rightLow,0,frontLow), corner(leftLow,0,frontLow)]);
  if (side) {
    const sideAt = side.face === 'right' ? rightLow : leftLow;
    add(side, [corner(sideAt,1,frontLow), corner(sideAt,1,back), corner(sideAt,0,back), corner(sideAt,0,frontLow)]);
  }
  if (top) add(top, [corner(leftLow,1,frontLow), corner(rightLow,1,frontLow), corner(rightLow,1,back), corner(leftLow,1,back)]);
  const initialMin: Vec3 = [0, elevation, 0], initialMax: Vec3 = [0, elevation + height, 0];
  initialMin[axis] = localPositive ? start : start - width;
  initialMax[axis] = initialMin[axis] + width;
  initialMin[normal] = depthPositive ? datum : datum - depth;
  initialMax[normal] = initialMin[normal] + depth;
  const exactSize: [number | undefined, number | undefined, number | undefined] = [undefined, signed('height'), undefined];
  exactSize[axis] = signed('width'); exactSize[normal] = signed('depth');
  const fitted = pins.size >= 6 || exactSize.some(value => value !== undefined) ?
    fitCabinetPhotoBox(compoundCameraMatrix(camera), [...pins.values()], { min: initialMin, max: initialMax },
      { min: [undefined, grounded || authored.elevation !== undefined ? elevation : undefined, undefined], size: exactSize }) : undefined;
  const stable = fitted && ([0, 1, 2] as const).every(at => {
    const extent = initialMax[at] - initialMin[at];
    return Math.abs(fitted.min[at] - initialMin[at]) <= Math.max(18, extent * .041) &&
      Math.abs((fitted.max[at] - fitted.min[at]) - extent) <= Math.max(20, extent * .047);
  });
  if (fitted && stable) {
    const { min, max } = fitted;
    elevation = min[1];
    datum = depthPositive ? min[normal] : max[normal];
    start = localPositive ? min[axis] : max[axis];
    width = metric(signed('width') ?? max[axis] - min[axis]);
    height = metric(signed('height') ?? max[1] - min[1]);
    depth = metric(signed('depth') ?? max[normal] - min[normal]);
  }
  const readPoint = (p: CompoundPhotoPoint): [number, number] | undefined => {
    const world = faceWorld(p);
    return world ? [(world[axis] - start) * (localPositive ? 1 : -1), world[1] - elevation] : undefined;
  };
  const parts = caseworkFacades(node,width,height,readPoint);
  if (!parts) return;
  if (!grounded && authored.elevation === undefined) assumptions.push('Высота подвеса блока «' + node.name + '» оценена с одного исходного вида.');
  return { id: node.id, name: node.name, kind: 'casework', ...(node.finish.color && { appearance: { color: node.finish.color } }),
    block: { x: metric(axis === 0 ? start : datum), y: metric(elevation - floorY), z: metric(axis === 2 ? start : datum), width, height, depth, yaw,
      ...parts, flushFacades: true } };
}
