import { rotateY, transformedAabb, yawMatrix } from '@bazis/geometry';
import { arc, axes, distance, endpoint, line, projectedRange, rectangle, transformPath } from './contours.js';
import { geometryBounds, multiplyRotation } from './frames.js';
import { modelError, type Module, type ScenePanel, type Segment, type Solid, type Vec2, type Vec3 } from './spec.js';

type Region = { left: number; right: number; front: number; back: number };
type Side = 'left' | 'right';
const EPS = .001;
const roundedRoles = new Set(['side-l', 'side-r', 'top', 'bottom', 'fixed-fascia']);
const cornerSides = ['left', 'right'] as const;
const facingAllowance = .8;

function cornerGeometry(option: NonNullable<Module['frontCorners']>) {
  const sides = [...new Set(option.sides ?? cornerSides)];
  const radius = (side: Side) => sides.includes(side) ? option.sideRadiiMm?.[side] ?? option.radiusMm : 0;
  return { sides, radii: { left: radius('left'), right: radius('right') } };
}

/** The square fronts, box tracks and straight caps share the same inner planes of the fixed cheeks. */
export function parametricCornerOpening(m: Pick<Module, 'width' | 'depth' | 'name' | 'frontCorners'>,
  stock: number) {
  const option = m.frontCorners;
  if (!option) return;
  const { radii } = cornerGeometry(option);
  const cheek = (side: Side) => radii[side] > 0 ? Math.max(radii[side] + 2, stock + facingAllowance + 4, option.sideWidthsMm?.[side] ?? 0) : 0;
  const left = cheek('left'), right = m.width - cheek('right');
  if (Math.max(radii.left, radii.right) >= m.depth - EPS || right - left < 28)
    throw modelError('MODEL_INVALID', m.name + ' — заданный радиус не оставляет рабочего проёма или глубины корпуса.');
  return { left, right };
}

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

type CornerStock = { panel: ScenePanel } & ReturnType<typeof localPanel>;

function cornerStock(trim: CornerStock[], m: Module, side: Side, radius: number) {
  const front = trim.find(({ panel, region }) => panel.role === 'fixed-fascia' && Math.abs(region.front) < EPS &&
    region.right - region.left > radius + EPS && (side === 'left' ? region.left <= EPS : region.right >= m.width - EPS));
  const flank = trim.find(({ panel }) => panel.role === (side === 'left' ? 'side-l' : 'side-r'));
  if (!front || !flank || Math.abs(front.region.back - flank.region.front) > EPS ||
      Math.abs(front.min[1] - flank.min[1]) > EPS || Math.abs(front.max[1] - flank.max[1]) > EPS)
    throw modelError('MODEL_INVALID', m.name + ' — для радиусного перехода нужна неподвижная передняя стойка вдоль выбранной боковины.');
  return { front, flank };
}

function contourLines(points: Vec2[]) {
  return points.flatMap((start, index) => {
    const end = points[(index + 1) % points.length];
    return distance(start, end) > EPS ? [line(start, end)] : [];
  });
}

function cladCheekContour(width: number, side: Side, rail: number, radius: number, join: number, back: number,
  innerReturn?: number): Segment[] {
  const inside: Vec2[] = innerReturn === undefined ? [[rail, join]] :
    [[rail, 0], [rail, back], [innerReturn, back], [innerReturn, join]];
  const outer: Vec2[] = [...inside, [facingAllowance, join], [facingAllowance, back], [0, back], [0, radius]];
  const sweep = arc([0, radius], [radius, 0], [radius, radius]);
  const left = [...contourLines(outer).slice(0, -1), sweep, line([radius, 0], [rail, 0])];
  if (innerReturn === undefined) left.push(line([rail, 0], [rail, join]));
  return side === 'left' ? left : transformPath(left, ([x, z]) => [width - x, z], true);
}

/** A single curved blank and straight facing extend over each side. The rectangular carcass meets their inner faces. */
function cladCabinet(m: Module, trim: CornerStock[], sides: Side[], radii: Record<Side, number>,
  materialId: string, solids: Solid[], fullReturn: boolean): Map<string, ScenePanel> {
  const adjusted = new Map(trim.map(item => [item.panel.id, item.panel]));
  const supports: Partial<Record<Side, { rail: number; inner: number; join: number; back: number }>> = {};
  for (const side of sides) {
    const r = radii[side], { front, flank } = cornerStock(trim, m, side, r);
    const join = Math.max(front.region.back, r);
    const rail = front.region.right - front.region.left;
    const isLeft = side === 'left';
    const delta = isLeft ? facingAllowance : -facingAllowance;
    const inner = (isLeft ? flank.region.right : flank.region.left) + delta;
    if (r <= facingAllowance || join >= flank.region.back - EPS || [front, flank].some(({ panel }) =>
      panel.frame || panel.bend || panel.holes.length || panel.milling?.length || !rectangularStock(panel)))
      throw modelError('MODEL_INVALID', m.name + ' — непрерывная облицовка не помещается на боковине или перекрывает её обработку.');
    supports[side] = { rail, inner, join, back: flank.region.back };
    const innerReturn = fullReturn ? (isLeft ? inner : m.width - inner) : undefined;
    const contour = cladCheekContour(m.width, side, rail, r, join, flank.region.back, innerReturn);
    const cheek = solidFromSection({ ...front.panel, materialId }, m, contour, front.min[1], front.max[1] - front.min[1], 'cheek/round-' + side);
    solids.push({ ...cheek, name: m.name.slice(0, 105) + ' · Облицованная щека ' + (isLeft ? 'слева' : 'справа') });
    adjusted.delete(front.panel.id);
    const { region, min, max, panel } = flank;
    const extent = transformedAabb([region.left + delta, min[1], join], [region.right + delta, max[1], region.back], m.yaw, [m.x, m.y, m.z]);
    const [u, v] = axes[panel.plane];
    const boundary = rectangle(extent.max[u] - extent.min[u], extent.max[v] - extent.min[v]);
    const edges = panel.edges.filter(edge => {
      const segment = boundary[edge.segmentIndex];
      return !segment || ![u, v].some((axis, i) =>
        (extent.min[axis] > panel.min[axis] + EPS && segment.start[i] === 0 && segment.end[i] === 0) ||
        (extent.max[axis] < panel.max[axis] - EPS && segment.start[i] === extent.max[axis] - extent.min[axis] && segment.end[i] === segment.start[i]));
    });
    adjusted.set(panel.id, { ...panel, ...extent, edges, ...(panel.contours && { contours: [boundary] }) });
    const edge = isLeft ? rail : m.width - rail;
    const innerDepth = fullReturn ? flank.region.back : join;
    if (trim.some(({ panel: item, region, min, max }) => item !== front.panel && item !== flank.panel &&
      item.role !== 'top' && item.role !== 'bottom' && region.front < innerDepth - EPS && region.back > 0 &&
      Math.min(max[1], front.max[1]) - Math.max(min[1], front.min[1]) > EPS &&
      (isLeft ? region.left < edge - EPS && region.right > 0 : region.right > edge + EPS && region.left < m.width)))
      throw modelError('MODEL_INVALID', m.name + ' — деталь или подвижный фасад пересекает облицованную щёку.');
  }

  for (const { panel, region } of trim) {
    if (panel.role !== 'top' && panel.role !== 'bottom') continue;
    if (panel.plane !== 'xz' || panel.frame || panel.bend || panel.holes.length || panel.milling?.length || !rectangularStock(panel))
      throw modelError('MODEL_INVALID', panel.name + ' — нужно согласовать стык с облицованной щекой.');
    const l = supports.left, r = supports.right;
    const a = Math.max(region.left, l?.inner ?? region.left), b = Math.min(region.right, r?.inner ?? region.right);
    const from = Math.max(a, l?.rail ?? a), to = Math.min(b, r ? m.width - r.rail : b);
    const front = region.front, back = region.back;
    if (fullReturn) {
      const leftSide = trim.find(({panel}) => panel.role === 'side-l')?.region;
      const rightSide = trim.find(({panel}) => panel.role === 'side-r')?.region;
      const left = Math.max(from, leftSide?.right ?? region.left);
      const right = Math.min(to, rightSide?.left ?? region.right);
      if (right <= left + EPS) throw modelError('MODEL_INVALID', panel.name + ' — непрерывные щёки перекрывают деталь корпуса.');
      const depth = Math.max(l?.back ?? leftSide?.back ?? front, r?.back ?? rightSide?.back ?? front);
      // A covering top retains its rear overhang above the back panel. Below it the sides own the full outer thickness.
      const points: Vec2[] = depth < back - EPS && depth > front + EPS ? [
        [left, front], [right, front], [right, depth], [region.right, depth], [region.right, back],
        [region.left, back], [region.left, depth], [left, depth],
      ] : [[left, front], [right, front], [right, back], [left, back]];
      const section = contourLines(points);
      adjusted.set(panel.id, horizontalPanel(panel, m, section));
      continue;
    }
    const leftJoin = Math.max(front, l?.join ?? front), rightJoin = Math.max(front, r?.join ?? front);
    if (to <= from + EPS || Math.max(leftJoin, rightJoin) > back + EPS)
      throw modelError('MODEL_INVALID', panel.name + ' — щека не оставляет места для прямой детали корпуса.');
    const section = contourLines([[a, leftJoin], [from, leftJoin], [from, front], [to, front],
      [to, rightJoin], [b, rightJoin], [b, back], [a, back]]);
    adjusted.set(panel.id, horizontalPanel(panel, m, section));
  }
  return adjusted;
}

/** Replace only the affected stock on a case, with disjoint analytic sections along the joins. */
export function roundCabinetCorners(panels: ScenePanel[], solids: Solid[], modules: Module[]) {
  const shaped = new Map(modules.flatMap(module => {
    const option = module.frontCorners;
    if (!option) return [];
    return [[module.id, { module, ...cornerGeometry(option) }] as const];
  }));
  const clad = new Map<string, Map<string, ScenePanel>>();
  for (const { module: m, sides, radii } of shaped.values()) {
    if (radii.left + radii.right > m.width - EPS || Math.max(radii.left, radii.right) > m.depth - EPS ||
        sides.some(side => m.sharedSides?.[side]))
      throw modelError('MODEL_INVALID', m.name + ' — радиус выходит из доступной площади отдельного корпуса.');
    const trim = panels.filter(panel => panel.moduleId === m.id).map(panel => ({ panel, ...localPanel(panel, m) }));
    const fullReturn = Boolean(m.drawers || m.doors);
    const attachedFront = trim.find(({ panel }) => panel.role === 'drawer-front' || panel.role === 'front');
    const cheekMaterial = m.frontCorners?.separateStock ? undefined : m.frontCorners?.cheekMaterialId ??
      (fullReturn ? m.boardMaterial : attachedFront?.panel.materialId ?? m.boardMaterial);
    if (cheekMaterial) {
      clad.set(m.id, cladCabinet(m, trim, sides, radii, cheekMaterial, solids, fullReturn));
      continue;
    }
    for (const side of sides) {
      const r = radii[side];
      const { front, flank } = cornerStock(trim, m, side, r);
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
    const profiles = clad.get(panel.moduleId);
    if (profiles) {
      const part = profiles.get(panel.id);
      return part ? [part] : [];
    }
    const shape = shaped.get(panel.moduleId);
    if (!shape) return [panel];
    const { module: m, sides, radii } = shape;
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
    const exteriorSide = panel.role === 'side-l' ? 'left' : panel.role === 'side-r' ? 'right' : undefined;
    const straight = exteriorSide ? { ...region, front: Math.max(region.front, radii[exteriorSide]) } : { ...region };
    for (const side of sides) {
      const r = radii[side];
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
