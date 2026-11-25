import { rotateY, transformedAabb, yawMatrix } from '@bazis/geometry';
import { arc, axes, distance, endpoint, line, projectedRange, rectangle, transformPath } from './contours.js';
import { geometryBounds, multiplyRotation } from './frames.js';
import { modelError, type Module, type ScenePanel, type Segment, type Solid, type Vec2, type Vec3 } from './spec.js';

type Region = { left: number; right: number; front: number; back: number };
type Side = 'left' | 'right';
const EPS = .001;
const roundedRoles = new Set(['side-l', 'side-r', 'top', 'bottom', 'fixed-fascia']);

function root(radius: number, delta: number) {
  return Math.sqrt(Math.max(0, radius * radius - delta * delta));
}

/** Intersect a rectangular constituent with the common rounded shape, retaining exact circular arcs. */
export function roundedFrontSection(region: Region, width: number, radii: Record<Side, number>): Segment[] {
  const { left: x0, right: x1, front: z0, back: z1 } = region;
  const sideAt = (r: number, z: number) => z < r ? r - root(r, r - z) : 0;
  const frontAt = (r: number, x: number) => x < r ? r - root(r, r - Math.max(0, x)) : 0;
  const left = Math.max(x0, sideAt(radii.left, z1)), right = Math.min(x1, width - sideAt(radii.right, z1));
  if (right - left <= EPS || z1 - z0 <= EPS) return [];
  const leftAt = Math.min(right, Math.max(left, sideAt(radii.left, z0)));
  const rightAt = Math.max(leftAt, Math.min(right, width - sideAt(radii.right, z0)));
  const z = (x: number) => Math.max(z0, Math.min(z1, frontAt(radii.left, x)), Math.min(z1, frontAt(radii.right, width - x)));
  const a: Vec2 = [left, z(left)], b: Vec2 = [leftAt, z(leftAt)], c: Vec2 = [rightAt, z(rightAt)], d: Vec2 = [right, z(right)];
  const path: Segment[] = [];
  if (distance(a, b) > EPS) path.push(arc(a, b, [radii.left, radii.left]));
  if (distance(b, c) > EPS) path.push(line(b, c));
  if (distance(c, d) > EPS) path.push(arc(c, d, [width - radii.right, radii.right]));
  const rearR: Vec2 = [right, z1], rearL: Vec2 = [left, z1];
  for (const [start, end] of [[d, rearR], [rearR, rearL], [rearL, a]] as const)
    if (distance(start, end) > EPS) path.push(line(start, end));
  return path;
}

function localPanel(panel: ScenePanel, m: Module) {
  const inverse = yawMatrix(((360 - m.yaw) % 360) as Module['yaw']);
  const back = ([x, y, z]: Vec3) => rotateY([x - m.x, y - m.y, z - m.z], inverse);
  const [a, b] = [back(panel.min), back(panel.max)];
  const min = a.map((x, i) => Math.round(Math.min(x, b[i]) * 1e6) / 1e6) as Vec3;
  const max = a.map((x, i) => Math.round(Math.max(x, b[i]) * 1e6) / 1e6) as Vec3;
  return { region: { left: min[0], right: max[0], front: min[2], back: max[2] }, min, max };
}

function cutRegion(region: Region, width: number, radius: number, side: Side) {
  return { ...region, left: side === 'right' ? Math.max(region.left, width - radius) : region.left,
    right: side === 'left' ? Math.min(region.right, radius) : region.right, back: Math.min(region.back, radius) };
}

function solidFromSection(panel: ScenePanel, m: Module, contour: Segment[], floor: number, height: number, suffix: string): Solid {
  // The contour uses x and -z so extrusion along the local +Z becomes world +Y.
  const section = transformPath(contour, ([x, z]) => [x, -z], true);
  const form: Solid['geometry'] = { kind: 'extrusion', height, contours: [section] };
  const yaw = m.yaw * Math.PI / 360;
  const frame = { origin: [m.x, m.y + floor, m.z] as Vec3,
    rotation: multiplyRotation([0, Math.sin(yaw), 0, Math.cos(yaw)], [-Math.SQRT1_2, 0, 0, Math.SQRT1_2]) };
  return { id: panel.id + '/round-' + suffix, name: (panel.name.slice(0, 110) + ' · Радиусный переход'), moduleId: panel.moduleId,
    groupId: panel.groupId, role: 'front-corner', materialId: panel.materialId, frame, geometry: form, ...geometryBounds(form, frame) };
}

function horizontalPanel(panel: ScenePanel, m: Module, section: Segment[]): ScenePanel {
  const world = transformPath(section, ([x, z]) => {
    const [u, , v] = rotateY([x, 0, z], yawMatrix(m.yaw));
    return [m.x + u, m.z + v];
  });
  const [minU, maxU] = projectedRange(world, [1, 0]), [minV, maxV] = projectedRange(world, [0, 1]);
  const profile = transformPath(world, ([x, z]) => [x - minU, z - minV]);
  const source = panel.edges[0];
  const front = Math.min(...section.map(seg => seg.type === 'circle' ? seg.center[1] - seg.radius : Math.min(seg.start[1], seg.end[1])));
  const edges = source ? section.flatMap((segment, segmentIndex) => segment.type === 'arc' ||
    segment.type === 'line' && Math.abs(segment.start[1] - front) < EPS && Math.abs(segment.end[1] - front) < EPS ?
    [{ ...source, segmentIndex }] : []) : [];
  return { ...panel, min: [minU, panel.min[1], minV], max: [maxU, panel.max[1], maxV], contours: [profile], edges };
}

function rectangularStock(panel: ScenePanel) {
  if (!panel.contours) return true;
  const [loop] = panel.contours, [u, v] = axes[panel.plane];
  const width = panel.max[u] - panel.min[u], height = panel.max[v] - panel.min[v];
  return panel.contours.length === 1 && loop.length === 4 && loop.every(segment => {
    if (segment.type !== 'line') return false;
    const [x, y] = endpoint(segment, false);
    return Math.min(Math.abs(x), Math.abs(x - width)) <= EPS && Math.min(Math.abs(y), Math.abs(y - height)) <= EPS;
  });
}

/** Replace only the affected stock on a case, with disjoint analytic sections along the joins. */
export function roundCabinetCorners(panels: ScenePanel[], solids: Solid[], modules: Module[]) {
  const shaped = new Map(modules.filter(m => m.frontCorners).map(m => [m.id, m]));
  for (const m of shaped.values()) {
    const option = m.frontCorners!, r = option.radiusMm;
    const sides = [...new Set<Side>(option.sides ?? ['left', 'right'])];
    if (r > Math.min(m.width / 2, m.depth) - EPS || sides.some(side => m.sharedSides?.[side]))
      throw modelError('MODEL_INVALID', m.name + ' — радиус выходит из доступной площади отдельного корпуса.');
    const trim = panels.filter(panel => panel.moduleId === m.id).map(panel => ({ panel, ...localPanel(panel, m) }));
    for (const side of sides) {
      const front = trim.find(({ panel, region }) => panel.role === 'fixed-fascia' && Math.abs(region.front) < EPS &&
        region.right - region.left > r + EPS && (side === 'left' ? region.left <= EPS : region.right >= m.width - EPS));
      const flank = trim.find(({ panel }) => panel.role === (side === 'left' ? 'side-l' : 'side-r'));
      if (!front || !flank || Math.abs(front.region.back - flank.region.front) > EPS ||
          Math.abs(front.min[1] - flank.min[1]) > EPS || Math.abs(front.max[1] - flank.max[1]) > EPS)
        throw modelError('MODEL_INVALID', m.name + ' — для радиусного перехода нужна неподвижная передняя стойка вдоль выбранной боковины.');
      // A large radius can expose a patch between the original side and stile. The caps fill
      // that patch at their own levels. Fill its remaining height with a structural curved rib.
      const gap = { left: side === 'left' ? flank.region.right : m.width - r, right: side === 'left' ? r : flank.region.left,
        front: front.region.back, back: r };
      const section = roundedFrontSection(gap, m.width, { left: side === 'left' ? r : 0, right: side === 'right' ? r : 0 });
      if (!section.some(segment => segment.type === 'arc')) continue;
      const bottom = trim.find(({ panel }) => panel.role === 'bottom')?.max[1];
      const top = trim.find(({ panel }) => panel.role === 'top')?.min[1];
      if (bottom === undefined || top === undefined || top - bottom < EPS || trim.some(({ panel, region, min, max }) =>
        (panel.role === 'shelf' || panel.role === 'partition') && min[1] < top && max[1] > bottom &&
        Math.min(region.right, gap.right) - Math.max(region.left, gap.left) > EPS &&
        Math.min(region.back, gap.back) - Math.max(region.front, gap.front) > EPS))
        throw modelError('MODEL_INVALID', m.name + ' — неподвижные детали пересекают опорное ребро заданного радиуса.');
      solids.push(solidFromSection(front.panel, m, section, bottom, top - bottom, side + '-rib'));
    }
  }
  return panels.flatMap(panel => {
    const m = shaped.get(panel.moduleId);
    if (!m?.frontCorners) return [panel];
    const r = m.frontCorners.radiusMm, sides = new Set<Side>(m.frontCorners.sides ?? ['left', 'right']);
    const radii = { left: sides.has('left') ? r : 0, right: sides.has('right') ? r : 0 };
    const { region, min, max } = localPanel(panel, m);
    const contour = roundedFrontSection(region, m.width, radii);
    const cuts = contour.some(segment => segment.type === 'arc') || !contour.length;
    if (!cuts) return [panel];
    if (panel.role === 'front' || panel.role === 'drawer-front')
      throw modelError('MODEL_INVALID', panel.name + ' — радиус корпуса пересекает ход фасада. Увеличьте неподвижное обрамление или уменьшите радиус.');
    if (!roundedRoles.has(panel.role)) return [panel];
    if (panel.frame || panel.bend || panel.milling?.length || panel.holes.length || !contour.length || !rectangularStock(panel))
      throw modelError('MODEL_INVALID', panel.name + ' — радиус корпуса конфликтует с исходной обработкой детали.');
    if (panel.plane === 'xz') return [horizontalPanel(panel, m, contour)];
    const makePanel = (span: Region): ScenePanel | undefined => {
      if (span.right - span.left <= EPS || span.back - span.front <= EPS) return;
      const bounds = transformedAabb([span.left, min[1], span.front], [span.right, max[1], span.back], m.yaw, [m.x, m.y, m.z]);
      const [u, v] = axes[panel.plane];
      const extent = [bounds.max[u] - bounds.min[u], bounds.max[v] - bounds.min[v]] as const;
      const boundary = rectangle(...extent);
      // The new straight boundaries mate with the radius pieces, so there is no tape at the join.
      const edges = panel.edges.filter(edge => {
        const segment = boundary[edge.segmentIndex];
        return !segment || ![u, v].some((axis, i) =>
          (bounds.min[axis] > panel.min[axis] + EPS && segment.start[i] === 0 && segment.end[i] === 0) ||
          (bounds.max[axis] < panel.max[axis] - EPS && segment.start[i] === extent[i] && segment.end[i] === extent[i]));
      });
      return { ...panel, ...bounds, edges, ...(panel.contours && { contours: [boundary] }) };
    };
    const exteriorSide = panel.role === 'side-l' || panel.role === 'side-r';
    const straight = exteriorSide ? { ...region, front: Math.max(region.front, r) } : { ...region };
    for (const side of sides) {
      const piece = exteriorSide ? cutRegion(region, m.width, r, side) : { ...region,
        left: side === 'right' ? Math.max(region.left, m.width - r) : region.left,
        right: side === 'left' ? Math.min(region.right, r) : region.right };
      const section = roundedFrontSection(piece, m.width, radii);
      if (!section.some(segment => segment.type === 'arc')) continue;
      solids.push(solidFromSection(panel, m, section, min[1], max[1] - min[1], side));
      if (exteriorSide) continue;
      if (side === 'left') straight.left = Math.max(straight.left, r);
      else straight.right = Math.min(straight.right, m.width - r);
    }
    const remainder = makePanel(straight);
    return remainder ? [remainder] : [];
  });
}
