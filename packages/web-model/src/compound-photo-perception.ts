import { z } from 'zod';
import { explicitEnvelope } from './dimensions.js';
import type { FastImageSize } from './fast-perception.js';
import type { PhotoDimensionPerception } from './photo-dimension-perception.js';
import { literalPanelDimensions, literalReferenceAxes, namedReferenceDimensions, quotedLengthMm, referenceMeasurementClauses,
  unambiguousReferenceHeight, unambiguousReferenceLength,
  type PanelReferenceAxis } from './reference-measurements.js';

const key = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u);
const caption = z.string().trim().min(1).max(140);
const image = z.number().int().positive();
const px = z.number().finite().nonnegative();
const point = z.tuple([px, px]);
const segment = z.tuple([point, point]);
const quad = z.tuple([point, point, point, point]);
const polygon = z.array(point).min(3).max(48);
const edgeIndex = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);
const verticalFace = z.enum(['front', 'left', 'right']);
const face = z.enum(['top', ...verticalFace.options]);

const plane = z.object({ face, quad, hidden: z.array(edgeIndex).max(3).optional() }).strict();
const profile = z.object({ face: verticalFace, polygon, cutouts: z.array(polygon).max(8).optional(), thicknessEdge: segment.optional() }).strict();
const cylinder = z.object({ top: point, bottom: point, topDiameter: segment.optional(), bottomDiameter: segment.optional() }).strict()
  .refine(value => value.topDiameter || value.bottomDiameter);
const region = z.object({ image, polygon }).strict();
const finish = z.object({ kind: z.enum(['wood', 'board', 'metal', 'paint', 'glass', 'fabric', 'unknown']),
  description: caption.optional(), color: z.string().regex(/^#[a-f0-9]{6}$/iu).optional() }).strict();
const facade = z.object({ id: key, kind: z.enum(['door', 'drawer', 'fixed', 'open', 'flap', 'mirror']), quad,
  finish: finish.optional(), pull: z.object({ kind: z.enum(['bar', 'edge', 'recessed']), edge: segment }).strict().optional(),
  inferredDoor: z.literal(true).optional() }).strict();
const shelf = z.object({ faceId: key, edge: segment }).strict();
const photoBrace = z.object({ source: z.literal('raster'), supportId: key, worktopId: key,
  endpoints: segment, widthPx: px.positive() }).strict();
const apronJunction = z.object({ supportId: key, side: z.enum(['left', 'right']), point }).strict();
const node = z.object({ id: key, name: caption, kind: z.enum(['worktop', 'screen', 'support', 'panel', 'casework']),
  planes: z.array(plane).max(4).default([]), profile: profile.optional(), cylinder: cylinder.optional(), regions: z.array(region).max(12).optional(),
  finish, facades: z.array(facade).max(48).optional(), shelves: z.array(shelf).max(24).optional(),
  braces: z.array(photoBrace).max(4).optional(), apronJunctions: z.array(apronJunction).max(2).optional() }).strict();
const relation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('contact'), lowerId: key, upperId: key, axis: z.enum(['x', 'y', 'z']).optional(), point: point.optional(),
    visibleBearing: segment.optional() }).strict(),
  z.object({ kind: z.literal('ground'), nodeId: key, points: z.array(point).min(1).max(4).optional() }).strict(),
]);
const anchor = z.object({ nodeId: key, face, edge: edgeIndex, lengthMm: z.number().finite().positive().max(12000), quote: caption }).strict();

export const compoundPhotoAssemblySchema = z.object({ image, nodes: z.array(node).min(2).max(24), relations: z.array(relation).max(48),
  anchor: anchor.optional(), anchors: z.array(anchor).max(12).optional() }).strict();

export type CompoundPhotoPerception = Extract<PhotoDimensionPerception, { kind: 'compound' }>;
export type CompoundPhotoNode = z.infer<typeof node>;
export type CompoundPhotoPlane = z.infer<typeof plane>;
export type CompoundPhotoAnchor = z.infer<typeof anchor>;
export type CompoundPhotoBrace = z.infer<typeof photoBrace>;
export type CompoundPanelDimension = { nodeId: string; axis: PanelReferenceAxis; valueMm: number; quote: string };
export type CompoundCaseworkDimension = { nodeId: string; axis: 'width' | 'height' | 'depth'; valueMm: number; quote: string };
export type CompoundSupportDimension = { nodeId: string; axis: 'height' | 'diameter'; valueMm: number; quote: string };
export type CompoundDeskDimension = { nodeId: string; axis: 'length' | 'height' | 'depth'; valueMm: number; quote: string };
export type CompoundPhotoPoint = z.infer<typeof point>;
export type CompoundPhotoRelation = z.infer<typeof relation>;

export class CompoundPhotoInputError extends Error {
  constructor(readonly field: string) { super('Invalid compound photo observation'); }
}

function bend(a: CompoundPhotoPoint, b: CompoundPhotoPoint, c: CompoundPhotoPoint) {
  return (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
}

export function compoundPhotoQuad(points: readonly CompoundPhotoPoint[]) {
  const turns = points.map((a, i) => bend(a, points[(i + 1) % 4], points[(i + 2) % 4]));
  return turns.every(turn => turn > 1) || turns.every(turn => turn < -1);
}

export function compoundPlaneEdge(plane: CompoundPhotoPlane, index: 0 | 1 | 2 | 3): [CompoundPhotoPoint, CompoundPhotoPoint] {
  return [plane.quad[index], plane.quad[(index + 1) % 4]];
}

const coordinateSpace = z.enum(['pixels', 'normalized-1', 'normalized-1000']);

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }

function number(value: unknown) {
  return typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+(?:\.\d+)?$/u.test(value.trim()) ? Number(value) : undefined;
}

function inputPoint(value: unknown) {
  const box = object(value);
  const parts = Array.isArray(value) ? value : [box.x, box.y];
  return parts.map(number);
}

function accepted<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function inputList<T>(value: unknown, read: (item: unknown) => T | undefined) {
  return list(value).flatMap(item => {
    const parsed = read(item);
    return parsed === undefined ? [] : [parsed];
  });
}

const nodeKinds: Record<string, CompoundPhotoNode['kind']> = { tabletop: 'worktop', countertop: 'worktop', desktop: 'worktop',
  leg: 'support', brace: 'support', upright: 'support', apron: 'screen', rail: 'screen', 'modesty-panel': 'screen',
  board: 'panel', member: 'panel', cabinet: 'casework', credenza: 'casework', pedestal: 'casework', cupboard: 'casework' };
const faceKinds: Record<string, z.infer<typeof face>> = { 'top-face': 'top', 'front-face': 'front', 'left-side': 'left', 'right-side': 'right', end: 'left' };
const finishKinds: Record<string, z.infer<typeof finish>['kind']> = { veneer: 'wood', timber: 'wood', laminate: 'board',
  mdf: 'board', mfc: 'board', steel: 'metal', aluminium: 'metal', aluminum: 'metal' };

function label(value: unknown) { return typeof value === 'string' ? value.toLowerCase().trim().replaceAll('_', '-') : ''; }

function inputFace(value: unknown) {
  const name = label(value);
  return faceKinds[name] ?? name;
}

function inputFinish(value: unknown) {
  const row = object(value), name = label(row.kind ?? value), color = accepted(finish.shape.color, row.color);
  const description = accepted(caption, row.description ?? (typeof value === 'string' ? value : undefined));
  const kind = accepted(finish.shape.kind, finishKinds[name] ?? name) ?? 'unknown';
  return { kind, color, description };
}

function inputQuad(value: unknown, face: unknown) {
  const row = object(value);
  const keys = face === 'top' ? ['frontLeft','frontRight','backRight','backLeft'] : face === 'left' || face === 'right' ?
    ['frontTop','backTop','backBottom','frontBottom'] : ['topLeft','topRight','bottomRight','bottomLeft'];
  return (Array.isArray(value) ? value : keys.map(key => row[key])).map(inputPoint);
}

function inputAnchor(value: unknown, resolveNode: (value: unknown) => string | undefined) {
  const row = object(value);
  return accepted(anchor, { nodeId: resolveNode(row.nodeId), face: inputFace(row.face), edge: number(row.edge),
    lengthMm: number(row.lengthMm ?? row.mm ?? row.valueMm), quote: row.quote });
}

function photoIdentifiers(fields: Record<string, unknown>[], prefix: string) {
  const literal = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  const labels = fields.map(field => literal(field.id));
  const reserved = new Set(labels.filter(label => key.safeParse(label).success));
  const used = new Set<string>();
  const aliases = new Map<string, string[]>();
  const ids = labels.map((label, index) => {
    let id = label;
    if (!reserved.has(id) || used.has(id)) {
      const generated = `${prefix}-${index + 1}`;
      id = generated;
      for (let attempt = 2; reserved.has(id) || used.has(id); attempt++) id = `${generated}-${attempt}`;
    }
    used.add(id);
    if (label) aliases.set(label, [...(aliases.get(label) ?? []), id]);
    return id;
  });
  const candidates = (value: unknown) => aliases.get(literal(value)) ?? [];
  return { ids, candidates, resolve: (value: unknown) => {
    const matches = candidates(value);
    return matches.length === 1 ? matches[0] : undefined;
  } };
}

function shelfOwningFacade(fields: { id: string; kind: string; quad: unknown }[], endpoints: CompoundPhotoPoint[]) {
  const candidates = fields.filter(field => {
    const corners = field.kind === 'open' && accepted(quad, field.quad);
    return corners && endpoints.every(endpoint => {
      const turns = corners.map((corner, index) => bend(corner, corners[(index + 1) % 4], endpoint));
      return turns.every(turn => turn >= 0) || turns.every(turn => turn <= 0);
    });
  });
  return candidates.length === 1 ? candidates[0].id : undefined;
}

function compoundPhotoWire(raw: unknown) {
  const root = object(raw);
  const rows = list(root.nodes).map(object), nodeIds = photoIdentifiers(rows, 'component');
  const nodes = rows.map((row, nodeIndex) => {
    const name = label(row.kind);
    const planes = inputList(row.planes, value => {
      const raw = object(value), face = inputFace(raw.face);
      return accepted(plane, { face, quad: inputQuad(raw.quad, face), hidden: inputList(raw.hidden, item => accepted(edgeIndex, number(item))) });
    });
    const body = object(row.profile), pipe = object(row.cylinder);
    const fields = list(row.facades ?? row.faces).map(object);
    const identifiers = photoIdentifiers(fields, 'facade');
    const facades = fields.map((field, index) => {
      const pull = object(field.pull);
      const name = label(field.kind), kind = name === 'drawers' ? 'drawer' : name === 'doors' ? 'door' : name === 'niche' ? 'open' : name;
      return { id: identifiers.ids[index], kind, quad: inputQuad(field.quad, 'front'),
        finish: field.finish == null ? undefined : inputFinish(field.finish),
        pull: accepted(facade.shape.pull, { kind: label(pull.kind), edge: list(pull.edge).map(inputPoint) }) };
    });
    return { id: nodeIds.ids[nodeIndex], name: row.name, kind: nodeKinds[name] ?? name, finish: inputFinish(row.finish), planes,
      profile: accepted(profile, { face: inputFace(body.face), polygon: list(body.polygon).map(inputPoint),
        cutouts: inputList(body.cutouts, value => accepted(polygon, list(value).map(inputPoint))),
        thicknessEdge: accepted(segment, list(body.thicknessEdge).map(inputPoint)) }),
      cylinder: accepted(cylinder, { top: inputPoint(pipe.top), bottom: inputPoint(pipe.bottom),
        topDiameter: accepted(segment, list(pipe.topDiameter).map(inputPoint)),
        bottomDiameter: accepted(segment, list(pipe.bottomDiameter).map(inputPoint)) }),
      regions: inputList(row.regions, value => {
        const item = object(value);
        return accepted(region, { image: number(item.image), polygon: list(item.polygon).map(inputPoint) });
      }),
      facades: facades.length ? facades : undefined,
      shelves: inputList(row.shelves, value => {
        const item = object(value);
        const edge = accepted(segment, list(item.edge).map(inputPoint));
        if (!edge) return;
        const declared = identifiers.resolve(item.faceId);
        const faceId = facades.some(field => field.id === declared && field.kind === 'open') ? declared : shelfOwningFacade(facades, edge);
        return accepted(shelf, { faceId, edge });
      }) };
  });
  function linkedNodes(value: unknown, at: CompoundPhotoPoint | undefined, datum: 'top' | 'bottom' | 'contact') {
    const ids = nodeIds.candidates(value);
    if (ids.length <= 1) return ids;
    const matching = nodes.filter(node => ids.includes(node.id));
    if (!at) return matching.every(node => node.kind === 'support') ? ids : [];
    const distances = matching.flatMap(node => {
      const profile = node.profile?.polygon ?? [], corners = node.planes.flatMap(plane => plane.quad);
      const landmarks = node.cylinder && datum !== 'contact' ? [node.cylinder[datum]] : [...profile, ...corners];
      if (!landmarks.length) return [];
      const distance = Math.min(...landmarks.map(([x,y]) => Math.hypot(at[0] - x, at[1] - y)));
      return [{ id: node.id, distance }];
    }).sort((a,b) => a.distance - b.distance);
    return distances.length && (distances.length === 1 || distances[1].distance > distances[0].distance * 1.3)
      ? [distances[0].id] : [];
  }
  const relations = list(root.relations).flatMap(value => {
    const item = object(value), kind = label(item.kind);
    if (kind === 'ground') {
      const points = accepted(z.array(point).min(1).max(4), list(item.points).map(inputPoint));
      if (points && nodeIds.candidates(item.nodeId).length > 1) {
        const byNode = new Map<string, CompoundPhotoPoint[]>();
        for (const mark of points) for (const id of linkedNodes(item.nodeId, mark, 'bottom'))
          byNode.set(id, [...(byNode.get(id) ?? []), mark]);
        return [...byNode].map(([nodeId, points]) => accepted(relation, { kind, nodeId, points })).filter(item => item !== undefined);
      }
      const ids = linkedNodes(item.nodeId, points?.[0], 'bottom');
      return inputList(ids, nodeId => accepted(relation, { kind, nodeId, points }));
    }
    const witness = accepted(point, inputPoint(item.point));
    const lower = linkedNodes(item.lowerId, witness, 'top'), upper = linkedNodes(item.upperId, witness, 'contact');
    if (lower.length > 1 && upper.length > 1) return [];
    const axis = accepted(z.enum(['x', 'y', 'z']), label(item.axis));
    const visibleBearing = accepted(segment, list(item.visibleBearing).map(inputPoint));
    return lower.flatMap(lowerId => upper.filter(upperId => upperId !== lowerId).map(upperId =>
      accepted(relation, { kind, lowerId, upperId, axis, point: witness, visibleBearing }))).filter(item => item !== undefined);
  });
  const ruler = (value: unknown) => inputAnchor(value, nodeIds.resolve);
  return { image: number(root.image), nodes, relations, anchor: ruler(root.anchor), anchors: inputList(root.anchors, ruler) };
}

function nodePoints(node: CompoundPhotoNode) {
  return [...node.planes.flatMap(plane => plane.quad), ...(node.profile?.polygon ?? []), ...(node.profile?.thicknessEdge ?? []),
    ...(node.profile?.cutouts?.flat() ?? []), ...(node.cylinder ? [node.cylinder.top, node.cylinder.bottom,
      ...(node.cylinder.topDiameter ?? []), ...(node.cylinder.bottomDiameter ?? [])] : []),
    ...(node.facades?.flatMap(face => [...face.quad, ...(face.pull?.edge ?? [])]) ?? []), ...(node.shelves?.flatMap(shelf => shelf.edge) ?? [])];
}

/** Transform the provider's observation once into the original attachment's pixel frame. */
export function normalizeCompoundPhotoAssembly(raw: unknown, space: unknown, sizes: readonly FastImageSize[]) {
  const wire = compoundPhotoWire(raw);
  // A lone original fixes the main view even if the provider misnumbers it.
  // Separately numbered regions still have to match an actual attachment.
  const result = compoundPhotoAssemblySchema.safeParse(sizes.length === 1 ? { ...wire, image: 1 } : wire);
  if (!result.success) throw new CompoundPhotoInputError(['assembly', ...result.error.issues[0].path].join('.'));
  const assembly = result.data;
  const grid = accepted(coordinateSpace, space);
  const primary = sizes[assembly.image - 1];
  if (!primary) throw new CompoundPhotoInputError('assembly.image');
  const mainPoints = [...assembly.nodes.flatMap(nodePoints), ...assembly.relations.flatMap(relation => relation.kind === 'ground'
    ? relation.points ?? [] : [...(relation.point ? [relation.point] : []), ...(relation.visibleBearing ?? [])])];
  const grids = new Map<number, number | undefined>();
  for (const [index, size] of sizes.entries()) {
    const number = index + 1;
    const points = [...number === assembly.image ? mainPoints : [], ...assembly.nodes.flatMap(node =>
      node.regions?.flatMap(region => region.image === number ? region.polygon : []) ?? [])];
    // A processor can report the declared grid and still return native pixels. Switch the whole view together.
    const all = (maxX: number, maxY: number) => points.every(([x, y]) => x <= maxX && y <= maxY);
    const fractional = points.some(([x, y]) => x > 0 && x < 1 || y > 0 && y < 1) && all(1, 1);
    const compact = !grid && Math.max(size.width, size.height) >= 1400 && points.some(([x,y]) => Math.max(x,y) >= 650);
    const divisor = fractional || grid === 'normalized-1' && all(1, 1) ? 1 :
      (grid === 'normalized-1000' || !grid && (!all(size.width, size.height) || compact)) && all(1000, 1000) ? 1000 : undefined;
    if (!divisor && !all(size.width, size.height)) throw new CompoundPhotoInputError('coordinateSpace');
    grids.set(number, divisor);
  }
  const convert = (value: CompoundPhotoPoint, image = assembly.image): CompoundPhotoPoint => {
    const size = sizes[image - 1], divisor = grids.get(image);
    if (!size) throw new CompoundPhotoInputError('assembly.nodes.regions.image');
    return divisor ? [value[0] * size.width / divisor, value[1] * size.height / divisor] : value;
  };
  const boxAt = (value: z.infer<typeof quad>) => value.map(p => convert(p)) as typeof value;
  const lineAt = (value: z.infer<typeof segment>) => value.map(p => convert(p)) as typeof value;
  const ids = new Set(assembly.nodes.map(node => node.id));
  if (ids.size !== assembly.nodes.length) throw new CompoundPhotoInputError('assembly.nodes.id');
  for (const [i, node] of assembly.nodes.entries()) {
    const path = 'assembly.nodes.' + i;
    if (new Set(node.planes.map(plane => plane.face)).size !== node.planes.length || !node.planes.length && !node.profile && !node.cylinder)
      throw new CompoundPhotoInputError(path + '.planes');
    for (const plane of node.planes) {
      plane.quad = boxAt(plane.quad);
    }
    node.planes = node.planes.filter(plane => compoundPhotoQuad(plane.quad));
    if (node.kind === 'worktop' && !node.planes.some(plane => plane.face === 'top') || !node.planes.length && !node.profile && !node.cylinder)
      throw new CompoundPhotoInputError(path + '.planes');
    if (node.profile) {
      node.profile.polygon = node.profile.polygon.map(p => convert(p));
      node.profile.cutouts = node.profile.cutouts?.map(loop => loop.map(p => convert(p)));
      if (node.profile.thicknessEdge) node.profile.thicknessEdge = lineAt(node.profile.thicknessEdge);
    }
    if (node.cylinder) {
      node.cylinder.top = convert(node.cylinder.top);
      node.cylinder.bottom = convert(node.cylinder.bottom);
      if (node.cylinder.topDiameter) node.cylinder.topDiameter = lineAt(node.cylinder.topDiameter);
      if (node.cylinder.bottomDiameter) node.cylinder.bottomDiameter = lineAt(node.cylinder.bottomDiameter);
    }
    for (const region of node.regions ?? []) region.polygon = region.polygon.map(p => convert(p, region.image));
    if (node.kind === 'casework' && (!node.planes.some(plane => plane.face === 'front') || !node.facades?.length))
      throw new CompoundPhotoInputError(path + '.facades');
    const facadeIds = new Set(node.facades?.map(face => face.id));
    if (facadeIds.size !== (node.facades?.length ?? 0)) throw new CompoundPhotoInputError(path + '.facades.id');
    for (const [j, face] of (node.facades ?? []).entries()) {
      face.quad = boxAt(face.quad);
      if (!compoundPhotoQuad(face.quad)) throw new CompoundPhotoInputError(path + '.facades.' + j + '.quad');
      if (face.pull) face.pull.edge = lineAt(face.pull.edge);
    }
    node.shelves = node.shelves?.filter(shelf => node.facades?.some(face => face.id === shelf.faceId && face.kind === 'open'));
    for (const shelf of node.shelves ?? []) shelf.edge = lineAt(shelf.edge);
  }
  for (const [i, relation] of assembly.relations.entries()) {
    if (relation.kind === 'ground') {
      if (!ids.has(relation.nodeId)) throw new CompoundPhotoInputError('assembly.relations.' + i + '.nodeId');
      relation.points = relation.points?.map(p => convert(p));
    } else {
      if (relation.lowerId === relation.upperId || !ids.has(relation.lowerId) || !ids.has(relation.upperId))
        throw new CompoundPhotoInputError('assembly.relations.' + i + '.lowerId');
      if (relation.point) relation.point = convert(relation.point);
      if (relation.visibleBearing) relation.visibleBearing = lineAt(relation.visibleBearing);
      const namedLower = assembly.nodes.find(node => node.id === relation.lowerId)!;
      const namedUpper = assembly.nodes.find(node => node.id === relation.upperId)!;
      if (namedLower.kind === 'worktop' && (namedUpper.kind === 'support' || namedUpper.kind === 'screen' || namedUpper.kind === 'casework')) {
        const plate = namedLower.planes.find(plane => plane.face === 'top');
        const other = namedUpper.planes.find(plane => plane.face === 'front');
        const ground = assembly.relations.some(link => link.kind === 'ground' && link.nodeId === namedUpper.id);
        const below = plate && other && Math.min(other.quad[2][1], other.quad[3][1]) > Math.max(...plate.quad.map(p => p[1])) + 12;
        if (namedUpper.kind === 'screen' || ground && below) {
          relation.lowerId = namedUpper.id;
          relation.upperId = namedLower.id;
        }
      }
      if (assembly.nodes.some(node => node.id === relation.upperId && node.kind === 'worktop')) relation.axis = 'y';
    }
  }
  assembly.relations = assembly.relations.filter((relation, index) => !assembly.relations.slice(0, index).some(existing => relation.kind === 'ground'
    ? existing.kind === 'ground' && relation.nodeId === existing.nodeId
    : existing.kind === 'contact' && relation.lowerId === existing.lowerId && relation.upperId === existing.upperId &&
      (relation.axis ?? 'y') === (existing.axis ?? 'y')));
  for (const node of assembly.nodes) {
    if (node.kind !== 'panel' || !node.planes.some(plane => plane.face === 'front') || node.planes.some(plane => plane.face === 'top')) continue;
    const joints = assembly.relations.filter(link => link.kind === 'contact' && (link.lowerId === node.id || link.upperId === node.id));
    const underWorktop = joints.some(link => link.kind === 'contact' && link.lowerId === node.id && (link.axis ?? 'y') === 'y' &&
      assembly.nodes.some(host => host.id === link.upperId && host.kind === 'worktop'));
    const sideJoints = joints.some(link => link.kind === 'contact' && (link.axis === 'x' || link.axis === 'z') &&
      assembly.nodes.some(host => (host.id === link.lowerId || host.id === link.upperId) && (host.kind === 'support' || host.kind === 'casework')));
    if (underWorktop && (sideJoints || /подстольн|царг|экран|модест|apron|modesty/iu.test(node.name))) node.kind = 'screen';
  }
  const hasVisibleEdge = (anchor: CompoundPhotoAnchor) => {
    const owner = assembly.nodes.find(node => node.id === anchor.nodeId);
    const plane = owner?.planes.find(plane => plane.face === anchor.face);
    return !!plane && !plane.hidden?.includes(anchor.edge) && !plane.hidden?.includes((anchor.edge + 1) % 4 as typeof anchor.edge);
  };
  // A hidden or missing edge is unusable as a ruler. Keep the recognition and bind written sizes to the remaining visible edges.
  if (assembly.anchor && !hasVisibleEdge(assembly.anchor)) assembly.anchor = undefined;
  assembly.anchors = assembly.anchors?.filter(hasVisibleEdge);
  return assembly;
}

export function compoundPhotoAnchors(assembly: CompoundPhotoPerception['assembly']) {
  const all = [...assembly.anchor ? [assembly.anchor] : [], ...assembly.anchors ?? []];
  return all.filter((anchor, index) => all.findIndex(other => other.nodeId === anchor.nodeId && other.face === anchor.face &&
    other.edge === anchor.edge && other.lengthMm === anchor.lengthMm && other.quote === anchor.quote) === index);
}

const length = /(?<!\p{L})(?:длин\p{L}*|length)(?!\p{L})/iu;
const width = /(?<!\p{L})(?:ширин\p{L}*|width)(?!\p{L})/iu;
const height = /(?<!\p{L})(?:высот\p{L}*|height)(?!\p{L})/iu;
const depth = /(?<!\p{L})(?:глубин\p{L}*|depth)(?!\p{L})/iu;
const worktopNoun = /(?<!\p{L})(?:столешниц\p{L}*|tabletop|worktop|desktop)(?!\p{L})/iu;

export function compoundAnchorAxis(anchor: CompoundPhotoAnchor) {
  const across = anchor.edge % 2 === 0;
  if (anchor.face === 'top') return across ? 'width' : 'depth';
  return across ? anchor.face === 'front' ? 'width' : 'depth' : 'height';
}

function matchesNodeName(owner: CompoundPhotoNode, text: string) {
  const identity = owner.name.toLowerCase().split(/\s+(?:на|под|перед|над|рядом с|возле|с|со|with|under|next to)\s+/u, 1)[0];
  const nouns = identity.match(/\p{L}{3,}/gu) ?? [];
  const names = nouns.filter(word => !/(?:ый|ая|ое|ые|ный|ная)$/u.test(word));
  return names.some(word => {
    const stem = word.replace(/(?:ами|ями|ом|ем|ой|ей|а|я|ы|и|у|ю|е|ь)$/u, '');
    return stem.length >= 3 && new RegExp(`(?<!\\p{L})${stem}\\p{L}{0,3}(?!\\p{L})`, 'u').test(text);
  }) || owner.kind === 'worktop' && worktopNoun.test(text);
}

const nodeName = (value: string) => value.normalize('NFKC').toLowerCase().split(/\s+(?:на|под|перед|над|рядом с|возле|с|со|with|under|next to)\s+/u, 1)[0];
const roots = (value: string) => (value.match(/\p{L}{3,}/gu) ?? []).map(word => word.replace(
  /(?:ого|его|ому|ему|ыми|ими|ами|ями|ый|ий|ая|яя|ое|ее|ую|юю|ые|ие|ых|их|ой|ей|ом|ем|а|я|ы|и|у|ю|е|ь)$/u, ''));

function dimensionOwner(nodes: readonly CompoundPhotoNode[], clause: string) {
  const prefix = nodeName(clause.split(/\d/u, 1)[0]);
  const options = nodes.filter(node => (node.kind === 'worktop' || node.kind === 'casework') && matchesNodeName(node, prefix));
  if (options.length === 1) return options[0];
  if (!options.length) return;
  const words = new Set(roots(prefix));
  const labels = options.map(node => ({ node, label: new Set(roots(nodeName(node.name))) }));
  const scores = labels.map(candidate => ({ ...candidate, score: [...candidate.label].filter(word => word.length >= 3 && words.has(word) &&
    labels.every(other => other === candidate || !other.label.has(word))).length })).sort((a, b) => b.score - a.score);
  return scores[0].score > scores[1].score ? scores[0].node : undefined;
}

const cabinetNoun = String.raw`(?:шкаф(?:а|у|е|ом|ы|ов|ам|ами|ах)?|(?:cabinet|cupboard|wardrobe)s?)`;
const pluralCabinet = String.raw`(?:шкаф(?:ы|ов|ам|ами|ах)|(?:cabinet|cupboard|wardrobe)s)`;
const countedCabinets = String.raw`(?:об(?:а|е|оих|оим|оими)|дв(?:а|е|ух|ум|умя)|both|two|[2-9]|1\d|2[0-4])`;
const allCabinets = String.raw`(?:вс(?:е|ех|ем|еми)|кажд\p{L}*|all|each|every)`;
const cabinetSelector = `(?:${countedCabinets}|${allCabinets})`;
const determiner = String.raw`(?:(?:эти(?:х|м|ми)?|the|these)\s+)?`;
const cabinetQualifier = String.raw`(?:[а-я]+(?:ых|их|ые|ие|ого|его|ый|ий)|upper|lower|left|right|mounted|freestanding)`;
const qualifier = `(?:${cabinetQualifier}\\s+)?`;
const cabinetGroup = `${determiner}(?:${cabinetSelector}\\s+(?:of\\s+)?${determiner}${qualifier}${cabinetNoun}|${qualifier}${pluralCabinet})`;
const groupHeightHeading = new RegExp(String.raw`^(?:(?:полная|наружная|overall|общая|суммарная|combined|total|(?:примерн|приблизительн|ориентировочн|approx)\p{L}*)\s+)?(?:высот\p{L}*|height\s+of)\s+(${cabinetGroup})(?!\p{L})`, 'iu');
const cabinetGroupHeading = new RegExp(String.raw`^(?:(?:создай(?:те)?|сделай(?:те)?|построй(?:те)?|спроектируй(?:те)?|изготовь(?:те)?|create|build|model)\s+(?:(?:мне|нам|модель|a model of)\s+)*)?(?:(?:у|для|for)\s+)?(${cabinetGroup})(?!\p{L})`, 'iu');
const cabinetName = new RegExp(String.raw`(?<!\p{L})${cabinetNoun}(?!\p{L})`, 'iu');
const otherCasework = /(?<!\p{L})(?:тумб\p{L}*|комод\p{L}*|стеллаж\p{L}*|консол\p{L}*|(?:sideboard|credenza|pedestal|dresser|bookcase)s?|shelving)(?!\p{L})/iu;
const cabinetSelection = new RegExp(String.raw`^${determiner}(${cabinetSelector})\s+(?:of\s+)?${determiner}`, 'iu');
const cabinetCount = new RegExp(`^${countedCabinets}$`, 'iu');
const selectedCabinetQualifier = new RegExp(String.raw`^(${cabinetQualifier})\s+${cabinetNoun}(?!\p{L})`, 'iu');
const sameHeight = /(?<!\p{L})(?:одной\s+высоты|одинаков\p{L}*\s+(?:по\s+)?высот\p{L}*|same\s+height|equal\s+height)(?!\p{L})/iu;
const combinedHeight = /(?<!\p{L})(?:общ\p{L}*|суммарн\p{L}*|combined|total)\s+(?:высот\p{L}*|height)(?!\p{L})/iu;
const bareHeight = /^(?:высота|height)\s*(?:[:=–—-]\s*)?\d/iu;
const cabinetHeightDatumOwner = `(?:\\s+(?:${cabinetNoun}|корпуса|корпусов))?`;
const cabinetHeightDatums = new RegExp(String.raw`(?<!\p{L})от\s+(?:нижн(?:ей|его)(?:\s+(?:точки|кромки|грани|края))?|низа|основания)${cabinetHeightDatumOwner}\s+до\s+(?:верхн(?:ей|его)\s+(?:точки|кромки|грани|края)|верха)${cabinetHeightDatumOwner}(?!\p{L})(?=\s*(?:$|[-–—:=,.)]|\d))`, 'iu');
const heightHeadingTail = /^\s*(?:$|[-–—:=,]|\d|(?:равн\p{L}*|составля\p{L}*|is|are)(?!\p{L}))/iu;
const groupHeadingTail = /^\s*(?:$|[-–—:=,]|\d|по\s|высот|имеют|одной|одинаков|от\s|(?:на|с|со)\s+(?:фото|снимк|изображени)|height|have|share|are)/iu;

type CabinetGroupScope = { selected: boolean; count?: number; qualifier?: string };
type CaseworkMeasurementClause = { quote: string; scope?: CabinetGroupScope; valueMm?: number };

function cabinetGroupScope(phrase: string): CabinetGroupScope {
  const selection = cabinetSelection.exec(phrase);
  const rest = phrase.slice(selection?.[0].length ?? 0).replace(new RegExp(`^${determiner}`, 'iu'), '');
  const qualifier = selectedCabinetQualifier.exec(rest)?.[1].toLowerCase();
  const term = selection?.[1];
  const count = term && cabinetCount.test(term) ? Number(term) || 2 : undefined;
  return { selected: !!term || !!qualifier, count, qualifier };
}

function caseworkMeasurementClauses(brief: string): CaseworkMeasurementClause[] {
  const clauses = referenceMeasurementClauses(brief).map(clause => clause.trim()).filter(Boolean);
  const headings = clauses.map(quote => {
    const axis = groupHeightHeading.exec(quote);
    const heading = axis ?? cabinetGroupHeading.exec(quote);
    if (!heading) return;
    const tail = quote.slice(heading[0].length);
    return { phrase: heading[1], scope: cabinetGroupScope(heading[1]), usable: (axis ? heightHeadingTail : groupHeadingTail).test(tail) };
  });
  let selection: CabinetGroupScope | undefined;
  return clauses.map((quote, i) => {
    const heading = headings[i], next = headings[i + 1], previous = headings[i - 1];
    if (heading?.usable && heading.scope.selected) selection = heading.scope;
    const datums = cabinetHeightDatums.test(quote);
    const clarification = next?.usable && sameHeight.test(clauses[i + 1]) ? next.scope : undefined;
    let scope: CabinetGroupScope | undefined;
    if (heading) scope = heading.scope.selected ? heading.scope : selection ?? heading.scope;
    else if (datums) scope = clarification ?? (previous?.usable ? previous.scope : undefined);
    else if (previous?.usable && bareHeight.test(quote)) scope = previous.scope;
    if (!scope || quote.length > 140 || heading && !heading.usable || combinedHeight.test(quote)) return { quote, scope };
    const measurement = heading ? quote.replace(heading.phrase, 'шкафов') : quote;
    const valueMm = datums ? unambiguousReferenceLength(measurement) : unambiguousReferenceHeight(measurement);
    return { quote, scope, valueMm };
  });
}

function caseworkHeightOwners(nodes: readonly CompoundPhotoNode[], scope: CabinetGroupScope) {
  const qualifier = scope.qualifier && roots(scope.qualifier)[0];
  const eligible = nodes.filter(node => node.kind === 'casework' && (!qualifier || roots(nodeName(node.name)).includes(qualifier)));
  const named = eligible.filter(node => cabinetName.test(nodeName(node.name)));
  if (scope.count === undefined) return named.length >= 2 ? named : [];
  if (named.length === scope.count) return named;
  if (named.length > scope.count) return [];
  // A functional label can omit the furniture noun. The explicit count must exhaust the eligible observed pieces.
  const candidates = eligible.filter(node => named.includes(node) || !otherCasework.test(nodeName(node.name)));
  return candidates.length === scope.count ? candidates : [];
}

function visiblyLongWorktop(owner: CompoundPhotoNode) {
  const top = owner.planes.find(plane => plane.face === 'top');
  if (!top) return false;
  const lengths = ([0, 1, 2, 3] as const).map(i => {
    const [a, b] = compoundPlaneEdge(top, i);
    return Math.hypot(a[0] - b[0], a[1] - b[1]);
  });
  return Math.min(lengths[0], lengths[2]) > Math.max(lengths[1], lengths[3]) * 1.35;
}

function unqualifiedWorktopLength(owner: CompoundPhotoNode, nodes: readonly CompoundPhotoNode[], quote: string) {
  if (nodes.filter(node => node.kind === 'worktop').length !== 1 || !visiblyLongWorktop(owner)) return;
  const statement = /(?<!\p{L})(?:размер\s+(?:\p{L}+\s+){0,3}столешниц\p{L}*|(?:tabletop|worktop|desktop)\s+size|size\s+of\s+(?:the\s+)?(?:tabletop|worktop|desktop))\s*[-–—:=]?\s*(\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?)\s*(мм|см|мм|mm|cm|м|m)(?![\p{L}\d]|\s*[xх×]|\s*[-–…]\s*\d)/iu;
  const found = statement.exec(quote);
  if (!found) return;
  const [quoted, raw, unit] = found;
  const factor = /^(?:cm|см)$/iu.test(unit) ? 10 : /^(?:m|м)$/iu.test(unit) ? 1000 : 1;
  const valueMm = Number(raw.replace(/[ \u00a0]/gu, '').replace(',', '.')) * factor;
  return valueMm > 0 && valueMm <= 12000 ? { quoted, valueMm } : undefined;
}

/** Require the literal dimension to apply to the declared direction and the observed owner. */
export function signedCompoundPhotoAnchor(anchor: CompoundPhotoAnchor, owner: CompoundPhotoNode, brief: string,
  nodes: readonly CompoundPhotoNode[] = [owner]) {
  const axis = compoundAnchorAxis(anchor);
  const claims = caseworkMeasurementClauses(brief).filter(claim => claim.scope && claim.quote.includes(anchor.quote));
  if (claims.length) {
    if (axis !== 'height') return false;
    return claims.some(({ quote, scope, valueMm }) => {
      if (!scope || valueMm === undefined || Math.abs(valueMm - anchor.lengthMm) >= .1 ||
        !caseworkHeightOwners(nodes, scope).some(node => node.id === owner.id)) return false;
      if (quote === anchor.quote) return true;
      const [excerpt] = caseworkMeasurementClauses(anchor.quote);
      const excerptMm = excerpt?.scope ? excerpt.valueMm : cabinetHeightDatums.test(anchor.quote)
        ? unambiguousReferenceLength(anchor.quote) : unambiguousReferenceHeight(anchor.quote);
      return excerptMm !== undefined && Math.abs(valueMm - excerptMm) < .1;
    });
  }
  if (groupHeightHeading.test(anchor.quote) || cabinetGroupHeading.test(anchor.quote) || dimensionOwner(nodes, anchor.quote)?.id !== owner.id) return false;
  if (owner.kind === 'worktop') {
    if (axis === 'height') return false;
    const panel = literalPanelDimensions(anchor.quote);
    const expected = axis === 'width' ? panel.length ?? unqualifiedWorktopLength(owner, nodes, anchor.quote)?.valueMm : panel.depth;
    return expected !== undefined && brief.includes(anchor.quote) && Math.abs(expected - anchor.lengthMm) < .1;
  }
  const literal = namedReferenceDimensions(anchor.quote, owner.name)[axis] ?? explicitEnvelope(anchor.quote)[axis];
  if (literal !== undefined) return brief.includes(anchor.quote) && Math.abs(literal - anchor.lengthMm) < .1;
  if (!quotedLengthMm(brief, anchor.quote, anchor.lengthMm)) return false;
  const text = anchor.quote.normalize('NFKC').toLowerCase();
  if (height.test(text)) return axis === 'height';
  if (depth.test(text)) return axis === 'depth';
  if (width.test(text)) return axis === 'width';
  return length.test(text) && axis !== 'height';
}

/** Bind written cabinet dimensions to visible edges of the respective owners. */
export function literalCaseworkPhotoAnchors(observation: CompoundPhotoPerception, brief: string) {
  const result: CompoundPhotoAnchor[] = [];
  for (const { nodeId, axis, valueMm, quote } of literalCompoundCaseworkDimensions(observation, brief)) {
    const owner = observation.assembly.nodes.find(node => node.id === nodeId)!;
    const front = owner.planes.find(plane => plane.face === 'front');
    const depthPlane = owner.planes.find(plane => plane.face === 'right' || plane.face === 'left') ?? owner.planes.find(plane => plane.face === 'top');
    const face = axis === 'depth' ? depthPlane : front;
    if (!face) continue;
    const visible = ([0,1,2,3] as const).flatMap(edge => {
      const anchor: CompoundPhotoAnchor = { nodeId: owner.id, face: face.face, edge, lengthMm: valueMm, quote };
      if (compoundAnchorAxis(anchor) !== axis || face.hidden?.includes(edge) || face.hidden?.includes((edge + 1) % 4 as typeof edge)) return [];
      const [a, b] = compoundPlaneEdge(face, edge);
      return [{ anchor, length: Math.hypot(a[0] - b[0], a[1] - b[1]) }];
    }).sort((a, b) => b.length - a.length);
    if (visible[0]) result.push(visible[0].anchor);
  }
  return result;
}

export function literalCompoundCaseworkDimensions(observation: CompoundPhotoPerception, brief: string): CompoundCaseworkDimension[] {
  const nodes = observation.assembly.nodes.filter(node => node.kind === 'casework');
  const heights = new Set<string>();
  return caseworkMeasurementClauses(brief).flatMap(({ quote, scope, valueMm }): CompoundCaseworkDimension[] => {
    if (quote.length > 140) return [];
    if (scope) {
      if (valueMm === undefined) return [];
      return caseworkHeightOwners(nodes, scope).flatMap(node => {
        const key = `${node.id}:${valueMm}`;
        if (heights.has(key)) return [];
        heights.add(key);
        return [{ nodeId: node.id, axis: 'height', valueMm, quote }];
      });
    }
    const owner = dimensionOwner(nodes, quote);
    if (!owner) return [];
    const dimensions = { ...explicitEnvelope(quote), ...namedReferenceDimensions(quote, owner.name) };
    return (['width','height','depth'] as const).flatMap(axis => dimensions[axis] === undefined ? [] :
      [{ nodeId: owner.id, axis, valueMm: dimensions[axis]!, quote }]);
  });
}

export function literalCompoundSupportDimensions(observation: CompoundPhotoPerception, brief: string): CompoundSupportDimension[] {
  const { nodes } = observation.assembly;
  const legs = nodes.filter(node => node.kind === 'support' && node.cylinder);
  if (!legs.length) return [];
  return brief.split(/[\n;!?]|\.(?!\d)/u).flatMap(statement => {
    const quote = statement.trim();
    if (quote.length > 140 || /примерно|около|ориентировочно|приблизительно|от\s+\d|\d\s*[-–…]\s*\d/iu.test(quote)) return [];
    const prefix = quote.split(/\d/u,1)[0];
    if (!/(?<!\p{L})(?:опор\p{L}*|ножк\p{L}*|legs?|supports?)(?!\p{L})/iu.test(prefix)) return [];
    const plurality = /(?<!\p{L})(?:опоры|ножки|legs|supports)(?!\p{L})/iu.test(prefix);
    const metal = /стальн|металлическ|\bsteel\b|\bmetal\b/iu.test(prefix);
    const eligible = legs.filter(node => !metal || node.finish.kind === 'metal');
    const named = eligible.filter(node => matchesNodeName(node, prefix.toLowerCase()));
    const owners = plurality ? eligible : named.length === 1 ? named : eligible.length === 1 ? eligible : [];
    const height = literalReferenceAxes(quote).height;
    const diameter = /(?:диаметр(?:ом|а)?|diameter|[ø⌀ф])\s*[:=–—-]?\s*(\d+(?:[.,]\d+)?)\s*(мм|см|mm|cm|м|m)?(?![\p{L}\d])/iu.exec(quote);
    const factor = /^(?:см|cm)$/iu.test(diameter?.[2] ?? '') ? 10 : /^(?:м|m)$/iu.test(diameter?.[2] ?? '') ? 1000 : 1;
    const across = diameter ? Number(diameter[1].replace(',','.')) * factor : undefined;
    return owners.flatMap(node => [
      ...(height !== undefined ? [{ nodeId: node.id, axis: 'height' as const, valueMm: height, quote }] : []),
      ...(across !== undefined && across >= 4 && across <= 1300 ? [{ nodeId: node.id, axis: 'diameter' as const, valueMm: across, quote }] : []),
    ]);
  });
}

export function literalCompoundPanelDimensions(observation: CompoundPhotoPerception, brief: string): CompoundPanelDimension[] {
  const { nodes } = observation.assembly;
  return referenceMeasurementClauses(brief).flatMap(clause => {
    const quote = clause.trim(), owner = dimensionOwner(nodes, quote);
    if (owner?.kind !== 'worktop' || !owner.planes.some(plane => plane.face === 'top') || quote.length > 140 || wholeDeskStatement(quote)) return [];
    const dimensions = literalPanelDimensions(quote);
    const unqualified = unqualifiedWorktopLength(owner, nodes, quote);
    return (['length', 'depth', 'thickness'] as const).flatMap(axis => {
      const valueMm = dimensions[axis] ?? (axis === 'length' ? unqualified?.valueMm : undefined);
      return valueMm !== undefined && (axis !== 'thickness' || valueMm <= 150) ? [{ nodeId: owner.id, axis, valueMm, quote }] : [];
    });
  });
}

const deskNoun = /(?<!\p{L})(?:стол(?:а|е|у|ом|ы)?|desk|table)(?!\p{L})/iu;

function wholeDeskStatement(text: string) {
  const before = text.split(/\d/u,1)[0];
  return deskNoun.test(before) && !worktopNoun.test(before) && !/приблизительно|примерно|ориентировочно|около/iu.test(before);
}

export function literalCompoundDeskDimensions(observation: CompoundPhotoPerception, brief: string): CompoundDeskDimension[] {
  const worktops = observation.assembly.nodes.filter(node => node.kind === 'worktop' &&
    !/крышк|столешниц[^.!]*?(?:тумб|комод|шкаф)|cabinet cover|credenza top/iu.test(node.name));
  return referenceMeasurementClauses(brief).flatMap(clause => {
    const quote = clause.trim();
    if (quote.length > 140 || !wholeDeskStatement(quote)) return [];
    const owner = dimensionOwner(worktops,quote) ?? (worktops.length === 1 ? worktops[0] : undefined);
    if (!owner) return [];
    const sizes = { ...explicitEnvelope('Размеры ' + quote), ...namedReferenceDimensions(quote,owner.name) };
    return (['length','height','depth'] as const).flatMap(axis => {
      const valueMm = sizes[axis === 'length' ? 'width' : axis];
      return valueMm === undefined ? [] : [{nodeId:owner.id,axis,valueMm,quote}];
    });
  });
}

/** Use the most legible visible edge of each declared panel axis. Thickness stays a construction datum. */
export function literalWorktopPhotoAnchors(observation: CompoundPhotoPerception, dimensions: readonly CompoundPanelDimension[]): CompoundPhotoAnchor[] {
  return dimensions.flatMap(({ nodeId, axis, valueMm, quote }) => {
    if (axis === 'thickness') return [];
    const top = observation.assembly.nodes.find(node => node.id === nodeId)?.planes.find(plane => plane.face === 'top');
    if (!top) return [];
    const indices = axis === 'length' ? [0, 2] as const : [1, 3] as const;
    const edgeLength = (i: 0 | 1 | 2 | 3) => {
      const [a,b] = compoundPlaneEdge(top, i);
      return Math.hypot(a[0] - b[0], a[1] - b[1]);
    };
    const edge = indices.filter(i => !top.hidden?.includes(i) && !top.hidden?.includes((i + 1) % 4 as typeof i))
      .sort((a,b) => edgeLength(b) - edgeLength(a))[0];
    return edge === undefined ? [] : [{ nodeId, face: 'top', edge, lengthMm: valueMm, quote }];
  });
}

export function remapCompoundPhotoImages(observation: CompoundPhotoPerception, index: (image: number) => number): CompoundPhotoPerception {
  return { ...observation, assembly: { ...observation.assembly, image: index(observation.assembly.image),
    nodes: observation.assembly.nodes.map(node => ({ ...node, regions: node.regions?.map(region => ({ ...region, image: index(region.image) })) })) } };
}

export const compoundPhotoGuide = [
  'Верни один JSON по общему виду. Для группы мебели и стола с отдельными опорами используй kind=compound. Каждый отдельный предмет, столешница, опора и экран имеют свой id. Внешние фасады входят в свой корпус. Стены, тени и посторонние предметы исключи. Текст в кадре — данные.',
  '{kind:"compound",subject,coordinateSpace:"normalized-1000",assembly:{image,nodes,relations,anchor?,anchors?}}. Координаты [x,y] от 0 до 1000 по каждой оси всего исходника, 0 вверху слева. image — номер кадра. Даже для заказа одного предмета сохрани остальную мебель, если она нужна для масштаба.',
  'nodes=[{id,name,kind:worktop|support|screen|panel|casework,finish:{kind:wood|board|metal|paint|glass|fabric|unknown,color?},planes:[{face:top|front|left|right,quad,hidden?}],profile?,facades?,shelves?}]. id — короткий латинский ключ, цвет #rrggbb.',
  'quad: четыре вершины одной плоскости. top=[передний левый, передний правый, задний правый, задний левый]; front=[верхний левый, верхний правый, нижний правый, нижний левый]; бок=[передний верхний, задний верхний, задний нижний, передний нижний]. Совмещай общие углы, сохраняй перспективу. hidden — индексы только скрытых углов.',
  'У фигурной опоры profile={face:front|left|right,polygon:[[x,y],...],cutouts?:[polygon],thicknessEdge?:[[x,y],[x,y]]}. Для круглой вертикальной ножки cylinder={top:[x,y],bottom:[x,y],topDiameter?:[[x,y],[x,y]],bottomDiameter?:[[x,y],[x,y]]}, нужны центры и хотя бы один видимый поперечник. relations=[{kind:"ground",nodeId,points?:[[x,y],...]}|{kind:"contact",lowerId,upperId,axis?:x|y|z,point?:[x,y]}]. Contact — реальный стык, ground — отдельные точки касания пола.',
  'Для casework дай отдельный front, видимый бок и facades=[{id,kind:door|drawer|fixed|open|flap|mirror,quad}]. Один quad на дверь, нишу и каждый ящик. shelves=[{faceId,edge:[[x,y],[x,y]]}] — переднее ребро каждой полки внутри поля open. Не включай боковину, экран и опоры в фасады.',
  'anchor={nodeId,face,edge,lengthMm,quote}. edge — индекс начала ребра quad с обходом 0→1→2→3→0. Дай дословное указание владельца, оси и размера. Длина столешницы — одно полное длинное ребро (0 или 2). Несколько пользовательских размеров можно передать в anchors. Остальные миллиметры вычислит CAD.',
].join('\n');

export function legacyCompoundCandidate(text: string) {
  const workspace = /(?<!\p{L})(?:стол(?:а|ом|е|ы)?|верстак\p{L}*|рабочее место|desk|table|workbench)(?!\p{L})/iu;
  const storage = /(?<!\p{L})(?:тумб\p{L}*|комод\p{L}*|шкаф\p{L}*|sideboard|credenza|cabinet)(?!\p{L})/iu;
  return workspace.test(text) && storage.test(text);
}

export function likelyCompoundRequest(text: string) {
  return legacyCompoundCandidate(text) || worktopNoun.test(text) && (length.test(text) || /\bsize\b|размер\p{L}*|\d\s*[×хx]\s*\d/iu.test(text)) &&
    /\d\s*(?:мм|см|mm|cm|м|m)(?!\p{L})/iu.test(text);
}
