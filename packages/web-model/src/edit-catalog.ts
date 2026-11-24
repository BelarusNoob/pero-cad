import { z } from 'zod';
import { axes, rectangle } from './contours.js';
import { sceneEditOperations, sceneEditSchema } from './scene-edits-schema.js';
import { listTextureAssets } from './texture-library.js';
import type { Group, Motion, MotionTrack, Scene, ScenePanel, Solid, Vec3 } from './spec.js';

const kindSchema = z.enum(['module', 'group', 'panel', 'solid']);
const sectionSchema = z.enum(['contours', 'edges', 'holes', 'milling', 'milling-path', 'profile', 'motion']);
const targetId = z.string().trim().min(1).max(200);
const pageOffset = z.number().int().nonnegative().max(100_000);

export const editInspectQuerySchema = z.object({
  id: targetId.optional(),
  ids: z.array(targetId).min(1).max(8).optional(),
  text: z.string().trim().min(1).max(180).optional(),
  scopeId: targetId.optional(),
  kind: kindSchema.optional(),
  detail: z.boolean().optional(),
  offset: pageOffset.optional(),
  limit: z.number().int().min(1).max(40).optional(),
  section: sectionSchema.optional(),
  sectionOffset: pageOffset.optional(),
  sectionLimit: z.number().int().min(1).max(24).optional(),
  operationId: targetId.optional(),
}).strict();

export type EditInspectQuery = z.infer<typeof editInspectQuerySchema>;
type Kind = z.infer<typeof kindSchema>;
type Section = z.infer<typeof sectionSchema>;
type Bounds = Scene['bounds'];
type Part = ScenePanel | Solid;
type InspectionStatus = 'browse' | 'found' | 'ambiguous' | 'partial' | 'not-found';

interface MotionLink {
  motion: Motion;
  track: MotionTrack;
  trackIndex: number;
}

interface Entry {
  id: string;
  name: string;
  kind: Kind;
  order: number;
  parent?: Entry;
  moduleId?: string;
  role?: string;
  materialName?: string;
  part?: Part;
  bounds?: Bounds;
  children: Entry[];
  partCount: number;
  links: Set<MotionLink>;
}

function unique<T>(items: Iterable<T>): T[] {
  return [...new Set(items)];
}

function hierarchy(entry: Entry): Entry[] {
  const parents: Entry[] = [];
  const visited = new Set([entry]);
  for (let parent = entry.parent; parent && !visited.has(parent); parent = parent.parent) {
    parents.push(parent);
    visited.add(parent);
  }
  return parents;
}

function includeBounds(entry: Entry, bounds: Bounds) {
  if (!entry.bounds) {
    entry.bounds = { min: [...bounds.min], max: [...bounds.max] };
    return;
  }
  for (let axis = 0; axis < 3; axis++) {
    entry.bounds.min[axis] = Math.min(entry.bounds.min[axis], bounds.min[axis]);
    entry.bounds.max[axis] = Math.max(entry.bounds.max[axis], bounds.max[axis]);
  }
}

function indexScene(scene: Scene) {
  const entries: Entry[] = [];
  const byId = new Map<string, Entry[]>();
  const materialNames = new Map(scene.materials.map((material) => [material.id, material.name]));
  function add(kind: Kind, id: string, name: string, options: Partial<Entry> = {}): Entry {
    const entry: Entry = {
      id, name, kind, order: entries.length, children: [], links: new Set(),
      partCount: 0, ...options,
    };
    entries.push(entry);
    const matches = byId.get(id) ?? [];
    matches.push(entry);
    byId.set(id, matches);
    return entry;
  }
  const modules = new Map(scene.modules.map(({ id, name }) => [id, add('module', id, name)]));
  const sourceGroups = scene.groups ?? [];
  const groups = new Map(sourceGroups.map((group) => [group.id, add('group', group.id, group.name, {
    moduleId: group.moduleId, role: groupRole(group),
  })]));
  for (const source of sourceGroups) {
    const group = groups.get(source.id)!;
    group.parent = (source.parentId ? groups.get(source.parentId) : undefined) ?? modules.get(source.moduleId);
    if (group.parent !== group) group.parent?.children.push(group);
  }
  for (const part of [...scene.panels, ...(scene.solids ?? [])]) {
    const entry = add('plane' in part ? 'panel' : 'solid', part.id, part.name, {
      moduleId: part.moduleId, role: part.role, part, bounds: { min: part.min, max: part.max },
      materialName: materialNames.get(part.materialId),
      parent: (part.groupId ? groups.get(part.groupId) : undefined) ?? modules.get(part.moduleId),
    });
    entry.parent?.children.push(entry);
    for (const parent of hierarchy(entry)) {
      parent.partCount++;
      includeBounds(parent, entry.bounds!);
    }
  }
  for (const motion of scene.motions ?? []) {
    motion.tracks.forEach((track, trackIndex) => {
      const link = { motion, track, trackIndex };
      for (const partId of track.partIds) {
        for (const entry of byId.get(partId) ?? []) {
          if (!entry.part) continue;
          for (const member of [entry, ...hierarchy(entry)]) member.links.add(link);
        }
      }
    });
  }
  return { entries, byId };
}

const aliases: Array<[RegExp, string]> = [
  [/^(?:ручк|рукоятк|скоб|handl|pull)/u, 'handle'],
  [/^(?:полк|полок|shelf|shelv)/u, 'shelf'],
  [/^(?:профил|profile|направля|runner|rail)/u, 'profile'],
  [/^(?:фасад|facade|front)/u, 'front'],
  [/^(?:двер|door)/u, 'door'],
  [/^(?:ящик|drawer)/u, 'drawer'],
  [/^(?:петл|hinge)/u, 'hinge'],
  [/^(?:перегород|partition|divider)/u, 'partition'],
  [/^(?:боков|side)/u, 'side'],
  [/^(?:столешниц|countertop|worktop)/u, 'countertop'],
  [/^(?:цокол|plinth)/u, 'plinth'],
  [/^(?:крепеж|креплен|hardware|fastener)/u, 'hardware'],
  [/^(?:корпус|шкаф|cabinet)/u, 'cabinet'],
  [/^(?:модул|module)/u, 'module'],
  [/^(?:панел|panel)/u, 'panel'],
  [/^(?:латун|brass)/u, 'brass'],
];
const commonWords = new Set(['в', 'на', 'из', 'для', 'и', 'под', 'над', 'the', 'of', 'in']);

function words(text: string) {
  const tokens = text.normalize('NFKC').toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\p{N}]+/gu) ?? [];
  return unique(tokens.filter((word) => !commonWords.has(word)).map((word) =>
    aliases.find(([rule]) => rule.test(word))?.[1] ?? word,
  ));
}

function groupRole(group: Group) {
  const name = words(group.name + ' ' + group.id);
  return group.properties?.BAZIS_AUTO_ROLE ??
    ['handle', 'drawer', 'profile', 'door'].find((role) => name.includes(role));
}

function score(entry: Entry, query: string[]) {
  const name = words(entry.name);
  const own = words([entry.id, entry.role, entry.kind, entry.part?.materialId, entry.materialName].filter(Boolean).join(' '));
  const parent = hierarchy(entry).flatMap((node) => words(node.name + ' ' + node.id));
  let sum = 0;
  for (const token of query) {
    if (name.includes(token)) sum += 4;
    else if (own.includes(token)) sum += 3;
    else if (parent.includes(token)) sum += 2;
    else if (token.length >= 4 && [...name, ...own, ...parent].some((word) => word.startsWith(token))) sum++;
    else return 0;
  }
  return sum;
}

function localSize(panel: ScenePanel) {
  const [u, v, t] = axes[panel.plane];
  return {
    u: panel.bend ? panel.bend.outerRadius * panel.bend.arcDegrees * Math.PI / 180 :
      panel.frame?.width ?? panel.max[u] - panel.min[u],
    v: panel.bend ? panel.max[1] - panel.min[1] : panel.frame?.height ?? panel.max[v] - panel.min[v],
    thickness: panel.bend?.thickness ?? panel.frame?.thickness ?? panel.max[t] - panel.min[t],
  };
}

function flatRectangle(panel: ScenePanel): boolean {
  if (panel.bend) return false;
  if (!panel.contours) return true;
  if (panel.contours.length !== 1 || panel.contours[0].length !== 4) return false;
  const { u, v } = localSize(panel);
  const corners = rectangle(u, v);
  return corners.every((corner) => panel.contours![0].some((segment) => {
    if (segment.type !== 'line') return false;
    const close = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.01;
    return (close(segment.start, corner.start) && close(segment.end, corner.end)) ||
      (close(segment.end, corner.start) && close(segment.start, corner.end));
  }));
}

export function editToolCatalog() {
  const schemas = new Map(sceneEditSchema.options.map((variant) => [variant.shape.action.value, variant.shape]));
  const textures = listTextureAssets();
  return sceneEditOperations.map((operation) => {
    const shape = schemas.get(operation.action);
    const parameters = shape ? Object.entries(shape)
      .filter(([key]) => key !== 'action' && key !== 'target')
      .map(([key, parameter]) => ({ key, required: !parameter.isOptional() })) : [];
    return {
      ...operation, parameters,
      ...(operation.action === 'setAppearance' ? { textureAssets: textures.slice(0,30),textureCount:textures.length,
        ...(textures.length>30?{lookup:{resource:'textures',search:'название'}}:{}) } : {}),
    };
  });
}

function describe(entry: Entry) {
  const target = entry.part ? 'part' : entry.kind === 'group' ? 'group' : 'module';
  const panel = entry.part && 'plane' in entry.part ? entry.part : undefined;
  const rules = sceneEditOperations.filter((operation) => {
    if (!operation.targets.some((candidate) => candidate === target)) return false;
    if (operation.partConstraint === 'panel') return Boolean(panel);
    if (operation.partConstraint === 'flat-panel') return Boolean(panel && !panel.bend);
    if (operation.partConstraint === 'flat-rectangle') return Boolean(panel && flatRectangle(panel));
    return true;
  });
  const motionIds = unique([...entry.links].map(({ motion }) => motion.id));
  return {
    id: entry.id, kind: entry.kind, name: entry.name, role: entry.role,
    target: { kind: target, id: entry.id },
    parentId: entry.parent?.id, moduleId: entry.moduleId,
    ...(entry.bounds ? {
      bounds: entry.bounds, center: entry.bounds.min.map((min, axis) => (min + entry.bounds!.max[axis]) / 2) as Vec3,
    } : {}),
    ...(entry.part ? { materialId: entry.part.materialId } : {
      childCount: entry.children.length, partCount: entry.partCount,
    }),
    ...(entry.links.size ? { motionIds: motionIds.slice(0, 8), motionCount: motionIds.length } : {}),
    editActions: rules.map((rule) => rule.action),
  };
}

function page<T>(items: T[], offset: number, limit: number) {
  const end = offset + limit;
  return { total: items.length, offset, nextOffset: end < items.length ? end : undefined, items: items.slice(offset, end) };
}

function sections(entry: Entry, section: Section, operationId?: string): unknown[] {
  if (section === 'motion') return [...entry.links].map(({ motion, track, trackIndex }) => {
    const { partIds, ...transform } = track;
    return {
      id: motion.id, label: motion.label, kind: motion.kind, base: motion.base, trackIndex,
      ...transform, partCount: partIds.length, samplePartIds: partIds.slice(0, 6),
    };
  });
  const part = entry.part;
  if (!part) return [];
  if (!('plane' in part)) {
    if (section !== 'profile') return [];
    if (part.geometry.kind === 'turned') return part.geometry.profile.map((segment, segmentIndex) => ({ segmentIndex, segment }));
    return part.geometry.kind === 'extrusion' ? part.geometry.contours.flatMap((loop, contourIndex) =>
      loop.map((segment, segmentIndex) => ({ contourIndex, segmentIndex, segment }))) : [];
  }
  const size = localSize(part);
  const contours = part.contours ?? [rectangle(size.u, size.v)];
  if (section === 'contours') return contours.flatMap((loop, contourIndex) =>
    loop.map((segment, segmentIndex) => ({ contourIndex, segmentIndex, segment })));
  if (section === 'edges') return (part.edges ?? []).map((edge) => ({
    ...edge, segment: contours[edge.contourIndex]?.[edge.segmentIndex],
  }));
  if (section === 'holes') return (part.holes ?? []).map((hole, index) => ({ index, ...hole }));
  if (section === 'milling') return (part.milling ?? []).map(({ path, ...operation }) => ({
    ...operation, pathSegmentCount: path.length,
  }));
  if (section === 'milling-path') return (part.milling ?? []).filter((operation) => !operationId || operation.id === operationId)
    .flatMap(({ id, path }) => path.map((segment, segmentIndex) => ({ operationId: id, segmentIndex, segment })));
  return [];
}

function details(entry: Entry, scene: Scene, query: EditInspectQuery) {
  const part = entry.part;
  const material = scene.materials.find((item) => item.id === part?.materialId);
  let geometry;
  if (part && 'plane' in part) {
    geometry = {
      plane: part.plane, localSize: localSize(part), frame: part.frame, bend: part.bend,
      contourSource: part.contours ? 'explicit' : 'rectangle',
    };
  } else if (part) {
    const shape = part.geometry;
    geometry = shape.kind === 'turned' ? { kind: shape.kind } :
      shape.kind === 'extrusion' ? { kind: shape.kind, height: shape.height } : shape;
    geometry = { ...geometry, frame: part.frame };
  }
  const sectionNames: Section[] = query.section ? [query.section] :
    part ? 'plane' in part ? ['contours', 'edges', 'holes', 'milling', 'motion'] : ['profile', 'motion'] : ['motion'];
  const pages = Object.fromEntries(sectionNames.map((section) => {
    const rows = sections(entry, section, query.operationId);
    const limit = Math.min(query.sectionLimit ?? (section === 'milling' ? 2 : 8), section === 'milling' ? 4 : 24);
    return [section, page(rows, query.sectionOffset ?? 0, limit)];
  }));
  return {
    ...describe(entry), material, geometry, sections: pages,
    ancestors: hierarchy(entry).slice(0, 8).map(({ id, name, kind }) => ({ id, name, kind })),
  };
}

export function inspectForEdit(scene: Scene, input: EditInspectQuery = {}) {
  const query = editInspectQuerySchema.parse(input);
  const { entries, byId } = indexScene(scene);
  const scopeMatches = query.scopeId ? (byId.get(query.scopeId) ?? []).filter((entry) => !entry.part) : [];
  const offset = query.offset ?? 0;
  if (query.scopeId && scopeMatches.length !== 1) {
    return {
      status: scopeMatches.length ? 'ambiguous' as const : 'not-found' as const,
      units: scene.units, ...page(scopeMatches.map(describe), offset, query.limit ?? 16),
      ...(scopeMatches.length ? { ambiguousIds: [query.scopeId] } : { missingIds: [query.scopeId] }),
    };
  }
  const scope = scopeMatches[0];
  const insideScope = (entry: Entry) => !scope || entry === scope || hierarchy(entry).includes(scope);
  const matchesKind = (entry: Entry) => !query.kind || entry.kind === query.kind;
  const explicit = unique([
    ...(query.id ? [query.id] : []), ...(query.ids ?? []),
    ...(!query.id && !query.ids && query.text && byId.has(query.text) ? [query.text] : []),
  ]);
  let matches: Entry[];
  let status: InspectionStatus;
  const missingIds: string[] = [], ambiguousIds: string[] = [];
  if (explicit.length) {
    matches = explicit.flatMap((id) => {
      const found = (byId.get(id) ?? []).filter((entry) => matchesKind(entry) && insideScope(entry));
      if (found.length === 0) missingIds.push(id);
      if (found.length > 1) ambiguousIds.push(id);
      return found;
    });
    status = !matches.length ? 'not-found' : ambiguousIds.length ? 'ambiguous' : missingIds.length ? 'partial' : 'found';
  } else if (query.text) {
    const requested = words(query.text);
    matches = entries.filter((entry) => matchesKind(entry) && insideScope(entry))
      .map((entry) => ({ entry, relevance: score(entry, requested) }))
      .filter((match) => match.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance || a.entry.order - b.entry.order)
      .map(({ entry }) => entry);
    status = matches.length === 0 ? 'not-found' : matches.length === 1 ? 'found' : 'ambiguous';
  } else {
    matches = (scope ? scope.children : query.kind ? entries : entries.filter((entry) => !entry.parent))
      .filter(matchesKind);
    status = 'browse';
  }
  const full = query.detail ?? (Boolean(query.section) || Boolean(explicit.length && !ambiguousIds.length));
  const limit = Math.min(query.limit ?? (full ? explicit.length || 1 : 16), full ? 6 : 40);
  const results = page(matches, offset, limit);
  return {
    status, units: scene.units, ...results,
    items: results.items.map((entry) => full ? details(entry, scene, query) : describe(entry)),
    ...(missingIds.length ? { missingIds } : {}),
    ...(ambiguousIds.length ? { ambiguousIds } : {}),
  };
}
