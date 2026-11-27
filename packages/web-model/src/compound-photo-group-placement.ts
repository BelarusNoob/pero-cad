import type { CompoundAssemblyInput } from './compound-geometry.js';
import { readCompoundGroupDimensions, type CompoundWrittenGroup } from './compound-group-dimensions.js';
import type { CompoundCamera } from './compound-photo-camera.js';
import type { CompoundPhotoCalibration, CompoundPhotoEvidence } from './compound-photo-evidence.js';
import { readCompoundGroupPixels } from './compound-photo-group-raster.js';
import { lowerPhotoCasework, metric } from './compound-photo-casework.js';
import { compoundPlaneEdge, type CompoundCaseworkDimension, type CompoundPhotoAnchor,
  type CompoundPhotoNode, type CompoundPhotoPerception, type CompoundPhotoRelation } from './compound-photo-perception.js';
import { rectifyPhotoQuad } from './photo-dimension-scale.js';
import { material, type Vec2, type Vec3 } from './spec.js';
import { buildStorageComposition } from './storage-composition.js';
import { fitPhotoCamera, solveProjectionLeastSquares, type CameraMatrix } from './verify-photo-projection.js';

type Node = CompoundAssemblyInput['nodes'][number];
type Case = Extract<Node, { kind: 'casework' }>;
type Relation = NonNullable<CompoundAssemblyInput['relations']>[number];
type Row = Extract<CompoundWrittenGroup, { kind: 'row' }>;
type Units = Extract<CompoundWrittenGroup, { kind: 'per-unit' }>;
type Contact = Extract<CompoundPhotoRelation, { kind: 'contact' }>;
type Quad = [Vec2, Vec2, Vec2, Vec2];
type ActualAnchor = CompoundPhotoAnchor & { from: Vec2; to: Vec2 };

const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const front = (node: CompoundPhotoNode) => node.planes.find(plane => plane.face === 'front')?.quad;
const center = (quad: Quad): Vec2 => [average(quad.map(p => p[0])), average(quad.map(p => p[1]))];
const extent = (quads: Quad[], axis: 0 | 1) => {
  const measurements = quads.flatMap(quad => quad.map(point => point[axis]));
  return [Math.min(...measurements), Math.max(...measurements)] as const;
};

function furnitureFinish(node: CompoundPhotoNode) {
  if (node.finish.kind === 'wood') return 'board-oak';
  const color = node.finish.color && Number.parseInt(node.finish.color.slice(1), 16);
  if (color !== undefined && color !== '' && [(color >>> 16) & 255, (color >>> 8) & 255, color & 255].every(channel => channel >= 170))
    return 'board-light-laminate-18';
  return 'board-graphite-16-sketch';
}

/** Reuse the standard facade and compartment builder on the rectified source front. */
function buildCase(node: CompoundPhotoNode, width: number, height: number, depth: number, placement: Vec3, setback?: number,
  sharedTop?: true): Case | undefined {
  const source = front(node), rectify = source && rectifyPhotoQuad(source);
  if (!rectify || !node.facades?.length) return;
  const project = (point: Vec2): Vec2 | undefined => {
    const measured = rectify(point);
    return measured && [width + 1 - measured[0] * width, 1 + measured[1] * height];
  };
  const facades = node.facades.flatMap(face => {
    const points = face.quad.map(project), pull = face.pull && face.pull.edge.map(project);
    if (!points.every((point): point is Vec2 => !!point) || pull?.some(point => !point)) return [];
    return [{ ...face, quad: points as Quad, pull: face.pull && { ...face.pull, edge: pull as [Vec2, Vec2] } }];
  });
  if (facades.length !== node.facades.length) return;
  const shelves = node.shelves?.flatMap(shelf => {
    const [a, b] = shelf.edge.map(project);
    return a && b ? [{ ...shelf, edge: [a, b] as [Vec2, Vec2] }] : [];
  });
  const flattened: CompoundPhotoNode = { ...node, facades, shelves, planes: [{ face: 'front',
    quad: [[width + 1, 1], [1, 1], [1, height + 1], [width + 1, height + 1]] }] };
  const camera: CompoundCamera = { axes: [[-1, 0, 0], [0, -1, 0], [0, 0, 1]], focal: 5000, center: [0, 0], origin: [width + 1, height + 1, 5000] };
  const result = lowerPhotoCasework(flattened, camera, [], 0, false, [], { width, height, depth, elevation: 0 });
  if (!result) return;
  const finish = furnitureFinish(node), light = finish === 'board-light-laminate-18';
  const [x, y, z] = placement.map(metric);
  result.block = { ...result.block, x, y, z, sharedTop, ...(setback !== undefined ? { frontSetback: setback } : {}),
    finishes: { ...result.block.finishes, boardMaterial: finish, frontMaterial: finish,
      ...(light ? { backMaterial: 'back-white', edgeMaterial: 'edge-white' } : {}) } };
  return result;
}

function zoneSeams(block: Case['block']) {
  const indexed = new Map<string, number[]>();
  for (const bay of block.bays) {
    let height = 0;
    for (const [i, zone] of bay.zones.entries()) {
      height += zone.height;
      const above = bay.zones[i + 1];
      if (!above) continue;
      const seam = `${zone.front?.kind}/${above.front?.kind}`;
      indexed.set(seam, [...indexed.get(seam) ?? [], height]);
    }
  }
  return indexed;
}

function preservesSharedSeams(refined: Case['block'], original: Case['block']) {
  const thickness = material(refined.finishes?.boardMaterial ?? 'board-oak').thickness;
  const refinedSeams = zoneSeams(refined);
  const span = (values: number[]) => Math.max(...values) - Math.min(...values);
  return [...zoneSeams(original)].every(([key, levels]) => {
    if (levels.length < 2 || span(levels) > thickness / 3) return true;
    const after = refinedSeams.get(key);
    return !!after && after.length === levels.length && span(after) <= thickness;
  });
}

function fittedCase(node: CompoundPhotoNode, fallback: CompoundPhotoNode | undefined, width: number, height: number, depth: number,
  placement: Vec3, setback?: number, sharedTop?: true): Case | undefined {
  const sameTopology = fallback?.kind === node.kind && fallback.facades?.length === node.facades?.length &&
    node.facades?.every(face => fallback.facades?.some(old => old.id === face.id && old.kind === face.kind));
  const source = fallback && fallback !== node && sameTopology ? buildCase(fallback, width, height, depth, placement, setback, sharedTop) : undefined;
  const refined = buildCase(node, width, height, depth, placement, setback, sharedTop);
  const candidates = source && refined && !preservesSharedSeams(refined.block, source.block) ? [source, refined] : [refined, source];
  for (const section of candidates) {
    if (!section) continue;
    try {
      buildStorageComposition({ name: section.name, blocks: [{ ...section.block, id: section.id, name: section.name }] });
      return section;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID')) throw error;
    }
  }
}

function rowLayout(row: Row, members: CompoundPhotoNode[], links: Contact[], original: ReadonlyMap<string, CompoundPhotoNode>, cover?: CompoundPhotoNode) {
  if (!row.widthMm || !row.heightMm) return;
  const leafStock = Math.max(0, ...members.flatMap(member => member.facades?.flatMap(face => face.kind !== 'open' ?
    [material(furnitureFinish(member)).thickness + (face.kind === 'mirror' ? material('front-mirror-silver-4').thickness : 0)] : []) ?? []));
  const depth = row.closedDepthMm ?? (row.bodyDepthMm !== undefined ? row.bodyDepthMm + leafStock : undefined);
  if (depth === undefined) return;
  const setback = row.bodyDepthMm !== undefined ? depth - row.bodyDepthMm : undefined;
  if (setback !== undefined && setback < 0) return;
  const quads = members.map(front);
  if (quads.some(quad => !quad)) return;
  const items = members.map((node, i) => ({ node, quad: quads[i]! })).sort((a, b) => center(a.quad)[0] - center(b.quad)[0]);
  const first = items[0].quad, last = items.at(-1)!.quad;
  const outside: Quad = [first[0], last[1], last[2], first[3]];
  const rectify = rectifyPhotoQuad(outside);
  if (!rectify) return;
  const edges = items.map(({ quad }) => {
    const corners = quad.map(rectify);
    return corners.every((point): point is Vec2 => !!point) ?
      [average([corners[0][0], corners[3][0]]), average([corners[1][0], corners[2][0]])] : undefined;
  });
  if (!edges.every(edge => edge && edge[1] > edge[0])) return;
  const width = row.widthMm, height = row.heightMm, materialId = cover && furnitureFinish(cover);
  const cap = materialId ? material(materialId).thickness : 0;
  const sameRow = (a: string, b: string) => links.some(link => link.axis && link.axis !== 'y' &&
    (link.lowerId === a && link.upperId === b || link.lowerId === b && link.upperId === a));
  const contacts: Relation[] = [], sections: Case[] = [];
  for (const [i, { node }] of items.entries()) {
    const [a, b] = edges[i]!;
    const prev = items[i - 1]?.node.id, next = items[i + 1]?.node.id;
    const start = i === 0 ? 0 : sameRow(prev, node.id) ? average([edges[i - 1]![1], a]) : a;
    const end = i === items.length - 1 ? 1 : sameRow(node.id, next) ? average([b, edges[i + 1]![0]]) : b;
    const x = metric(start * width), w = metric(end * width) - x;
    if (x < 0 || x + w > width + .001 || w < 100 || i > 0 && x < sections[i - 1].block.x + sections[i - 1].block.width - .01) return;
    const hasFront = node.facades?.some(face => face.kind !== 'open');
    const panelSpace = hasFront ? setback : undefined;
    const section = fittedCase(node, original.get(node.id), metric(w), metric(height - cap), hasFront ? depth : row.bodyDepthMm ?? depth,
      [x, 0, hasFront ? 0 : setback ?? 0], panelSpace, cover ? true : undefined);
    if (!section) return;
    sections.push(section);
    if (prev && sameRow(prev, node.id)) contacts.push({ kind: 'contact', lowerId: prev, upperId: node.id, axis: 'x' });
    if (cover) contacts.push({ kind: 'contact', lowerId: node.id, upperId: cover.id, axis: 'y' });
  }
  const top: Node | undefined = cover && materialId ? { id: cover.id, name: cover.name, kind: 'panel',
    ...(cover.finish.color ? { appearance: { color: cover.finish.color } } : {}), panel: {
      plane: 'xz', role: 'countertop', x: 0, y: metric(height - cap), z: setback ?? 0, uSize: width,
      vSize: row.bodyDepthMm ?? depth, thickness: cap, materialId,
    } } : undefined;
  return { sections, contacts, outside, height, depth, top, xScale: width / (extent(quads as Quad[], 0)[1] - extent(quads as Quad[], 0)[0]),
    yScale: height / average([Math.hypot(...first[0].map((v, i) => v - first[3][i])), Math.hypot(...last[1].map((v, i) => v - last[2][i]))]) };
}

function unitLayout(group: Units, members: CompoundPhotoNode[], links: Contact[]) {
  const quads = members.map(front), width = group.widthMm, height = group.heightMm;
  if (!quads.every((quad): quad is Quad => !!quad)) return;
  const rectify = rectifyPhotoQuad(quads[0]);
  if (!rectify) return;
  const positions = new Map<string, Vec2>(), centers = new Map<string, Vec2>();
  for (const [i, node] of members.entries()) {
    const corners = quads[i].map(rectify);
    if (!corners.every((point): point is Vec2 => !!point)) return;
    centers.set(node.id, [average(corners.map(point => point[0])) * width, -average(corners.map(point => point[1])) * height]);
  }
  const dimensions = links.map(link => {
    const a = centers.get(link.lowerId)!, b = centers.get(link.upperId)!;
    const dx = (b[0] - a[0]) / width, dy = (b[1] - a[1]) / height;
    const side = Math.abs(dx) >= .4 && Math.abs(dx) <= 1.75 && Math.abs(dy) <= .48;
    const above = Math.abs(dy) >= .4 && Math.abs(dy) <= 1.75 && Math.abs(dx) <= .48;
    if (side === above) return;
    const vertical = above, direction = Math.sign(vertical ? dy : dx);
    const delta: Vec2 = vertical ? [0, height] : [width * direction, 0];
    if (vertical) delta[1] *= direction;
    const contact: Relation = { kind: 'contact', axis: vertical ? 'y' : 'x', lowerId: direction > 0 ? link.lowerId : link.upperId,
      upperId: direction > 0 ? link.upperId : link.lowerId };
    return { ...link, delta, contact };
  });
  if (!dimensions.every(value => value !== undefined)) return;
  for (const member of members) {
    if (positions.has(member.id)) continue;
    positions.set(member.id, centers.get(member.id)!);
    const queue = [member.id];
    for (const id of queue) for (const edge of dimensions) {
      const direction = edge.lowerId === id ? 1 : edge.upperId === id ? -1 : 0;
      if (!direction) continue;
      const next = direction > 0 ? edge.upperId : edge.lowerId, from = positions.get(id)!;
      const at: Vec2 = [from[0] + edge.delta[0] * direction, from[1] + edge.delta[1] * direction];
      const existing = positions.get(next);
      if (existing) {
        if (Math.hypot(existing[0] - at[0], existing[1] - at[1]) > .01) return;
      } else {
        positions.set(next, at);
        queue.push(next);
      }
    }
  }
  const minX = Math.min(...[...positions.values()].map(point => point[0]));
  const minY = Math.min(...[...positions.values()].map(point => point[1]));
  const relative = new Map([...positions].map(([id, p]): [string, Vec2] => [id, [p[0] - minX, p[1] - minY]]));
  return { relative, contacts: dimensions.map(edge => edge.contact), quads, yScale: height / average(quads.map(quad => extent([quad], 1)[1] - extent([quad], 1)[0])) };
}

function primaryPlaneCamera(quad: Quad, origin: Vec3, u: 0 | 2, v: 1 | 2, width: number, length: number,
  approximateVerticalMmPerPx: number): CameraMatrix | undefined {
  // Fit the source's ruler plane in a normalized frame. The other image region remains independently registered.
  const rows: number[][] = [], targets: number[] = [];
  const vertices: Vec2[] = [[0, 0], [1, 0], [1, 1], [0, 1]];
  for (const [i, [x, y]] of quad.entries()) {
    const [a, b] = vertices[i];
    rows.push([a, b, 1, 0, 0, 0, -x * a, -x * b], [0, 0, 0, a, b, 1, -y * a, -y * b]);
    targets.push(x, y);
  }
  const fit = solveProjectionLeastSquares(rows, targets);
  if (!fit || !fit.every(Number.isFinite)) return;
  const values = [fit.slice(0, 3), fit.slice(3, 6), [...fit.slice(6), 1]];
  const camera = values.map(([a, b, c], i) => {
    const row = [0, 0, 0, 0];
    row[u] = a / width;
    row[v] = b / length;
    if (v !== 1 && i === 1 && approximateVerticalMmPerPx > 0) row[1] = -1 / approximateVerticalMmPerPx;
    row[3] = c - origin.reduce((sum, at, axis) => sum + at * row[axis], 0);
    return row;
  }) as CameraMatrix;
  return camera;
}

/** Construct completely scoped, dimensioned groups whose source regions have separate perspective planes. */
export function placeCompoundPhotoGroups(observation: CompoundPhotoPerception, brief: string, imageSize: CompoundPhotoEvidence['imageSize'],
  original?: CompoundPhotoPerception): CompoundPhotoCalibration | undefined {
  const groups = readCompoundGroupDimensions(observation, brief), rows = groups.filter((group): group is Row => group.kind === 'row');
  const units = groups.filter((group): group is Units => group.kind === 'per-unit');
  if (rows.length !== 1 || !units.length) return;
  const row = rows[0], { nodes: observed, relations } = observation.assembly;
  const map = new Map(observed.map(node => [node.id, node])), cover = row.spanNodeId ? map.get(row.spanNodeId) : undefined;
  const rowIds = new Set([...row.nodeIds, ...cover ? [cover.id] : []]);
  const owners = new Map<string, number>();
  for (const [i, ids] of [rowIds, ...units.map(group => group.nodeIds)].entries()) for (const id of ids) {
    if (owners.has(id) || !map.has(id)) return;
    owners.set(id, i);
  }
  if (owners.size !== observed.length) return;
  const contacts = relations.filter((relation): relation is Contact => relation.kind === 'contact');
  if (contacts.some(link => owners.get(link.lowerId) !== owners.get(link.upperId))) return;
  const ground = new Map(relations.flatMap(relation => relation.kind === 'ground' ? [[relation.nodeId, relation.points] as const] : []));
  const unregistered = new Map(original?.assembly.nodes.map(node => [node.id, node]) ?? []);
  const seated = rowLayout(row, row.nodeIds.map(id => map.get(id)!), contacts.filter(link => rowIds.has(link.lowerId) && rowIds.has(link.upperId)),
    unregistered, cover);
  if (!seated) return;
  const nodes: Node[] = [...seated.sections, ...seated.top ? [seated.top] : []], graph: Relation[] = [...seated.contacts];
  const assumptions = ['Раздельные группы восстановлены по своим лицевым плоскостям. Отметка подвеса и совмещение по глубине оценены по компоновке фото.'];
  if (seated.top) assumptions.push('Толщина общей крышки принята по эскизной заготовке.');
  if (!ground.size) assumptions.push('Нулевая отметка соответствует локальной плоскости нижней группы.');
  const rowLeft = Math.min(seated.outside[0][0], seated.outside[3][0]);
  const [rowHead, rowEnd] = seated.outside;
  const rowTopAt = (x: number) => rowHead[1] + (rowEnd[1] - rowHead[1]) *
    Math.max(0, Math.min(1, (x - rowHead[0]) / (rowEnd[0] - rowHead[0])));
  const caseworkDimensions: CompoundCaseworkDimension[] = [];
  const anchors: CompoundPhotoEvidence['anchors'] = [];
  for (const [i, group] of units.entries()) {
    const members = group.nodeIds.map(id => map.get(id)!);
    const layout = unitLayout(group, members, contacts.filter(link => owners.get(link.lowerId) === i + 1));
    if (!layout || members.some(node => ground.has(node.id))) return;
    const [left] = extent(layout.quads, 0);
    const lowest = members.filter(node => layout.relative.get(node.id)![1] < .01);
    const photoGap = average(lowest.flatMap(node => front(node)!.slice(2).map(([x, y]) => rowTopAt(x) - y)));
    if (photoGap <= 0) return;
    const observedOffset = (left - rowLeft) * seated.xScale;
    const boardAllowance = material(furnitureFinish(members[0])).thickness + material(seated.sections[0].block.finishes!.boardMaterial!).thickness;
    const nearAlignment = Math.abs(observedOffset) <= boardAllowance;
    const minX = nearAlignment ? 0 : observedOffset;
    if (nearAlignment && Math.abs(observedOffset) > .1)
      assumptions.push('Близкие левые границы двух групп совмещены в пределах толщины их боковин.');
    const gap = metric(photoGap * Math.sqrt(layout.yScale * seated.yScale));
    const base = metric(seated.height + gap);
    const nearest = members.find(node => layout.relative.get(node.id)![1] === 0)!;
    if (gap >= .2) graph.push({ kind: 'clearance', firstId: seated.top?.id ?? seated.sections[0].id, secondId: nearest.id, axis: 'y', minMm: gap });
    for (const node of members) {
      const [x, y] = layout.relative.get(node.id)!;
      const size = { width: group.widthMm, height: group.heightMm, depth: group.depthMm };
      const shelf = fittedCase(node, unregistered.get(node.id), size.width, size.height, size.depth, [minX + x, base + y, seated.depth - size.depth]);
      if (!shelf) return;
      nodes.push(shelf);
      for (const [axis, worldAxis, edge] of [['width', 0, 0], ['height', 1, 3], ['depth', 2, 1]] as const) {
        caseworkDimensions.push({ nodeId: node.id, axis, valueMm: size[axis], quote: group.quote });
        const plane = node.planes.find(plane => plane.face === (axis === 'depth' ? 'top' : 'front'));
        if (!plane || plane.hidden?.includes(edge) || plane.hidden?.includes((edge + 1) % 4 as typeof edge)) continue;
        const [from, to] = compoundPlaneEdge(plane, edge);
        anchors.push({ nodeId: node.id, face: plane.face, edge, lengthMm: size[axis], quote: group.quote, from, to, worldAxis });
      }
    }
    graph.push(...layout.contacts);
  }
  if (row.nodeIds.some(id => ground.has(id))) for (const id of row.nodeIds) graph.push({ kind: 'ground', nodeId: id });
  const topPlane = cover?.planes.find(plane => plane.face === 'top'), width = row.widthMm!;
  let camera: CameraMatrix | undefined, anchor: ActualAnchor;
  if (seated.top?.kind === 'panel' && topPlane) {
    const z = seated.top.panel.z ?? 0, end = z + seated.top.panel.vSize, y = seated.height;
    const roof: Vec3[] = [[0, y, z], [width, y, z], [width, y, end], [0, y, end]];
    const ground: Vec3[] = [[width, 0, 0], [0, 0, 0]];
    const points = [...roof, ...ground].map((pointMm, i) => ({ id: String(i), pointMm,
      imagePx: i < roof.length ? topPlane.quad[i] : seated.outside[i - 2] }));
    camera = fitPhotoCamera(points, imageSize)?.matrix ?? primaryPlaneCamera(topPlane.quad, roof[0], 0, 2, width, seated.top.panel.vSize, seated.yScale);
    anchor = { nodeId: seated.top.id, face: 'top', edge: 0, lengthMm: width, quote: row.quote, from: topPlane.quad[0], to: topPlane.quad[1] };
    anchors.unshift({ ...anchor, worldAxis: 0 });
  } else {
    const signed = anchors.find(item => item.face === 'front' && item.worldAxis === 0), ruler = signed && map.get(signed.nodeId);
    const corners = ruler && front(ruler), owner = ruler && nodes.find(node => node.kind === 'casework' && node.id === ruler.id);
    if (!signed || !corners || owner?.kind !== 'casework') return;
    const { x, y = 0, z = 0, height, width } = owner.block;
    anchor = signed;
    camera = primaryPlaneCamera(corners, [x, y + height, z], 0, 1, width, -height, seated.yScale);
  }
  if (!camera) return;
  const regions = observed.map(node => ({ nodeId: node.id, kind: node.kind,
    loops: [...(node.regions?.filter(region => region.image === observation.assembly.image).map(region => region.polygon) ?? []),
      ...node.planes.filter(plane => !plane.hidden?.length).map(plane => [...plane.quad])], facadeKinds: node.facades?.map(face => face.kind),
    groundPoints: ground.get(node.id) }));
  return { input: { name: observation.subject.slice(0, 140), nodes, relations: graph, assumptions,
    ...(seated.top && { anchor: { nodeId: seated.top.id, segmentIndex: 0, lengthMm: width } }) },
  evidence: { image: observation.assembly.image, imageSize, camera, regions, anchor, anchors, writtenGroups: groups, assumptions, caseworkDimensions } };
}

export async function placeCompoundPhotoGroupsFromPixels(observation: CompoundPhotoPerception, brief: string,
  imageSize: CompoundPhotoEvidence['imageSize'], bytes: Buffer, original?: CompoundPhotoPerception) {
  const groups = readCompoundGroupDimensions(observation, brief);
  if (!groups.some(group => group.kind === 'row') || !groups.some(group => group.kind === 'per-unit')) return;
  const measured = await readCompoundGroupPixels(observation, groups, bytes, imageSize);
  const prior = original && original !== observation ? await readCompoundGroupPixels(original, groups, bytes, imageSize) : undefined;
  return placeCompoundPhotoGroups(measured, brief, imageSize, prior) ?? (prior && placeCompoundPhotoGroups(prior, brief, imageSize));
}
