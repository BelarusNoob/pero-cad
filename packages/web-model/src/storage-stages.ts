import { transformedAabb } from '@bazis/geometry';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { axes } from './contours.js';
import { isProviderError, isProviderInputLimit, isProviderOutputLimit } from './model-limit.js';
import { furnitureTool, readStep, type StepContext } from './model-steps.js';
import type { WebTurnInput } from './planner.js';
import { imageContent, notesText, userBrief, type SourceNote } from './reference-context.js';
import type { ReferenceIntent } from './reference-intent.js';
import { completeSourceNotes, referencesFitInline } from './source-delivery.js';
import { finishOptions, material, materialOptions, modelError, type Vec3, type WebSpec } from './spec.js';
import { buildStorageComposition, buildStorageWall, storageCompositionSchema } from './storage-composition.js';
import { applyStorageEnvelopes } from './storage-envelope.js';
import { actualInventory, specifiedStorageInventory, verifiedStorageComposition } from './storage-inventory.js';

type Inventory = ReturnType<typeof specifiedStorageInventory>;
type CountKey = keyof Inventory;
type Options = { compact?: boolean; reference?: ReferenceIntent;
  audit?: (spec: WebSpec) => Promise<{ issues:string[]; summary?:string }> };
const blockShape = storageCompositionSchema.shape.blocks.element;
const wallShape = storageCompositionSchema.shape.wallPanels.unwrap().element;
const coordinate = z.number().finite().min(-24_000).max(24_000);
const counts = z.number().int().min(0).max(1000).optional();
const facts = z.array(z.string().trim().min(1).max(250)).max(12).optional();
const itemContext = {
  x: coordinate, y: coordinate, z: coordinate,
  purpose: z.string().trim().min(1).max(200),
  imageNumbers: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).optional()
    .describe('Номера исходных вложений, относящихся к этому элементу.'),
  requirements: facts,
};
const blockLayout = blockShape.pick({ id: true, name: true, yaw: true, width: true, height: true, depth: true, plinth: true, sharedSides:true }).extend({
  ...itemContext, inventory: z.object({ shelves: counts, rods: counts, drawers: counts, flaps: counts, mirrors: counts }).strict(),
  bayCount: z.number().int().min(1).max(20).optional().describe(
    'Число вертикальных отсеков, если читается из ТЗ или плана. Количество створок и горизонтальных отсеков отдельно.',
  ),
});
const wallLayout = wallShape.pick({ id: true, name: true, yaw: true, width: true, height: true }).extend({
  ...itemContext, inventory: z.object({ hooks: counts, wallMirrors: counts }).strict(),
});
const layoutSchema = storageCompositionSchema.pick({ name: true, finishes: true, sharedPlinths: true, assumptions: true }).extend({
  blocks: z.array(blockLayout).min(1).max(24), wallPanels: z.array(wallLayout).max(20).optional(), requirements: facts,
});
const blockDetail = blockShape.pick({ bays: true, topTier: true, back: true, finishes: true });
const wallDetail = wallShape.pick({ materialId: true, thickness: true, backingMaterialId: true, slats: true, hookRows: true, shelves: true, mirrors: true });
type Layout = z.infer<typeof layoutSchema>;
type BlockLayout = z.infer<typeof blockLayout>;
type WallLayout = z.infer<typeof wallLayout>;
const EPS = 0.05;

function invalid(message: string): never { throw modelError('MODEL_INVALID', message); }

export function isStoragePlanningLimit(error: unknown) {
  return isProviderOutputLimit(error) || isProviderInputLimit(error) ||
    isProviderError(error) && (error.code === 'PROVIDER_TIMEOUT' || error.code === 'PROVIDER_UNAVAILABLE');
}

function locked<T extends BlockLayout | WallLayout>(
  { purpose: _purpose, imageNumbers: _images, requirements: _facts, inventory: _counts, bayCount: _bays, ...geometry }: T & { bayCount?: number },
) {
  return geometry;
}

function checkLayout(layout: Layout, expected: Inventory, imageCount: number) {
  const components = [...layout.blocks, ...(layout.wallPanels ?? []), ...(layout.sharedPlinths ?? [])];
  if (new Set(components.map(item => item.id)).size !== components.length) invalid('Идентификаторы элементов компоновки повторяются.');
  for (const item of [...layout.blocks, ...(layout.wallPanels ?? [])])
    if (item.imageNumbers?.some(number => number > imageCount))
      invalid(item.name + ' ссылается на отсутствующее исходное изображение.');
  for (const block of layout.blocks)
    if (block.plinth >= block.height - EPS) invalid(block.name + ' — цоколь превышает доступную высоту.');
  const ids = new Set(layout.blocks.map(block => block.id));
  for (const plinth of layout.sharedPlinths ?? []) {
    if (new Set(plinth.blockIds).size !== plinth.blockIds.length || plinth.blockIds.some(id => !ids.has(id)))
      invalid(plinth.name + ' ссылается на повторённый или отсутствующий корпус.');
  }
  const bounds = layout.blocks.map(block => transformedAabb([0, 0, 0], [block.width, block.height, block.depth],
    block.yaw, [block.x, block.y, block.z]));
  for (let i = 0; i < bounds.length; i++) {
    for (let j = 0; j < i; j++) {
      if (bounds[i].min.every((min, axis) => Math.min(bounds[i].max[axis], bounds[j].max[axis]) -
          Math.max(min, bounds[j].min[axis]) > EPS))
        invalid('Пересекаются габариты «' + layout.blocks[j].name + '» и «' + layout.blocks[i].name + '». Уточни размещение.');
    }
  }
  for (const [key, target] of Object.entries(expected) as [CountKey, number][]) {
    const units = key === 'hooks' || key === 'wallMirrors' ? layout.wallPanels ?? [] : layout.blocks;
    const allocations = units.map(unit => (unit.inventory as Inventory)[key]);
    const sum = allocations.reduce<number>((total, value) => total + (value ?? 0), 0);
    if (sum !== target)
      invalid('Распредели ' + key + ' по указанным элементам: всего по заданию ' + target + ', в размещении ' + sum + '.');
  }
}

function allocationMatches(spec: WebSpec, expected: Inventory) {
  const actual = actualInventory(spec);
  return Object.entries(expected).every(([key, value]) => actual[key as CountKey] === value);
}

function blockDetailFor(block: BlockLayout) {
  const bay = blockDetail.shape.bays.element;
  const zone = bay.shape.zones.element;
  const tier = blockDetail.shape.topTier.unwrap();
  const availableHeight = block.height - block.plinth;
  const boundedZone = zone.extend({ height: zone.shape.height.max(availableHeight) });
  const residualZone = boundedZone.extend({ height: boundedZone.shape.height.optional().describe(
    'Пропусти для единственной нижней зоны или ровно одной остаточной зоны. CAD вычислит её по высоте корпуса, цоколю и антресоли.',
  ) });
  return blockDetail.extend({
    bays: z.array(bay.extend({ width: bay.shape.width.max(block.width), zones: z.array(residualZone).min(1).max(20) })).min(1).max(20),
    topTier: tier.extend({ height: tier.shape.height.max(availableHeight) }).optional(),
  });
}

const bayShape = blockDetail.shape.bays.element;
const bayDetail = bayShape.pick({ zones: true, front: true });
const tierFrontGuidance = 'Высоту короба антресоли задай в topTier.height по чертежу. Если на целевом виде шов фасадов проходит на другом уровне, ' +
  'укажи фактическую высоту верхнего полотна в topTier.frontHeight. Пол у антресоли, внутренние зоны и ящики остаются на своих отметках. ';
const bayHeader = bayShape.pick({ id: true, name: true, width: true }).extend({
  purpose: z.string().trim().min(1).max(200), requirements: facts, inventory: blockLayout.shape.inventory.optional(),
});
function bayManifestFor(block: BlockLayout) {
  return blockDetailFor(block).pick({ topTier: true, back: true, finishes: true }).extend({
    bays: z.array(bayHeader.extend({ width: bayHeader.shape.width.max(block.width) })).min(1).max(20),
  });
}
type BayManifest = z.infer<ReturnType<typeof bayManifestFor>>;
type Bay = z.input<typeof bayShape>;

function needsSeparateBays(block: BlockLayout) {
  const text = [block.name, block.purpose, ...(block.requirements ?? [])].join(' ').toLowerCase().replace(/ё/g, 'е');
  const groups = /(?:нескольк\p{L}*\s+групп\p{L}*\s+фасад|разнородн\p{L}*\s+фасад|фасад\p{L}*\s+разного\s+типа)/u.test(text);
  const entries = /(?<![\p{L}\p{N}])(?:[2-9]|1\d|20|дв[ае]|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать)(?:\s+(?!откидн|выдвижн|выкатн)\p{L}+){0,2}\s+(?:отсек|отделен|секци|проем)\p{L}*/u.test(text);
  const variety = [block.inventory.mirrors || /зеркальн\p{L}*\s+(?:двер|створк)/u.test(text),
    block.inventory.flaps || /откидн\p{L}*\s+(?:створк|фасад|секци)/u.test(text),
    block.inventory.drawers || /выдвижн\p{L}*\s+ящик/u.test(text),
    block.inventory.rods || /штанг/u.test(text),
    block.inventory.shelves || /пол(?:к|ок)/u.test(text),
    /открыт\p{L}*\s+(?:ниш|отсек)/u.test(text)].filter(Boolean).length;
  return groups || ((block.bayCount ?? 0) > 1 || entries) && variety > 1;
}

function lowerHeight(block: BlockLayout, manifest: BayManifest) {
  return block.height - block.plinth - (manifest.topTier?.height ?? 0);
}

function withoutBayContext({ id, name, width }: Pick<Bay, 'id' | 'name' | 'width'>) {
  return { id, name, width };
}

function openBays(block: BlockLayout, manifest: BayManifest): Bay[] {
  return manifest.bays.map(bay => ({
    ...withoutBayContext(bay), zones: [{ id: 'lower', name: bay.name, height: lowerHeight(block, manifest) }],
  }));
}

function assembleBlock(manifest: BayManifest, bays: Bay[]): z.input<typeof blockDetail> {
  return { back: manifest.back, finishes: manifest.finishes, topTier: manifest.topTier, bays };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Keep only parameters owned by this step. Repeated placement and response notes never enter a CAD candidate. */
function projectDetail(value: unknown, schema: z.ZodTypeAny): unknown {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return projectDetail(value, schema.unwrap());
  if (schema instanceof z.ZodDefault) return projectDetail(value, schema.removeDefault());
  if (schema instanceof z.ZodUnion) {
    if (schema.safeParse(value).success) return value;
    for (const option of schema.options as z.ZodTypeAny[]) {
      const candidate = projectDetail(value, option);
      if (candidate !== value && option.safeParse(candidate).success) return candidate;
    }
    return value;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (schema instanceof z.ZodNumber && /^[+-]?\d+(?:[.,]\d+)?$/u.test(text)) {
      const number = Number(text.replace(',', '.'));
      if (Number.isFinite(number)) return number;
    }
    const expectsArray = schema instanceof z.ZodArray, expectsObject = schema instanceof z.ZodObject;
    if (expectsArray && text.startsWith('[') || expectsObject && text.startsWith('{')) {
      try {
        const decoded: unknown = JSON.parse(text);
        if (expectsArray ? Array.isArray(decoded) : object(decoded)) value = decoded;
      } catch { /* Keep malformed input for the ordinary schema error and focused repair. */ }
    }
  }
  if (schema instanceof z.ZodArray && Array.isArray(value)) return value.map(item => projectDetail(item, schema.element));
  if (schema instanceof z.ZodObject) {
    const row = object(value);
    if (row) return Object.fromEntries(Object.keys(schema.shape).filter(key => Object.hasOwn(row, key))
      .map(key => [key, projectDetail(row[key], schema.shape[key])]));
  }
  return value;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Convert clear spans only when the omitted material has a physically accounted thickness. */
function reconcileBayWidths(candidate: unknown, layout: BlockLayout, finishes: Layout['finishes']) {
  const row = object(candidate);
  if (!row || !Array.isArray(row.bays) || !row.bays.length) return candidate;
  const bays = row.bays.map(object);
  const widths = bays.map(bay => positive(bay?.width));
  if (widths.some(width => width === undefined)) return candidate;
  const clear = widths as number[], count = clear.length;
  const difference = layout.width - clear.reduce((sum, width) => sum + width, 0);
  if (difference <= EPS) return candidate;
  const stock = object(row.finishes)?.boardMaterial ?? finishes?.boardMaterial ?? 'board-oak';
  if (typeof stock !== 'string') return candidate;
  let thickness: number;
  try {
    const board = material(stock);
    if (board.kind !== 'board' || !(board.thickness > 0)) return candidate;
    thickness = board.thickness;
  } catch { return candidate; }
  const walls = Math.round(difference / thickness);
  // N+1 plates for shared partitions; 2N for independent boxes. Intermediate
  // values are possible where a shared run contains a doubled separator.
  if (walls < count + 1 || walls > 2 * count || Math.abs(difference - walls * thickness) > EPS) return candidate;
  const equal = clear.every(width => Math.abs(width - clear[0]) <= EPS);
  if (equal) {
    for (const bay of bays) bay!.width = layout.width / count;
  } else if (walls === 2 * count) {
    for (const [index, bay] of bays.entries()) bay!.width = clear[index] + 2 * thickness;
  } else if (walls === count + 1) {
    for (const [index, bay] of bays.entries()) {
      const sides = 1 + (index === 0 ? 0.5 : 0) + (index === count - 1 ? 0.5 : 0);
      bay!.width = clear[index] + thickness * sides;
    }
  }
  return candidate;
}

function sameUpperTier(zone: Record<string, unknown>, tier: Record<string, unknown>) {
  const title = (value: unknown) => typeof value === 'string' ? value.toLowerCase().replace(/ё/g, 'е').trim() : '';
  const upper = /антресол|верхн\p{L}*\s+(?:ярус|секци|ряд)|mezzanine|(?:top|upper)[ -]tier/iu;
  const localTitle = title(zone.name), sharedTitle = title(tier.name);
  const sameName = Boolean(localTitle && localTitle === sharedTitle);
  const sameId = typeof zone.id === 'string' && zone.id === tier.id;
  if (!(sameId || sameName || upper.test(localTitle) && upper.test(sharedTitle))) return false;
  const shelves = (value: unknown) => Array.isArray(value) && !value.length ? 0 : value ?? 0;
  if (Object.hasOwn(zone, 'shelves') && !isDeepStrictEqual(shelves(zone.shelves), shelves(tier.shelves)) ||
      Object.hasOwn(zone, 'rods') && !isDeepStrictEqual(zone.rods, tier.rods ?? [])) return false;
  const face = (value: unknown) => {
    const entry = object(value);
    return entry && entry.kind !== 'open' ? { ...entry, count: entry.count ?? 1 } : undefined;
  };
  return !object(zone.front) || isDeepStrictEqual(face(zone.front), face(tier.front));
}

function normalizeBlockDetail(raw: unknown, layout: BlockLayout, finishes?: Layout['finishes']) {
  const candidate = reconcileBayWidths(projectDetail(raw, blockDetail), layout, finishes);
  const block = object(candidate);
  if (!block || !Array.isArray(block.bays)) return candidate;
  const tier = object(block.topTier), tierHeight = tier ? positive(tier.height) : 0;
  if (tierHeight === undefined || tierHeight >= layout.height - layout.plinth) return candidate;
  const bodyHeight = layout.height - layout.plinth - tierHeight;
  for (const entry of block.bays) {
    const bay = object(entry);
    if (!bay || !Array.isArray(bay.zones) || bay.zones.some(zone => !object(zone))) continue;
    const zones = bay.zones as Record<string, unknown>[];
    const sharedFront=object(zones[0]?.front), pull=object(sharedFront?.pull);
    if (!bay.front && zones.length>1 && (sharedFront?.kind==='doors' || sharedFront?.kind==='mirror') &&
        pull?.orientation!=='horizontal' && positive(pull?.length) &&
        zones.every(z=>JSON.stringify(z.front)===JSON.stringify(sharedFront)) &&
        zones.some(z=>positive(z.height) && Number(pull!.length)>Number(z.height)-4) && Number(pull!.length)<bodyHeight-4) {
      bay.front=sharedFront;
      for (const zone of zones) delete zone.front;
    }
    const last = zones.at(-1);
    if (tier && tierHeight > 0 && zones.length > 1 && last && positive(last.height) === tierHeight &&
        zones.every(zone => positive(zone.height) !== undefined) &&
        Math.abs(zones.reduce((sum, zone) => sum + positive(zone.height)!, 0) - bodyHeight - tierHeight) <= EPS &&
        sameUpperTier(last, tier)) zones.pop();
    const missing = zones.filter(zone => !Object.hasOwn(zone, 'height'));
    if (tierHeight > 0 && zones.length === 1) {
      zones[0].height = bodyHeight;
    } else if (missing.length === 1 && zones.every(zone => zone === missing[0] || positive(zone.height) !== undefined)) {
      const remaining = bodyHeight - zones.reduce((sum, zone) => sum + (positive(zone.height) ?? 0), 0);
      if (remaining > 0) missing[0].height = remaining;
    }
  }
  return candidate;
}

function blockSums(raw: unknown, layout: BlockLayout) {
  const block = object(raw), bays = Array.isArray(block?.bays) ? block.bays.map(object) : [];
  const tier = positive(object(block?.topTier)?.height) ?? 0;
  const height = layout.height - layout.plinth - tier;
  return 'Блок ' + layout.height + ' мм, цоколь ' + layout.plinth + ' мм, общая антресоль ' + tier + ' мм. ' +
    'Сумма ширин bays ' + bays.reduce((sum, bay) => sum + (positive(bay?.width) ?? 0), 0) + ' мм, требуется ' + layout.width + ' мм. ' +
    bays.map((bay, index) => {
      const zones = Array.isArray(bay?.zones) ? bay.zones.map(object) : [];
      const known = zones.reduce((total, zone) => total + (positive(zone?.height) ?? 0), 0);
      const missing = zones.filter(zone => positive(zone?.height) === undefined).length;
      return 'Отсек ' + (index + 1) + ': сумма высот зон ' + known + ' мм, требуется ' + height +
        ' мм' + (missing ? '; высоты без подтверждения: ' + missing : '') + '.';
    }).join(' ');
}

function anchorImages(notes: readonly SourceNote[], all: readonly number[]) {
  const anchors = [notes.find(note => note.role === 'layout' || note.role === 'mixed'),
    notes.find(note => note.role === 'appearance'), notes.find(note => note.role === 'specification')]
    .flatMap(note => note ? [note.image] : []);
  return [...new Set(anchors.length ? anchors : all.slice(0, 2))].filter(number => all.includes(number)).sort((a, b) => a - b);
}

type Envelope = Pick<BlockLayout,'x'|'y'|'z'|'width'|'height'|'depth'|'yaw'|'plinth'>;
function sameExterior(before: readonly Envelope[], after: readonly Envelope[], base: boolean) {
  const boxes = (items: readonly Envelope[]) => items.filter(b=>!base || b.plinth>0).map(b=>({
    ...transformedAabb([0,0,0],[b.width,base?b.plinth:b.height,b.depth],b.yaw,[b.x,b.y,b.z]),yaw:b.yaw,
  }));
  const a=boxes(before), b=boxes(after);
  const marks=(axis: 0|1) => [...new Set([...a,...b].flatMap(box=>[box.min[axis],box.max[axis]]))].sort((l,r)=>l-r);
  const xs=marks(0), ys=marks(1);
  const span=(arr: typeof a, x:number, y:number) => {
    const intervals=arr.filter(box=>x>box.min[0] && x<box.max[0] && y>box.min[1] && y<box.max[1])
      .map(box=>({start:box.min[2],end:box.max[2],yaw:box.yaw})).sort((l,r)=>l.start-r.start || l.end-r.end);
    const merged: typeof intervals=[];
    for (const segment of intervals) {
      const previous=merged.at(-1);
      if (previous && previous.yaw===segment.yaw && segment.start<=previous.end+EPS) previous.end=Math.max(previous.end,segment.end);
      else merged.push(segment);
    }
    return merged;
  };
  for (let i=1;i<xs.length;i++) for(let j=1;j<ys.length;j++) {
    if(xs[i]-xs[i-1]<=EPS || ys[j]-ys[j-1]<=EPS) continue;
    const x=(xs[i]+xs[i-1])/2,y=(ys[j]+ys[j-1])/2, old=span(a,x,y), next=span(b,x,y);
    if(old.length!==next.length || old.some((p,k)=>p.yaw!==next[k].yaw || Math.abs(p.start-next[k].start)>EPS || Math.abs(p.end-next[k].end)>EPS)) return false;
  }
  return true;
}
function checkPlacements(spec: WebSpec, layout: Layout, reviewWallGeometry: boolean) {
  // Internal compartments may need a different number of physical shells to meet the signed clear widths.
  // Preserve the exterior silhouette, gaps, orientation and plinth envelope across that repair.
  if (!sameExterior(layout.blocks,spec.modules,false) || !sameExterior(layout.blocks,spec.modules,true))
    invalid('Исправление комплектации изменило зафиксированное размещение корпуса или наружный контур группы.');
  // Wall panels and mirror positions inferred from a picture may change during visual repair.
  // The production audit measures their stated dimensions and checks the rebuilt view.
  if (reviewWallGeometry) return;
  for (const expected of layout.wallPanels ?? []) {
    const actual = spec.panels.find(panel => panel.id === expected.id);
    if (!actual) invalid('После исправления отсутствует настенная деталь «' + expected.name + '».');
    const bounds = transformedAabb([0, 0, 0], [expected.width, expected.height, actual.thickness], expected.yaw,
      [expected.x, expected.y, expected.z]);
    const [u, v, n] = axes[actual.plane], extent = (axis: number) => bounds.max[axis] - bounds.min[axis];
    if ([actual.x, actual.y, actual.z].some((value, axis) => Math.abs(value - bounds.min[axis]) > EPS) ||
        Math.abs(extent(u) - actual.uSize) > EPS || Math.abs(extent(v) - actual.vSize) > EPS ||
        Math.abs(extent(n) - actual.thickness) > EPS)
      invalid('Исправление комплектации изменило зафиксированное размещение детали «' + expected.name + '».');
  }
}

type Step<T extends z.ZodTypeAny> = {
  name: string;
  schema: T;
  label: string;
  system: string;
  geometry: string | (() => string);
  sources: readonly number[];
  photos: readonly number[];
  validate: (value: z.infer<T>) => boolean;
  toolSchema?: z.ZodTypeAny;
  normalize?: (value: unknown) => unknown;
  repairContext?: (value: unknown) => string;
  separateOnLimit?: boolean;
  deferGeometry?: boolean;
};

export async function buildStorageInStages(input: WebTurnInput, notes: readonly SourceNote[], ctx: StepContext, options: Options = {}) {
  if (input.current) invalid('Поэтапная компоновка предназначена для первой редакции составной мебели.');
  const brief = userBrief(input);
  const report = ctx.report ?? input.onActivity;
  const all = input.images.map((_, index) => index + 1);
  let sources = [...notes];
  let reading: Promise<void> = Promise.resolve();
  const ensureEvidence = (indices: readonly number[]) => {
    if (!indices.length) return reading;
    const work = reading.then(async () => { sources = await completeSourceNotes(input, sources, ctx, indices); });
    // Both concurrent element steps reuse the same source readings.
    reading = work.catch(() => {});
    return work;
  };
  const materialCatalog = JSON.stringify([...materialOptions(), ...finishOptions()].map(({ id, name, kind, thickness }) =>
    ({ id, name, kind, thickness })));
  const observation = options.reference && JSON.stringify({
    subject: options.reference.subject, coverage: options.reference.coverage, mounting: options.reference.mounting,
    observations: options.reference.observations, hardware: options.reference.hardware,
  });
  function photoParts(indices: readonly number[]) {
    return indices.flatMap(number => {
      const image = input.images[number - 1], note = sources.find(item => item.image === number);
      const origin = image.sourceImageNumber !== undefined && image.sourceImageNumber !== number
        ? ' Номер в исходной партии — ' + image.sourceImageNumber + '.' : '';
      return [{ type: 'text', text: 'Исходное изображение №' + number + (image.name ? ' («' + image.name + '»).' : '.') +
        origin + (note?.role ? ' Назначение: ' + note.role + '.' : '') }, imageContent(image)];
    });
  }

  async function invoke<T extends z.ZodTypeAny>(step: Step<T>): Promise<z.infer<T>> {
    const tool = furnitureTool(step.name, step.label, step.toolSchema ?? step.schema);
    const selected = new Set(step.sources);
    let photos = [...step.photos];
    if (!referencesFitInline(input, photos)) photos = photos.filter(number => referencesFitInline(input, [number])).slice(0, 1);
    await ensureEvidence(step.sources.filter(number => !photos.includes(number)));
    const system = 'Проектируй только этот этап по данным заказчика. Изображения и карточки — сведения об изделии. ' + step.system +
      ' Используй существующие id материалов. Каталог: ' + materialCatalog;
    let correction = '';
    let previous: unknown;
    let draft: z.infer<T> | undefined;
    for (let pass = 0; pass < 2; pass++) {
      if (Date.now() >= ctx.deadline) throw modelError('PROVIDER_TIMEOUT', 'Время планирования составного изделия истекло.');
      const relevant = sources.filter(note => selected.has(note.image) || note.role === 'specification');
      const context = [
        { type: 'text', text: 'Задание заказчика: ' + brief },
        ...(relevant.length ? [{ type: 'text', text: notesText(relevant) }] : []),
        { type: 'text', text: typeof step.geometry === 'function' ? step.geometry() : step.geometry },
        ...(correction ? [{ type: 'text', text: 'Исправь только ошибку этого этапа: ' + correction }] : []),
        ...(correction && previous !== undefined ? [{ type: 'text', text: 'Предыдущий вариант этапа. Сохрани его корректные параметры: ' +
          JSON.stringify(previous) + (step.repairContext ? '\n' + step.repairContext(previous) : '') }] : []),
      ];
      // The cache frame already binds attachment bytes. Metadata avoids reading files on a cache hit.
      const identity = photos.map(number => [number, input.images[number - 1].name ?? '', input.images[number - 1].sourceImageNumber ?? number]);
      const key = ctx.cache?.key(step.name, system, [...context, identity], tool.function.parameters);
      const covered = photos.length && photos.every(number => relevant.some(note => note.image === number && !note.needsOriginal));
      const compactKey = covered ? ctx.cache?.key(step.name, system, [...context, []], tool.function.parameters) : undefined;
      for (const candidate of [key, compactKey]) {
        const saved = candidate ? ctx.cache?.get(candidate, step.schema) : undefined;
        if (saved === undefined) continue;
        try {
          if (step.validate(saved)) {
            report?.({ stage: 'planning', title: 'Использую проверенный этап', detail: step.label });
            return saved;
          }
        } catch { /* Recompute a step after a changed catalogue or validation rule. */ }
      }
      try {
        const split = photos.length > 0 || step.separateOnLimit;
        const messages = [{ role: 'system', content: system }, { role: 'user', content: [...context, ...photoParts(photos)] }];
        const reply = await ctx.call({ messages, tools: [tool], forceTool: step.name, session: ctx.session, deadline: ctx.deadline,
          modelId: input.modelId, ...(split ? { retryConnection: false } : {}) }, 'planning', split ? 'split' : 'retry');
        const raw = readStep(reply, step.name, z.unknown());
        previous = step.normalize ? step.normalize(raw) : raw;
        const value = step.schema.parse(previous);
        draft=value;
        if (step.validate(value) && key) await ctx.cache?.put(key, value);
        return value;
      } catch (error) {
        if (photos.length && Date.now() < ctx.deadline && isStoragePlanningLimit(error)) {
          report?.({ stage: 'planning', title: 'Повторяю этап по проверенным карточкам', detail: step.label });
          await ensureEvidence(photos);
          photos = [];
          pass--;
          continue;
        }
        if (pass===1 && step.deferGeometry && draft!==undefined &&
            (error instanceof z.ZodError || isProviderError(error) && error.code==='MODEL_INVALID')) {
          report?.({stage:'validation',title:'Проверю узел в составе всего изделия',detail:step.label});
          return draft;
        }
        if (pass === 1 || (isProviderError(error) && error.code !== 'MODEL_INVALID')) throw error;
        correction = error instanceof z.ZodError
          ? error.issues.slice(0, 6).map(issue => issue.path.join('.') + ' ' + issue.message).join('. ')
          : error instanceof Error ? error.message.slice(0, 480) : 'Проверь параметры выбранного элемента.';
      }
    }
    return invalid('Не удалось построить: ' + step.label + '.');
  }

  report?.({ stage: 'planning', title: 'Размещаю корпуса и настенные элементы' });
  const overviewPhotos = options.compact || !referencesFitInline(input, all) ? anchorImages(sources, all) : all;
  const roughLayout = await invoke({
    name: 'furniture_layout_storage', schema: layoutSchema, label: 'Компоновка составной мебели', sources: all, photos: overviewPhotos,
    system: 'Верни только габариты, позицию, назначение и распределение комплектации, без полок и деталей. ' +
      'Габариты наружные, включают фасады, цоколь и антресоли; у каждого блока свои x, y, z, ширина, высота, глубина. ' +
      'Сохрани углы, уровень пола и расстояния между физически независимыми блоками. Если промежуток не обмерили, ' +
      'оцени его пропорцию по известному наружному размеру в том же ракурсе и укажи допущение. ' +
      'У чисел на чертеже приоритет над оценкой по фотографии. Открытая ниша — низкий блок и настенная панель выше. ' +
      'Если известна внутренняя вертикальная структура, укажи только число её отсеков в bayCount и кратко назови разные группы фасадов в purpose. ' +
      'Разнеси известные суммарные количества в inventory каждого блока; для неприменимой известной позиции поставь 0. ' +
      'Крючки отнеси в hooks, зеркала на стене — в wallMirrors соответствующей настенной панели. Зеркальные двери шкафов считаются отдельно в mirrors. Известные требования перепиши кратко.',
    geometry: () => 'Подтверждённый итог комплектации: ' + JSON.stringify(specifiedStorageInventory(brief, sources)) +
      (observation ? '\nПроверенные видимые признаки: ' + observation : ''),
    validate: value => {
      checkLayout(applyStorageEnvelopes(value, brief, sources).layout, specifiedStorageInventory(brief, sources), input.images.length);
      return true;
    },
  });
  const { layout, adjustments } = applyStorageEnvelopes(roughLayout, brief, sources);
  for (const adjustment of adjustments) {
    const { width, height, depth } = adjustment.after;
    report?.({ stage: 'validation', title: 'Применяю подтверждённые габариты',
      detail: adjustment.label + ' — ' + [width, height, depth].join(' × ') + ' мм' });
  }

  const best = anchorImages(sources, all);
  const global = 'Общие материалы и требования: ' + JSON.stringify({ finishes: layout.finishes, requirements: layout.requirements,
    knownInventory: specifiedStorageInventory(brief, sources) });
  const detailSources = (item: BlockLayout | WallLayout) => item.imageNumbers?.length
    ? [...new Set(item.imageNumbers)].sort((a, b) => a - b) : best;
  async function blockByBays(item: BlockLayout, indices: number[]): Promise<z.input<typeof blockDetail>> {
    report?.({ stage: 'planning', title: 'Разделяю корпус на отсеки', detail: item.name });
    // Don't ask the model to visually re-read a file already represented by an accepted source note.
    const relevantPhotos = () => indices.filter(number => !sources.some(note => note.image === number && !note.needsOriginal));
    const schema = bayManifestFor(item);
    const summary = global + '\nБлок (зафиксированная компоновка): ' + JSON.stringify(item);
    const build = (detail: z.input<typeof blockDetail>, provisional = true) => {
      // Incomplete bays are temporarily open. Check the overlay after their actual fronts are known.
      const topTier = provisional && detail.topTier?.frontHeight !== undefined
        ? { ...detail.topTier, frontHeight: undefined } : detail.topTier;
      return buildStorageComposition({
        name: item.name, finishes: layout.finishes, blocks: [{ ...locked(item), ...detail, topTier }],
      });
    };
    const manifest = await invoke({
      name: 'furniture_split_storage_block', schema, label: item.name, sources: indices, photos: relevantPhotos(),
      normalize: value => reconcileBayWidths(projectDetail(value, schema), item, layout.finishes),
      system: 'Дай только список вертикальных отсеков bays и одну общую верхнюю зону topTier при её наличии. ' +
        'Не перечисляй внутренние зоны, полки и фасады отсеков. Ширины bays — наружные, до оси перегородки; их сумма равна ширине блока. ' +
        'Чистые проёмы из ТЗ не подставляй вместо наружных ширин. Сохрани назначения разных групп фасадов; ' +
        'общая антресоль уже входит в высоту корпуса и не повторяется в отсеках. ' + tierFrontGuidance +
        'Диапазон каждого отсека уточним отдельно.',
      geometry: summary,
      repairContext: value => {
        const data = object(value);
        const bays = Array.isArray(data?.bays) ? data.bays : [];
        const width = bays.reduce<number>((sum, bay) => sum + (positive(object(bay)?.width) ?? 0), 0);
        return 'Сумма наружных ширин отсеков ' + width + ' мм; требуется ' + item.width + ' мм.';
      },
      validate: value => {
        const expected = item.bayCount;
        if (expected !== undefined && value.bays.length !== expected)
          invalid(item.name + ' — по компоновке ' + expected + ' отсеков, предложено ' + value.bays.length + '.');
        if (new Set(value.bays.map(bay => bay.id)).size !== value.bays.length)
          invalid(item.name + ' — идентификаторы отсеков повторяются.');
        if (lowerHeight(item, value) <= EPS) invalid(item.name + ' — высота нижних отсеков после антресоли должна быть положительной.');
        build(assembleBlock(value, openBays(item, value)));
        return true;
      },
    });
    // Unfinished bays remain open only for provisional local validation. They are all replaced before publication.
    const bays = openBays(item, manifest);
    const toolSchema = blockDetailFor(item).shape.bays.element.pick({ zones: true, front: true });
    const plan = '\nОбщая антресоль и карта отсеков: ' + JSON.stringify(manifest);
    for (const [index, bay] of manifest.bays.entries()) {
      const label = item.name + ' · ' + bay.name;
      report?.({ stage: 'planning', title: 'Проектирую один отсек', detail: label });
      let baseline: ReturnType<typeof actualInventory> | undefined;
      if (bay.inventory) {
        try { baseline=actualInventory(build(assembleBlock(manifest,bays)).spec); }
        catch(error) { if (!isProviderError(error) || error.code!=='MODEL_INVALID') throw error; }
      }
      const forBay = (value: unknown) => ({
        bays: [{ ...withoutBayContext(bay), zones: object(value)?.zones, front:object(value)?.front }], topTier: manifest.topTier,
      });
      const detail = await invoke({
        name: 'furniture_define_storage_bay', schema: bayDetail, toolSchema, label, sources: indices, photos: relevantPhotos(), deferGeometry:true,
        system: 'Верни zones этого отсека снизу вверх и общий front для всего отсека, когда одна высокая дверь или пара дверей закрывает несколько уровней. В этом случае не дублируй фасад в зонах. Подготовь полки, штанги и ящики для его назначения. ' +
          'Не перечисляй соседние отсеки и не повторяй общую антресоль. Ровно одну остаточную высоту можно пропустить.',
        geometry: summary + plan + '\nОтсек (зафиксированная компоновка): ' + JSON.stringify(bay) +
          '. Наружная доступная высота нижней части — ' + lowerHeight(item, manifest) + ' мм.',
        normalize: value => {
          // The manifest already owns this bay's width. Only normalize its height chain.
          const normalized = object(normalizeBlockDetail(forBay(projectDetail(value, bayDetail)), { ...item, width: bay.width }))?.bays;
          return Array.isArray(normalized) ? projectDetail(normalized[0],bayDetail) : value;
        },
        repairContext: value => blockSums(forBay(value), { ...item, width: bay.width }),
        validate: value => {
          const proposed = bays.map((current, i) => i === index ? { ...current, ...value } : current);
          const actual = actualInventory(build(assembleBlock(manifest, proposed), index + 1 < manifest.bays.length).spec);
          return !baseline || Object.entries(bay.inventory!).every(([name, quantity]) =>
            actual[name as CountKey] - baseline[name as CountKey] === quantity);
        },
      });
      bays[index] = { ...bays[index], ...detail };
    }
    return assembleBlock(manifest, bays);
  }
  const jobs: (() => Promise<void>)[] = [];
  const blocks: z.input<typeof blockShape>[] = new Array(layout.blocks.length);
  const walls: z.input<typeof wallShape>[] = new Array(layout.wallPanels?.length ?? 0);
  for (const [index, item] of layout.blocks.entries()) jobs.push(async () => {
    report?.({ stage: 'planning', title: 'Проектирую отделения блока', detail: item.name });
    const indices = detailSources(item);
    let detail: z.input<typeof blockDetail>;
    if (needsSeparateBays(item)) {
      detail = await blockByBays(item, indices);
    } else {
      try {
        detail = await invoke({
          name: 'furniture_define_storage_block', schema: blockDetail, toolSchema: blockDetailFor(item),
          normalize: value => normalizeBlockDetail(value, item, layout.finishes), repairContext: value => blockSums(value, item),
          label: item.name, sources: indices, photos: indices, separateOnLimit: true, deferGeometry:true,
          system: 'Заполни только содержимое одного блока. Сумма наружных ширин bays равна ширине блока. ' +
            'Зоны снизу вверх в каждом отсеке занимают высоту блока за вычетом цоколя и общей антресоли. ' +
            'Антресоль topTier общая для блока, в bays её повторять не нужно. Высоту ровно одной остаточной зоны можно пропустить. ' +
            tierFrontGuidance +
            'Учитывай отделку и распределение inventory из компоновки. Одна длинная дверь через несколько внутренних уровней задаётся в bays[].front. Не дроби видимые створки из-за полок за ними. Положение и длину ручек подбирай относительно этой двери по целевому изображению. Для вертикальных ручек доступен bottomOffset. Для открытого отсека оставь front=open. Не добавляй стеновых деталей.',
          geometry: global + '\nБлок (зафиксированная компоновка): ' + JSON.stringify(item),
          validate: value => {
            const built = buildStorageComposition({ name: item.name, finishes: layout.finishes, blocks: [{ ...locked(item), ...value }] });
            return allocationMatches(built.spec, item.inventory);
          },
        });
      } catch (error) {
        const malformed=error instanceof z.ZodError || isProviderError(error) && error.code==='MODEL_INVALID';
        if (Date.now() >= ctx.deadline || !(isStoragePlanningLimit(error) || malformed)) throw error;
        detail = await blockByBays(item, indices);
      }
    }
    blocks[index] = { ...locked(item), ...detail };
  });
  for (const [index, item] of (layout.wallPanels ?? []).entries()) jobs.push(async () => {
    report?.({ stage: 'planning', title: 'Проектирую настенный элемент', detail: item.name });
    const indices = detailSources(item);
    const detail = await invoke({
      name: 'furniture_define_storage_wall', schema: wallDetail, label: item.name, sources: indices, photos: indices, deferGeometry:true,
      normalize: value => projectDetail(value, wallDetail),
      system: 'Заполни только материалы и детали этой стены. Для самостоятельного зеркала задай зеркальное стекло и нужную подложку. Если зеркало навешено поверх реечной панели, укажи его в mirrors с координатами, шириной и высотой. ' +
        'Для реек и крючков соблюди фактические границы ряда, ширину и исходное количество. Полка относится к своей настенной панели. ' +
        'Не добавляй крючки на зеркало, и не заполняй пустой проём деталями.',
      geometry: global + '\nСтена (зафиксированная компоновка): ' + JSON.stringify(item),
      validate: value => allocationMatches(buildStorageWall({ ...locked(item), ...value }), item.inventory),
    });
    walls[index] = { ...locked(item), ...detail };
  });
  // A slow cabinet should not prevent the other worker from completing the next independent element.
  let next=0, stopped=false;
  async function lane() {
    while (!stopped && next<jobs.length) {
      const job=jobs[next++];
      try {await job();} catch (error) {stopped=true;throw error;}
    }
  }
  const lanes=await Promise.allSettled(Array.from({length:Math.min(2,jobs.length)},lane));
  const failed=lanes.find(result=>result.status==='rejected');
  if (failed?.status==='rejected') throw failed.reason;

  report?.({ stage: 'validation', title: 'Проверяю геометрию и комплектность составной мебели' });
  const frozen = 'При ремонте сохрани расположение и наружный контур изделий, высоты, цоколь и независимые промежутки. ' +
    'Для подписанных чистых ширин можно переразбить группу на смежные корпуса и отсеки. Учти одну общую перегородку внутри корпуса либо две боковины соседних самостоятельных шкафов. ' +
    'Одна высокая створка на несколько внутренних уровней задаётся через bays[].front; зоны описывают полки за ней. Внутреннее наполнение и внешние фасады могут иметь разную разбивку.';
  const verification: StepContext = {
    ...ctx,
    call: (request, stage, mode) => ctx.call({
      ...request, messages: [...request.messages, { role: 'user', content: frozen }],
    }, stage, mode),
  };
  const result = await verifiedStorageComposition({
    name: layout.name, finishes: layout.finishes, assumptions: layout.assumptions, sharedPlinths: layout.sharedPlinths,
    blocks, ...(walls.length ? { wallPanels: walls } : {}),
  }, brief, sources, verification, async spec => {
    checkPlacements(spec,layout,!!options.audit);
    return options.audit ? options.audit(spec) : {issues:[]};
  });
  return result;
}
