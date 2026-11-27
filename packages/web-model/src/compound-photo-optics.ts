import { inLoop, line } from './contours.js';
import type { FastImageSize } from './fast-perception.js';
import type { CompoundAssemblyInput } from './compound-geometry.js';
import { cameraSignedEdge, compoundCameraMatrix, compoundEdgeAxis, onCompoundPlane, shiftCompoundCamera, solveCompoundCamera,
  type CompoundAxis, type CompoundCamera } from './compound-photo-camera.js';
import { lowerPhotoCasework, metric, photoCaseworkGround, type AnchoredPhotoEdge } from './compound-photo-casework.js';
import { fitCabinetPhotoBox, type CabinetPhotoCorner } from './compound-photo-box.js';
import { compoundAnchorAxis, compoundPhotoAnchors, compoundPlaneEdge, literalCaseworkPhotoAnchors, literalWorktopPhotoAnchor, signedCompoundPhotoAnchor,
  type CompoundPhotoAnchor, type CompoundPhotoNode, type CompoundPhotoPerception, type CompoundPhotoPoint, type CompoundPhotoRelation } from './compound-photo-perception.js';
import { registerCompoundPhoto } from './compound-photo-raster.js';
import type { WebTurnInput } from './planner.js';
import type { Vec2, Vec3 } from './spec.js';

type BuildNode = CompoundAssemblyInput['nodes'][number];
type Panel = Extract<BuildNode, { kind: 'panel' }>;
type Bounds = { min: Vec3; max: Vec3 };
type Located = { native: BuildNode; bounds: Bounds };
type Contact = Extract<CompoundPhotoRelation, { kind: 'contact' }>;
type Ground = Extract<CompoundPhotoRelation, { kind: 'ground' }>;
type Point = CompoundPhotoPoint;

export type CompoundCalibrationOptions = { brief: string; images: readonly WebTurnInput['images'][number][]; imageSizes: readonly FastImageSize[];
  scope?: 'casework' | 'desk'; onDiagnostic?: (issue: CompoundPhotoDiagnostic) => void };
export type CompoundPhotoDiagnostic = { stage: 'scale' | 'ground' | 'placement'; nodeIds?: string[] };

const middle = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
};
const nodeAppearance = (node: CompoundPhotoNode) => node.finish.color ? { appearance: { color: node.finish.color } } : {};
const byFace = (node: CompoundPhotoNode, face: CompoundPhotoNode['planes'][number]['face']) => node.planes.find(p => p.face === face);
const contactsOf = (relations: CompoundPhotoRelation[]) => relations.filter((x): x is Contact => x.kind === 'contact');
const groundsOf = (relations: CompoundPhotoRelation[]) => relations.filter((x): x is Ground => x.kind === 'ground');

function bounds(points: Vec3[]): Bounds {
  const axes = [0, 1, 2] as const;
  return { min: axes.map(axis => Math.min(...points.map(point => point[axis]))) as Vec3,
    max: axes.map(axis => Math.max(...points.map(point => point[axis]))) as Vec3 };
}

function pickAnchor(observation: CompoundPhotoPerception, brief: string, size: FastImageSize) {
  const nodes = new Map(observation.assembly.nodes.map(node => [node.id, node]));
  const anchors = compoundPhotoAnchors(observation.assembly).filter(anchor => {
    const node = nodes.get(anchor.nodeId);
    return !!node && signedCompoundPhotoAnchor(anchor, node, brief);
  });
  const literal = literalWorktopPhotoAnchor(observation, brief);
  if (literal && !anchors.some(anchor => anchor.nodeId === literal.nodeId && compoundAnchorAxis(anchor) === 'width')) anchors.push(literal);
  for (const literal of literalCaseworkPhotoAnchors(observation, brief)) {
    if (!anchors.some(anchor => anchor.nodeId === literal.nodeId && compoundAnchorAxis(anchor) === compoundAnchorAxis(literal) &&
      Math.abs(anchor.lengthMm - literal.lengthMm) <= .1)) anchors.push(literal);
  }
  if (anchors.some((anchor, index) => anchors.slice(index + 1).some(other => other.nodeId === anchor.nodeId &&
    compoundAnchorAxis(other) === compoundAnchorAxis(anchor) && Math.abs(other.lengthMm - anchor.lengthMm) > .1))) return;
  const priority = (anchor: CompoundPhotoAnchor) => nodes.get(anchor.nodeId)?.kind === 'worktop' && anchor.face === 'top' ? 2 : 1;
  for (const primary of [...anchors].sort((a, b) => priority(b) - priority(a))) {
    const owner = nodes.get(primary.nodeId)!;
    const solved = solveCompoundCamera(observation, owner, primary, size);
    if (!solved) continue;
    const signed = anchors.flatMap(source => {
      const face = byFace(nodes.get(source.nodeId)!, source.face);
      if (!face) return [];
      const edge = compoundPlaneEdge(face, source.edge);
      const pose = cameraSignedEdge(solved.camera, edge, source.lengthMm);
      return pose ? [{ source, edge, ...pose }] : [];
    });
    if (signed.length !== anchors.length || !signed.some(anchor => anchor.source === primary)) continue;
    return { primary, owner, signed, edge: solved.edge, camera: solved.camera };
  }
}

function topDepth(camera: CompoundCamera, node: CompoundPhotoNode, topY: number) {
  const top = byFace(node, 'top'), front = byFace(node, 'front');
  const side = byFace(node, 'left') ?? byFace(node, 'right');
  const strip = front ?? side;
  if (!top || !strip) return;
  const ruler = compoundEdgeAxis(camera, [strip.quad[0], strip.quad[1]], true).axis;
  const axis = ruler === 0 ? 2 : 0;
  const upper = strip.quad.slice(0, 2).map(p => onCompoundPlane(camera, p, 1, topY));
  if (!upper[0] || !upper[1]) return;
  const plane = middle(upper.map(p => p![axis]));
  const lower = strip.quad.slice(2).map(p => onCompoundPlane(camera, p, axis, plane));
  const thickness = topY - middle(lower.flatMap(placement => placement ? [placement[1]] : []));
  return thickness >= 3 && thickness <= 95 ? metric(Math.max(node.finish.kind === 'wood' || node.finish.kind === 'board' ? 6 : 3, thickness)) : undefined;
}

function verticalOutline(node: CompoundPhotoNode) {
  const provided = node.profile;
  if (provided) return { face: provided.face, points: provided.polygon, thickness: provided.thicknessEdge };
  const front = byFace(node, 'front') ?? byFace(node, 'left') ?? byFace(node, 'right');
  return front && { face: front.face, points: [...front.quad], thickness: undefined };
}

function borderPoints(points: Point[], side: 'top' | 'bottom') {
  const heights = points.map(p => p[1]), min = Math.min(...heights), max = Math.max(...heights);
  const tolerance = Math.max(4, (max - min) * .055);
  return points.filter(p => side === 'top' ? p[1] <= min + tolerance : p[1] >= max - tolerance);
}

function uprightAt(camera: CompoundCamera, point: Point, center: Vec3) {
  const candidates = ([0, 2] as const).flatMap(axis => {
    const placed = onCompoundPlane(camera, point, axis, center[axis]);
    const other = axis === 0 ? 2 : 0;
    return placed && Math.abs(placed[other] - center[other]) < 45 ? [placed[1]] : [];
  });
  return candidates.length ? middle(candidates) : undefined;
}

function profileNormal(camera: CompoundCamera, node: CompoundPhotoNode, outline: NonNullable<ReturnType<typeof verticalOutline>>, worktop?: CompoundPhotoNode,
  ground?: Ground) {
  const feet = ground?.points;
  if (feet && feet.length >= 2) {
    const along = compoundEdgeAxis(camera, [feet[0], feet[1]], true);
    if (Math.abs(along.score) >= .97) return along.axis === 0 ? 2 : 0;
  }
  const observed = byFace(node, outline.face);
  if (observed && observed.face !== 'top') return compoundEdgeAxis(camera, [observed.quad[0], observed.quad[1]], true).axis === 0 ? 2 : 0;
  const top = worktop && byFace(worktop, 'top');
  const tabletopAxis = top ? compoundEdgeAxis(camera, [top.quad[0], top.quad[1]], true).axis : 0;
  return (outline.face === 'front' ? tabletopAxis === 0 ? 2 : 0 : tabletopAxis) as 0 | 2;
}

function floorFromDesk(camera: CompoundCamera, source: CompoundPhotoPerception, top: CompoundPhotoNode, topY: number, thickness: number) {
  const contacts = contactsOf(source.assembly.relations), grounded = groundsOf(source.assembly.relations);
  const elevations: number[] = [];
  for (const link of contacts) {
    if (link.upperId !== top.id || link.axis && link.axis !== 'y') continue;
    const node = source.assembly.nodes.find(node => node.id === link.lowerId), ground = grounded.find(g => g.nodeId === link.lowerId);
    if (node?.cylinder && ground) {
      const top = onCompoundPlane(camera, node.cylinder.top, 1, topY - thickness);
      const floor = top && uprightAt(camera, node.cylinder.bottom, top);
      if (floor !== undefined && topY - floor > 80 && topY - floor < 12000) elevations.push(floor);
      continue;
    }
    const shape = node && verticalOutline(node);
    if (!node || node.kind === 'casework' || !ground || !shape) continue;
    const preferred = profileNormal(camera, node, shape, top, ground);
    const upper = link.point ? [link.point] : borderPoints(shape.points, 'top');
    const lower = ground.points ?? borderPoints(shape.points, 'bottom');
    const candidates = ([preferred, preferred === 0 ? 2 : 0] as const).flatMap(axis => {
      const plane = middle(upper.flatMap(point => {
        const world = onCompoundPlane(camera, point, 1, topY - thickness);
        return world ? [world[axis]] : [];
      }));
      const floor = lower.flatMap(point => {
        const value = onCompoundPlane(camera, point, axis, plane)?.[1];
        return value !== undefined && topY - value > 160 && topY - value < 3200 ? [value] : [];
      });
      return floor.length === lower.length ? [{ floor, spread: Math.max(...floor) - Math.min(...floor) }] : [];
    }).sort((a, b) => a.spread - b.spread);
    if (candidates[0]) elevations.push(...candidates[0].floor);
  }
  if (elevations.length && Math.max(...elevations) - Math.min(...elevations) <= 130) return middle(elevations);
}

function nextWorktopLevel(camera: CompoundCamera, node: CompoundPhotoNode, source: CompoundPhotoPerception,
  links: Contact[], grounds: Ground[], placed: Map<string, Located>, floorY: number) {
  for (const link of links) {
    if (link.upperId !== node.id || link.axis && link.axis !== 'y') continue;
    const part = placed.get(link.lowerId);
    if (part) return part.bounds.max[1] + floorY;
    const stand = source.assembly.nodes.find(item => item.id === link.lowerId);
    const ground = grounds.find(g => g.nodeId === stand?.id), outline = stand && verticalOutline(stand);
    if (stand?.cylinder && ground) {
      const floor = onCompoundPlane(camera, stand.cylinder.bottom, 1, floorY);
      const top = floor && uprightAt(camera, stand.cylinder.top, floor);
      if (top !== undefined && top - floorY > 70 && top - floorY < 12000) return top;
    }
    if (!stand || !ground || !outline) continue;
    const normal = profileNormal(camera, stand, outline, node, ground);
    const feet = ground.points ?? borderPoints(outline.points, 'bottom');
    const plane = middle(feet.flatMap(point => {
      const floor = onCompoundPlane(camera, point, 1, floorY);
      return floor ? [floor[normal]] : [];
    }));
    const upper = link.point ? [link.point] : borderPoints(outline.points, 'top');
    const elevation = middle(upper.flatMap(point => {
      const top = onCompoundPlane(camera, point, normal, plane);
      return top ? [top[1]] : [];
    }));
    if (elevation - floorY > 70 && elevation - floorY < 12000) return elevation;
  }
}

function locatedCabinet(native: Extract<BuildNode, { kind: 'casework' }>): Located {
  const b = native.block, y = b.y ?? 0;
  const delta: Record<NonNullable<typeof b.yaw>, [number, number]> = {
    0: [b.width, b.depth], 90: [b.depth, -b.width], 180: [-b.width, -b.depth], 270: [-b.depth, b.width],
  };
  const [x, z] = delta[b.yaw ?? 0];
  return { native, bounds: bounds([[b.x, y, b.z ?? 0], [b.x + x, y + b.height, (b.z ?? 0) + z]]) };
}

function topPlacement(camera: CompoundCamera, node: CompoundPhotoNode, planeY: number, floor: number,
  thickness: number, anchors: AnchoredPhotoEdge[]): Located | undefined {
  const top = byFace(node, 'top');
  if (!top) return;
  const corners = top.quad.map(p => onCompoundPlane(camera, p, 1, planeY));
  if (!corners.every((point): point is Vec3 => !!point)) return;
  const [a, b, c, d] = corners;
  const edge = compoundEdgeAxis(camera, [top.quad[0], top.quad[1]], true);
  if (Math.abs(edge.score) < .97) return;
  const opposite = edge.axis === 0 ? 2 : 0;
  const min: Vec3 = [0, metric(planeY - floor - thickness), 0];
  min[edge.axis] = metric(Math.min(middle([a[edge.axis], d[edge.axis]]), middle([b[edge.axis], c[edge.axis]])));
  min[opposite] = metric(Math.min(middle([a[opposite], b[opposite]]), middle([c[opposite], d[opposite]])));
  const width = anchors.find(anchor => compoundAnchorAxis(anchor.source) === 'width')?.source.lengthMm ??
    Math.abs(middle([a[edge.axis], d[edge.axis]]) - middle([b[edge.axis], c[edge.axis]]));
  const depth = anchors.find(anchor => compoundAnchorAxis(anchor.source) === 'depth')?.source.lengthMm ??
    Math.abs(middle([a[opposite], b[opposite]]) - middle([c[opposite], d[opposite]]));
  let x = metric(edge.axis === 0 ? width : depth), z = metric(edge.axis === 0 ? depth : width);
  if (!(x >= 50 && x <= 12000 && z >= 50 && z <= 12000)) return;
  if (node.kind === 'worktop' && depth < Math.min(160, width * .10)) return;
  const horizontalSizes = { 0: x, 2: z };
  for (const signed of anchors) {
    if (signed.source.face !== 'top' || signed.axis === 1) continue;
    const cross = signed.axis === 0 ? 2 : 0;
    const center = middle([signed.from[signed.axis], signed.to[signed.axis]]);
    const edgeDatum = middle([signed.from[cross], signed.to[cross]]);
    min[signed.axis] = metric(center - horizontalSizes[signed.axis] / 2);
    min[cross] = metric(edgeDatum < min[cross] + horizontalSizes[cross] / 2 ? edgeDatum : edgeDatum - horizontalSizes[cross]);
  }
  if (!top.hidden?.length) {
    const authored = anchors.filter(anchor => anchor.source.face === 'top');
    const pinned = (i: number) => authored.some(anchor => anchor.source.edge === i || (anchor.source.edge + 1) % 4 === i);
    const observed: CabinetPhotoCorner[] = corners.map((p, i) => ({
      corner: [p[0] >= min[0] + x / 2 ? 1 : 0, 1, p[2] >= min[2] + z / 2 ? 1 : 0], image: top.quad[i], weight: pinned(i) ? 4 : 1,
    }));
    const bound = { min: [min[0], planeY - thickness, min[2]] as Vec3, max: [min[0] + x, planeY, min[2] + z] as Vec3 };
    const fitted = new Set(observed.map(p => p.corner.join(''))).size === 4 && fitCabinetPhotoBox(compoundCameraMatrix(camera), observed, bound, {
      min: [undefined, bound.min[1], undefined], size: [authored.some(anchor => anchor.axis === 0) ? x : undefined, thickness,
        authored.some(anchor => anchor.axis === 2) ? z : undefined],
    });
    if (fitted && ([0, 2] as const).every(axis => Math.abs(fitted.min[axis] - bound.min[axis]) < 13 &&
      Math.abs(fitted.max[axis] - bound.max[axis]) < 13)) {
      min[0] = metric(fitted.min[0]); min[2] = metric(fitted.min[2]);
      x = metric(fitted.max[0] - fitted.min[0]); z = metric(fitted.max[2] - fitted.min[2]);
    }
  }
  const native: Panel = { id: node.id, name: node.name, kind: 'panel', ...nodeAppearance(node), panel: {
    x: min[0], y: min[1], z: min[2], plane: 'xz', uSize: x, vSize: z,
    thickness, role: node.kind === 'worktop' ? 'countertop' : 'loose', materialId: node.finish.kind === 'wood' ? 'worktop-oak' : 'board-graphite-16-sketch',
  } };
  return { native, bounds: { min, max: [metric(min[0] + x), metric(min[1] + thickness), metric(min[2] + z)] } };
}

function closeContour(points: Vec2[]) {
  const distance = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const turn = (a: Vec2, b: Vec2, c: Vec2) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const area = (loop: Vec2[]) => Math.abs(loop.reduce((sum, p, i) => {
    const q = loop[(i + 1) % loop.length];
    return sum + p[0] * q[1] - p[1] * q[0];
  }, 0));
  let ring = points.filter((p, i) => distance(p, points[(i + points.length - 1) % points.length]) > .1);
  // Optical clipping can touch itself at a thin cap. Restore a simple ring before sending it to the B3D exporter.
  for (let pass = 0; pass < 6 && ring.length >= 3; pass++) {
    let repaired = false;
    for (let i = 0; i < ring.length - 2 && !repaired; i++) for (let j = i + 2; j < ring.length; j++) {
      if (i === 0 && j === ring.length - 1) continue;
      const a = ring[i], b = ring[i + 1], c = ring[j], d = ring[(j + 1) % ring.length];
      if (distance(a, c) <= .025) {
        const first = ring.slice(i, j), second = [...ring.slice(j), ...ring.slice(0, i)];
        const aa = area(first), bb = area(second);
        if (Math.min(aa, bb) > Math.max(aa, bb) * .016) return;
        ring = aa > bb ? first : second;
        repaired = true;
        break;
      }
      if (turn(a, b, c) * turn(a, b, d) >= -1e-8 || turn(c, d, a) * turn(c, d, b) >= -1e-8) continue;
      ring = [...ring.slice(0, i + 1), ...ring.slice(i + 1, j + 1).reverse(), ...ring.slice(j + 1)];
      repaired = true;
      break;
    }
    if (!repaired) return ring.map((p, i) => line(p, ring[(i + 1) % ring.length]));
  }
}

/** Flatten the ends of slender feet against the observed contact plane. */
function clipProfile(points: Vec2[], datum: number, upward: boolean) {
  const inside = (p: Vec2) => upward ? p[1] > datum : p[1] < datum;
  return points.flatMap((p, i): Vec2[] => {
    const next = points[(i + 1) % points.length];
    const a = inside(p), b = inside(next);
    if (a === b) return a ? [p] : [];
    const hit: Vec2 = [p[0] + (next[0] - p[0]) * (datum - p[1]) / (next[1] - p[1]), datum];
    return a ? [p, hit] : [hit];
  });
}

function cylinderPlacement(node: CompoundPhotoNode, camera: CompoundCamera, floorY: number, ground: Ground | undefined,
  links: Contact[], located: Map<string, Located>): Located | undefined {
  const shape = node.cylinder;
  const upper = links.find(link => link.lowerId === node.id && (!link.axis || link.axis === 'y') && located.has(link.upperId));
  const lower = links.find(link => link.upperId === node.id && (!link.axis || link.axis === 'y') && located.has(link.lowerId));
  const host = upper && located.get(upper.upperId)?.bounds;
  const yTop = host?.min[1], yBottom = lower ? located.get(lower.lowerId)?.bounds.max[1] : ground ? 0 : undefined;
  if (!shape || yTop === undefined || yBottom === undefined || yTop - yBottom < 10) return;
  const atTop = onCompoundPlane(camera, shape.top, 1, yTop + floorY), atBase = onCompoundPlane(camera, shape.bottom, 1, yBottom + floorY);
  if (!atTop || !atBase || Math.hypot(atTop[0] - atBase[0], atTop[2] - atBase[2]) > Math.max(20, (yTop - yBottom) * .09)) return;
  const radius = (edge: [Point, Point] | undefined, y: number) => {
    const a = edge && onCompoundPlane(camera, edge[0], 1, y + floorY), b = edge && onCompoundPlane(camera, edge[1], 1, y + floorY);
    const value = a && b && Math.hypot(a[0] - b[0], a[2] - b[2]) / 2;
    return value && value >= 2 && value <= 650 ? metric(value) : undefined;
  };
  const upperRadius = radius(shape.topDiameter, yTop), lowerRadius = radius(shape.bottomDiameter, yBottom);
  const topRadius = upperRadius ?? lowerRadius, bottomRadius = lowerRadius ?? upperRadius;
  if (!topRadius || !bottomRadius) return;
  const x = metric(middle([atTop[0], atBase[0]])), z = metric(middle([atTop[2], atBase[2]]));
  const materialId = node.finish.kind === 'wood' ? 'worktop-oak' : 'metal-aluminum-graphite';
  const r = Math.max(topRadius, bottomRadius), box: Bounds = { min: [x - r, yBottom, z - r], max: [x + r, yTop, z + r] };
  return { bounds: box, native: { id: node.id, name: node.name, kind: 'solid', ...nodeAppearance(node), solid: {
    x, y: yBottom, z, rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2], materialId, role: 'support',
    geometry: { kind: 'revolution', height: metric(yTop - yBottom), topRadius, bottomRadius },
  } } };
}

function verticalPlacement(node: CompoundPhotoNode, camera: CompoundCamera, floorY: number, ground: Ground | undefined,
  links: Contact[], located: Map<string, Located>, assumptions: string[], worktops: CompoundPhotoNode[]): Located | undefined {
  const profile = verticalOutline(node);
  if (!profile) return;
  const above = links.find(link => link.lowerId === node.id && (!link.axis || link.axis === 'y') && located.has(link.upperId));
  const below = links.find(link => link.upperId === node.id && (!link.axis || link.axis === 'y') && located.has(link.lowerId));
  const axis = profileNormal(camera, node, profile, worktops.find(top => top.id === above?.upperId), ground), along = axis === 0 ? 2 : 0;
  const yTop = above && located.get(above.upperId)!.bounds.min[1];
  const yBottom = below ? located.get(below.lowerId)!.bounds.max[1] : ground ? 0 : undefined;
  const upper = yTop !== undefined && (yBottom === undefined || above?.point || !below?.point);
  const level = upper ? yTop : yBottom;
  if (level === undefined) return;
  const datum = upper ? above?.point : below?.point;
  const seeds = datum ? [datum] : !upper && ground?.points ? ground.points : borderPoints(profile.points, upper ? 'top' : 'bottom');
  const meanPlane = middle(seeds.flatMap(point => {
    const world = onCompoundPlane(camera, point, 1, level + floorY);
    return world ? [world[axis]] : [];
  }));
  if (!Number.isFinite(meanPlane)) return;
  const coordinates = profile.points.map(point => onCompoundPlane(camera, point, axis, meanPlane));
  if (!coordinates.every((p): p is Vec3 => !!p)) return;
  let polygon = coordinates.map((p): Vec2 => [p[along], p[1] - floorY]);
  if (!node.profile) {
    const [a,b,c,d] = polygon;
    const left = middle([a[0], d[0]]), right = middle([b[0], c[0]]);
    const top = middle([a[1], b[1]]), bottom = middle([c[1], d[1]]);
    polygon = [[left, top], [right, top], [right, bottom], [left, bottom]];
  }
  const y = polygon.map(p => p[1]), top = Math.max(...y), bottom = Math.min(...y), size = top - bottom;
  if (size < 3 || size > 12000 || yTop !== undefined && yBottom !== undefined && yTop - yBottom < 2) return;
  if (ground) {
    // Preserve all distinct feet observed near the floor and form a finite bearing patch at each tip.
    const declaredFeet = ground.points?.flatMap(point => {
      const world = onCompoundPlane(camera, point, axis, meanPlane);
      return world ? [world[along]] : [];
    }) ?? [];
    const tolerance = Math.min(20, Math.max(4, size * .028)), radius = Math.max(18, size * .068);
    const clusters = declaredFeet.map(foot => ({ foot, low: Math.min(...polygon.flatMap(([u, y]) => Math.abs(foot - u) <= radius ? [y] : [])) }));
    const bearing = yBottom ?? 0;
    polygon = polygon.map(([u, y]): Vec2 => !clusters.length ? [u, y <= bottom + tolerance ? bearing - 2 : y] :
      [u, clusters.some(cluster => Math.abs(u - cluster.foot) <= radius && y <= cluster.low + tolerance) ? bearing - 2 : y]);
    polygon = clipProfile(polygon, bearing + .001, true);
  }
  if (above && node.profile) {
    const host = located.get(above.upperId)!.bounds, mount = yTop!;
    const clamp = (u: number) => Math.max(host.min[along] + .2, Math.min(host.max[along] - .2, u));
    polygon = polygon.map(([u, y]): Vec2 => y >= top - Math.min(8, size * .019) ? [clamp(u), mount + 1] : [u, y]);
    polygon = clipProfile(polygon, mount, false);
    const caps = polygon.filter(p => Math.abs(p[1] - mount) < .001).map(p => p[0]);
    if (caps.length) {
      const move = Math.max(0, host.min[along] + .45 - Math.min(...caps)) - Math.max(0, Math.max(...caps) - host.max[along] + .45);
      polygon = polygon.map(([u, y]): Vec2 => Math.abs(y - mount) < .001 ? [clamp(u + move), mount] : [u, y]);
    }
  }
  if (polygon.length < 3) return;
  const shapeY = polygon.map(p => p[1]);
  const beforeBottom = Math.min(...shapeY), beforeTop = Math.max(...shapeY);
  const finalTop = metric(yTop ?? beforeTop), finalBottom = metric(yBottom ?? beforeBottom);
  if (finalTop - finalBottom < 2 || beforeTop - beforeBottom < 1) return;
  polygon = polygon.map(([u, y]): Vec2 => [u, node.profile ? Math.max(finalBottom, Math.min(finalTop, y <= beforeBottom + .01 ? finalBottom : y)) :
    finalBottom + (y - beforeBottom) * (finalTop - finalBottom) / (beforeTop - beforeBottom)]);
  const sideContacts = links.flatMap(link => {
    if (!link.axis || link.axis === 'y' || (link.axis === 'x' ? 0 : 2) !== along) return [];
    if (link.lowerId === node.id && located.has(link.upperId)) return [{ at: located.get(link.upperId)!.bounds.min[along], outer: true }];
    if (link.upperId === node.id && located.has(link.lowerId)) return [{ at: located.get(link.lowerId)!.bounds.max[along], outer: false }];
    return [];
  });
  const a = Math.min(...polygon.map(p => p[0])), b = Math.max(...polygon.map(p => p[0]));
  const bearing = below && above && !node.profile && located.get(below.lowerId)?.native.kind === 'casework' ? located.get(below.lowerId)?.bounds : undefined;
  const frontSupport = node.kind === 'screen' && above ? links.flatMap(link => {
    const next = link.kind === 'contact' && link.upperId === above.upperId && link.lowerId !== node.id ? located.get(link.lowerId) : undefined;
    if (next?.native.kind !== 'solid' || next.native.solid.role !== 'support' || next.bounds.max[along] <= a ||
      next.bounds.min[along] >= a + (b - a) * .17 || next.bounds.max[along] >= a + (b - a) * .22 ||
      meanPlane < next.bounds.min[axis] - 28 || meanPlane > next.bounds.max[axis] + 28 || next.bounds.max[1] <= finalBottom) return [];
    return [next.bounds.max[along] + .45];
  }) : [];
  const u0 = metric(sideContacts.find(contact => !contact.outer)?.at ?? (bearing ? Math.max(a, bearing.min[along]) : Math.max(a, ...frontSupport)));
  const u1 = metric(sideContacts.find(contact => contact.outer)?.at ?? (bearing ? Math.min(b, bearing.max[along]) : b));
  if (u1 - u0 < 3 || u1 - u0 > 12000 || b - a < 3) return;
  polygon = polygon.map(([u, y]): Vec2 => [u0 + (u - a) * (u1 - u0) / (b - a), y]);
  const thicknessRuler = profile.thickness;
  const horizontal = thicknessRuler && compoundEdgeAxis(camera, thicknessRuler, true);
  const reference = thicknessRuler && Math.abs(horizontal!.score) > .98 && horizontal!.axis === axis &&
    onCompoundPlane(camera, thicknessRuler[0], axis, meanPlane);
  const other = reference && thicknessRuler && onCompoundPlane(camera, thicknessRuler[1], 1, reference[1]);
  const observed = other ? Math.abs(other[axis] - meanPlane) : 0;
  const defaultThickness = node.finish.kind === 'metal' ? 18 : 16;
  const thickness = metric(observed >= 3 && observed <= 150 ? observed : defaultThickness);
  if (!(observed >= 3 && observed <= 150)) assumptions.push('Толщина детали «' + node.name + '» принята для эскиза.');
  const normalMin = metric(other && observed >= 3 && observed <= 150 ? Math.min(meanPlane, other[axis]) : meanPlane - thickness / 2);
  const normalMax = metric(normalMin + thickness);
  const min: Vec3 = axis === 0 ? [normalMin, finalBottom, u0] : [u0, finalBottom, normalMin];
  const max: Vec3 = axis === 0 ? [normalMax, finalTop, u1] : [u1, finalTop, normalMax];
  const cutouts = node.profile?.cutouts?.map(loop => loop.flatMap(point => {
    const p = onCompoundPlane(camera, point, axis, meanPlane);
    return p ? [[u0 + (p[along] - a) * (u1 - u0) / (b - a), p[1] - floorY] as Vec2] : [];
  })) ?? [];
  if (cutouts.some(loop => loop.length < 3 || loop.some(p => !inLoop(p, polygon)))) return;
  const loopSegments = (map: (p: Vec2) => Vec2) => {
    const loops = [polygon, ...cutouts].map(loop => closeContour(loop.map(map)));
    return loops.every((loop): loop is NonNullable<typeof loop> => !!loop) ? loops : undefined;
  };
  if (node.finish.kind === 'metal' && node.kind === 'support') {
    const contours = loopSegments(([u, y]) => [metric(axis === 0 ? u1 - u : u - u0), metric(y - finalBottom)]);
    if (!contours) return;
    const yaw = axis === 0 ? Math.SQRT1_2 : 0;
    return { bounds: { min, max }, native: { id: node.id, name: node.name, kind: 'solid', ...nodeAppearance(node), solid: {
      x: min[0], y: min[1], z: axis === 0 ? u1 : min[2], rotation: [0, yaw, 0, Math.sqrt(1 - yaw ** 2)],
      materialId: 'metal-aluminum-graphite', role: 'support', geometry: { kind: 'extrusion', height: thickness, contours },
    } } };
  }
  const contours = loopSegments(([u, y]) => axis === 0 ? [metric(y - finalBottom), metric(u - u0)] : [metric(u - u0), metric(y - finalBottom)]);
  if (!contours) return;
  const materialId = node.finish.kind === 'wood' ? 'board-oak' : node.finish.kind === 'glass' ? 'front-glass-clear-6' : 'board-graphite-16-sketch';
  return { bounds: { min, max }, native: { id: node.id, name: node.name, kind: 'panel', ...nodeAppearance(node), panel: {
    x: min[0], y: min[1], z: min[2], uSize: metric(axis === 0 ? finalTop - finalBottom : u1 - u0),
    vSize: metric(axis === 0 ? u1 - u0 : finalTop - finalBottom), thickness,
    plane: axis === 0 ? 'yz' : 'xy', role: node.kind === 'screen' ? 'fixed-fascia' : 'loose',
    outline: 'custom', contours, materialId,
  } } };
}

function crediblePhotoContact(link: Contact, camera: CompoundCamera, floorY: number, source: CompoundPhotoPerception,
  located: Map<string, Located>, all: Contact[]) {
  if (!link.point || !link.axis || link.axis === 'y') return true;
  const lower = source.assembly.nodes.find(node => node.id === link.lowerId), upper = source.assembly.nodes.find(node => node.id === link.upperId);
  const screen = lower?.kind === 'screen' ? lower : upper?.kind === 'screen' ? upper : undefined;
  const other = screen === lower ? upper : lower;
  const mount = screen && all.find(contact => contact.lowerId === screen.id && contact.axis === 'y' && contact.point);
  const host = mount && located.get(mount.upperId)?.bounds, target = other && located.get(other.id)?.bounds;
  const shape = screen && verticalOutline(screen);
  if (other?.kind !== 'casework' || !host || !target || !shape) return true;
  const axis = profileNormal(camera, screen!, shape);
  const at = onCompoundPlane(camera, mount!.point!, 1, host.min[1] + floorY);
  const point = at && onCompoundPlane(camera, link.point, axis, at[axis]);
  const along = link.axis === 'x' ? 0 : 2, seam = target[lower === screen ? 'min' : 'max'][along];
  return !!point && Math.abs(seam - point[along]) <= 55;
}

function deriveBearing(link: Contact, camera: CompoundCamera, floorY: number, native: BuildNode[], located: Map<string, Located>) {
  const first = located.get(link.lowerId), second = located.get(link.upperId);
  if (!link.point || !first || !second || first.native.kind !== 'casework' || second.native.kind !== 'panel' || second.native.panel.role !== 'countertop') return;
  const lower = first.bounds, upper = second.bounds, gap = upper.min[1] - lower.max[1];
  if (gap < 8 || gap > first.native.block.height * .28 || gap > 170) return;
  const minX = Math.max(lower.min[0], upper.min[0]), maxX = Math.min(lower.max[0], upper.max[0]);
  const minZ = Math.max(lower.min[2], upper.min[2]), maxZ = Math.min(lower.max[2], upper.max[2]);
  if (maxX - minX < 38 || maxZ - minZ < 38) return;
  const witness = onCompoundPlane(camera, link.visibleBearing?.[1] ?? link.point, 1, upper.min[1] + floorY);
  if (!witness) return;
  const clamp = (value: number, lower: number, upper: number) => Math.max(lower, Math.min(upper, value));
  const z = metric(clamp(witness[2] - 8, minZ + 2, maxZ - 18));
  const traced = link.visibleBearing?.map(point => onCompoundPlane(camera, point, 1, upper.min[1] + floorY));
  let size = metric(Math.min(160, maxX - minX - 4));
  let x = metric(clamp(witness[0] - size / 2, minX + 2, maxX - size - 2));
  if (traced?.[0] && traced[1] && Math.abs(traced[0][2] - traced[1][2]) < 130) {
    const end = clamp(Math.max(traced[0][0], traced[1][0]), minX + 34, maxX - 2);
    const stops = [...located.values()].flatMap(({ native, bounds }) => native.kind === 'panel' && native.panel.role === 'fixed-fascia' &&
      bounds.min[1] < upper.min[1] && bounds.max[1] > lower.max[1] && bounds.min[2] < z + 16 && bounds.max[2] > z ? [bounds.max[0] + .45] : []);
    const start = Math.max(upper.min[0] + 2, Math.min(traced[0][0], traced[1][0]), ...stops);
    if (end - start >= 38) { x = metric(start); size = metric(end - start); }
  }
  let id = `${second.native.id}-bearing`;
  for (let i = 2; native.some(node => node.id === id); i++) id = `${second.native.id}-bearing-${i}`;
  return { id, name: 'Опора столешницы над корпусом', kind: 'panel' as const, panel: {
    x, y: lower.max[1], z, uSize: size, vSize: metric(gap), thickness: 16, plane: 'xy' as const, role: 'loose' as const,
    materialId: first.native.block.finishes?.boardMaterial ?? 'board-graphite-16-sketch',
  } };
}

function observedGroundPatches(node: CompoundPhotoNode | undefined, ground: Ground) {
  const outline = node?.profile?.polygon, marks = ground.points;
  if (!outline || !marks || marks.length < 2) return;
  const distance = ([x,y]: Point, a: Point, b: Point) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], denominator = dx ** 2 + dy ** 2;
    if (!denominator) return Math.hypot(x - a[0], y - a[1]);
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / denominator));
    return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
  };
  const shared = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 11 ||
    outline.some((start, i) => {
      const end = outline[(i + 1) % outline.length];
      return distance(a, start, end) <= 5 && distance(b, start, end) <= 5;
    });
  const count = marks.filter((mark, i) => !marks.slice(0, i).some(other => shared(mark, other))).length;
  return count > 1 ? count : undefined;
}

function calibrationFrom(observation: CompoundPhotoPerception, options: CompoundCalibrationOptions, size: FastImageSize) {
  const datum = pickAnchor(observation, options.brief, size);
  if (!datum) { options.onDiagnostic?.({ stage: 'scale' }); return; }
  const { camera, primary, owner, signed } = datum;
  const { image, nodes, relations } = observation.assembly, contacts = contactsOf(relations), grounds = groundsOf(relations);
  const anchorsOf = (node: CompoundPhotoNode) => signed.filter(anchor => anchor.source.nodeId === node.id);
  const assumptions = ['Объём и положение деталей оценены по одному общему виду с учётом перспективы. Скрытая конструкция требует уточнения.'];
  const worktops = nodes.filter(node => node.kind === 'worktop');
  const worktopLevels = worktops.flatMap(node => {
    const anchor = anchorsOf(node).find(anchor => anchor.source.face === 'top');
    if (!anchor) return [];
    const y = middle([anchor.from[1], anchor.to[1]]), observed = topDepth(camera, node, y);
    if (!observed) assumptions.push('Толщина детали «' + node.name + '» принята для эскиза.');
    return [{ node, y, thickness: observed ?? 24 }];
  });
  const floorOptions = worktopLevels.flatMap(({ node, y, thickness }) => {
    const floor = floorFromDesk(camera, observation, node, y, thickness);
    return floor !== undefined ? [floor] : [];
  });
  for (const ground of grounds) {
    const node = nodes.find(item => item.id === ground.nodeId);
    if (node?.kind !== 'casework') continue;
    const metricAnchor = anchorsOf(node)[0];
    const floor = metricAnchor && photoCaseworkGround(camera, node, metricAnchor);
    if (floor !== undefined) floorOptions.push(floor);
  }
  const floorY = floorOptions.length ? middle(floorOptions) : grounds.length ? undefined : 0;
  if (floorY === undefined || !Number.isFinite(floorY) || floorOptions.some(y => Math.abs(y - floorY) > 100)) {
    options.onDiagnostic?.({ stage: 'ground', nodeIds: grounds.map(ground => ground.nodeId) });
    return;
  }
  if (!grounds.length) assumptions.push('Нулевая отметка — локальная плоскость привязки. Расстояние до пола требует уточнения.');
  const located = new Map<string, Located>();
  for (const { node, y, thickness } of worktopLevels) {
    const placement = topPlacement(camera, node, y, floorY, thickness, anchorsOf(node));
    if (placement) located.set(node.id, placement);
  }
  for (const node of nodes.filter(node => node.kind === 'casework')) {
    const geometry = lowerPhotoCasework(node, camera, anchorsOf(node), floorY, grounds.some(g => g.nodeId === node.id), assumptions);
    if (geometry) located.set(node.id, locatedCabinet(geometry));
    if (node.facades?.some(field => field.inferredDoor)) assumptions.push('Глухой фасад самостоятельного отсека принят за дверцу по видимым швам.');
  }
  const witnessedLinks = contacts.filter(link => crediblePhotoContact(link, camera, floorY, observation, located, contacts));
  if (witnessedLinks.length !== contacts.length) assumptions.push('Боковое крепление экрана закрыто соседним корпусом.');
  // Bring in components whose own extent is locatable from their physical contact with already solved parts.
  for (let previous = -1; previous !== located.size && located.size < nodes.length;) {
    previous = located.size;
    for (const node of [...nodes.filter(node => node.kind !== 'screen'), ...nodes.filter(node => node.kind === 'screen')]) {
      if (located.has(node.id) || node.kind === 'casework') continue;
      let placement: Located | undefined;
      if (node.kind === 'worktop') {
        const base = nextWorktopLevel(camera, node, observation, witnessedLinks, grounds, located, floorY);
        if (base !== undefined) {
          const thickness = topDepth(camera, node, base + 24) ?? 24;
          placement = topPlacement(camera, node, base + thickness, floorY, thickness, anchorsOf(node));
        }
      } else {
        const ground = grounds.find(g => g.nodeId === node.id);
        placement = node.cylinder ? cylinderPlacement(node, camera, floorY, ground, witnessedLinks, located) :
          verticalPlacement(node, camera, floorY, ground, witnessedLinks, located, assumptions, worktops);
      }
      if (placement) located.set(node.id, placement);
    }
  }
  const desired = nodes.filter(node => !options.scope || (options.scope === 'casework' ? node.kind === 'casework' : node.kind !== 'casework'));
  if (!desired.length || desired.some(node => !located.has(node.id))) {
    options.onDiagnostic?.({ stage: 'placement', nodeIds: desired.filter(node => !located.has(node.id)).map(node => node.id) });
    return;
  }
  const selected = new Set(desired.map(node => node.id));
  const native = desired.map(node => located.get(node.id)!.native);
  const ownerPlacement = selected.has(owner.id) ? located.get(owner.id) : undefined;
  const signedEdge = datum.signed.find(anchor => anchor.source === primary)!;
  const edgeAxis = signedEdge.axis;
  const crossAxis = edgeAxis === 0 ? 2 : 0;
  const crossDatum = middle([signedEdge.from[crossAxis], signedEdge.to[crossAxis]]);
  const lowEdge = ownerPlacement && Math.abs(crossDatum - ownerPlacement.bounds.min[crossAxis]) <= Math.abs(crossDatum - ownerPlacement.bounds.max[crossAxis]);
  const assemblyAnchor = ownerPlacement?.native.kind === 'panel' && primary.face === 'top' && edgeAxis !== 1 ?
    { nodeId: owner.id, segmentIndex: edgeAxis === 0 ? lowEdge ? 0 : 2 : lowEdge ? 3 : 1, lengthMm: primary.lengthMm } : undefined;
  const graph: NonNullable<CompoundAssemblyInput['relations']> = grounds.filter(relation => selected.has(relation.nodeId)).map(relation => ({
    kind: 'ground', nodeId: relation.nodeId, minPatches: observedGroundPatches(nodes.find(node => node.id === relation.nodeId), relation),
  }));
  const regions = desired.map(node => ({ nodeId: node.id, kind: node.kind,
    loops: [...node.regions?.filter(region => region.image === image).map(region => region.polygon) ?? [],
      ...node.planes.filter(plane => !plane.hidden?.length).map(plane => [...plane.quad]), ...node.profile ? [node.profile.polygon] : []],
    facadeKinds: node.facades?.map(facade => facade.kind),
    groundPoints: grounds.find(relation => relation.nodeId === node.id)?.points,
  }));
  for (const link of witnessedLinks) {
    if (!selected.has(link.lowerId) || !selected.has(link.upperId)) continue;
    const bearing = (!link.axis || link.axis === 'y') && deriveBearing(link, camera, floorY, native, located);
    if (bearing) {
      native.push(bearing);
      regions.push({ nodeId: bearing.id, kind: 'support', loops: [], facadeKinds: undefined, groundPoints: undefined });
      graph.push({ kind: 'contact', lowerId: link.lowerId, upperId: bearing.id, axis: 'y' },
        { kind: 'contact', lowerId: bearing.id, upperId: link.upperId, axis: 'y' });
      assumptions.push('Связующая опора показана по стыку столешницы и корпуса. Глубина и способ крепления предварительные.');
    } else {
      graph.push({ kind: 'contact', lowerId: link.lowerId, upperId: link.upperId, axis: link.axis ?? 'y' });
    }
  }
  const [from, to] = datum.edge;
  const input: CompoundAssemblyInput = { name: observation.subject.slice(0, 140), nodes: native, relations: graph, anchor: assemblyAnchor,
    assumptions: [...new Set(assumptions)].slice(0, 18) };
  const evidence = { image, imageSize: size, camera: compoundCameraMatrix(shiftCompoundCamera(camera, floorY)), regions,
    anchor: { ...primary, from, to }, anchors: signed.map(({ source, edge, axis }) => ({ ...source, from: edge[0], to: edge[1], worldAxis: axis })),
    assumptions: input.assumptions! };
  return { input, evidence };
}

export async function calibrateCompoundPhoto(observation: CompoundPhotoPerception, options: CompoundCalibrationOptions) {
  const image = options.images[observation.assembly.image - 1], size = options.imageSizes[observation.assembly.image - 1];
  if (!image || !size) return;
  const registered = await registerCompoundPhoto(observation, Buffer.from(image.data, 'base64'), size).catch(() => undefined);
  let issue: CompoundPhotoDiagnostic | undefined;
  const capture = { ...options, onDiagnostic: (diagnostic: CompoundPhotoDiagnostic) => { issue ??= diagnostic; } };
  const result = registered && calibrationFrom(registered, capture, size) || calibrationFrom(observation, capture, size);
  if (!result && issue) options.onDiagnostic?.(issue);
  return result;
}
