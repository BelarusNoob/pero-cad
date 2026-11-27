import { requestedCabinetEdit, verifyCabinetEdit } from './cabinet-edit.js';
import { explicitEnvelope, type Envelope } from './dimensions.js';
import { editExisting } from './edit-plan.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import { webSpecSchema, withoutUnconfirmedFittingFlags, type FreePanel, type Module, type Motion, type Scene, type ScenePanel, type Vec3, type WebSpec } from './spec.js';

type Axis = keyof Envelope;
type Contract = ReturnType<typeof requestedCabinetEdit>;
type ShelfRule = Contract['shelves'][number];
const axes = ['width', 'height', 'depth'] as const;
const captions: Record<Axis, string> = { width: 'Ширина', height: 'Высота', depth: 'Глубина' };
const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е');
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const resizeVerb = 'увелич(?:ь|ьте|ить)|уменьш(?:и|ите|ить)|измен(?:и|ите|ить)|поменя(?:й|йте|ть)|сдела(?:й|йте|ть)|установ(?:и|ите|ить)|довед(?:и|ите|ти)|зада(?:й|йте|ть)';
const shelfVerbs = String.raw`добав\p{L}*|убер\p{L}*|убрат\p{L}*|удал\p{L}*|сним\p{L}*|остав\p{L}*|прибав\p{L}*|сохрани\p{L}*`;
const axisWord = '(?:ширин|высот|глубин)[ауыеой]*';
const boundary = new RegExp('(?:,\\s*|\\s+(?:и|затем|также|плюс)\\s+)(?=(?:' + resizeVerb + '|' +
  shelfVerbs + '|' + axisWord + ')(?!\\p{L}))', 'u');
const number = '[0-9]+(?:[.,][0-9]+)?';
const unit = '(?:мм|см|м)';
const cabinet = '(?:\\s+(?:(?:этого|данного|текущего|выбранного)(?:\\s+же)?\\s+)?(?:шкафа|корпуса|модуля|изделия))?';
const numeric = new RegExp('^(?:(?<verb>' + resizeVerb + ')\\s+)?(?:только\\s+)?(?<axis>' + axisWord + ')' + cabinet +
  '\\s*(?:с\\s+(?<before>' + number + ')\\s*(?<beforeUnit>' + unit + ')?\\s+)?(?<operator>до|на|равна|равной|:|=|—|–)?\\s*' +
  '(?<value>' + number + ')\\s*(?<unit>' + unit + ')?$', 'u');
const triplet = new RegExp('^(?:(?:' + resizeVerb + ')\\s+)?(?:только\\s+)?(?:габариты|размеры)' + cabinet +
  '\\s*(?:до|:|=|—|–)?\\s*(?:' + number + '\\s*[×xх]\\s*){2}' + number + '\\s*' + unit +
  '?(?:\\s*\\(\\s*[швгwhd]\\s*[×xх]\\s*[швгwhd]\\s*[×xх]\\s*[швгwhd]\\s*\\))?$', 'u');
const preservation = 'сохрани(?:те|ть)?|оставь(?:те)?|оставить|не\s+меняй(?:те)?|без\s+изменений';
const unchangedItem = '(?:все\\s+остальное|остальное|прочее|остальные\\s+(?:размеры|параметры)|внешний\\s+вид|' +
  '(?:число\\s+|количество\\s+)?(?:фасад\\p{L}*|двер\\p{L}*|пол(?:к\\p{L}*|ок))|' +
  'материал\\p{L}*|цвет\\p{L}*|отделк\\p{L}*|' + axisWord + ')';
const unchangedList = unchangedItem + '(?:\\s*(?:,|и)\\s*' + unchangedItem + ')*';
const keeps = new RegExp('^(?:(?:' + preservation + ')\\s+(?<after>' + unchangedList + ')(?:\\s+без\\s+изменений)?|' +
  '(?<before>' + unchangedList + ')\\s+(?:' + preservation + ')(?:\\s+без\\s+изменений)?)$', 'u');

const mm = (value: string, u?: string) => Number(value.replace(',', '.')) * (u === 'м' ? 1000 : u === 'см' ? 10 : 1);
const axisOf = (name: string): Axis => name.startsWith('шир') ? 'width' : name.startsWith('выс') ? 'height' : 'depth';

function clausesFor(text: string, target: Module) {
  const addressed = [normalize(target.name), normalize(target.id)].sort((a, b) => b.length - a.length)
    .reduce((raw, name) => raw.replace(new RegExp('(?<![\\p{L}\\p{N}_-])' + escape(name) + '(?![\\p{L}\\p{N}_-])', 'gu'), ' '), normalize(text));
  return addressed.replace(/[«»"]/gu, ' ').replace(/\s+(?:просьба|пожалуйста)\s*[,.:]\s*/gu, ' ')
    .split(/\.(?!\d)|[;!?\n]/u).flatMap(sentence => {
      const part = sentence.trim().replace(/^пожалуйста[\s,]+/u, '').replace(/[ \t]+/g, ' ');
      return keeps.test(part) ? [part] : part.split(boundary).map(piece => piece.trim()).filter(Boolean);
    });
}

function readParameters(text: string, spec: WebSpec, target: Module) {
  const requested: Envelope = {};
  const shelves: ShelfRule[] = [];
  const retained = new Set<Axis>();
  for (const clause of clausesFor(text, target)) {
    const preserve = keeps.exec(clause)?.groups;
    if (preserve) {
      const items = preserve.before ?? preserve.after;
      for (const match of items.matchAll(new RegExp(axisWord, 'gu'))) retained.add(axisOf(match[0]));
      if (/пол(?:к|ок)/u.test(items)) shelves.push({ kind: 'preserve' });
      continue;
    }
    const direct = numeric.exec(clause)?.groups;
    let dimensions: Envelope = {};
    if (direct) {
      const axis = axisOf(direct.axis), old = target[axis];
      const magnitude = mm(direct.value, direct.unit);
      const direction = direct.verb?.startsWith('увелич') ? 1 : direct.verb?.startsWith('уменьш') ? -1 : 0;
      if (direct.before && (direct.operator !== 'до' || Math.abs(mm(direct.before, direct.beforeUnit ?? direct.unit) - old) > .1)) return;
      if (direct.operator === 'на' && !direction) return;
      const desired = direct.operator === 'на' ? old + direction * magnitude : magnitude;
      if (direction && direction * (desired - old) < 0) return;
      dimensions = { [axis]: desired };
    } else if (triplet.test(clause)) {
      dimensions = explicitEnvelope(clause);
      if (Object.keys(dimensions).length !== 3) return;
    } else {
      const shelf = requestedCabinetEdit(clause, spec);
      if (!shelf.changesShelves || !shelf.shelves.length || !shelf.onlyParameters || shelf.otherAction || shelf.conflict) return;
      shelves.push(...shelf.shelves);
    }
    for (const key of axes) {
      if (dimensions[key] === undefined) continue;
      if (requested[key] !== undefined && requested[key] !== dimensions[key]) return;
      requested[key] = dimensions[key];
    }
  }
  if ([...retained].some(axis => requested[axis] !== undefined && requested[axis] !== target[axis])) return;
  return { requested, shelves };
}

function hasSeparateConstruction(spec: WebSpec, scene: Scene, target: Module) {
  const ids = new Set([...scene.panels, ...(scene.solids ?? [])].filter(part => part.moduleId === target.id).map(part => part.id));
  return spec.panels.some(part => ids.has(part.id + '/panel')) || (spec.solids ?? []).some(part => ids.has(part.id + '/solid')) ||
    (spec.motions ?? []).some(motion => motion.tracks.some(track => track.partIds.some(id => ids.has(id))));
}

function hasExpectedDatum(scene: Scene, target: Module, dimensions: Envelope) {
  const panels = scene.panels.filter(panel => panel.moduleId === target.id);
  if (!panels.length) return false;
  const worldAxes = target.yaw % 180 === 0 ? [0, 1, 2] : [2, 1, 0];
  return axes.every((key, index) => {
    if (dimensions[key] === undefined) return true;
    const axis = worldAxes[index];
    const actual = Math.max(...panels.map(panel => panel.max[axis])) - Math.min(...panels.map(panel => panel.min[axis]));
    return Math.abs(actual - target[key]) <= .1;
  });
}

const close = (a: number, b: number) => Math.abs(a - b) <= .1;
const precise = (mm: number) => Math.round(mm * 1_000_000) / 1_000_000;

function unmodifiedRectangle(panel: FreePanel, physical: ScenePanel) {
  if (panel.rotation || panel.bend || panel.contours || panel.outline !== 'rectangle' || panel.radius ||
      panel.holes.length || panel.milling?.length || physical.plane !== panel.plane) return false;
  const { x, y, z, uSize, vSize, thickness } = panel;
  const maximum = panel.plane === 'xy' ? [x + uSize, y + vSize, z + thickness] : [x + uSize, y + thickness, z + vSize];
  return [x, y, z].every((mm, i) => close(mm, physical.min[i]) && close(maximum[i], physical.max[i]));
}

function resizeLeafRow(leaves: FreePanel[], module: Module, next: Module) {
  const datum = leaves[0];
  if (!datum || !leaves.every(leaf => close(leaf.y, datum.y) && close(leaf.vSize, datum.vSize) &&
      close(leaf.z, module.z) && leaf.thickness <= (module.frontClearance ?? 0) + .1)) return;
  const gaps = leaves.map((leaf, index) => leaf.x - (index ? leaves[index - 1].x + leaves[index - 1].uSize : module.x));
  const last = leaves.at(-1)!;
  gaps.push(module.x + module.width - last.x - last.uSize);
  const bottomReveal = datum.y - (module.y + module.plinth), topReveal = module.y + module.height - (datum.y + datum.vSize);
  if ([...gaps, bottomReveal, topReveal].some(gap => gap < -.1 || gap > 20)) return;
  const width = next.width - gaps.reduce((total, gap) => total + gap, 0);
  const previous = leaves.reduce((total, leaf) => total + leaf.uSize, 0);
  const height = next.height - next.plinth - bottomReveal - topReveal;
  if (width <= 0 || height <= 0) return;
  let x = module.x;
  return leaves.map((leaf, index) => {
    x += gaps[index];
    const replacement = { ...leaf, x: precise(x), uSize: precise(width * leaf.uSize / previous), vSize: precise(height) };
    x += replacement.uSize;
    return replacement;
  });
}

function updateHinges(motions: readonly Motion[], old: FreePanel[], next: FreePanel[]) {
  const byPart = new Map(old.map((panel, index) => [panel.id + '/panel', { panel, replacement: next[index] }]));
  const encountered = new Set<string>();
  const adjusted: Motion[] = [];
  for (const motion of motions) {
    const ids = motion.tracks.flatMap(track => track.partIds).filter(id => byPart.has(id));
    if (!ids.length) { adjusted.push(motion); continue; }
    const [track] = motion.tracks, [id] = ids;
    if (ids.length !== 1 || encountered.has(id) || motion.kind !== 'door' || motion.base !== 0 || motion.requiresOpen?.length ||
        motion.tracks.length !== 1 || track.type !== 'hinge' || track.partIds.length !== 1 ||
        !close(track.axis[0], 0) || !close(Math.abs(track.axis[1]), 1) || !close(track.axis[2], 0)) return;
    const { panel, replacement } = byPart.get(id)!;
    const left = track.pivot[0] - panel.x, right = track.pivot[0] - (panel.x + panel.uSize);
    const fromLeft = Math.abs(left) < Math.abs(right), inset = fromLeft ? left : right;
    if (Math.abs(inset) > 15 || Math.abs(track.pivot[2] - panel.z) > panel.thickness + .1) return;
    const pivot: Vec3 = [precise(replacement.x + (fromLeft ? 0 : replacement.uSize) + inset), track.pivot[1], track.pivot[2]];
    encountered.add(id);
    adjusted.push({ ...motion, tracks: [{ ...track, pivot }] });
  }
  return encountered.size === old.length ? adjusted : undefined;
}

function resizeLooseShelves(old: FreePanel[], lower: ScenePanel, upper: ScenePanel, module: Module, next: Module, count: number,
  reserved: Set<string>) {
  const exemplar = old[0];
  if (!exemplar) return count ? undefined : [];
  const thickness = exemplar.thickness, floor = lower.max[1], roof = upper.min[1];
  if (!old.every(panel => panel.groupId === exemplar.groupId && panel.materialId === exemplar.materialId &&
      panel.edgeMaterial === exemplar.edgeMaterial && panel.band === exemplar.band &&
      [panel.x - exemplar.x, panel.z - exemplar.z, panel.thickness - thickness,
        panel.uSize - exemplar.uSize, panel.vSize - exemplar.vSize].every(delta => close(delta, 0)) &&
      panel.y >= floor - .1 && panel.y + thickness <= roof + .1)) return;
  const resizeLevels = count !== old.length || !close(next.height, module.height);
  const originalGap = (roof - floor - old.length * thickness) / (old.length + 1);
  if (resizeLevels && old.some((panel, index) => !close(panel.y, floor + originalGap * (index + 1) + thickness * index))) return;
  const top = roof + next.height - module.height;
  const gap = (top - floor - count * thickness) / (count + 1);
  const width = exemplar.uSize + next.width - module.width, depth = exemplar.vSize + next.depth - module.depth;
  if (width <= 0 || depth <= 0 || (count > 0 && gap < 12)) return;
  let serial = 0;
  return Array.from({ length: count }, (_, index) => {
    const previous = old[index];
    let id = previous?.id;
    while (!id || (!previous && reserved.has(id))) id = module.id.slice(0, 43) + '-added-shelf-' + ++serial;
    reserved.add(id);
    return { ...(previous ?? exemplar), id, name: previous?.name ?? 'Полка ' + (index + 1),
      uSize: precise(width), vSize: precise(depth), y: resizeLevels ? precise(floor + gap * (index + 1) + thickness * index) : previous.y };
  });
}

/** Retain free parts and their group/track IDs when a cabinet was authored as a rectangular carcass with free leaves. */
function resizeFreeCabinet(spec: WebSpec, scene: Scene, module: Module, dimensions: Envelope, count: number) {
  if (spec.modules.length !== 1 || module.yaw || module.doors || module.drawers || module.partitions || module.shelves ||
      module.countertop || spec.objectEdits?.length || scene.solids?.some(solid => solid.moduleId === module.id)) return;
  const physical = new Map(scene.panels.filter(panel => panel.moduleId === module.id).map(panel => [panel.id, panel]));
  const sources = spec.panels.filter(panel => physical.has(panel.id + '/panel'));
  if (sources.some(panel => !((panel.role === 'front' && panel.plane === 'xy') || (panel.role === 'shelf' && panel.plane === 'xz')) ||
      !unmodifiedRectangle(panel, physical.get(panel.id + '/panel')!))) return;
  const leaves = sources.filter(panel => panel.role === 'front').sort((a, b) => a.x - b.x);
  const shelves = sources.filter(panel => panel.role === 'shelf').sort((a, b) => a.y - b.y);
  const leafPartIds = new Set(leaves.map(panel => panel.id + '/panel'));
  if (spec.motions?.some(motion => motion.tracks.some(track => track.partIds.some(id => physical.has(id) && !leafPartIds.has(id))))) return;
  const floor = physical.get(module.id + '/bottom'), roof = physical.get(module.id + '/top');
  const left = physical.get(module.id + '/side-l'), right = physical.get(module.id + '/side-r');
  const back = physical.get(module.id + '/back');
  if (!floor || !roof || !left || !right || !leaves.length || shelves.some(panel =>
    !close(panel.x, left.max[0]) || !close(panel.x + panel.uSize, right.min[0]) ||
    panel.z < module.z + (module.frontClearance ?? 0) - .1 || panel.z + panel.vSize > (back?.min[2] ?? module.z + module.depth) + .1)) return;
  const next = { ...module, ...dimensions };
  const resized = resizeLeafRow(leaves, module, next);
  if (!resized) return;
  const motions = updateHinges(spec.motions ?? [], leaves, resized);
  const ids = new Set([module.id, ...spec.panels.map(panel => panel.id), ...(spec.groups ?? []).map(g => g.id),
    ...(spec.solids ?? []).map(solid => solid.id), ...(spec.assemblies ?? []).map(a => a.id)]);
  const updatedShelves = resizeLooseShelves(shelves, floor, roof, module, next, count, ids);
  if (!motions || !updatedShelves) return;
  const replacement = new Map([...resized, ...updatedShelves].map(panel => [panel.id, panel]));
  const original = new Set(sources.map(panel => panel.id));
  const panels = [...spec.panels.flatMap(panel => replacement.get(panel.id) ?? (original.has(panel.id) ? [] : panel)),
    ...updatedShelves.filter(panel => !original.has(panel.id))];
  return webSpecSchema.parse({ ...spec, modules: [next], panels, motions });
}

/** Apply a fully recognized parameter edit to a compiled cabinet in one local transaction. */
export function readFastCabinetParameters(text: string, stored: WebSpec) {
  if (text.trim().endsWith('?')) return;
  const prior = webSpecSchema.safeParse(stored);
  if (!prior.success) return;
  const current = prior.data;
  const requested = requestedCabinetEdit(text, current);
  const target = current.modules.find(module => module.id === requested.moduleId);
  if (!target || target.kitchenRow || target.sharedSides?.left || target.sharedSides?.right ||
      current.sharedRuns?.some(run => run.moduleIds.includes(target.id))) return;
  const plan = readParameters(text, current, target);
  if (!plan || (!Object.keys(plan.requested).length && plan.shelves.every(rule => rule.kind === 'preserve'))) return;
  if (plan.shelves.filter(rule => rule.kind === 'delta').length > 1) return;
  return { current, target, plan };
}

export function applyFastCabinetEdit(input: WebTurnInput): WebTurnResult | undefined {
  if (!input.current || input.images.some(image => image.source !== 'project') || input.referenceSpec) return;
  const parameters = readFastCabinetParameters(input.text, input.current);
  if (!parameters) return;
  const { current, target, plan } = parameters;
  try {
    const before = input.previousScene??compileScene(current);
    const free = hasSeparateConstruction(current, before, target);
    if (!hasExpectedDatum(before, target, plan.requested)) return;
    const beforeCount = before.panels.filter(panel => panel.moduleId === target.id && panel.role === 'shelf').length;
    const counts = new Set(plan.shelves.map(rule => rule.kind === 'count' ? rule.value :
      rule.kind === 'delta' ? beforeCount + rule.value : beforeCount));
    if (!counts.size) counts.add(beforeCount);
    const [count] = counts;
    if (counts.size !== 1 || !Number.isInteger(count) || count < 0 || count > 40 ||
        (!free && count !== beforeCount && (target.partitions || target.drawers || beforeCount !== target.shelves))) return;
    const dimensions = { width: target.width, height: target.height, depth: target.depth, ...plan.requested };
    const params = { ...plan.requested, ...(count !== beforeCount && { shelves: count }) };
    const candidate = free ? resizeFreeCabinet(current, before, target, plan.requested, count) : undefined;
    if (free && !candidate) return;
    const changed = candidate ? { spec: candidate, changed: count !== beforeCount || axes.some(axis => dimensions[axis] !== target[axis]) } :
      editExisting(current, { operations: [{ action: 'setParameters', target: { kind: 'module', id: target.id }, params }] });
    const contract: Contract = { moduleId: target.id, dimensions: free ? dimensions : plan.requested, shelves: [{ kind: 'count', value: count }],
      onlyParameters: !free, otherAction: false, conflict: false, changesShelves: count !== beforeCount };
    const verified = verifyCabinetEdit(current, before, changed.spec, contract);
    if (free && (verified.completedDimensions || verified.completedShelves !== undefined)) return;
    const details = axes.flatMap(key => plan.requested[key] === undefined ? [] : [captions[key] + ' — ' + plan.requested[key] + ' мм']);
    if (plan.shelves.some(rule => rule.kind !== 'preserve')) details.push('Полок — ' + count);
    const text = details.join('. ') + '.' + (free && count !== beforeCount && count > 0 ? ' Полки распределены равномерно.' : '');
    if (!changed.changed) return { kind: 'answer', text };
    const normalized = withoutUnconfirmedFittingFlags(verified.spec).modules.find(module => module.id === target.id)!;
    return { kind: 'propose', text, spec: { ...verified.spec,
      modules: verified.spec.modules.map(module => module.id === target.id ? normalized : module) } };
  } catch {
    return undefined;
  }
}
