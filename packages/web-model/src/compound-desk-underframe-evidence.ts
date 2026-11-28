import type { DeskUnderframeSource } from './compound-desk-underframe.js';
import type { CompoundAssemblyInput } from './compound-geometry.js';
import { compoundEdgeAxis, onCompoundPlane, type CompoundCamera } from './compound-photo-camera.js';
import type { CompoundPhotoNode, CompoundPhotoPerception, CompoundPhotoPlane, CompoundPhotoPoint, CompoundPhotoRelation } from './compound-photo-perception.js';
import type { Vec3 } from './spec.js';

type Bounds = { min: Vec3; max: Vec3 };
type Location = { native: CompoundAssemblyInput['nodes'][number]; bounds: Bounds };
type Point = CompoundPhotoPoint;
type Contact = Extract<CompoundPhotoRelation, { kind: 'contact' }>;
type SourceGroup = { top: CompoundPhotoNode; cabinet: CompoundPhotoNode; rib: CompoundPhotoNode; leg: CompoundPhotoNode;
  ribFace: CompoundPhotoPlane; feet: [Point, Point] };

export function hasWrittenDeskUnderframe(brief: string) {
  const text = brief.normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
  const centered = /(?:центральн\p{L}*\s+ребр\p{L}*\s+жесткост|ребр\p{L}*\s+жесткост[^.?!;\n]{0,66}(?:по\s*середин|по\s+центр|в\s+центр|в\s+середин))/u;
  const leg = /(?<!\p{L})(?:ножк\p{L}*|ног[аиу]|нижн\p{L}*\s+опор\p{L}*)/u;
  const upper = /(?<!\p{L})(?:наверх|вверх|верхн\p{L}*|над\s+(?:ним|ребр\p{L}*)|до\s+столешниц\p{L}*)/u;
  const distinct = /(?:декоративн|отдельн|дополнительн)\p{L}*\s+(?:(?:декоративн|отдельн|дополнительн)\p{L}*\s+)?опор\p{L}*/u;
  return centered.test(text) && leg.test(text) && upper.test(text) && distinct.test(text) &&
    !/(?<!\p{L})не\s+ребр\p{L}*\s+жесткост/u.test(text);
}

function footCenters(node: CompoundPhotoNode, marks: Point[] | undefined): [Point, Point] | undefined {
  const outline = node.profile?.polygon;
  if (!outline || marks?.length !== 2) return;
  const height = Math.max(...outline.map(p => p[1])) - Math.min(...outline.map(p => p[1]));
  const spread = Math.abs(marks[0][0] - marks[1][0]);
  if (height < 40 || spread < height * .13) return;
  const centers = marks.map(mark => {
    const near = outline.filter(point => Math.abs(point[0] - mark[0]) < spread * .21 && Math.abs(point[1] - mark[1]) <= height * .019);
    if (near.length < 2) return;
    const left = Math.min(...near.map(p => p[0])), right = Math.max(...near.map(p => p[0]));
    if (right - left < 2 || right - left > height * .13) return;
    const bottom = Math.max(...near.map(p => p[1]));
    return [(left + right) / 2, bottom] as Point;
  });
  return centers[0] && centers[1] ? [centers[0], centers[1]] : undefined;
}

function underframes(observation: CompoundPhotoPerception, written = false): SourceGroup[] {
  const { nodes, relations } = observation.assembly;
  const contacts = relations.filter((link): link is Contact => link.kind === 'contact' && (!link.axis || link.axis === 'y'));
  const ground = new Map(relations.flatMap(link => link.kind === 'ground' ? [[link.nodeId, link.points] as const] : []));
  return nodes.filter(top => top.kind === 'worktop').flatMap(top => {
    const attached = nodes.filter(node => contacts.some(link => link.upperId === top.id && link.lowerId === node.id));
    const cabinets = attached.filter(node => node.kind === 'casework' && ground.has(node.id));
    if (cabinets.length !== 1) return [];
    return attached.filter(node => node.kind === 'screen' || node.kind === 'panel').flatMap(rib => {
      const ribFace = rib.planes.find(plane => plane.face === 'front' && !plane.hidden?.some(index => index === 2 || index === 3));
      if (!ribFace) return [];
      return attached.filter(node => node.kind === 'support' && !node.cylinder && ground.has(node.id)).flatMap(leg => {
        const feet = footCenters(leg, ground.get(leg.id));
        const [a, b] = [ribFace.quad[3], ribFace.quad[2]];
        const tolerance = Math.max(6, Math.hypot(b[0] - a[0], b[1] - a[1]) * .045);
        const beside = written && leg.profile?.polygon.some(([x, y]) => [a, b].some(point => Math.hypot(x - point[0], y - point[1]) < tolerance));
        const visibleJoint = beside || rib.apronJunctions?.some(junction => junction.supportId === leg.id) ||
          rib.braces?.some(brace => brace.supportId === leg.id && brace.worktopId === top.id);
        return feet && visibleJoint ? [{ top, cabinet: cabinets[0], rib, leg, ribFace, feet }] : [];
      });
    });
  });
}

export function needsDeskUnderframeConfirmation(observation: CompoundPhotoPerception, brief: string) {
  return !hasWrittenDeskUnderframe(brief) && underframes(observation).length > 0;
}

function undersideSeats(group: SourceGroup, camera: CompoundCamera, floorY: number, bounds: Bounds): [Vec3, Vec3] | undefined {
  const outline = group.leg.profile!.polygon;
  const lip = group.top.planes.find(plane => plane.face === 'front' && !plane.hidden?.some(index => index === 2 || index === 3));
  if (!lip) return;
  const [a, b] = [lip.quad[3], lip.quad[2]], dx = b[0] - a[0], dy = b[1] - a[1], span = Math.hypot(dx, dy);
  if (span < 30) return;
  const beside = ([x, y]: Point) => {
    const fromX = x - a[0], fromY = y - a[1], t = (fromX * dx + fromY * dy) / span ** 2;
    return t > -.03 && t < 1.03 && Math.abs(fromX * dy - fromY * dx) / span <= Math.max(3, span * .008);
  };
  const observed = outline.flatMap((first, index) => {
    const second = outline[(index + 1) % outline.length];
    const ux = second[0] - first[0], uy = second[1] - first[1], length = Math.hypot(ux, uy);
    if (!beside(first) || !beside(second) || length < 4 || length > span * .11 ||
      Math.abs(dx * ux + dy * uy) < span * length * .88) return [];
    const at = onCompoundPlane(camera, [(first[0] + second[0]) / 2, (first[1] + second[1]) / 2], 1, bounds.min[1] + floorY);
    if (!at || ([0, 2] as const).some(axis => at[axis] < bounds.min[axis] - 12 || at[axis] > bounds.max[axis] + 12)) return [];
    return [[at[0], bounds.min[1], at[2]] as Vec3];
  });
  if (observed.length !== 2 || Math.hypot(observed[0][0] - observed[1][0], observed[0][2] - observed[1][2]) < 25) return;
  return [observed[0], observed[1]];
}

function centeredDepthWitness(group: SourceGroup, camera: CompoundCamera, placement: Location | undefined,
  across: 0 | 2, depth: number, midpoint: number) {
  if (placement?.native.kind !== 'panel' ||
    Math.abs((placement.bounds.min[across] + placement.bounds.max[across]) / 2 - midpoint) >= depth * .08) return false;
  return group.rib.planes.some(plane => {
    if (plane.face === 'front' || plane.hidden?.length || plane.quad.filter(([x,y]) =>
      group.ribFace.quad.some(point => Math.hypot(x - point[0], y - point[1]) <= 6)).length < 2) return false;
    return plane.quad.some((point, i) => {
      const next = plane.quad[(i + 1) % 4], direction = compoundEdgeAxis(camera, [point, next], true);
      return Math.hypot(next[0] - point[0], next[1] - point[1]) >= 7 && direction.axis === across && Math.abs(direction.score) >= .98;
    });
  });
}

function supersededParts(group: SourceGroup, located: ReadonlyMap<string, Location>, top: Bounds, cabinet: Bounds) {
  const { leg, rib } = group;
  const ids = [leg.id, rib.id];
  for (const [index, brace] of (rib.braces ?? []).entries()) {
    const id = `${rib.id}-brace-${index + 1}`, node = located.get(id)?.native;
    if (brace.supportId === leg.id && brace.worktopId === group.top.id && node?.kind === 'solid' && node.solid.role === 'brace') ids.push(id);
  }
  const base = `${group.top.id}-bearing`;
  for (const [id, part] of located) {
    const suffix = id.startsWith(base + '-') ? id.slice(base.length + 1) : '';
    if (id !== base && (!/^\d+$/u.test(suffix) || Number(suffix) < 2)) continue;
    if (part.native.kind === 'panel' && part.native.panel.role === 'loose' &&
      Math.abs(part.bounds.min[1] - cabinet.max[1]) < .25 && Math.abs(part.bounds.max[1] - top.min[1]) < .25 &&
      ([0, 2] as const).every(axis => part.bounds.min[axis] < Math.min(top.max[axis], cabinet.max[axis]) &&
        part.bounds.max[axis] > Math.max(top.min[axis], cabinet.min[axis]))) ids.push(id);
  }
  return ids;
}

/** Bind a photographed lower rib stroke and two floor caps to the user's underframe construction. */
export function readDeskUnderframeSource(observation: CompoundPhotoPerception, camera: CompoundCamera, floorY: number,
  located: ReadonlyMap<string, Location>, brief: string, proposeCenter = false): DeskUnderframeSource | undefined {
  const written = hasWrittenDeskUnderframe(brief), candidates = underframes(observation, written);
  if (candidates.length !== 1) return;
  const group = candidates[0];
  const top = located.get(group.top.id), cabinet = located.get(group.cabinet.id);
  if (top?.native.kind !== 'panel' || top.native.panel.plane !== 'xz' || cabinet?.native.kind !== 'casework') return;
  const { bounds: topBounds } = top, { bounds: caseBounds } = cabinet;
  const lengthX = topBounds.max[0] - topBounds.min[0], lengthZ = topBounds.max[2] - topBounds.min[2];
  const along = lengthX >= lengthZ ? 0 : 2, across = along === 0 ? 2 : 0;
  const length = Math.max(lengthX, lengthZ), depth = Math.min(lengthX, lengthZ);
  const midpoint = (topBounds.min[across] + topBounds.max[across]) / 2;
  const pending = proposeCenter && needsDeskUnderframeConfirmation(observation, brief);
  if (!written && !pending && !centeredDepthWitness(group, camera, located.get(group.rib.id), across, depth, midpoint)) return;
  const stroke: [Point, Point] = [group.ribFace.quad[3], group.ribFace.quad[2]];
  const edge = compoundEdgeAxis(camera, stroke, true);
  if (edge.axis !== along || Math.abs(edge.score) < .97) return;
  const first = onCompoundPlane(camera, stroke[0], across, midpoint), last = onCompoundPlane(camera, stroke[1], across, midpoint);
  if (!first || !last) return;
  const ribBottomMm = (first[1] + last[1]) / 2 - floorY, clearance = topBounds.min[1];
  const [lo, hi] = [Math.min(first[along], last[along]), Math.max(first[along], last[along])];
  if (ribBottomMm < clearance * .23 || ribBottomMm > clearance * .87 || Math.abs(first[1] - last[1]) > Math.max(12, clearance * .038) ||
    hi - lo < length * .20 || lo < topBounds.min[along] - 42 || hi > topBounds.max[along] + 42) return;
  const a = onCompoundPlane(camera, group.feet[0], 1, floorY), b = onCompoundPlane(camera, group.feet[1], 1, floorY);
  if (!a || !b) return;
  const floorCenters: [Vec3, Vec3] = [[a[0], 0, a[2]], [b[0], 0, b[2]]];
  if (Math.abs(a[across] - b[across]) < depth * .28 || Math.abs(a[along] - b[along]) > length * .22 ||
    floorCenters.some(foot => foot[across] < topBounds.min[across] - depth * .23 || foot[across] > topBounds.max[across] + depth * .23)) return;
  const seats = undersideSeats(group, camera, floorY, topBounds);
  return { worktopId: group.top.id, caseworkId: group.cabinet.id, ribSourceId: group.rib.id, supportSourceId: group.leg.id,
    removeIds: supersededParts(group, located, topBounds, caseBounds), along, topBounds, caseBounds, floorCenters, ribBottomMm,
    ribSampleSpan: [lo, hi], ...(seats && { upperSeats: seats }) };
}
