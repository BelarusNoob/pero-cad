import { compileCompoundAssembly, type CompoundAssemblyInput } from './compound-geometry.js';
import { lowerRectifiedPhotoCasework, metric } from './compound-photo-casework.js';
import type { CompoundPhotoCalibration, CompoundPhotoEvidence } from './compound-photo-evidence.js';
import { readFrontalPhotoRaster, type FrontBox } from './compound-photo-front-raster.js';
import { literalCompoundCaseworkDimensions, type CompoundPhotoNode, type CompoundPhotoPerception } from './compound-photo-perception.js';
import type { Vec2 } from './spec.js';

type Case = Extract<CompoundAssemblyInput['nodes'][number], { kind: 'casework' }>;
type Front = NonNullable<CompoundPhotoNode['facades']>[number];
type Quad = [Vec2, Vec2, Vec2, Vec2];
type Raster = Awaited<ReturnType<typeof readFrontalPhotoRaster>>;
type Lining = NonNullable<NonNullable<Case['block']['openNiche']>['lining']>;

const center = (a: number, b: number) => (a + b) / 2;
const defaultDepthMm = 600;
const plane = (node: CompoundPhotoNode) => node.planes.find(plane => plane.face === 'front');
const rectangle = ({ left, right, top, bottom }: FrontBox): Quad => [[left, top], [right, top], [right, bottom], [left, bottom]];
const box = ([a, b, c, d]: Quad): FrontBox => ({ left: center(a[0], d[0]), right: center(b[0], c[0]),
  top: center(a[1], b[1]), bottom: center(d[1], c[1]) });
const containsX = (part: FrontBox, host: FrontBox, tolerance: number) =>
  part.left >= host.left - tolerance && part.right <= host.right + tolerance;

function frontalBox(node: CompoundPhotoNode): FrontBox | undefined {
  const front = plane(node), q = front?.quad;
  if (!q || front.hidden?.length || node.planes.length !== 1 || node.profile || node.cylinder) return;
  const bounds = box(q), h = bounds.bottom - bounds.top, w = bounds.right - bounds.left;
  const limits = Math.max(2, h * .014);
  if (h < 45 || w < 20 || w / h > 5 ||
    Math.max(Math.abs(q[0][0] - q[3][0]), Math.abs(q[1][0] - q[2][0])) > Math.min(limits, w * .1) ||
    Math.max(Math.abs(q[0][1] - q[1][1]), Math.abs(q[3][1] - q[2][1])) > limits) return;
  return bounds;
}

function attachedPanels(source: CompoundPhotoPerception, cabinets: readonly CompoundPhotoNode[]) {
  const contacts = source.assembly.relations.filter(relation => relation.kind === 'contact');
  const cabinetIds = new Set(cabinets.map(node => node.id));
  const attached = new Map<string, { backing: CompoundPhotoNode; mirror?: CompoundPhotoNode }>();
  const claimed = new Set<string>();
  for (const cabinet of cabinets) {
    const links = contacts.filter(link => link.lowerId === cabinet.id);
    if (!links.length) continue;
    const backing = source.assembly.nodes.find(node => node.id === links[0].upperId);
    if (links.length !== 1 || links[0].axis !== 'z' || backing?.kind !== 'panel' || !plane(backing) ||
      !['wood', 'board', 'paint'].includes(backing.finish.kind) || claimed.has(backing.id)) return;
    const mounts = contacts.filter(link => link.lowerId === backing.id);
    const mirror = mounts.length ? source.assembly.nodes.find(node => node.id === mounts[0].upperId) : undefined;
    if (mounts.length && (mounts.length !== 1 || mounts[0].axis !== 'z' || mirror?.kind !== 'panel' ||
      mirror.finish.kind !== 'glass' || !/зеркал|mirror/iu.test(mirror.name) || !plane(mirror) || claimed.has(mirror.id))) return;
    claimed.add(backing.id);
    if (mirror) claimed.add(mirror.id);
    attached.set(cabinet.id, { backing, mirror });
  }
  if (source.assembly.nodes.some(node => !cabinetIds.has(node.id) && !claimed.has(node.id)) ||
    contacts.length !== claimed.size) return;
  return attached;
}

function splitNiche(node: CompoundPhotoNode, front: FrontBox, lined: boolean):
  { facades: Front[]; shelves: CompoundPhotoNode['shelves']; openingIds: string[] } | undefined {
  const fields = node.facades ?? [];
  const niches = fields.filter(field => field.kind === 'open').map(open => {
    const area = box(open.quad), tolerance = Math.max(3, (area.right - area.left) * .06);
    const drawers = fields.filter(field => {
      if (field.kind !== 'drawer') return false;
      const rect = box(field.quad);
      return containsX(rect, area, tolerance) && rect.top > area.top && rect.top < area.bottom;
    });
    return { open, area, drawers };
  }).filter(({ drawers }) => drawers.length || lined);
  if (!niches.length) return lined ? undefined : { facades: fields, shelves: node.shelves, openingIds: [] };
  if (niches.length !== 1) return;
  const { open, area, drawers } = niches[0];
  if (area.top - front.top > Math.max(9, (front.bottom - front.top) * .04)) return;
  if (!drawers.length) return { facades: fields, shelves: [], openingIds: [open.id] };
  const columns: { left: number; right: number; top: number }[] = [];
  for (const drawer of drawers) {
    const { left, right, top } = box(drawer.quad);
    const column = columns.find(column => Math.min(right, column.right) - Math.max(left, column.left) >=
      .65 * Math.max(right - left, column.right - column.left));
    if (column) column.top = Math.min(column.top, top);
    else columns.push({ left, right, top });
  }
  columns.sort((a, b) => a.left - b.left);
  const margin = Math.max(5, (area.right - area.left) * .07);
  if (columns[0].left - area.left > margin || area.right - columns.at(-1)!.right > margin ||
    columns.some((column, i) => i > 0 && Math.abs(column.left - columns[i - 1].right) > margin)) return;
  const ids = new Set(fields.map(field => field.id));
  const split = columns.map((column, i): Front => {
    const prefix = `${open.id.slice(0, 50)}-open-${i + 1}`;
    let id = prefix;
    for (let serial = 2; ids.has(id); serial++) id = `${prefix}-${serial}`;
    ids.add(id);
    return { ...open, id, quad: rectangle({ left: column.left, right: column.right, top: front.top, bottom: column.top }) };
  });
  return { facades: [...fields.filter(field => field !== open), ...split], shelves: [], openingIds: split.map(field => field.id) };
}

function liningFor(node: CompoundPhotoNode, base: CompoundPhotoNode, attached: { backing: CompoundPhotoNode; mirror?: CompoundPhotoNode } | undefined,
  registered: ReadonlyMap<string, CompoundPhotoNode>, section: Case, boxAt: FrontBox, scale: number, raster: Raster | undefined): Lining | undefined {
  const opening = section.block.openNiche!;
  const { bays, plinth = 0, height } = section.block;
  const first = bays.findIndex(bay => bay.id === opening.bayIds[0]);
  const bayLeft = bays.slice(0, first).reduce((n, bay) => n + bay.width, 0);
  const bayRight = bayLeft + bays.slice(first, first + opening.bayIds.length).reduce((n, bay) => n + bay.width, 0);
  const xAt = (px: number) => (px - boxAt.left) * scale, yAt = (px: number) => (boxAt.bottom - px) * scale;
  const backing = attached?.backing, observed = backing && box(plane(backing)!.quad);
  const display = { left: boxAt.left + bayLeft / scale, right: boxAt.left + bayRight / scale, top: boxAt.top, bottom: boxAt.bottom };
  if (observed && (!containsX(observed, display, (display.right - display.left) * .14) || observed.top < display.top - 15 ||
    observed.right - observed.left < .6 * (display.right - display.left))) return;
  const x = metric(bayLeft + 10), right = metric(bayRight - 8), y = metric(plinth + 1), upper = height;
  if (right - x < 40 || upper - y < 60) return;
  const slatted = backing && /ре(еч|йк)|ламел|slat/iu.test(backing.name);
  const period = slatted && raster?.slatPeriod(display);
  const count = slatted ? Math.min(120, Math.max(2, Math.round((right - x) / (period ? period * scale : 45)))) : 0;
  const materialId = backing ? 'board-oak' : 'back-hdf';
  const lining: Lining = { id: backing?.id ?? node.id.slice(0, 56) + '-lining', name: backing?.name ?? 'Панель открытой ниши',
    x, y, width: metric(right - x), height: metric(upper - y), materialId, thickness: 4,
    ...(count > 0 && { slats: { count, width: metric((right - x) / count * .54), projection: 7, materialId } }) };
  if (attached?.mirror) {
    const mirror = attached.mirror, read = registered.get(mirror.id), measured = box(plane(read ?? mirror)!.quad);
    const left = metric(xAt(measured.left) - x), base = metric(yAt(measured.bottom) - y);
    const width = metric(xAt(measured.right) - xAt(measured.left)), height = metric(yAt(measured.top) - yAt(measured.bottom));
    if (left < 0 || base < 0 || left + width > lining.width || base + height > lining.height) return;
    lining.mirrors = [{ id: mirror.id, name: mirror.name, x: left, y: base, width, height }];
  }
  const matches = new Set(base.facades?.filter(field => field.kind === 'open').map(field => field.id));
  const sourceShelves = base.shelves?.filter(shelf => matches.has(shelf.faceId)) ?? [];
  const measuredShelves = node.shelves?.filter(shelf => matches.has(shelf.faceId)) ?? [];
  let cursor = bayLeft;
  const steps = bays.slice(first, first + opening.bayIds.length).map(bay => {
    const left = cursor;
    cursor += bay.width;
    return { left, right: cursor, top: height - bay.zones.at(-1)!.height };
  });
  lining.shelves = sourceShelves.flatMap((source, i) => {
    const length = Math.abs(source.edge[0][0] - source.edge[1][0]);
    const selected = measuredShelves.find(shelf => Math.abs(Math.abs(shelf.edge[0][0] - shelf.edge[1][0]) - length) < length * .17 &&
      Math.abs(center(shelf.edge[0][1], shelf.edge[1][1]) - center(source.edge[0][1], source.edge[1][1])) < (boxAt.bottom - boxAt.top) * .07) ?? source;
    const [a, b] = selected.edge;
    const left = Math.max(x, xAt(Math.min(a[0], b[0]))), right = Math.min(x + lining.width, xAt(Math.max(a[0], b[0])));
    const shelfY = yAt(center(a[1], b[1])) - 9;
    if (right - left < 60 || shelfY + 18 > height || steps.some(step => step.left < right && step.right > left && shelfY < step.top + 66)) return [];
    return [{ id: `shelf-${i + 1}`, name: 'Полка ниши', x: metric(left - x), y: metric(shelfY - y),
      width: metric(right - left), depth: Math.min(section.block.depth - 55, right - left > lining.width * .7 ? 220 : 110), materialId: 'board-oak' }];
  });
  return lining;
}

export async function placeFrontalPhotoCabinets(source: CompoundPhotoPerception, brief: string, imageSize: CompoundPhotoEvidence['imageSize'],
  bytes: Buffer, registered?: CompoundPhotoPerception): Promise<CompoundPhotoCalibration | undefined> {
  const cabinets = source.assembly.nodes.filter(node => node.kind === 'casework');
  if (cabinets.length < 2 || cabinets.length > 16) return;
  const stated = literalCompoundCaseworkDimensions(source, brief);
  const authored = new Map<string, number>();
  for (const value of stated) {
    const key = `${value.nodeId}:${value.axis}`, previous = authored.get(key);
    if (previous !== undefined && value.valueMm !== previous) return;
    authored.set(key, value.valueMm);
  }
  const dimension = (id: string, axis: 'width' | 'height' | 'depth') => authored.get(`${id}:${axis}`);
  const authoredHeight = dimension(cabinets[0].id, 'height');
  if (authoredHeight === undefined || cabinets.some(node => dimension(node.id, 'height') !== authoredHeight)) return;
  const height = authoredHeight;
  const grounds = source.assembly.relations.filter(relation => relation.kind === 'ground');
  if (grounds.length !== cabinets.length || grounds.some(ground => !cabinets.some(node => node.id === ground.nodeId))) return;
  const groundById = new Map(grounds.map(ground => [ground.nodeId, ground.points]));
  const boxes = cabinets.flatMap(node => {
    const bounds = frontalBox(node), points = groundById.get(node.id);
    if (!bounds || !points?.length || points.some(([x, y]) => x < bounds.left - 8 || x > bounds.right + 8 ||
      Math.abs(y - bounds.bottom) > (bounds.bottom - bounds.top) * .04)) return [];
    return [{ node, bounds }];
  }).sort((a, b) => a.bounds.left - b.bounds.left);
  if (boxes.length !== cabinets.length) return;
  const first = boxes[0].bounds, tolerance = Math.max(3, (first.bottom - first.top) * .032);
  if (boxes.some(({ bounds }, i) => Math.abs(bounds.top - first.top) > tolerance || Math.abs(bounds.bottom - first.bottom) > tolerance ||
    i > 0 && bounds.left - boxes[i - 1].bounds.right < Math.max(4, tolerance * .2))) return;
  const attachments = attachedPanels(source, cabinets);
  if (!attachments) return;
  const attached = attachments;
  const raster = await readFrontalPhotoRaster(bytes, imageSize).catch(() => undefined);
  const original = boxes.map(({ bounds }) => bounds);
  const detected = raster?.measureFronts(original);
  const initial = detected ?? original;
  const top = initial.reduce((sum, bounds) => sum + bounds.top, 0) / initial.length;
  const floor = initial.reduce((sum, bounds) => sum + bounds.bottom, 0) / initial.length;
  const scale = height / (floor - top), left = initial[0].left;
  const observed = new Map(registered?.assembly.nodes.map(node => [node.id, node]) ?? []);
  const estimatedCabinetDepths = cabinets.filter(node => dimension(node.id, 'depth') === undefined).map(node => node.id);
  const assumptions = ['Ширина и расстояние между шкафами рассчитаны по общей высоте в лицевой плоскости.'];
  if (estimatedCabinetDepths.length) assumptions.push('Глубина шкафов оценена для эскиза. Фронтальный вид скрывает боковины.');
  if (attached.size) assumptions.push('Толщина реек и глубина полок оценены по фронтальному виду. Скрытые узлы крепления приняты эскизно.');

  function lower(useRegistered: boolean): CompoundPhotoCalibration | undefined {
    const observations = useRegistered ? observed : new Map<string, CompoundPhotoNode>();
    const nodes: Case[] = [], relations: NonNullable<CompoundAssemblyInput['relations']> = [];
    const anchors: CompoundPhotoEvidence['anchors'] = [];
    for (const [i, { node }] of boxes.entries()) {
      const { left: a, right: b } = initial[i], frame = { left: a, right: b, top, bottom: floor };
      const read = observations.get(node.id) ?? node;
      const width = dimension(node.id, 'width') ?? metric((b - a) * scale), depth = dimension(node.id, 'depth') ?? defaultDepthMm;
      const x = metric((a - left) * scale);
      if (width < 100 || width > 12_000 || x > 24_000 || depth < 60 || Math.abs(width - (b - a) * scale) > (b - a) * scale * .09) return;
      const lowestFace = Math.max(...(read.facades ?? []).filter(field => field.kind !== 'open').map(field => box(field.quad).bottom));
      const plinth = lowestFace < floor && floor - lowestFace <= (floor - top) * .09 ? metric((floor - lowestFace) * scale) : 0;
      const structuralPlinth = plinth >= 18 && plinth <= 300 ? plinth : 0;
      const extras = attached.get(node.id), split = splitNiche(read, frame, !!extras);
      if (!split) return;
      const section = lowerRectifiedPhotoCasework({ ...read, facades: split.facades, shelves: split.shelves,
        planes: [{ face: 'front', quad: rectangle({ ...frame, bottom: floor - structuralPlinth / scale }) }] },
      { x, y: 0, z: 0, width, height: height - structuralPlinth, depth, yaw: 0 }, false);
      if (!section) return;
      // Keep the physical material of the mirrored leaves when selecting the cabinet board from the photo.
      delete section.appearance;
      section.block.height = height;
      section.block.plinth = structuralPlinth;
      if (split.openingIds.length) {
        const bayIds = section.block.bays.filter(bay => split.openingIds.includes(bay.zones.at(-1)!.id)).map(bay => bay.id);
        if (bayIds.length !== split.openingIds.length) return;
        section.block.openNiche = { bayIds };
        const lining = liningFor(read, node, extras, observations, section, frame, scale, raster);
        if (!lining) return;
        section.block.openNiche.lining = lining;
      }
      const previous = nodes.at(-1);
      if (previous) {
        const gap = metric(x - previous.block.x - previous.block.width);
        if (gap < .2) return;
        relations.push({ kind: 'clearance', firstId: previous.id, secondId: node.id, axis: 'x', minMm: gap });
      }
      nodes.push(section);
      relations.push({ kind: 'ground', nodeId: node.id });
      const quote = stated.find(value => value.nodeId === node.id && value.axis === 'height')!.quote;
      anchors.push({ nodeId: node.id, face: 'front', edge: 3, lengthMm: height, quote, from: [a, floor], to: [a, top], worldAxis: 1 });
    }
    const input = { name: source.subject.slice(0, 140), nodes, relations, assumptions };
    try { compileCompoundAssembly(input); } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID') return;
      throw error;
    }
    const image = source.assembly.image;
    const regions = source.assembly.nodes.map(node => ({ nodeId: node.id, kind: node.kind,
      loops: [...node.regions?.filter(region => region.image === image).map(region => region.polygon) ?? [],
        ...node.planes.filter(plane => !plane.hidden?.length).map(plane => [...plane.quad])],
      facadeKinds: node.facades?.map(face => face.kind), groundPoints: groundById.get(node.id) }));
    return { input, evidence: { image, imageSize, camera: [[1 / scale, 0, 0, left], [0, -1 / scale, 0, floor], [0, 0, 0, 1]],
      regions, anchor: anchors[0], anchors, assumptions, caseworkDimensions: stated, frontalCasework: true, estimatedCabinetDepths } };
  }
  return (registered && lower(true)) ?? lower(false);
}
