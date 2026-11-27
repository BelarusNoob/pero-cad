import { z } from 'zod';
import { explicitEnvelope } from './dimensions.js';
import type { FastImageSize } from './fast-perception.js';
import type { PhotoDimensionPerception } from './photo-dimension-perception.js';
import { namedReferenceDimensions, quotedLengthMm } from './reference-measurements.js';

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
const node = z.object({ id: key, name: caption, kind: z.enum(['worktop', 'screen', 'support', 'panel', 'casework']),
  planes: z.array(plane).max(4).default([]), profile: profile.optional(), cylinder: cylinder.optional(), regions: z.array(region).max(12).optional(),
  finish, facades: z.array(facade).max(48).optional(), shelves: z.array(shelf).max(24).optional() }).strict();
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

function inputAnchor(value: unknown) {
  const row = object(value);
  return accepted(anchor, { nodeId: row.nodeId, face: inputFace(row.face), edge: number(row.edge),
    lengthMm: number(row.lengthMm ?? row.mm ?? row.valueMm), quote: row.quote });
}

function compoundPhotoWire(raw: unknown) {
  const root = object(raw);
  const nodes = list(root.nodes).map(item => {
    const row = object(item), name = label(row.kind);
    const planes = inputList(row.planes, value => {
      const raw = object(value), face = inputFace(raw.face);
      return accepted(plane, { face, quad: inputQuad(raw.quad, face), hidden: inputList(raw.hidden, item => accepted(edgeIndex, number(item))) });
    });
    const body = object(row.profile), pipe = object(row.cylinder);
    const facades = list(row.facades ?? row.faces).map(value => {
      const field = object(value), pull = object(field.pull);
      const name = label(field.kind), kind = name === 'drawers' ? 'drawer' : name === 'doors' ? 'door' : name === 'niche' ? 'open' : name;
      return { id: field.id, kind, quad: inputQuad(field.quad, 'front'),
        finish: field.finish == null ? undefined : inputFinish(field.finish),
        pull: accepted(facade.shape.pull, { kind: label(pull.kind), edge: list(pull.edge).map(inputPoint) }) };
    });
    return { id: row.id, name: row.name, kind: nodeKinds[name] ?? name, finish: inputFinish(row.finish), planes,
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
        return accepted(shelf, { faceId: item.faceId, edge: list(item.edge).map(inputPoint) });
      }) };
  });
  const relations = inputList(root.relations, value => {
    const item = object(value), kind = label(item.kind);
    if (kind === 'ground') return accepted(relation, { kind, nodeId: item.nodeId,
      points: accepted(z.array(point).min(1).max(4), list(item.points).map(inputPoint)) });
    return accepted(relation, { kind, lowerId: item.lowerId, upperId: item.upperId,
      axis: accepted(z.enum(['x', 'y', 'z']), label(item.axis)), point: accepted(point, inputPoint(item.point)),
      visibleBearing: accepted(segment, list(item.visibleBearing).map(inputPoint)) });
  });
  return { image: number(root.image), nodes, relations, anchor: inputAnchor(root.anchor), anchors: inputList(root.anchors, inputAnchor) };
}

function nodePoints(node: CompoundPhotoNode) {
  return [...node.planes.flatMap(plane => plane.quad), ...(node.profile?.polygon ?? []), ...(node.profile?.thicknessEdge ?? []),
    ...(node.profile?.cutouts?.flat() ?? []), ...(node.cylinder ? [node.cylinder.top, node.cylinder.bottom,
      ...(node.cylinder.topDiameter ?? []), ...(node.cylinder.bottomDiameter ?? [])] : []),
    ...(node.facades?.flatMap(face => [...face.quad, ...(face.pull?.edge ?? [])]) ?? []), ...(node.shelves?.flatMap(shelf => shelf.edge) ?? [])];
}

/** Transform the provider's observation once into the original attachment's pixel frame. */
export function normalizeCompoundPhotoAssembly(raw: unknown, space: unknown, sizes: readonly FastImageSize[]) {
  const result = compoundPhotoAssemblySchema.safeParse(compoundPhotoWire(raw));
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
    const divisor = fractional ? 1 : (grid === 'normalized-1000' || !grid && !all(size.width, size.height)) && all(1000, 1000) ? 1000 : undefined;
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
    if (node.kind === 'panel' && /подстольн|царг|экран|apron|modesty/iu.test(node.name) && node.planes.some(plane => plane.face === 'front') &&
      assembly.relations.some(link => link.kind === 'contact' && link.lowerId === node.id &&
        assembly.nodes.some(host => host.id === link.upperId && host.kind === 'worktop'))) node.kind = 'screen';
  }
  for (const anchor of compoundPhotoAnchors(assembly)) {
    const owner = assembly.nodes.find(node => node.id === anchor.nodeId);
    const plane = owner?.planes.find(plane => plane.face === anchor.face);
    if (!plane || plane.hidden?.includes(anchor.edge) || plane.hidden?.includes((anchor.edge + 1) % 4 as typeof anchor.edge))
      throw new CompoundPhotoInputError('assembly.anchor.edge');
  }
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

/** Require the literal dimension to apply to the declared direction and the observed owner. */
export function signedCompoundPhotoAnchor(anchor: CompoundPhotoAnchor, owner: CompoundPhotoNode, brief: string) {
  const text = anchor.quote.normalize('NFKC').toLowerCase();
  if (!matchesNodeName(owner, text)) return false;
  const axis = compoundAnchorAxis(anchor);
  const literal = namedReferenceDimensions(anchor.quote, owner.name)[axis] ?? explicitEnvelope(anchor.quote)[axis];
  if (literal !== undefined) return brief.includes(anchor.quote) && Math.abs(literal - anchor.lengthMm) < .1;
  if (!quotedLengthMm(brief, anchor.quote, anchor.lengthMm)) return false;
  if (height.test(text)) return axis === 'height';
  if (depth.test(text)) return axis === 'depth';
  if (width.test(text)) return axis === 'width';
  return length.test(text) && axis !== 'height' && (owner.kind !== 'worktop' || axis === 'width');
}

/** Recover signed cabinet dimensions only when the clause identifies exactly one observed owner. */
export function literalCaseworkPhotoAnchors(observation: CompoundPhotoPerception, brief: string) {
  const result: CompoundPhotoAnchor[] = [];
  const cabinets = observation.assembly.nodes.filter(node => node.kind === 'casework');
  for (const clause of brief.split(/[\n;!?]|\.(?!\d)/u).map(clause => clause.trim())) {
    if (!clause || clause.length > 140) continue;
    const candidates = cabinets.filter(owner => matchesNodeName(owner, clause.normalize('NFKC').toLowerCase()));
    if (candidates.length !== 1) continue;
    const owner = candidates[0], dimensions = { ...explicitEnvelope(clause), ...namedReferenceDimensions(clause, owner.name) };
    const front = owner.planes.find(plane => plane.face === 'front');
    const depthPlane = owner.planes.find(plane => plane.face === 'right' || plane.face === 'left') ?? owner.planes.find(plane => plane.face === 'top');
    for (const axis of ['width', 'height', 'depth'] as const) {
      const lengthMm = dimensions[axis], face = axis === 'depth' ? depthPlane : front;
      if (!lengthMm || !face) continue;
      const visible = ([0,1,2,3] as const).flatMap(edge => {
        const anchor: CompoundPhotoAnchor = { nodeId: owner.id, face: face.face, edge, lengthMm, quote: clause };
        if (compoundAnchorAxis(anchor) !== axis || face.hidden?.includes(edge) || face.hidden?.includes((edge + 1) % 4 as typeof edge)) return [];
        const [a, b] = compoundPlaneEdge(face, edge);
        return [{ anchor, length: Math.hypot(a[0] - b[0], a[1] - b[1]) }];
      }).sort((a, b) => b.length - a.length);
      if (visible[0]) result.push(visible[0].anchor);
    }
  }
  return result;
}

/** A unique visible worktop can recover a missing binding from an unambiguous literal length. */
export function literalWorktopPhotoAnchor(observation: CompoundPhotoPerception, brief: string): CompoundPhotoAnchor | undefined {
  const worktops = observation.assembly.nodes.filter(node => node.kind === 'worktop');
  if (worktops.length !== 1) return;
  const owner = worktops[0], top = owner.planes.find(plane => plane.face === 'top');
  if (!top) return;
  const match = /(?<!\p{L})(?:(?:длин\p{L}*\s+(?:\p{L}+\s+){0,3}столешниц\p{L}*)|(?:(?:tabletop|worktop|desktop)\s+length)|(?:length\s+of\s+(?:the\s+)?(?:tabletop|worktop|desktop)))(?:\s*[-–—:=]?\s*)(\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?)\s*(мм|mm|см|cm|м|m)(?!\p{L})/iu;
  const measures = [...brief.matchAll(new RegExp(match.source, 'giu'))];
  if (measures.length !== 1) return;
  const [quote, number, unit] = measures[0];
  const factor = /^(?:mm|мм)$/iu.test(unit) ? 1 : /^(?:cm|см)$/iu.test(unit) ? 10 : 1000;
  const lengthMm = Number(number.replace(/[ \u00a0]/gu, '').replace(',', '.')) * factor;
  const edgeLength = (i: 0 | 1 | 2 | 3) => {
    const [a, b] = compoundPlaneEdge(top, i);
    return Math.hypot(a[0] - b[0], a[1] - b[1]);
  };
  if (lengthMm <= 0 || lengthMm > 12000 || Math.max(edgeLength(0), edgeLength(2)) < Math.max(edgeLength(1), edgeLength(3))) return;
  const visible = ([0, 2] as const).filter(edge => !top.hidden?.includes(edge) && !top.hidden?.includes((edge + 1) as 1 | 3));
  const edge = visible.sort((a, b) => edgeLength(b) - edgeLength(a))[0];
  if (edge === undefined) return;
  return { nodeId: owner.id, face: 'top', edge, lengthMm, quote };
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
  return legacyCompoundCandidate(text) || length.test(text) && worktopNoun.test(text) && /\d\s*(?:мм|см|mm|cm|м|m)(?!\p{L})/iu.test(text);
}
