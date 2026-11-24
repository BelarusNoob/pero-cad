import { materialOptions } from './spec.js';
import type { SourceNote } from './reference-context.js';
import type { DrawingProfile } from './drawing-detail.js';
import { storageCompositionSchema } from './storage-composition.js';

type Extents = { width: number; height: number; depth: number };
type SharedSides = { left?: boolean; right?: boolean };
type Block = Extents & {
  id: string; name: string; x: number; y: number; z: number; yaw?: number; plinth?: number;
  sharedSides?: SharedSides;
};
type Wall = { x: number; z: number; width: number; yaw?: number };

export type StorageEnvelopeLayout = {
  blocks: readonly Block[];
  wallPanels?: readonly Wall[];
  assumptions?: readonly string[];
  finishes?: { boardMaterial?: string };
};
export type StorageEnvelopeAdjustment = {
  label: string;
  blockIds: string[];
  before: Extents;
  after: Extents;
  profileHeights?: { blockId: string; before: number; after: number; estimated: boolean }[];
  sharedSides?: { blockId: string; sides: SharedSides }[];
};

type Labelled = { label: string; size: Extents };
type Group = { start: number; end: number; blocks: Block[]; size: Extents };
const EPS = .05;
const close = (left: number, right: number) => Math.abs(left - right) <= EPS;
const rounded = (mm: number) => Math.round(mm * 1000) / 1000;
const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
  .replace(/^[\d.)]+\s*/, '').replace(/[_"«»]/g, ' ').replace(/\s+/g, ' ').trim();
const sizeRules = storageCompositionSchema.shape.blocks.element.shape;
const profileTolerance = .02;

function sentences(value: string) {
  return value.split(/[;\r\n!?]|\.(?=\s+[\p{L}«“])/u).map(clause => clause.trim());
}

function mm(number: string, unit: string) {
  const scale = /^(?:см|cm)$/i.test(unit) ? 10 : /^(?:м|m)$/i.test(unit) ? 1000 : 1;
  return Number(number.replaceAll(/[\u00a0\u202f]/g, '').replace(',', '.')) * scale;
}

function writtenEnvelopes(lines: readonly string[]): Labelled[] {
  const result: Labelled[] = [];
  for (const line of lines.flatMap(sentences)) {
    const match = /^(?<name>[^;!?]{1,120}?)\s*(?:[:=–—-]\s*)?(?<w>\d+(?:[\u00a0\u202f]\d{3})*(?:[.,]\d+)?)\s*[×xх*]\s*(?<h>\d+(?:[\u00a0\u202f]\d{3})*(?:[.,]\d+)?)\s*[×xх*]\s*(?<d>\d+(?:[\u00a0\u202f]\d{3})*(?:[.,]\d+)?)\s*(?<unit>мм|см|м|mm|cm|m)\.?\s*»?$/iu.exec(line)?.groups;
    if (!match) continue;
    const label = match.name.replace(/\s*[:=–—-]\s*$/u, '').trim();
    const entity = normalize(label);
    if (!/(?:блок|корпус|шкаф|пенал|гардероб|тумб|банкетк|композици|издели|модул)/iu.test(entity) ||
        /(?:проем|внутренн|(?:полк|двер|створк|панел|рейк|фасад|цокол|антресол|зеркал)\p{L}*|примерно|ориентировочно)/iu.test(entity))
      continue;
    const order = /\(([швгwhd])\s*[×xх*]\s*([швгwhd])\s*[×xх*]\s*([швгwhd])\)/iu.exec(label);
    const values = [match.w, match.h, match.d].map(number => mm(number, match.unit));
    const axis = (symbol: string): keyof Extents => /[шw]/iu.test(symbol) ? 'width'
      : /[вh]/iu.test(symbol) ? 'height' : 'depth';
    const dimensions: (keyof Extents)[] = order ? order.slice(1).map(axis) : ['width', 'height', 'depth'];
    if (new Set(dimensions).size !== 3 || values.some(value => !Number.isFinite(value) || value <= 0)) continue;
    const size = Object.fromEntries(dimensions.map((dimension, index) => [dimension, values[index]])) as Extents;
    result.push({ label: order ? label.replace(order[0], '').trim() : label, size });
  }
  return result;
}

/** Only a common, front-aligned X row gives an unambiguous photographic left and right. */
function groupsOnX(blocks: readonly Block[]): Group[] {
  const first = blocks[0];
  if (!first || blocks.some(block => (block.yaw ?? 0) !== 0 || !close(block.y, first.y) || !close(block.z, first.z)))
    return [];
  const groups: Group[] = [];
  for (const block of [...blocks].sort((a, b) => a.x - b.x)) {
    const previous = groups.at(-1), end = block.x + block.width;
    if (previous && block.x < previous.end - EPS) return [];
    if (previous && close(block.x, previous.end)) {
      previous.blocks.push(block);
      previous.end = end;
      previous.size = {
        width: end - previous.start, height: Math.max(previous.size.height, block.height),
        depth: Math.max(previous.size.depth, block.depth),
      };
    } else {
      groups.push({ start: block.x, end, blocks: [block],
        size: { width: block.width, height: block.height, depth: block.depth } });
    }
  }
  return groups;
}

function groupFor(fact: Labelled, groups: readonly Group[], soleFact: boolean) {
  const label = normalize(fact.label)
    .replace(/^(?:(?:наружн\p{L}*|общ\p{L}*)\s+)?(?:габарит\p{L}*|размер\p{L}*)\s+/u, '');
  const named = groups.filter(group => group.blocks.some(block => [normalize(block.name), normalize(block.id)].includes(label)));
  if (named.length) return named.length === 1 && named[0].blocks.length === 1 ? named[0] : undefined;
  const slots = [
    /(?<!\p{L})(?:лев\p{L}*|left)(?!\p{L})/iu,
    /(?<!\p{L})(?:средн\p{L}*|центральн\p{L}*|middle|cent(?:er|re))(?!\p{L})/iu,
    /(?<!\p{L})(?:прав\p{L}*|right)(?!\p{L})/iu,
  ];
  const positions = slots.flatMap((rule, index) => rule.test(label) ? [index] : []);
  if (positions.length > 1) return undefined;
  if (groups.length === 1 && soleFact &&
      (groups[0].blocks.length === 1 || /(?:блок|издели|композици)/u.test(label)))
    return groups[0];
  if (positions.length !== 1 || groups.length < 2) return undefined;
  const position = positions[0];
  const result = position === 0 ? groups[0] : position === 2 ? groups.at(-1) :
    groups.length % 2 ? groups[Math.floor(groups.length / 2)] : undefined;
  // In a cluster of several bodies an enclosure label can name the whole, not a particular tall unit.
  return result && (result.blocks.length === 1 || /(?:блок|издели|композици)/u.test(label)) ? result : undefined;
}

function documentedGap(lines: readonly string[]) {
  const values = lines.flatMap(sentences).flatMap(line => {
    const match = /зазор\s+между\s+(?:двумя\s+)?(?:корпусами|блоками|изделиями|композициями|шкафами)\s*(?:[:=–—-]\s*)?(?:~\s*|≈\s*|около\s+|примерно\s+)?(\d+(?:[.,]\d+)?)\s*(мм|см|м|mm|cm|m)(?!\p{L})/iu.exec(line);
    return match ? [mm(match[1], match[2])] : [];
  });
  return values.length && values.every(value => close(value, values[0])) ? values[0] : undefined;
}

function blockWidths(group: Group, target: number) {
  const widths = group.blocks.map(block => block.width);
  if (close(group.size.width, target)) return widths;
  const clear = widths.reduce((a, b) => a + b, 0);
  const innerGaps = group.size.width - clear;
  const cabinetWidth = target - innerGaps;
  const proposed = widths.map(width => rounded(width * cabinetWidth / clear));
  proposed[proposed.length - 1] = rounded(proposed.at(-1)! + cabinetWidth - proposed.reduce((a, b) => a + b, 0));
  return proposed.every(width => sizeRules.width.safeParse(width).success) ? proposed : widths;
}

function outerEdge(group: Group, axis: 'height' | 'depth', target: number) {
  const current = group.blocks.map(block => block[axis]);
  const next = current.map(value => close(value, group.size[axis]) ? target : value);
  const valid = next.every((value, index) => sizeRules[axis].safeParse(value).success &&
    (axis !== 'height' || value > (group.blocks[index].plinth ?? 0) + EPS));
  return valid && close(Math.max(...next), target) ? next : current;
}

const furnitureName = (value: string) => normalize(value)
  .replace(/(?:скамь|банкетк|сиден)\p{L}*|\bbench\b/gu, 'сиденье')
  .replace(/тумб\p{L}*|\bpedestal\b/gu, 'тумба');

function namedBlocks(label: string, blocks: readonly Block[]) {
  const name = furnitureName(label);
  const stripDirection = (value: string) => value.replace(/^(?:лев|прав|средн|центральн)\p{L}*\s+/u, '');
  const stem = (word: string) => word.replace(/(?:ой|ей|[аеёиоуыюя])$/u, '');
  const same = (subject: string, wanted: string) => subject === wanted || subject.startsWith(wanted + ' ') ||
    (!wanted.includes(' ') && stem(wanted).length > 3 && stem(wanted) === stem(subject.split(' ')[0]));
  const direct = blocks.filter(block => furnitureName(block.id) === name || same(furnitureName(block.name), name));
  if (direct.length) return direct;
  const key = stripDirection(name);
  const undirected = blocks.filter(block => same(stripDirection(furnitureName(block.name)), key));
  if (undirected.length || !/^(?:стеллаж|пенал|шкаф)\p{L}*$/u.test(key)) return undirected;
  return blocks.filter(block => /^(?:стеллаж|пенал|шкаф)\p{L}*(?:\s|$)/u.test(stripDirection(furnitureName(block.name))));
}

function clearWidthsFor(group: Group, brief: string, notes: readonly SourceNote[]) {
  const sizes = new Map<string, number[]>();
  const measured: { label: string; mm: number }[] = [];
  const lines = [brief];
  for (const note of notes) {
    if (note.role !== 'layout' && note.role !== 'mixed' && note.role !== 'specification') continue;
    measured.push(...note.measured);
    lines.push(...note.layout, ...note.requirements);
  }
  for (const line of lines.flatMap(sentences)) {
    const match = /^([^:]{1,80}:\s*чист\p{L}*\s+ширин\p{L}*(?:\s+(?:про[её]м|отсек|прол[её]т)\p{L}*)?)\s*[:=–—-]?\s*(\d+(?:[.,]\d+)?)\s*(мм|см|mm|cm)\.?$/iu.exec(line);
    if (match) measured.push({ label: match[1], mm: mm(match[2], match[3]) });
  }
  for (const { label, mm } of measured) {
    const separator = label.indexOf(':');
    const dimension = normalize(label.slice(separator + 1));
    if (separator < 1 || !/^(?:чист\p{L}*\s+ширин|ширин\p{L}*\s+чист\p{L}*)/u.test(dimension) ||
        /фасад|двер|створк|полк|лоток|примерн|ориентировоч/u.test(dimension) ||
        (/ящик/u.test(dimension) && !/проем/u.test(dimension))) continue;
    const candidates = namedBlocks(label.slice(0, separator), group.blocks);
    if (candidates.length === 1) {
      const id = candidates[0].id;
      sizes.set(id, [...(sizes.get(id) ?? []), mm]);
    }
  }
  const result: number[] = [];
  for (const block of group.blocks) {
    const values = sizes.get(block.id);
    if (!values?.length || !values.every(value => Number.isFinite(value) && value > 0 && close(value, values[0]))) return undefined;
    result.push(values[0]);
  }
  return result;
}

function sharedSideBudget(group: Group, clear: readonly number[] | undefined, outsideWidth: number,
  thickness: number | undefined, heights: readonly number[], depths: readonly number[]) {
  if (!clear || clear.length < 2 || thickness === undefined ||
      !close(clear.reduce((sum, width) => sum + width, 0) + (clear.length + 1) * thickness, outsideWidth))
    return undefined;
  const sides: SharedSides[] = clear.map(() => ({}));
  const covers = (owner: number, neighbour: number) =>
    heights[owner] + EPS >= heights[neighbour] && depths[owner] + EPS >= depths[neighbour] &&
    (group.blocks[owner].plinth ?? 0) <= (group.blocks[neighbour].plinth ?? 0) + EPS;
  for (let index = 0; index < sides.length - 1; index++) {
    if (covers(index, index + 1)) sides[index + 1].left = true;
    else if (covers(index + 1, index)) sides[index].right = true;
    else return undefined;
  }
  const widths = clear.map((width, index) => rounded(width + thickness *
    (Number(!sides[index].left) + Number(!sides[index].right))));
  return widths.every(width => sizeRules.width.safeParse(width).success) ? { widths, sides } : undefined;
}

function measuredHeights(brief: string, notes: readonly SourceNote[], blocks: readonly Block[]) {
  const sources = notes.filter(note => note.role === 'layout' || note.role === 'mixed' || note.role === 'specification');
  const values = sources.flatMap(note => note.measured);
  for (const line of [brief, ...sources.flatMap(note => [...note.requirements, ...note.layout])].flatMap(sentences)) {
    const match = /^(.*?)\s*(?:[:=–—-]\s*)?(\d+(?:[.,]\d+)?)\s*(мм|см|м|mm|cm|m)\.?$/iu.exec(line);
    if (match) values.push({ label: match[1].trim(), mm: mm(match[2], match[3]) });
    const item = /^([^:]{1,80}):\s*(.*)$/u.exec(line);
    if (!item) continue;
    for (const top of item[2].matchAll(/(?<!\p{L})верх(?:\s*\([^)]+\)|\s+(?:сиденья|корпуса|изделия|блока))?\s+на\s+(\d+(?:[.,]\d+)?)\s*(мм|см|м|mm|cm|m)?\s+от\s+пола/giu)) {
      values.push({ label: 'Высота ' + item[1] + ' от пола', mm: mm(top[1], top[2] ?? 'мм') });
    }
  }
  const plinths = values.filter(value => /^(?:высота\s+)?цокол(?:ь|я)$/u.test(normalize(value.label)));
  const exact = new Map<string, number[]>();
  for (const value of values) {
    const label = normalize(value.label);
    if (!/высота/u.test(label) || /(?:внутренн|проем|полк|ящик|фасад)/u.test(label)) continue;
    const above = /над\s+цоколем/u.test(label);
    const fromFloor = /от\s+пола/u.test(label);
    if (!above && !fromFloor && !/^(?:наружная|общая|полная)\s+высота|(?:с\s+цоколем|включая\s+цоколь)/u.test(label)) continue;
    const name = furnitureName(label.replace(/^(?:(?:наружная|общая|полная)\s+)?высота\s+/u, '')
      .replace(/\s+(?:от пола|над цоколем|с цоколем|включая цоколь)\s*$/u, ''));
    const candidates = namedBlocks(name, blocks);
    if (candidates.length !== 1) continue;
    const block = candidates[0], plinth = block.plinth ?? 0;
    if (above && (!plinths.length || plinths.some(value => !close(value.mm, plinth)))) continue;
    const height = value.mm + (above ? plinth : 0) - (fromFloor ? block.y : 0);
    exact.set(block.id, [...(exact.get(block.id) ?? []), height]);
  }
  return exact;
}

function drawingHeights(group: Group, widths: readonly number[], size: Extents, profiles: readonly DrawingProfile[]) {
  const intervals = group.blocks.map((block, index) => {
    const correctedStart = block.x - group.start + widths.slice(0, index).reduce((sum, width, i) =>
      sum + width - group.blocks[i].width, 0);
    return [correctedStart / size.width, (correctedStart + widths[index]) / size.width] as const;
  });
  const aspect = size.width / size.height;
  const matching = profiles.filter(profile => Number.isFinite(profile.aspect) &&
    Math.abs(profile.aspect - aspect) <= aspect * profileTolerance && profile.steps.length === intervals.length &&
    profile.steps.some(step => Math.abs(step.height - 1) <= profileTolerance) &&
    profile.steps.every(({ from, to, height }, index) => Number.isFinite(height) && height > 0 && height <= 1 + profileTolerance &&
      Math.abs(from - intervals[index][0]) <= profileTolerance && Math.abs(to - intervals[index][1]) <= profileTolerance));
  const reference = matching[0];
  if (!reference || matching.some(profile => profile.steps.some(({ height }, i) =>
    Math.abs(height - reference.steps[i].height) > profileTolerance))) return undefined;
  return reference.steps.map(step => Math.abs(step.height - 1) <= profileTolerance ? size.height : step.height * size.height);
}

function repairHeights(group: Group, widths: readonly number[], size: Extents, profiles: readonly DrawingProfile[],
  signed: ReadonlyMap<string, readonly number[]>) {
  const exterior = outerEdge(group, 'height', size.height);
  const observed = drawingHeights(group, widths, size, profiles);
  const profileHeights: NonNullable<StorageEnvelopeAdjustment['profileHeights']> = [];
  if (!observed) return { heights: exterior, profileHeights };
  const tolerance = size.height * profileTolerance;
  const heights = group.blocks.map((block, index) => {
    const reference = observed[index], measured = signed.get(block.id);
    const written = measured?.length && measured.every(value => close(value, measured[0])) ? measured[0] : undefined;
    if (measured && (written === undefined || Math.abs(written - reference) > tolerance)) return exterior[index];
    const estimate = written === undefined && reference !== size.height;
    const next = written ?? (estimate ? Math.round(reference) : size.height);
    const threshold = estimate ? tolerance : EPS;
    if (Math.abs(next - exterior[index]) <= threshold ||
        !sizeRules.height.safeParse(next).success || next <= (block.plinth ?? 0) + EPS) return exterior[index];
    profileHeights.push({ blockId: block.id, before: block.height, after: next, estimated: estimate });
    return next;
  });
  return close(Math.max(...heights), size.height) ? { heights, profileHeights } : { heights: exterior, profileHeights: [] };
}

export function applyStorageEnvelopes<T extends StorageEnvelopeLayout>(
  layout: T,
  brief: string,
  notes: readonly SourceNote[],
): { layout: T; adjustments: StorageEnvelopeAdjustment[] } {
  const unchanged = { layout, adjustments: [] };
  const requirements = [brief, ...notes.filter(note => note.role === 'specification' && (!note.needsOriginal || note.transcribed))
    .flatMap(note => note.requirements)];
  const facts = writtenEnvelopes(requirements);
  if (!facts.length) return unchanged;
  const groups = groupsOnX(layout.blocks);
  if (!groups.length) return unchanged;
  const assigned = new Map<Group, Labelled[]>();
  const soleFact = new Set(facts.map(item => normalize(item.label))).size === 1;
  for (const fact of facts) {
    const group = groupFor(fact, groups, soleFact);
    if (group) assigned.set(group, [...(assigned.get(group) ?? []), fact]);
  }

  const board = materialOptions().find(item => item.id === (layout.finishes?.boardMaterial ?? 'board-oak') && item.kind === 'board');
  const profiles = notes.filter(note => note.role === 'layout' || note.role === 'mixed')
    .flatMap(note => note.elevations ?? []);
  const signed = profiles.length ? measuredHeights(brief, notes, layout.blocks) : new Map<string, number[]>();
  let assumptions = [...(layout.assumptions ?? [])];
  const plans = groups.map(group => {
    const candidates = assigned.get(group) ?? [];
    const first = candidates[0];
    const fact = first && candidates.every(({ size }) => close(size.width, first.size.width) &&
      close(size.height, first.size.height) && close(size.depth, first.size.depth)) ? first : undefined;
    const depths = fact ? outerEdge(group, 'depth', fact.size.depth) : group.blocks.map(b => b.depth);
    const baseline = fact ? outerEdge(group, 'height', fact.size.height) : group.blocks.map(b => b.height);
    const clear = fact ? clearWidthsFor(group, brief, notes) : undefined;
    const nominal = fact ? blockWidths(group, fact.size.width) : group.blocks.map(b => b.width);
    const tentative = fact ? sharedSideBudget(group, clear, fact.size.width, board?.thickness, baseline, depths) : undefined;
    const exteriorWidth = (widths: readonly number[], shared: boolean) => shared
      ? widths.reduce((sum, value) => sum + value, 0)
      : group.size.width + widths.reduce((sum, value, index) => sum + value - group.blocks[index].width, 0);
    let widths = tentative?.widths ?? nominal;
    let { heights, profileHeights } = fact && close(exteriorWidth(widths, !!tentative), fact.size.width)
      ? repairHeights(group, widths, fact.size, profiles, signed)
      : { heights: baseline, profileHeights: [] };
    let shared = fact ? sharedSideBudget(group, clear, fact.size.width, board?.thickness, heights, depths) : undefined;
    widths = shared?.widths ?? nominal;
    if (fact && profileHeights.length && !drawingHeights(group, widths, fact.size, profiles)) {
      heights = baseline;
      profileHeights = [];
      shared = tentative;
      widths = shared?.widths ?? nominal;
    }
    const estimates = profileHeights.filter(change => change.estimated).map(change => {
      const name = group.blocks.find(block => block.id === change.blockId)!.name;
      return 'Высота «' + name + '» ≈' + change.after + ' мм по наружному контуру чертежа.';
    });
    const updated = assumptions.filter(item => !profileHeights.some(change => {
      const name = furnitureName(group.blocks.find(block => block.id === change.blockId)!.name).split(' ')[0];
      const label = furnitureName(item);
      return /высот/u.test(label) && label.includes(name) &&
        label.split(/[^0-9.,]+/u).some(number => Number(number.replace(',', '.')) === change.before);
    }));
    const annotated = [...new Set([...updated, ...estimates])];
    if (storageCompositionSchema.shape.assumptions.safeParse(annotated).success) assumptions = annotated;
    else if (fact && estimates.length) {
      const exterior = outerEdge(group, 'height', fact.size.height);
      heights = heights.map((height, i) => profileHeights.some(change => change.estimated &&
        change.blockId === group.blocks[i].id) ? exterior[i] : height);
      profileHeights = profileHeights.filter(change => !change.estimated);
    }
    if (fact && heights.some((value, index) => value !== baseline[index]))
      shared = sharedSideBudget(group, clear, fact.size.width, board?.thickness, heights, depths);
    widths = shared?.widths ?? nominal;
    return { group, fact, widths, heights, depths, profileHeights, sides: shared?.sides,
      after: { width: rounded(exteriorWidth(widths, !!shared)), height: Math.max(...heights), depth: Math.max(...depths) } };
  });
  const adjustments = plans.flatMap(({ group, fact, after, profileHeights, sides }): StorageEnvelopeAdjustment[] => {
    const changed = sides?.flatMap((value, index) => {
      const block = group.blocks[index], before = block.sharedSides ?? {};
      return !!value.left !== !!before.left || !!value.right !== !!before.right ? [{ blockId: block.id, sides: value }] : [];
    }) ?? [];
    return fact && (profileHeights.length || changed.length || !close(group.size.width, after.width) || !close(group.size.height, after.height) ||
      !close(group.size.depth, after.depth))
      ? [{ label: fact.label, blockIds: group.blocks.map(block => block.id), before: group.size, after,
        ...(profileHeights.length ? { profileHeights } : {}), ...(changed.length ? { sharedSides: changed } : {}) }] : [];
  });
  if (!adjustments.length) return unchanged;

  const resizedOnX = plans.some(({ group, after }) => !close(group.size.width, after.width));
  const gap = groups.length === 2 && resizedOnX
    ? documentedGap([...requirements, ...(layout.assumptions ?? [])]) : undefined;
  const byId = new Map<string, Block>();
  const shifts = new Map<Group, number>();
  let right = groups[0].start;
  for (const [index, { group, widths, heights, depths, sides, after }] of plans.entries()) {
    let x = index === 0 ? group.start : right + (gap ?? (group.start - groups[index - 1].end));
    shifts.set(group, x - group.start);
    group.blocks.forEach((block, i) => {
      byId.set(block.id, { ...block, x: rounded(x), width: widths[i], height: heights[i], depth: depths[i],
        ...(sides ? { sharedSides: sides[i] } : {}) });
      const originalGap = !sides && i + 1 < group.blocks.length ? group.blocks[i + 1].x - block.x - block.width : 0;
      x += widths[i] + originalGap;
    });
    right = group.start + shifts.get(group)! + after.width;
  }
  if ([...byId.values()].some(block => !sizeRules.x.safeParse(block.x).success)) return unchanged;
  const wallPanels = layout.wallPanels?.map(wall => {
    if ((wall.yaw ?? 0) !== 0) return wall;
    const owner = groups.find(group => wall.x >= group.start - EPS && wall.x + wall.width <= group.end + EPS &&
      wall.z >= group.blocks[0].z - EPS && wall.z <= group.blocks[0].z + group.size.depth + EPS);
    const shift = owner ? shifts.get(owner)! : 0;
    return close(shift, 0) ? wall : { ...wall, x: rounded(wall.x + shift) };
  });
  return {
    layout: {
      ...layout, blocks: layout.blocks.map(block => byId.get(block.id)!),
      ...(wallPanels ? { wallPanels } : {}),
      ...(assumptions.length ? { assumptions } : {}),
    },
    adjustments,
  };
}
