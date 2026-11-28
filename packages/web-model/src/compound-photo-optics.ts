import { inLoop, line, rectangle } from './contours.js';
import { makeCompoundBrace } from './compound-brace.js';
import { buildCompoundDeskUnderframe } from './compound-desk-underframe.js';
import { hasWrittenDeskUnderframe, needsDeskUnderframeConfirmation, readDeskUnderframeSource } from './compound-desk-underframe-evidence.js';
import type { FastImageSize } from './fast-perception.js';
import type { CompoundAssemblyInput } from './compound-geometry.js';
import { cameraSignedEdge, compoundCameraMatrix, compoundEdgeAxis, onCompoundPlane, photoDot, shiftCompoundCamera, solveCompoundCamera,
  type CompoundAxis, type CompoundCamera } from './compound-photo-camera.js';
import { lowerPhotoCasework, lowerRectifiedPhotoCasework, metric, photoCaseworkGround, type AnchoredPhotoEdge } from './compound-photo-casework.js';
import { fitCabinetPhotoBox, type CabinetPhotoCorner } from './compound-photo-box.js';
import { compoundAnchorAxis, compoundPhotoAnchors, compoundPlaneEdge, literalCaseworkPhotoAnchors, literalCompoundCaseworkDimensions,
  literalCompoundDeskDimensions, literalCompoundPanelDimensions, literalCompoundSupportDimensions, literalWorktopPhotoAnchors, signedCompoundPhotoAnchor,
  type CompoundCaseworkDimension, type CompoundPanelDimension, type CompoundSupportDimension, type CompoundPhotoAnchor, type CompoundPhotoNode,
  type CompoundPhotoPerception, type CompoundPhotoPoint, type CompoundPhotoRelation } from './compound-photo-perception.js';
import { registerCompoundPhoto } from './compound-photo-raster.js';
import { placeCompoundPhotoGroups, placeCompoundPhotoGroupsFromPixels } from './compound-photo-group-placement.js';
import { placeFrontalPhotoCabinets } from './compound-photo-frontal.js';
import type { CompoundPhotoCalibration } from './compound-photo-evidence.js';
import { readVisibleMetalEnd, readWoodenReturnFront, refineWrittenWoodPanel, type WrittenPhotoDatums } from './compound-photo-datums.js';
import { fitLevelVanishing } from './compound-photo-vanishing.js';
import { explicitEnvelope } from './dimensions.js';
import { referenceMeasurementClauses } from './reference-measurements.js';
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
export type CompoundPhotoDiagnostic = { stage: 'scale' | 'ground' | 'placement' | 'underframe'; nodeIds?: string[] };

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

function pickAnchor(observation: CompoundPhotoPerception, brief: string, size: FastImageSize, dimensions: CompoundPanelDimension[],
  casework: CompoundCaseworkDimension[]) {
  const nodes = new Map(observation.assembly.nodes.map(node => [node.id, node]));
  const anchors = compoundPhotoAnchors(observation.assembly).filter(anchor => {
    const node = nodes.get(anchor.nodeId);
    return !!node && signedCompoundPhotoAnchor(anchor, node, brief, observation.assembly.nodes);
  });
  const derived = [...literalWorktopPhotoAnchors(observation, dimensions), ...literalCaseworkPhotoAnchors(observation, brief)];
  for (const literal of derived) {
    if (!anchors.some(anchor => anchor.nodeId === literal.nodeId && compoundAnchorAxis(anchor) === compoundAnchorAxis(literal) &&
      Math.abs(anchor.lengthMm - literal.lengthMm) <= .1)) anchors.push(literal);
  }
  if (anchors.some((anchor, index) => anchors.slice(index + 1).some(other => other.nodeId === anchor.nodeId &&
    compoundAnchorAxis(other) === compoundAnchorAxis(anchor) && Math.abs(other.lengthMm - anchor.lengthMm) > .1))) return;
  const priority = (anchor: CompoundPhotoAnchor) => nodes.get(anchor.nodeId)?.kind === 'worktop' && anchor.face === 'top'
    ? compoundAnchorAxis(anchor) === 'width' ? 3 : 2 : 1;
  const ordered = [...anchors].sort((a, b) => priority(b) - priority(a));
  for (const primary of ordered) {
    const owner = nodes.get(primary.nodeId)!;
    const solved = solveCompoundCamera(observation, owner, primary, size);
    if (!solved) continue;
    // Other exact panel dimensions determine size rather than an independent second pose on the same plane.
    const chosen = new Set<string>();
    const signed = [primary, ...ordered.filter(anchor => anchor !== primary)].flatMap(source => {
      const panel = nodes.get(source.nodeId)?.kind === 'worktop';
      if (panel && chosen.has(source.nodeId)) return [];
      const face = byFace(nodes.get(source.nodeId)!, source.face);
      if (!face) return [];
      const edge = compoundPlaneEdge(face, source.edge);
      const pose = cameraSignedEdge(solved.camera, edge, source.lengthMm);
      if (pose && panel) chosen.add(source.nodeId);
      return pose ? [{ source, edge, ...pose }] : [];
    });
    if (ordered.some(anchor => nodes.get(anchor.nodeId)?.kind !== 'worktop' && !signed.some(hit => hit.source === anchor) &&
      !casework.some(dimension => dimension.nodeId === anchor.nodeId && dimension.axis === compoundAnchorAxis(anchor))) ||
      !signed.some(anchor => anchor.source === primary)) continue;
    return { primary, owner, signed, edge: solved.edge, camera: solved.camera };
  }
}

function floorFromAuxiliaryCasework(camera: CompoundCamera, observation: CompoundPhotoPerception, top: CompoundPhotoNode,
  y: number, thickness: number) {
  const elevations: number[] = [];
  const { nodes, relations } = observation.assembly;
  for (const link of contactsOf(relations)) {
    if (link.upperId !== top.id || link.axis && link.axis !== 'y' || !groundsOf(relations).some(ground => ground.nodeId === link.lowerId)) continue;
    const cabinet = nodes.find(node => node.id === link.lowerId && node.kind === 'casework');
    const front = cabinet && byFace(cabinet, 'front');
    const witness = link.visibleBearing?.[1] ?? link.point;
    if (!front || !witness || front.hidden?.includes(2) || front.hidden?.includes(3)) continue;
    const width = compoundEdgeAxis(camera, [front.quad[3], front.quad[2]], true);
    if (Math.abs(width.score) < .97) continue;
    const across = width.axis === 0 ? 2 : 0;
    const support = onCompoundPlane(camera, witness, 1, y - thickness);
    if (!support) continue;
    const left = onCompoundPlane(camera, front.quad[3], across, support[across]), right = onCompoundPlane(camera, front.quad[2], across, support[across]);
    if (!left || !right || Math.abs(left[1] - right[1]) > 90) continue;
    const floor = middle([left[1], right[1]]);
    if (y - floor > 140 && y - floor < 3200) elevations.push(floor);
  }
  return elevations.length ? middle(elevations) : undefined;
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

function seatSupportingCabinet(node: Located, top: Located) {
  if (node.native.kind !== 'casework' || top.native.kind !== 'panel' || Math.abs(node.bounds.max[1] - top.bounds.min[1]) > .1) return node;
  const cab = node.native.block;
  for (const axis of [0,2] as const) {
    const span = node.bounds.max[axis] - node.bounds.min[axis], host = top.bounds.max[axis] - top.bounds.min[axis];
    if (span > host + .1) return node;
  }
  const movement = ([0,2] as const).map(axis => Math.max(top.bounds.min[axis]-node.bounds.min[axis],
    Math.min(top.bounds.max[axis]-node.bounds.max[axis],0)));
  if (Math.max(...movement.map(Math.abs)) > 100) return node;
  return locatedCabinet({ ...node.native, block: { ...cab, x: metric(cab.x + movement[0]), z: metric((cab.z ?? 0) + movement[1]) } });
}

function topPlacement(camera: CompoundCamera, node: CompoundPhotoNode, planeY: number, floor: number,
  thickness: number, anchors: AnchoredPhotoEdge[], dimensions: Partial<Record<CompoundPanelDimension['axis'], number>>): Located | undefined {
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
  const width = dimensions.length ?? anchors.find(anchor => compoundAnchorAxis(anchor.source) === 'width')?.source.lengthMm ??
    Math.abs(middle([a[edge.axis], d[edge.axis]]) - middle([b[edge.axis], c[edge.axis]]));
  const depth = dimensions.depth ?? anchors.find(anchor => compoundAnchorAxis(anchor.source) === 'depth')?.source.lengthMm ??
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
    const fixed = (axis: 0 | 2) => authored.some(anchor => anchor.axis === axis) ||
      (axis === edge.axis ? dimensions.length : dimensions.depth) !== undefined;
    const pinned = (i: number) => authored.some(anchor => anchor.source.edge === i || (anchor.source.edge + 1) % 4 === i);
    const observed: CabinetPhotoCorner[] = corners.map((p, i) => ({
      corner: [p[0] >= min[0] + x / 2 ? 1 : 0, 1, p[2] >= min[2] + z / 2 ? 1 : 0], image: top.quad[i], weight: pinned(i) ? 4 : 1,
    }));
    const bound = { min: [min[0], planeY - thickness, min[2]] as Vec3, max: [min[0] + x, planeY, min[2] + z] as Vec3 };
    const fitted = new Set(observed.map(p => p.corner.join(''))).size === 4 && fitCabinetPhotoBox(compoundCameraMatrix(camera), observed, bound, {
      min: [undefined, bound.min[1], undefined], size: [fixed(0) ? x : undefined, thickness, fixed(2) ? z : undefined],
    });
    if (fitted && ([0, 2] as const).every(axis => Math.abs(fitted.min[axis] - bound.min[axis]) < 13 &&
      Math.abs(fitted.max[axis] - bound.max[axis]) < 13)) {
      min[0] = metric(fitted.min[0]); min[2] = metric(fitted.min[2]);
      x = metric(fitted.max[0] - fitted.min[0]); z = metric(fitted.max[2] - fitted.min[2]);
    }
  }
  const native: Panel = { id: node.id, name: node.name, kind: 'panel', ...nodeAppearance(node), panel: {
    x: min[0], y: min[1], z: min[2], plane: 'xz', uSize: x, vSize: z,
    thickness, role: node.kind === 'worktop' ? 'countertop' : 'loose',
    materialId: node.finish.kind === 'wood' ? 'worktop-wood-finish-sketch' : node.finish.kind === 'glass' ? 'front-glass-graphite-6' : 'board-graphite-16-sketch',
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

function photoIntersection(a: Point, b: Point, c: Point, d: Point): Point | undefined {
  const u: Point=[b[0]-a[0], b[1]-a[1]], v: Point=[d[0]-c[0],d[1]-c[1]];
  const det=u[0]*v[1]-u[1]*v[0];
  if(Math.abs(det)<Math.hypot(...u)*Math.hypot(...v)*.0001)return;
  const run=((c[0]-a[0])*v[1]-(c[1]-a[1])*v[0])/det;
  return [a[0]+u[0]*run,a[1]+u[1]*run];
}

/** Visible parallel shafts settle the level ambiguity without using the neighboring cabinet's approximate box. */
function cylindricalFootPositions(observation: CompoundPhotoPerception, size: FastImageSize, sceneCamera: CompoundCamera,
  located: Map<string,Located>, links: Contact[], grounded: Ground[], datums: WrittenPhotoDatums | undefined,
  panelDimensions: CompoundPanelDimension[], supportDimensions: CompoundSupportDimension[]) {
  const positions=new Map<string,Point>();
  if (!datums || datums.uprightSupports.size<2) return positions;
  for (const slab of observation.assembly.nodes.filter(node=>datums.rims.has(node.id))) {
    const host=located.get(slab.id), face=byFace(slab,'top');
    if (!host || host.native.kind!=='panel' || !face || face.hidden?.length) continue;
    const requested=(axis:CompoundPanelDimension['axis'])=>panelDimensions.find(item=>item.nodeId===slab.id&&item.axis===axis)?.valueMm;
    const length=requested('length'), depth=requested('depth'), thickness=requested('thickness');
    if(length===undefined||depth===undefined||thickness===undefined)continue;
    const supports=observation.assembly.nodes.filter(node=>node.cylinder&&datums.uprightSupports.has(node.id)&&
      grounded.some(ground=>ground.nodeId===node.id)&&links.some(link=>link.lowerId===node.id&&link.upperId===slab.id&&(link.axis??'y')==='y')&&
      supportDimensions.some(item=>item.nodeId===node.id&&item.axis==='height')&&supportDimensions.some(item=>item.nodeId===node.id&&item.axis==='diameter'));
    if(supports.length<2)continue;
    const [a,b,c,d]=face.quad;
    const vx=photoIntersection(a,b,d,c), vz=photoIntersection(d,a,c,b);
    const frame=vx&&vz&&fitLevelVanishing([vx,vz],[[a,b],[d,c],[d,a],[c,b]],size);
    if(!frame)continue;
    const cx=size.width/2, focalSquared=-(frame.x[0]-cx)*(frame.z[0]-cx);
    if (!(focalSquared>size.width**2*.04 && focalSquared<size.width**2*784)) continue;
    const focal=Math.sqrt(focalSquared), ray=(p:Point):Vec3=>{
      const x=(p[0]-cx)/focal, norm=Math.hypot(x,1);
      return [x/norm,0,1/norm];
    };
    const local: CompoundCamera = { axes:[ray(frame.x),[0,-1,0],ray(frame.z)],origin:[0,0,0],center:[cx,frame.x[1]],focal };
    const x=compoundEdgeAxis(local,[a,b],true), z=compoundEdgeAxis(local,[d,a],true);
    const sceneX=compoundEdgeAxis(sceneCamera,[a,b],true), sceneZ=compoundEdgeAxis(sceneCamera,[d,a],true);
    if(x.axis!==0||z.axis!==2||sceneX.axis===sceneZ.axis||[x,z,sceneX,sceneZ].some(item=>Math.abs(item.score)<.97))continue;
    for (const axis of [x,z]) if(axis.score<0)local.axes[axis.axis]=local.axes[axis.axis].map(value=>-value) as Vec3;
    const signed=cameraSignedEdge(local,[a,b],length);
    if(!signed)continue;
    const corner = signed.from, topLevel = middle([corner[1], signed.to[1]]);
    const corners = face.quad.map(point => onCompoundPlane(local, point, 1, topLevel));
    const [leftFront, rightFront, rightBack, leftBack] = corners;
    if (!leftFront || !rightFront || !rightBack || !leftBack) continue;
    const measuredDepth = middle([leftFront[2] - leftBack[2], rightFront[2] - rightBack[2]]);
    if (Math.abs(measuredDepth - depth) > depth * .20) continue;
    const map=(axis:ReturnType<typeof compoundEdgeAxis>,step:number,near:boolean)=>{
      const sense=Math.sign(axis.score), bound=near===(sense>0)?host.bounds.max:host.bounds.min;
      return bound[axis.axis] + Math.round(step / 5) * 5 * sense;
    };
    for(const support of supports){
      const height=supportDimensions.find(item=>item.nodeId===support.id&&item.axis==='height')!.valueMm;
      const result=onCompoundPlane(local,support.cylinder!.bottom,1,topLevel-thickness-height);
      if(!result)continue;
      const along = result[0] - corner[0], across = (result[2] - corner[2]) * depth / measuredDepth;
      if(along < -20 || along > length+20 || across > 20 || across < -depth-20)continue;
      const position:Point=[0,0];
      position[sceneX.axis/2]=map(sceneX,along,false);
      position[sceneZ.axis/2]=map(sceneZ,across,true);
      positions.set(support.id,position);
    }
  }
  return positions;
}

function cylinderPlacement(node: CompoundPhotoNode, camera: CompoundCamera, floorY: number, ground: Ground | undefined,
  links: Contact[], located: Map<string, Located>, authored: Partial<Record<CompoundSupportDimension['axis'],number>> = {},
  measuredFoot?: Point): Located | undefined {
  const shape = node.cylinder;
  const upper = links.find(link => link.lowerId === node.id && (!link.axis || link.axis === 'y') && located.has(link.upperId));
  const lower = links.find(link => link.upperId === node.id && (!link.axis || link.axis === 'y') && located.has(link.lowerId));
  const host = upper && located.get(upper.upperId)?.bounds;
  const yTop = host?.min[1], yBottom = lower ? located.get(lower.lowerId)?.bounds.max[1] : ground ? 0 : undefined;
  if (!shape || yTop === undefined || yBottom === undefined || yTop - yBottom < 10 ||
    authored.height !== undefined && Math.abs(yTop - yBottom - authored.height) > .1) return;
  const atTop = onCompoundPlane(camera, shape.top, 1, yTop + floorY), atBase = onCompoundPlane(camera, shape.bottom, 1, yBottom + floorY);
  if (!measuredFoot && (!atBase || authored.height === undefined && (!atTop || Math.hypot(atTop[0] - atBase[0], atTop[2] - atBase[2]) > Math.max(20, (yTop - yBottom) * .09)))) return;
  const radius = (edge: [Point, Point] | undefined, y: number) => {
    const a = edge && onCompoundPlane(camera, edge[0], 1, y + floorY), b = edge && onCompoundPlane(camera, edge[1], 1, y + floorY);
    const value = a && b && Math.hypot(a[0] - b[0], a[2] - b[2]) / 2;
    return value && value >= 2 && value <= 650 ? metric(value) : undefined;
  };
  const upperRadius = radius(shape.topDiameter, yTop), lowerRadius = radius(shape.bottomDiameter, yBottom);
  const signedRadius = authored.diameter !== undefined ? authored.diameter / 2 : undefined;
  const topRadius = signedRadius ?? upperRadius ?? lowerRadius, bottomRadius = signedRadius ?? lowerRadius ?? upperRadius;
  if (!topRadius || !bottomRadius) return;
  const center = (axis: 0 | 2) => {
    const rounded = measuredFoot?.[axis / 2] ?? (authored.height !== undefined
      ? Math.round(atBase![axis] / 5) * 5 : middle([atTop![axis], atBase![axis]]));
    return authored.diameter !== undefined && host ? Math.max(host.min[axis] + topRadius + .15, Math.min(host.max[axis] - topRadius - .15, rounded)) : rounded;
  };
  const x = metric(center(0)), z = metric(center(2));
  const materialId = node.finish.kind === 'wood' ? 'worktop-oak' : 'metal-aluminum-graphite';
  const r = Math.max(topRadius, bottomRadius), box: Bounds = { min: [x - r, yBottom, z - r], max: [x + r, yTop, z + r] };
  return { bounds: box, native: { id: node.id, name: node.name, kind: 'solid', ...nodeAppearance(node), solid: {
    x, y: yBottom, z, rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2], materialId, role: 'support',
    geometry: { kind: 'revolution', height: authored.height ?? metric(yTop - yBottom), topRadius, bottomRadius },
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

function observedApronContacts(nodes: CompoundPhotoNode[], camera: CompoundCamera): Contact[] {
  return nodes.flatMap(screen => {
    const front = screen.kind === 'screen' ? byFace(screen, 'front') : undefined;
    if (!front) return [];
    const across = compoundEdgeAxis(camera, [front.quad[3], front.quad[2]], true);
    if (Math.abs(across.score) < .96) return [];
    const axis = across.axis === 0 ? 'x' as const : 'z' as const;
    const junctions = new Map((screen.apronJunctions ?? []).map(join => [join.supportId, join]));
    const left = front.quad[3][0], right = front.quad[2][0];
    for (const brace of screen.braces ?? []) {
      const point = brace.endpoints[0];
      const side = Math.abs(point[0] - left) <= Math.abs(point[0] - right) ? 'left' : 'right';
      // The stripe directly traces the supporting member into the apron.
      if (!junctions.has(brace.supportId) && Math.abs(point[0] - (side === 'left' ? left : right)) <= Math.abs(right - left) * .12)
        junctions.set(brace.supportId, {supportId:brace.supportId,side,point});
    }
    return [...junctions.values()].map(junction => {
      const before = (junction.side === 'left') === (across.score > 0);
      return { kind:'contact' as const, axis, lowerId:before ? junction.supportId : screen.id,
        upperId:before ? screen.id : junction.supportId, point:junction.point };
    });
  });
}

function lowerApronBraces(nodes: CompoundPhotoNode[], located: Map<string, Located>, camera: CompoundCamera, floorY: number) {
  const selected = new Set(nodes.map(node => node.id));
  return nodes.flatMap(screen => {
    const face = located.get(screen.id);
    if (face?.native.kind !== 'panel' || screen.kind !== 'screen' || !screen.braces?.length) return [];
    const axis = face.native.panel.plane === 'xy' ? 2 : 0;
    const towardCamera = -photoDot(camera.axes[axis], camera.origin) > face.bounds.max[axis] ? 1 : -1;
    const surface = (towardCamera > 0 ? face.bounds.max : face.bounds.min)[axis];
    const normal: Vec3 = axis === 0 ? [towardCamera, 0, 0] : [0, 0, towardCamera];
    return screen.braces.flatMap((brace, index) => {
      const desktop = located.get(brace.worktopId);
      const support = located.get(brace.supportId);
      if (!desktop || !support || !selected.has(brace.supportId) || !selected.has(brace.worktopId)) return [];
      const [a, b] = brace.endpoints;
      const lengthPx = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (lengthPx < 15) return [];
      const midpoint: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const across: Point = [-(b[1] - a[1]) / lengthPx * brace.widthPx / 2, (b[0] - a[0]) / lengthPx * brace.widthPx / 2];
      const near = onCompoundPlane(camera, [midpoint[0] - across[0], midpoint[1] - across[1]], axis, surface);
      const far = onCompoundPlane(camera, [midpoint[0] + across[0], midpoint[1] + across[1]], axis, surface);
      if (!near || !far) return [];
      const width = metric(Math.hypot(far[0] - near[0], far[1] - near[1], far[2] - near[2]));
      if (!(width >= 1 && width <= 55)) return [];
      const stockDepth = metric(Math.max(1.5, Math.min(8, width * .6)));
      const center = surface + stockDepth / 2 * towardCamera;
      const from = onCompoundPlane(camera, a, axis, center), to = onCompoundPlane(camera, b, axis, center);
      if (!from || !to) return [];
      from[1] -= floorY;
      to[1] -= floorY;
      const along = axis === 0 ? 2 : 0;
      const span = to[along] - from[along];
      const direction = Math.sign(span);
      const endPlane = (direction > 0 ? support.bounds.max : support.bounds.min)[along];
      const rootGap = (from[along] - endPlane) * direction;
      if (Math.abs(rootGap) <= Math.abs(span) * .16 && direction !== 0) {
        // Fit the same measured stripe to its support when the seam hides or overlaps the raw endpoint.
        const rise = to[1] - from[1];
        const cap = width / 2 * Math.abs(rise) / Math.hypot(span, rise);
        const root = endPlane + direction * (cap + .05);
        const rootHeight = from[1] + rise * (root - from[along]) / span;
        if (rootHeight > support.bounds.min[1] && rootHeight < support.bounds.max[1]) {
          from[along] = root;
          from[1] = rootHeight;
        }
      }
      const run = Math.hypot(from[0] - to[0], from[2] - to[2]);
      const rise = Math.abs(to[1] - from[1]);
      if (run < 40 || rise < width * 1.5) return [];
      const capMargin = width / 2 * run / Math.hypot(run, rise);
      const head = from[1] > to[1] ? from : to;
      head[1] = Math.min(head[1], desktop.bounds.min[1] - capMargin - .1);
      const id = screen.id + '-brace-' + (index + 1);
      const native = makeCompoundBrace({ id, name:'Диагональный раскос', from, to, widthMm:width,
        stockDepthMm:stockDepth, planeNormal:normal });
      const contact = { kind:'contact' as const, axis:axis === 0 ? 'x' as const : 'z' as const,
        lowerId:towardCamera > 0 ? screen.id : id, upperId:towardCamera > 0 ? id : screen.id };
      return [{ native, contact }];
    });
  });
}

async function authoredReturnDesk(observation: CompoundPhotoPerception, options: CompoundCalibrationOptions, size: FastImageSize, bytes: Buffer) {
  if (options.scope) return;
  const {nodes,relations,image} = observation.assembly;
  const desktops = literalCompoundDeskDimensions(observation,options.brief);
  const cases = literalCompoundCaseworkDimensions(observation,options.brief);
  const hostId = desktops[0]?.nodeId, caseId = cases[0]?.nodeId;
  if (!hostId || !caseId || desktops.some(item=>item.nodeId!==hostId) || cases.some(item=>item.nodeId!==caseId)) return;
  const desk = nodes.find(node => node.id===hostId), cabinet = nodes.find(node => node.id===caseId);
  if (!desk || !cabinet || desk.finish.kind !== 'glass') return;
  const written = (axis: 'length'|'height'|'depth') => desktops.find(line=>line.axis===axis)?.valueMm;
  const caseWritten = (axis: 'width'|'height'|'depth') => cases.find(line=>line.axis===axis)?.valueMm;
  const length=written('length'), height=written('height'), depth=written('depth');
  const cabWidth=caseWritten('width'),cabHeight=caseWritten('height'),cabDepth=caseWritten('depth');
  const envelopeClause=referenceMeasurementClauses(options.brief).find(clause=>/(?<!\p{L})(?:общий|общие)\s+(?:габарит\p{L}*|размер\p{L}*)(?!\p{L})/iu.test(clause));
  const envelope=envelopeClause ? explicitEnvelope(envelopeClause) : {};
  if (!length || !height || !depth || !cabWidth || !cabHeight || !cabDepth || envelope.depth!==length || envelope.height!==height ||
    !envelope.width || envelope.width <= cabWidth || envelope.width-cabWidth>=depth || cabDepth>=length || height-cabHeight<35) return;
  const contacts=contactsOf(relations);
  const grounds = groundsOf(relations);
  const tops=nodes.filter(node=>node.kind==='worktop'&&node.id!==desk.id&&contacts.some(link=>link.lowerId===cabinet.id&&link.upperId===node.id));
  const base=nodes.find(node=>node.kind==='support'&&grounds.some(ground=>ground.nodeId===node.id)&&
    contacts.some(link=>link.lowerId===node.id&&link.upperId===cabinet.id));
  const legs=nodes.filter(node=>node.kind==='support'&&node.profile&&contacts.some(link=>link.lowerId===node.id&&link.upperId===desk.id));
  if (tops.length !== 1 || !legs.length || legs.length > 2) return;
  const lid=tops[0];
  const linked=(source:string,target:string)=>contacts.some(link=>
    link.lowerId===source&&link.upperId===target || link.lowerId===target&&link.upperId===source);
  const plain=nodes.filter(node=>node.kind==='support'&&!node.profile&&!node.cylinder&&node.id!==base?.id&&linked(node.id,desk.id));
  const terminals=plain.filter(node=>linked(node.id,lid.id));
  const rails=plain.filter(node=>!linked(node.id,lid.id));
  if (terminals.length > 1 || rails.length !== 1) return;
  const splitFeet = base ? [] : nodes.filter(node => node.kind === 'support' && node.finish.kind === 'metal' && !node.profile && !node.cylinder &&
    grounds.some(ground => ground.nodeId === node.id && ground.points?.length) && !contacts.some(link => link.lowerId === node.id || link.upperId === node.id));
  if (base ? nodes.length !== 5 + legs.length + terminals.length :
    splitFeet.length !== 2 || nodes.length !== 6 + legs.length || terminals.length !== 0 ||
    !contacts.some(link => link.lowerId === lid.id && link.upperId === desk.id)) return;
  const rail=rails[0], terminal=terminals[0], visible=await readVisibleMetalEnd(bytes,size,desk).catch(()=>undefined);
  if (!visible?.topQuad) return;
  const split = !base && visible.bearingQuad && await readWoodenReturnFront(bytes, size, cabinet).catch(() => undefined);
  const measuredFeet = split ? split.feet : [];
  if (!base && measuredFeet.length !== 2) return;
  const orderedFeet = splitFeet.map(node => {
    const ground = grounds.find(item => item.nodeId === node.id)!;
    return { node, x: middle(ground.points!.map(point => point[0])) };
  }).sort((a, b) => a.x - b.x);
  const cabinetFront = byFace(cabinet, 'front');
  if (!cabinetFront) return;
  const frontWidth = Math.max(...cabinetFront.quad.map(point => point[0])) - Math.min(...cabinetFront.quad.map(point => point[0]));
  if (!base && (measuredFeet[1].center[0] - measuredFeet[0].center[0] < frontWidth * .43 ||
    measuredFeet.some((foot, i) => Math.abs(foot.center[0] - orderedFeet[i].x) > frontWidth * .19))) return;
  const railSource: CompoundPhotoNode = !base && visible.bearingQuad
    ? { ...rail, planes: [{ face: 'front', quad: visible.bearingQuad }] } : rail;
  const observedDesk: CompoundPhotoNode = {...desk,planes:[{face:'top',quad:visible.topQuad}]};
  const cameraRead = {...observation,assembly:{...observation.assembly,nodes:nodes.map(node=>node.id===desk.id?observedDesk:node)}};
  const statement=desktops.find(item=>item.axis==='length')!;
  const primary: CompoundPhotoAnchor={nodeId:desk.id,face:'top',edge:0,lengthMm:length,quote:statement.quote};
  const locatedCamera=solveCompoundCamera(cameraRead,observedDesk,primary,size);
  if(!locatedCamera||locatedCamera.axis!==0)return;
  const {camera,edge}=locatedCamera, signed=cameraSignedEdge(camera,edge,length);
  if(!signed)return;
  const y=middle([signed.from[1],signed.to[1]]), floorY=y-height;
  const slab=topPlacement(camera,observedDesk,y,floorY,6,[{source:primary,...signed}],{length,depth});
  if (!slab || slab.native.kind!=='panel') return;
  const {min,max}=slab.bounds, yTop=min[1];
  const stock=Math.min(65,Math.max(25,Math.round(yTop*visible.riseFraction/5)*5));
  const apertureWorld=onCompoundPlane(camera,visible.aperture.center,1,floorY+yTop*.50);
  if (!apertureWorld) return;
  const left=apertureWorld[0]<(min[0]+max[0])/2;
  const frameX=metric(left?min[0]+stock*.50:max[0]-stock*1.50);
  const span=metric(depth-stock*2), lowerZ=metric(min[2]+stock), upperZ=metric(max[2]-stock);
  if(span<stock*4||yTop<stock*4)return;
  const member=legs.sort((a,b)=>{
    const near=(node:CompoundPhotoNode)=>Math.min(...node.profile!.polygon.map(point=>Math.hypot(point[0]-visible.aperture.center[0],point[1]-visible.aperture.center[1])));
    return near(a)-near(b);
  })[0];
  const stockPart = (id: string, label: string, y: number, z: number, u: number, v: number): BuildNode => ({
    id, name: label, kind: 'solid', ...nodeAppearance(member),solid:{x:frameX,y,z,rotation:[0,Math.SQRT1_2,0,Math.SQRT1_2],
      materialId:'metal-aluminum-graphite',role:'support',geometry:{kind:'extrusion',height:stock,contours:[rectangle(u,v)]}},
  });
  const sill=stockPart(member.id,'Нижняя перекладина рамы',0,upperZ,span,stock);
  const head=stockPart(member.id+'-top','Верхняя перекладина рамы',yTop-stock,upperZ,span,stock);
  const posts=[stockPart(member.id+'-front','Передняя стойка рамы',stock,upperZ,stock,yTop-stock*2),
    stockPart(member.id+'-back','Задняя стойка рамы',stock,lowerZ+stock,stock,yTop-stock*2)];
  let caseSource = split ? split.source : cabinet;
  const fronts = byFace(caseSource, 'front')!, footFace = base && byFace(base, 'front');
  if (base && !footFace) return;
  const caseMiddle = onCompoundPlane(camera,[middle(fronts.quad.map(point=>point[0])),middle(fronts.quad.map(point=>point[1]))],1,floorY+cabHeight*.5);
  if(!caseMiddle)return;
  const caseZ = caseMiddle[2] >= (min[2]+max[2])/2 ? metric(min[2]+envelope.width-cabWidth) : metric(max[2]-envelope.width);
  const caseX = metric(left?max[0]-cabDepth:min[0]);
  const frontX = -photoDot(camera.axes[0],camera.origin)<=caseX+cabDepth/2;
  const baseRim = (face:typeof fronts) => middle([Math.abs(face.quad[3][1]-face.quad[0][1]),Math.abs(face.quad[2][1]-face.quad[1][1])]);
  const footHeight = (field: typeof fronts) => {
    const fraction = footFace ? baseRim(footFace) / (baseRim(field) + baseRim(footFace)) : middle(measuredFeet.map(foot => foot.riseFraction));
    return Math.min(73, Math.max(25, Math.round(cabHeight * fraction / 5) * 5));
  };
  const coverThickness=6;
  const buildCase=(node:CompoundPhotoNode,baseHeight:number)=>lowerRectifiedPhotoCasework(node,{x:metric(frontX?caseX:caseX+cabDepth),y:baseHeight,
    z:metric(frontX?caseZ+cabWidth:caseZ),width:cabWidth,height:cabHeight-baseHeight-coverThickness,depth:cabDepth,yaw:frontX?90:270},frontX);
  let baseHeight=footHeight(fronts), nativeCase=buildCase(caseSource,baseHeight);
  if (!nativeCase && base) {
    const observed=await readWoodenReturnFront(bytes,size,cabinet).catch(()=>undefined);
    const front=observed&&byFace(observed.source,'front');
    if (observed&&front) {
      caseSource=observed.source;
      baseHeight=footHeight(front);
      nativeCase=buildCase(caseSource,baseHeight);
    }
  }
  if(!nativeCase)return;
  const cap: BuildNode = {id:lid.id,name:lid.name,kind:'panel',...nodeAppearance(lid),panel:{x:caseX,y:cabHeight-coverThickness,z:caseZ,
    plane:'xz',uSize:cabDepth,vSize:cabWidth,thickness:coverThickness,role:'countertop',materialId:'front-glass-graphite-6'}};
  const baseNodes = base ? [base, { ...base, id: base.id + '-other' }] : orderedFeet.map(item => item.node);
  const baseParts: BuildNode[] = baseNodes.map((foot,i)=>({id:foot.id,name:foot.name,kind:'solid',...nodeAppearance(foot),solid:{
    x:metric(caseX+stock*.32),y:0,z:metric(i?caseZ+cabWidth-stock*1.45:caseZ+stock*.45),materialId:'metal-aluminum-graphite',role:'support',
    geometry:{kind:'extrusion',height:stock,contours:[rectangle(cabDepth-stock*.64,baseHeight)]}}}));
  const railZ=metric(Math.max(Math.max(min[2],caseZ)+2,Math.min((min[2]+max[2])/2,Math.min(max[2],caseZ+cabWidth)-stock-2)));
  const terminalFace=terminal&&byFace(terminal,'front');
  if (terminal && !terminalFace) return;
  const tipSpan = terminalFace ? Math.max(20,Math.min(stock*2.2,Math.round(length*
    Math.abs(terminalFace.quad[1][0]-terminalFace.quad[0][0])/Math.abs(edge[1][0]-edge[0][0])/5)*5)) : 0;
  const tipX = metric(left?caseX+stock*.16:caseX+cabDepth-stock*.16-tipSpan);
  const railStart=metric(left?frameX+stock:terminal?tipX+tipSpan:caseX+cabDepth-stock*.6);
  const railStop=metric(left?terminal?tipX:caseX+stock*.6:frameX);
  if(railStop<=railStart||yTop<=cabHeight||railZ+stock>=max[2])return;
  const beam:BuildNode = {id:rail.id,name:rail.name,kind:'solid',...nodeAppearance(rail),solid:{x:railStart,y:cabHeight,z:railZ,
    materialId:'metal-aluminum-graphite',role:'support',geometry:{kind:'extrusion',height:stock,contours:[rectangle(railStop-railStart,yTop-cabHeight)]}}};
  const endPiece:BuildNode|undefined = terminal ? {id:terminal.id,name:terminal.name,kind:'solid',...nodeAppearance(terminal),solid:{x:tipX,
    y:cabHeight,z:railZ,materialId:'metal-aluminum-graphite',role:'support',
    geometry:{kind:'extrusion',height:stock,contours:[rectangle(tipSpan,yTop-cabHeight)]}}} : undefined;
  const attach=(lowerId:string,upperId:string)=>({kind:'contact' as const,lowerId,upperId,axis:'y' as const});
  const graph:NonNullable<CompoundAssemblyInput['relations']>=[{kind:'ground' as const,nodeId:sill.id},...baseParts.map(part=>({kind:'ground' as const,nodeId:part.id})),
    ...baseParts.map(part=>attach(part.id,nativeCase.id)),attach(nativeCase.id,cap.id),attach(cap.id,endPiece?.id??beam.id),attach(beam.id,desk.id),
    ...posts.flatMap(post=>[attach(sill.id,post.id),attach(post.id,head.id)]),attach(head.id,desk.id)];
  if (endPiece) graph.push(attach(endPiece.id,desk.id),{kind:'contact',axis:'x',
    lowerId:left?beam.id:endPiece.id,upperId:left?endPiece.id:beam.id});
  const sourceDatum = middle([signed.from[2],signed.to[2]]), segmentIndex = Math.abs(sourceDatum-min[2]) < Math.abs(sourceDatum-max[2]) ? 0 : 2;
  const assumptions = ['Вертикальные отметки стола и тумбы заданы заказчиком. Сечение рамки, опоры тумбы и сопряжение рейки оценены по исходному виду.'];
  const input: CompoundAssemblyInput={name:observation.subject.slice(0,140),nodes:[slab.native,sill,...posts,head,beam,...(endPiece?[endPiece]:[]),nativeCase,cap,...baseParts],relations:graph,
    anchor:{nodeId:desk.id,segmentIndex,lengthMm:length},assumptions};
  const observedFeet = base ? [base] : orderedFeet.map(({ node }) => ({ ...node, planes: [] }));
  const sourceOwners = [observedDesk,member,railSource,caseSource,lid,...observedFeet,...(terminal?[terminal]:[])];
  const regions = sourceOwners.map(node=>({ nodeId:node.id,kind:node.kind,
    loops:node.planes.filter(plane=>!plane.hidden?.length).map(plane=>[...plane.quad]),facadeKinds:node.facades?.map(facade=>facade.kind),
    groundPoints: node.id === terminal?.id || !base && node.id === rail.id ? undefined :
      !base && observedFeet.some(foot => foot.id === node.id) ? [measuredFeet[observedFeet.findIndex(foot => foot.id === node.id)].center] :
      grounds.find(ground => ground.nodeId === node.id)?.points }));
  const from=edge[0],to=edge[1];
  const panelDimensions: CompoundPanelDimension[] = desktops.flatMap(item=>item.axis==='height'?[]:[{...item,axis:item.axis}]);
  const evidence={image,imageSize:size,camera:compoundCameraMatrix(shiftCompoundCamera(camera,floorY)),regions,anchor:{...primary,from,to},
    anchors:[{...primary,from,to,worldAxis:0 as CompoundAxis}],panelDimensions,caseworkDimensions:cases.filter(item=>item.axis!=='height'),
    deskDimensions:desktops,assemblyDimensions:cases.map(item=>({...item,nodeIds:[nativeCase.id,cap.id,...baseParts.map(part=>part.id)]})),
    supportDimensions:undefined,assumptions};
  return {input,evidence};
}

function calibrationFrom(observation: CompoundPhotoPerception, options: CompoundCalibrationOptions, size: FastImageSize, datums?:WrittenPhotoDatums): CompoundPhotoCalibration | undefined {
  const deskDimensions = literalCompoundDeskDimensions(observation, options.brief);
  const authored = [...literalCompoundPanelDimensions(observation, options.brief),
    ...deskDimensions.flatMap(item=>item.axis==='height'?[]:[{...item,axis:item.axis}])];
  const indexed = new Map<string, CompoundPanelDimension>();
  for (const dimension of authored) {
    const key = dimension.nodeId + '/' + dimension.axis, existing = indexed.get(key);
    if (existing && Math.abs(existing.valueMm - dimension.valueMm) > .1) {
      options.onDiagnostic?.({ stage: 'scale', nodeIds: [dimension.nodeId] });
      return;
    }
    if (!existing) indexed.set(key, dimension);
  }
  const panelDimensions = [...indexed.values()];
  const caseworkDimensions = literalCompoundCaseworkDimensions(observation, options.brief);
  const supportDimensions = literalCompoundSupportDimensions(observation, options.brief);
  const dimensionsFor = (node: CompoundPhotoNode) => Object.fromEntries(panelDimensions.filter(dimension => dimension.nodeId === node.id)
    .map(dimension => [dimension.axis, dimension.valueMm])) as Partial<Record<CompoundPanelDimension['axis'], number>>;
  const supportsFor = (node: CompoundPhotoNode) => Object.fromEntries(supportDimensions.filter(dimension => dimension.nodeId === node.id)
    .map(dimension => [dimension.axis, dimension.valueMm])) as Partial<Record<CompoundSupportDimension['axis'], number>>;
  const caseworkFor = (node: CompoundPhotoNode) => Object.fromEntries(caseworkDimensions.filter(dimension => dimension.nodeId === node.id)
    .map(dimension => [dimension.axis, dimension.valueMm])) as Partial<Record<CompoundCaseworkDimension['axis'], number>>;
  const datum = pickAnchor(observation, options.brief, size, panelDimensions, caseworkDimensions);
  if (!datum) { options.onDiagnostic?.({ stage: 'scale' }); return; }
  const { camera, primary, owner, signed } = datum;
  const { image, nodes, relations } = observation.assembly, grounds = groundsOf(relations);
  const measured = observedApronContacts(nodes, camera);
  const contacts = [...contactsOf(relations).filter(link => !measured.some(join =>
    (join.lowerId === link.lowerId && join.upperId === link.upperId) ||
    (join.lowerId === link.upperId && join.upperId === link.lowerId))), ...measured];
  const anchorsOf = (node: CompoundPhotoNode) => signed.filter(anchor => anchor.source.nodeId === node.id);
  const assumptions = ['Объём и положение деталей оценены по одному общему виду с учётом перспективы. Скрытая конструкция требует уточнения.'];
  const worktops = nodes.filter(node => node.kind === 'worktop');
  const worktopLevels = worktops.flatMap(node => {
    const anchor = anchorsOf(node).find(anchor => anchor.source.face === 'top');
    if (!anchor) return [];
    const y = middle([anchor.from[1], anchor.to[1]]), observed = dimensionsFor(node).thickness ?? topDepth(camera, node, y);
    if (!observed) assumptions.push('Толщина детали «' + node.name + '» принята для эскиза.');
    return [{ node, y, thickness: observed ?? 24 }];
  });
  const floorOptions = worktopLevels.flatMap(({ node, y, thickness }) => {
    const floor = floorFromDesk(camera, observation, node, y, thickness);
    return floor !== undefined ? [floor] : [];
  });
  const writtenFloors = worktopLevels.flatMap(({ node, y, thickness }) => {
    const heightOfDesk=deskDimensions.find(dimension=>dimension.nodeId===node.id&&dimension.axis==='height')?.valueMm;
    const supportFloors=contacts.flatMap(link => {
      if (link.upperId !== node.id || link.axis && link.axis !== 'y' || !grounds.some(ground => ground.nodeId === link.lowerId)) return [];
      const height = supportDimensions.find(dimension => dimension.nodeId === link.lowerId && dimension.axis === 'height');
      return height ? [y - thickness - height.valueMm] : [];
    });
    return heightOfDesk===undefined?supportFloors:[y-heightOfDesk,...supportFloors];
  });
  for (const ground of grounds) {
    const node = nodes.find(item => item.id === ground.nodeId);
    if (node?.kind !== 'casework') continue;
    const metricAnchor = anchorsOf(node)[0];
    const floor = metricAnchor && photoCaseworkGround(camera, node, metricAnchor);
    if (floor !== undefined) floorOptions.push(floor);
  }
  if (!floorOptions.length && options.scope === 'casework') {
    for (const { node, y, thickness } of worktopLevels) {
      const floor = floorFromAuxiliaryCasework(camera, observation, node, y, thickness);
      if (floor !== undefined) floorOptions.push(floor);
    }
    if (floorOptions.length) assumptions.push('Привязка тумбы к столешнице оценена по видимому стыку. Скрытый зазор и смещение требуют уточнения.');
  }
  const floorEstimates = writtenFloors.length ? writtenFloors : floorOptions;
  const floorY = floorEstimates.length ? middle(floorEstimates) : grounds.length ? undefined : 0;
  if (floorY === undefined || !Number.isFinite(floorY) || floorEstimates.some(y => Math.abs(y - floorY) > (writtenFloors.length ? .1 : 100))) {
    options.onDiagnostic?.({ stage: 'ground', nodeIds: grounds.map(ground => ground.nodeId) });
    return;
  }
  if (!grounds.length) assumptions.push('Нулевая отметка — локальная плоскость привязки. Расстояние до пола требует уточнения.');
  const located = new Map<string, Located>();
  for (const { node, y, thickness } of worktopLevels) {
    const placement = topPlacement(camera, node, y, floorY, thickness, anchorsOf(node), dimensionsFor(node));
    if (placement) located.set(node.id, placement);
  }
  for (const node of nodes.filter(node => node.kind === 'casework')) {
    const geometry = lowerPhotoCasework(node, camera, anchorsOf(node), floorY, grounds.some(g => g.nodeId === node.id), assumptions, caseworkFor(node));
    if (geometry) {
      const position = locatedCabinet(geometry), official = caseworkFor(node);
      const desk = contacts.find(link => link.lowerId === node.id && (!link.axis || link.axis === 'y') && nodes.some(host => host.id === link.upperId && host.kind === 'worktop'));
      const host = desk && located.get(desk.upperId);
      located.set(node.id, host && official.width !== undefined && official.depth !== undefined && official.height !== undefined ?
        seatSupportingCabinet(position, host) : position);
    }
    if (node.facades?.some(field => field.inferredDoor)) assumptions.push('Глухой фасад самостоятельного отсека принят за дверцу по видимым швам.');
  }
  const witnessedLinks = contacts.filter(link => crediblePhotoContact(link, camera, floorY, observation, located, contacts));
  const cylinderFeet=cylindricalFootPositions(observation,size,camera,located,witnessedLinks,grounds,datums,panelDimensions,supportDimensions);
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
          const thickness = dimensionsFor(node).thickness ?? topDepth(camera, node, base + 24) ?? 24;
          placement = topPlacement(camera, node, base + thickness, floorY, thickness, anchorsOf(node), dimensionsFor(node));
        }
      } else {
        const ground = grounds.find(g => g.nodeId === node.id);
        placement = node.cylinder ? cylinderPlacement(node, camera, floorY, ground, witnessedLinks, located, supportsFor(node),cylinderFeet.get(node.id)) :
          verticalPlacement(node, camera, floorY, ground, witnessedLinks, located, assumptions, worktops);
      }
      if (placement) located.set(node.id, placement);
    }
  }
  const proposeUnderframe = !options.scope && needsDeskUnderframeConfirmation(observation, options.brief);
  const desk = !options.scope && readDeskUnderframeSource(observation, camera, floorY, located, options.brief, proposeUnderframe,
    new Set(supportDimensions.map(dimension => dimension.nodeId)));
  const visible = nodes.filter(node => !options.scope || (options.scope === 'casework' ? node.kind === 'casework' : node.kind !== 'casework'));
  const desired = visible.filter(node => !desk || node.id !== desk.upperSupportSourceId);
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
  const regions = visible.map(node => ({ nodeId: node.id, kind: node.kind,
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
  const braces = lowerApronBraces(desired, located, camera, floorY);
  for (const {native:part, contact} of braces) {
    native.push(part);
    graph.push(contact);
  }
  if (braces.length) assumptions.push('Сечение диагонального раскоса оценено по видимой полосе металла.');
  const [from, to] = datum.edge;
  const input: CompoundAssemblyInput = { name: observation.subject.slice(0, 140), nodes: native, relations: graph, anchor: assemblyAnchor,
    assumptions: [...new Set(assumptions)].slice(0, 18) };
  if (!desk && (proposeUnderframe || !options.scope && hasWrittenDeskUnderframe(options.brief))) {
    options.onDiagnostic?.({ stage: 'underframe' });
    return;
  }
  const worldContacts = graph.filter(link => link.kind === 'contact');
  const rebuilt = desk ? buildCompoundDeskUnderframe(input, { ...desk, removeIds: [...new Set([
    ...desk.removeIds, ...braces.filter(({ contact }) => contact.lowerId === desk.ribSourceId || contact.upperId === desk.ribSourceId).map(part => part.native.id),
    ...worldContacts.filter(link => link.axis === 'y' && link.lowerId === desk.caseworkId && worldContacts.some(next =>
      next.axis === 'y' && next.lowerId === link.upperId && next.upperId === desk.worktopId)).map(link => link.upperId),
  ])] }) : undefined;
  if (desk && !rebuilt) { options.onDiagnostic?.({ stage: 'underframe' }); return; }
  const evidence: CompoundPhotoCalibration['evidence'] = { image, imageSize: size, camera: compoundCameraMatrix(shiftCompoundCamera(camera, floorY)), regions,
    anchor: { ...primary, from, to }, anchors: signed.map(({ source, edge, axis }) => ({ ...source, from: edge[0], to: edge[1], worldAxis: axis })),
    ...(panelDimensions.length && { panelDimensions }),
    ...(caseworkDimensions.length && { caseworkDimensions }), ...(supportDimensions.length && { supportDimensions }),
    ...(deskDimensions.length && { deskDimensions }),
    ...(rebuilt && { underframe: rebuilt.proof, underframeProposed: proposeUnderframe }),
    assumptions: rebuilt?.input.assumptions ?? input.assumptions! };
  return { input: rebuilt?.input ?? input, evidence };
}

function mergeIntegralCaseworkCovers(source: CompoundPhotoPerception, brief: string): CompoundPhotoPerception {
  const { nodes, relations } = source.assembly;
  const authored = new Set([...literalCompoundPanelDimensions(source, brief), ...literalCompoundDeskDimensions(source, brief),
    ...compoundPhotoAnchors(source.assembly).filter(anchor => nodes.some(node => node.id === anchor.nodeId && signedCompoundPhotoAnchor(anchor, node, brief, nodes)))
  ].map(value => value.nodeId));
  const caps = nodes.flatMap(cap => {
    if (cap.kind !== 'worktop' || authored.has(cap.id)) return [];
    const links = relations.filter(link => link.kind === 'ground' ? link.nodeId === cap.id : link.lowerId === cap.id || link.upperId === cap.id);
    const link = links[0];
    if (links.length !== 1 || link.kind !== 'contact' || link.upperId !== cap.id || link.axis && link.axis !== 'y') return [];
    const body = nodes.find(node => node.id === link.lowerId && node.kind === 'casework');
    const rim = byFace(cap, 'front'), face = body && byFace(body, 'front');
    if (!body || !rim || !face) return [];
    const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const width = distance(face.quad[0], face.quad[1]);
    const limits = [rim.quad[3], rim.quad[2]].map((point, index) => distance(point, face.quad[index]));
    return width >= 100 && Math.max(...limits) <= width * .065 ? [{ cap, body }] : [];
  });
  if (!caps.length) return source;
  const folded = new Set(caps.map(({ cap }) => cap.id));
  return { ...source, assembly: { ...source.assembly,
    nodes: nodes.filter(node => !folded.has(node.id)).map(node => {
      const top = caps.find(item => item.body.id === node.id)?.cap.planes.find(plane => plane.face === 'top');
      return top && !byFace(node, 'top') ? { ...node, planes: [...node.planes, top] } : node;
    }), relations: relations.filter(relation => relation.kind === 'ground' ? !folded.has(relation.nodeId) :
      !folded.has(relation.lowerId) && !folded.has(relation.upperId)) } };
}

function ignoreHiddenSupportProfiles(source: CompoundPhotoPerception, brief: string): CompoundPhotoPerception {
  const { nodes, relations } = source.assembly;
  const grounds = new Set(groundsOf(relations).map(ground => ground.nodeId));
  const authored = new Set(literalCompoundSupportDimensions(source, brief).map(dimension => dimension.nodeId));
  const contacts = contactsOf(relations);
  const covered = new Set(nodes.flatMap(node => {
    if (node.kind !== 'support' || grounds.has(node.id) || authored.has(node.id) || !node.profile || node.cylinder) return [];
    const link = contacts.find(link => link.lowerId === node.id && (link.axis ?? 'y') === 'y');
    const host = link && nodes.find(other => other.id === link.upperId && other.kind === 'worktop' &&
      (other.finish.kind === 'wood' || other.finish.kind === 'board' || other.finish.kind === 'paint'));
    const plane = host && byFace(host, 'top');
    if (!host || !plane || plane.hidden?.length || !contacts.some(link => link.upperId === host.id && grounds.has(link.lowerId))) return [];
    // The opaque plate covers this purported profile. A re-read with a witnessed brace can also identify the same member twice.
    const hidden = node.profile.polygon.every(point => inLoop(point, plane.quad));
    const tracedBrace = /подкос|раскос|brace|strut/iu.test(node.name) && nodes.some(screen =>
      screen.braces?.some(brace => brace.worktopId === host.id && grounds.has(brace.supportId))) &&
      node.profile.polygon.every(([x,y]) => {
        const [a,b] = plane.quad;
        return x >= Math.min(a[0],b[0]) && x <= Math.max(a[0],b[0]) && y < a[1] + (b[1]-a[1]) * (x-a[0]) / (b[0]-a[0]);
      });
    return hidden || tracedBrace ? [node.id] : [];
  }));
  if (!covered.size) return source;
  return { ...source, assembly: { ...source.assembly, nodes: nodes.filter(node => !covered.has(node.id)),
    relations: relations.filter(relation => relation.kind === 'ground' || !covered.has(relation.lowerId) && !covered.has(relation.upperId)) } };
}

export async function calibrateCompoundPhoto(source: CompoundPhotoPerception, options: CompoundCalibrationOptions): Promise<CompoundPhotoCalibration | undefined> {
  const observation = mergeIntegralCaseworkCovers(source, options.brief);
  const image = options.images[observation.assembly.image - 1], size = options.imageSizes[observation.assembly.image - 1];
  if (!image || !size) return;
  const bytes = Buffer.from(image.data, 'base64');
  const read = await registerCompoundPhoto(observation, bytes, size).catch(() => undefined);
  const registered = read && ignoreHiddenSupportProfiles(read, options.brief);
  const grouped = !options.scope && (await placeCompoundPhotoGroupsFromPixels(registered ?? observation, options.brief, size, bytes,
    registered ? observation : undefined).catch(() => undefined) ?? placeCompoundPhotoGroups(observation, options.brief, size));
  if (grouped) return grouped;
  const frontal = options.scope !== 'desk' && await placeFrontalPhotoCabinets(observation, options.brief, size, bytes, registered);
  if (frontal) return frontal;
  let datums:WrittenPhotoDatums|undefined;
  if (registered) {
    const writtenThickness = new Set(literalCompoundPanelDimensions(registered, options.brief)
      .filter(dimension => dimension.axis === 'thickness').map(dimension => dimension.nodeId));
    const writtenSupports = new Set(literalCompoundSupportDimensions(registered, options.brief)
      .filter(dimension => dimension.axis === 'height').map(dimension => dimension.nodeId));
    const cabinetDimensions = literalCompoundCaseworkDimensions(registered, options.brief);
    const writtenCabinets = new Set(registered.assembly.nodes.filter(node => node.kind === 'casework' &&
      ['width','height','depth'].every(axis => cabinetDimensions.some(dimension => dimension.nodeId === node.id && dimension.axis === axis))).map(node => node.id));
    datums=await refineWrittenWoodPanel(registered, bytes, size, writtenThickness, writtenSupports, writtenCabinets).catch(() => undefined);
    const authored = await authoredReturnDesk(registered, options, size, bytes);
    if (authored) return authored;
  }
  let issue: CompoundPhotoDiagnostic | undefined;
  const capture = { ...options, onDiagnostic: (diagnostic: CompoundPhotoDiagnostic) => {
    if (diagnostic.stage === 'underframe' || !issue) issue = diagnostic;
  } };
  const primary = registered && calibrationFrom(registered, capture, size, datums);
  const result = primary ?? (issue?.stage === 'underframe' ? undefined : calibrationFrom(observation, capture, size));
  if (!result && issue) options.onDiagnostic?.(issue);
  return result;
}
