import sharp from 'sharp';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { declaredSchemaPath } from './cad-schema-diagnostic.js';
import type { ModelCall, ProviderMessage } from './go.js';
import type { MeasuredCaseworkPhotoPlan } from './measured-casework-photo-facts.js';
import type { StepContext } from './model-steps.js';
import type { WebTurnInput } from './planner.js';
import { parseProviderJson } from './provider-json.js';
import { describeObservationRejection, markObservationRejection } from './provider-receipt.js';
import { referencesFitInline } from './reference-budget.js';
import { imageContent } from './reference-context.js';
import { modelError } from './spec.js';

type Box = [number, number, number, number];
type ImageSize = MeasuredCaseworkPhotoPlan['size'];
export type MeasuredSlotRegistration = readonly { unit: string; frame: Box; slots: readonly { id: string; bbox: Box }[] }[];
type Position = MeasuredCaseworkPhotoPlan['units'][number]['slots'][number]['position'];
type Slot = { id: string; index: number; position: Position; bbox: Box };
type Unit = { id: string; index: number; frame: Box; slots: Slot[] };

const operation = 'furniture_read_registered_facade_slots';
const decimal = z.union([z.number(), z.string().trim().regex(/^\d+(?:\.\d+)?$/u).transform(Number)]);
const address = decimal.pipe(z.number().int().safe()).nullish().transform(value => value ?? undefined);
const coordinate = decimal.pipe(z.number().finite().min(0).max(40000));
const point = z.tuple([coordinate, coordinate]);
const pixelBox = z.union([z.tuple([coordinate, coordinate, coordinate, coordinate]),
  z.tuple([point, point]).transform(([[l, t], [r, b]]): Box => [l, t, r, b])]).refine(([l, t, r, b]) => r > l && b > t);
const role = z.enum(['door', 'mirror', 'open', 'fixed', 'closed', 'drawer', 'flap']);
type Role = z.infer<typeof role>;
type CanonicalRole = Exclude<Role, 'closed'> | 'push-closure';
const pullKind = z.enum(['bar', 'edge', 'knob']);
const accessoryKind = z.enum(['slats', 'shelf', 'mirror', 'hooks']);
const pull = z.object({ slot: address, kind: pullKind, bbox: pixelBox, sameFinish: z.boolean().nullish().transform(value => value ?? undefined) }).strict();
const accessory = z.object({ unit: address, kind: accessoryKind, bbox: pixelBox }).strict();
const accessoryObservations = z.array(accessory).transform(rows => {
  const seen = new Set<string>();
  return rows.flatMap((item, index) => {
    if (item.unit === undefined) return [{ item, index }];
    const key = JSON.stringify([item.unit, item.kind, ...item.bbox]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ item, index }];
  });
}).refine(rows => rows.length <= 12).default([]);
const indexText = /^[1-9][0-9]*$/u;
const namedRole = z.union([z.object({ kind: role }).strict().transform(value => value.kind),
  z.object({ role }).strict().transform(value => value.role)]);
const explicitRole = z.union([role, namedRole]);
const indexedRole = z.object({ slot: z.union([z.number(), z.string()]), kind: role }).strict();
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const readingSchema = z.object({ roles: z.unknown().refine(value => Array.isArray(value) || record(value)), pulls: z.array(pull).max(96).default([]),
  accessories: accessoryObservations }).strict();
const unresolvedSchema = z.object({ status: z.literal('unresolved') }).strict();
const exactRegistrations = new WeakMap<ModelCall, string>();

type SpatialReason = 'missing-address' | 'unknown-address' | 'outside-photo' | 'collapsed-box' | 'off-slot' |
  'duplicate-address' | 'competing-box' | 'unsupported-accessory' | 'wrong-owner' | 'facade-alias';
type SpatialProblem = { field: 'pulls' | 'accessories'; index: number; reason: SpatialReason;
  kind: z.infer<typeof pullKind> | z.infer<typeof accessoryKind>; address?: number; bbox: Box };
export type MeasuredSlotDispute = { rejectionKind: 'invalid-field' | 'unmatched-source'; schemaPath: string; problems: readonly SpatialProblem[] };

/** Prefer one positional wire shape. The local decoder also supports explicit address formats. */
export function measuredSlotObservationResponseFormat(slotCount: number, unitCount: number, size: ImageSize) {
  const bbox = z.array(z.number().int().min(0).max(Math.min(40000, Math.max(size.width, size.height)))).length(4);
  const complete = z.object({
    roles: z.array(role).length(slotCount),
    pulls: z.array(z.object({ slot: z.number().int().min(1).max(slotCount), kind: pullKind, bbox,
      sameFinish: z.boolean().nullable() }).strict()).max(slotCount),
    accessories: z.array(z.object({ unit: z.number().int().min(1).max(unitCount), kind: accessoryKind, bbox }).strict()).max(12),
  }).strict();
  const { $schema: _, ...schema } = zodToJsonSchema(z.union([complete, unresolvedSchema]), { target: 'jsonSchema7', $refStrategy: 'none' });
  return { type: 'json_schema' as const, json_schema: { name: operation, strict: true as const, schema: { type: 'object', ...schema } } };
}

function overlap(a: Box, b: Box) {
  return Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
}
const area = ([l, t, r, b]: Box) => (r - l) * (b - t);
const contains = ([l, t, r, b]: Box, box: Box) => box[0] >= l && box[1] >= t && box[2] <= r && box[3] <= b;
const duplicate = (a: Box, b: Box) => overlap(a, b) >= .85 * Math.min(area(a), area(b));
const coveringPixels = ([l, t, r, b]: Box): Box => [Math.floor(l), Math.floor(t), Math.ceil(r), Math.ceil(b)];
const majorityInside = (owner: Box, item: Box) => overlap(owner, item) > area(item) / 2;

/** A wall accessory must have a clear physical support even if the shape projects past its outer edge. */
export function supportsMeasuredAccessory(frame: Box, part: Box): boolean {
  const x = (part[0] + part[2]) / 2, y = (part[1] + part[3]) / 2;
  return x >= frame[0] && x <= frame[2] && y >= frame[1] && y <= frame[3] &&
    area(part) > 0 && overlap(frame, part) >= area(part) * .79;
}

function accessoryOwner(units: Unit[], original: Box, rounded: Box) {
  return units.find(unit => {
    const [l, t, r, b] = coveringPixels(unit.frame);
    return [original, rounded].every(part => {
      const edges = [part[0] < l, part[1] < t, part[2] > r, part[3] > b];
      return supportsMeasuredAccessory(unit.frame, part) && edges.filter(Boolean).length <= 1 &&
        units.every(other => other === unit || overlap(other.frame, part) === 0);
    });
  });
}

function orderedRegistration(plan: MeasuredCaseworkPhotoPlan, registration: MeasuredSlotRegistration): Unit[] | undefined {
  const byId = new Map(registration.map(unit => [unit.unit, unit]));
  if (registration.length !== plan.units.length || byId.size !== registration.length ||
      new Set(plan.units.map(unit => unit.id)).size !== plan.units.length) return;
  const inImage = (box: Box) => box.length === 4 && box.every(Number.isFinite) && box[2] > box[0] && box[3] > box[1] &&
    contains([0, 0, Math.min(plan.size.width, 40000), Math.min(plan.size.height, 40000)], box);
  const units: Unit[] = [];
  let index = 1;
  for (const blueprint of plan.units) {
    const registered = byId.get(blueprint.id);
    if (!registered || blueprint.slots.length > 24 || !inImage(registered.frame) || units.some(unit => overlap(unit.frame, registered.frame) > 0) ||
        registered.slots.length !== blueprint.slots.length) return;
    const registeredSlots = new Map(registered.slots.map(slot => [slot.id, slot]));
    if (registeredSlots.size !== registered.slots.length || new Set(blueprint.slots.map(slot => slot.id)).size !== blueprint.slots.length) return;
    const slots: Slot[] = [];
    for (const { id, position } of blueprint.slots) {
      const slot = registeredSlots.get(id);
      if (!slot || !inImage(slot.bbox) || !contains(registered.frame, slot.bbox) || slots.some(other => overlap(other.bbox, slot.bbox) > 0)) return;
      slots.push({ id, position, index: index++, bbox: [...slot.bbox] });
    }
    units.push({ id: blueprint.id, index: units.length + 1, frame: [...registered.frame], slots });
  }
  if (index > 1 && index <= 97) return units;
}

function fault(rejectionKind: ReturnType<typeof describeObservationRejection>['rejectionKind'], schemaPath?: string): never {
  throw markObservationRejection(modelError('MODEL_INVALID', 'Не удалось связать видимые фасады с измеренными участками фотографии.'),
    { rejectionKind, schemaPath });
}

/** JSON.parse would otherwise silently let a second property overwrite a role address. */
function duplicateProperty(content: string) {
  const objects: (Set<string> | undefined)[] = [];
  // This scans a value only after JSON.parse has checked the entire syntax. Quoted values and keys are single tokens.
  for (const [token, key, colon] of content.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}\[\]]/gu)) {
    if (token === '{' || token === '[') objects.push(token === '{' ? new Set() : undefined);
    else if (token === '}' || token === ']') objects.pop();
    else if (colon) {
      const current = objects.at(-1), name: string = JSON.parse(key);
      if (current?.has(name)) return true;
      current?.add(name);
    }
  }
  return false;
}

function orderedRoles(value: unknown, count: number): Role[] {
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
    if (value.length !== count) fault('count-mismatch', 'roles');
    return value.map((item, i) => {
      const kind = role.safeParse(item);
      if (!kind.success) fault('invalid-field', `roles.${i}`);
      return kind.data;
    });
  }
  const assignments = new Map<number, Role>();
  const bind = (key: unknown, kind: Role) => {
    const index = typeof key === 'string' && indexText.test(key) ? Number(key) : key;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 1) fault('invalid-field', 'roles');
    if (index > count) fault('unmatched-source', 'roles');
    if (assignments.has(index)) fault('invalid-field', 'roles');
    assignments.set(index, kind);
  };
  if (Array.isArray(value)) {
    if (value.length !== count) fault('count-mismatch', 'roles');
    for (const [i, item] of value.entries()) {
      const indexed = indexedRole.safeParse(item);
      if (!indexed.success) fault('invalid-field', `roles.${i}`);
      bind(indexed.data.slot, indexed.data.kind);
    }
  } else if (record(value)) {
    const entries = Object.entries(value);
    if (entries.every(([index]) => indexText.test(index))) {
      for (const [index, item] of entries) {
        const kind = explicitRole.safeParse(item);
        if (!kind.success) fault('invalid-field', 'roles');
        bind(index, kind.data);
      }
    } else {
      for (const [key, indices] of entries) {
        const kind = role.safeParse(key);
        if (!kind.success || !Array.isArray(indices)) fault('invalid-field', 'roles');
        for (const index of indices) bind(index, kind.data);
      }
    }
  }
  if (assignments.size !== count) fault('count-mismatch', 'roles');
  return Array.from({ length: count }, (_, i) => assignments.get(i + 1)!);
}

function observationBox(size: ImageSize, bbox: Box) {
  const rounded = bbox.map(Math.round) as Box;
  const collapses = rounded[2] <= rounded[0] || rounded[3] <= rounded[1];
  return { rounded, collapses, outside: !contains([0, 0, size.width, size.height], bbox) };
}

function spatialDispute(problems: SpatialProblem[]): MeasuredSlotDispute {
  const { field, index, reason } = problems[0];
  const unknown = reason === 'missing-address' || reason === 'unknown-address';
  const unsupported = reason === 'unsupported-accessory' || reason === 'wrong-owner';
  const rejectionKind = unknown || unsupported || reason === 'off-slot' ? 'unmatched-source' : 'invalid-field';
  const namedAddress = unknown || unsupported || field === 'pulls' && (reason === 'duplicate-address' || reason === 'competing-box');
  const property = namedAddress ? (field === 'pulls' ? 'slot' : 'unit') : 'bbox';
  return { rejectionKind, schemaPath: `${field}.${index}.${property}`, problems };
}

function canonicalObservation(plan: MeasuredCaseworkPhotoPlan, units: Unit[], message: ProviderMessage) {
  if (message.role !== 'assistant' || message.tool_calls?.length) fault('invalid-observation');
  const packet = (() => {
    let schema: typeof readingSchema | typeof unresolvedSchema = readingSchema;
    try {
      const value = parseProviderJson(message.content);
      if (duplicateProperty(message.content!)) fault('invalid-field');
      if (typeof value === 'object' && value !== null && 'status' in value) schema = unresolvedSchema;
      return schema.parse(value);
    } catch (error) {
      fault(describeObservationRejection(error).rejectionKind, declaredSchemaPath(error, schema));
    }
  })();
  if ('status' in packet) return { state: 'unresolved' as const, reply: { role: 'assistant' as const, content: JSON.stringify(packet) } };
  const addresses = units.flatMap(unit => unit.slots.map(slot => ({ unit, slot })));
  const roles = orderedRoles(packet.roles, addresses.length).map((kind, i): CanonicalRole => {
    const { position } = addresses[i].slot;
    if (kind === 'closed') {
      if (position !== 'low' || !plan.push) fault('invalid-field', `roles.${i}`);
      return 'push-closure';
    }
    if ((kind === 'flap' || kind === 'drawer') && (position !== 'low' || plan.push)) fault('invalid-field', `roles.${i}`);
    return kind;
  });
  const problems: SpatialProblem[] = [];
  let complete = true;
  const report = (field: SpatialProblem['field'], index: number, kind: SpatialProblem['kind'], bbox: Box,
    address: number | undefined, reason: SpatialReason) => {
    problems.push({ field, index, kind, bbox, reason, ...(address !== undefined && address >= 1 && address <= 96 && { address }) });
  };
  const pulls: { unit: Unit; index: number; slot: string; bbox: Box; original: Box; kind: z.infer<typeof pullKind>; sameFinish?: boolean }[] = [];
  for (const [i, item] of packet.pulls.entries()) {
    const found = addresses[(item.slot ?? 0) - 1];
    const { rounded, collapses, outside } = observationBox(plan.size, item.bbox);
    if (!found || collapses) {
      complete = false;
      const reason = !found ? (item.slot === undefined ? 'missing-address' : 'unknown-address') : 'collapsed-box';
      report('pulls', i, item.kind, item.bbox, item.slot, reason);
      continue;
    }
    // A handle can reach across a seam. Its majority footprint must belong to its addressed leaf.
    const attached = [item.bbox, rounded].every(observed =>
      contains(coveringPixels(found.unit.frame), observed) && majorityInside(found.slot.bbox, observed));
    let reason: SpatialReason | undefined;
    if (outside) reason = 'outside-photo';
    else if (pulls.some(other => other.index === found.slot.index)) reason = 'duplicate-address';
    else if (pulls.some(other => duplicate(other.bbox, rounded))) reason = 'competing-box';
    else if (!attached) reason = 'off-slot';
    if (reason) report('pulls', i, item.kind, item.bbox, item.slot, reason);
    pulls.push({ ...item, slot: found.slot.id, unit: found.unit, index: found.slot.index, bbox: rounded, original: item.bbox });
  }
  const accessories: (Omit<ReturnType<typeof accessory.parse>, 'unit'> & { unit: string; original: Box })[] = [];
  for (const { item, index } of packet.accessories) {
    const declared = units[(item.unit ?? 0) - 1];
    const { rounded, collapses, outside } = observationBox(plan.size, item.bbox);
    if (!declared || collapses) {
      complete = false;
      const reason = !declared ? (item.unit === undefined ? 'missing-address' : 'unknown-address') : 'collapsed-box';
      report('accessories', index, item.kind, item.bbox, item.unit, reason);
      continue;
    }
    const owner = accessoryOwner(units, item.bbox, rounded);
    const duplicateBox = accessories.some(other => other.kind === item.kind && duplicate(other.bbox, rounded));
    const alias = item.kind === 'mirror' && owner?.slots.some(slot => roles[slot.index - 1] === 'mirror' && duplicate(rounded, slot.bbox));
    let reason: SpatialReason | undefined;
    if (outside) reason = 'outside-photo';
    else if (!owner) reason = 'unsupported-accessory';
    else if (declared !== owner) reason = 'wrong-owner';
    else if (duplicateBox) reason = 'competing-box';
    else if (alias) reason = 'facade-alias';
    if (reason) report('accessories', index, item.kind, item.bbox, item.unit, reason);
    accessories.push({ ...item, unit: declared.id, bbox: rounded, original: item.bbox });
  }
  if (!complete || units.some(unit => pulls.filter(item => item.unit === unit).length > 24))
    return { state: 'disputed' as const, issue: spatialDispute(problems), reply: undefined };
  const disputed = problems.length > 0;
  const canonical = { units: units.map(unit => {
    const groups = new Map<CanonicalRole, string[]>();
    for (const slot of unit.slots) {
      const kind = roles[slot.index - 1];
      const group = groups.get(kind) ?? [];
      group.push(slot.id);
      groups.set(kind, group);
    }
    const ownedPulls = pulls.filter(item => item.unit === unit).sort((a, b) => a.index - b.index)
      .map(({ unit: _unit, index: _index, original, ...item }) => ({ ...item, bbox: disputed ? original : item.bbox }));
    return { unit: unit.id, frame: unit.frame, roles: [...groups].map(([kind, slots]) => ({ slots, kind })), pulls: ownedPulls };
  }), accessories: accessories.map(({ original, ...item }) => ({ ...item, bbox: disputed ? original : item.bbox })) };
  const reply: ProviderMessage = { role: 'assistant', content: JSON.stringify(canonical) };
  if (disputed) return { state: 'disputed' as const, issue: spatialDispute(problems), reply };
  return { state: 'checked' as const, wallMirrors: accessories.filter(part => part.kind === 'mirror').length, reply };
}

type MeasuredUnit = MeasuredCaseworkPhotoPlan['units'][number];
type Surface = { kind: 'roof' | 'deck' | 'tier-floor' | 'base' | 'inside-shelf'; spanMm: [number, number]; levelMm: number;
  edgePx?: [number, number, number] };

/** Project an edge only when the corresponding drawing interval is fully covered by registered slot boundaries. */
function slotEdge(blueprint: MeasuredUnit, unit: Unit, [left, right]: Surface['spanMm'], level: number): Surface['edgePx'] {
  const registered = new Map(unit.slots.map(slot => [slot.id, slot.bbox]));
  const pieces = blueprint.slots.flatMap(({ id, rect: [l, b, r, t] }) => {
    const box = registered.get(id);
    const cutL = Math.max(left, l), cutR = Math.min(right, r);
    if (!box || cutR <= cutL || (Math.abs(level - b) > .1 && Math.abs(level - t) > .1)) return [];
    const x = (mm: number) => box[0] + (box[2] - box[0]) * (mm - l) / (r - l);
    return [{ l: cutL, r: cutR, pxL: x(cutL), pxR: x(cutR), y: Math.abs(level - t) <= .1 ? box[1] : box[3] }];
  }).sort((a, b) => a.l - b.l || a.r - b.r);
  const first = pieces[0];
  if (!first || first.l > left + .1) return;
  let through = first.r, last = first;
  for (const piece of pieces.slice(1)) {
    if (piece.l > through + .1 || Math.abs(piece.y - first.y) > 1) return;
    if (piece.r > through) { through = piece.r; last = piece; }
  }
  if (through >= right - .1) return [Math.round(first.pxL), Math.round(first.y), Math.round(last.pxR)];
}

function builtHorizontals(blueprint: MeasuredUnit, unit: Unit): Surface[] {
  const { view } = blueprint, surfaces = new Map<string, Surface>();
  const add = (kind: Surface['kind'], left: number, right: number, level: number, requiresRegistration = false) => {
    if (![left, right, level].every(Number.isFinite) || right <= left || left < 0 || right > view.widthMm + .1 ||
        level < 0 || level > view.heightMm + .1) return;
    const spanMm: Surface['spanMm'] = [left, right], edgePx = slotEdge(blueprint, unit, spanMm, level);
    if (requiresRegistration && !edgePx) return;
    const datum = { kind, spanMm, levelMm: level, ...(edgePx && { edgePx }) };
    surfaces.set(JSON.stringify(datum), datum);
  };
  for (const shell of view.shells ?? []) {
    add(shell.topMm < view.heightMm - .1 ? 'deck' : 'roof', shell.leftMm, shell.rightMm, shell.topMm);
    if (view.topBox && Math.abs(shell.topMm - view.heightMm) <= .1)
      add('tier-floor', shell.leftMm, shell.rightMm, view.topBox.bottomMm);
  }
  add('base', 0, view.widthMm, view.plinthMm ?? 0);
  for (const column of view.columns ?? []) for (const shelf of column.shelves) {
    if (shelf.confirmed) add('inside-shelf', column.leftMm, column.rightMm, shelf.toMm, true);
  }
  return [...surfaces.values()].sort((a, b) => b.levelMm - a.levelMm || a.spanMm[0] - b.spanMm[0] || a.kind.localeCompare(b.kind));
}

function slotDescriptor(plan: MeasuredCaseworkPhotoPlan, units: Unit[]) {
  const { mirrors, wallMirrors, drawers, flaps } = plan.schedule;
  const signed = { mirrorDoors: mirrors, wallMirrors, ...(plan.separateShelves && { separateShelves: plan.separateShelves }),
    ...(plan.push && drawers !== undefined && flaps !== undefined ? { closedLow: drawers + flaps } : { drawers, flaps }) };
  return { image: plan.photo, pixels: plan.size, signed, units: units.map((unit, i) => {
    const horizontals = builtHorizontals(plan.units[i], unit);
    return { unit: unit.index, frame: coveringPixels(unit.frame), slots: unit.slots.map(slot => [slot.index, slot.position, ...slot.bbox]),
      ...(horizontals.length && { builtHorizontals: horizontals }) };
  }) };
}

function partsOutsidePulls(message:ProviderMessage) {
  if(message.role!=='assistant'||message.tool_calls?.length)return;
  const value=parseProviderJson(message.content);
  if(!record(value)||!Array.isArray(value.units)||!Array.isArray(value.accessories)||
    !value.units.every(row=>record(row)&&Array.isArray(row.pulls)))return;
  return {...value,accessories:value.accessories,units:value.units.map(({pulls,...unit})=>({...unit,pullCount:pulls.length}))};
}

/** Read roles and separate photographed hardware only after the frame and slot coordinates are registered. */
export function measuredSlotObservationRequest(input: WebTurnInput, plan: MeasuredCaseworkPhotoPlan, registration: MeasuredSlotRegistration,
  context: Pick<StepContext, 'session' | 'deadline'>, validateCanonical: (reply: ProviderMessage) => boolean,
  onDisputedCanonical?: (reply: ProviderMessage | undefined, issue: MeasuredSlotDispute) => ProviderMessage|void) {
  const photo = input.images[plan.photo - 1];
  const units = orderedRegistration(plan, registration);
  if (!photo || !units || !referencesFitInline(input, [plan.photo])) return;
  const { wallMirrors } = plan.schedule;
  const guide = [
    'Определи роль по внутренней области каждой размеченной зоны. frame и bbox — целые пиксели исходного фото [x1,y1,x2,y2]. Строки slots имеют вид [номер, ярус, x1,y1,x2,y2]. Верни только наблюдения, рамки и зоны уже измерены.',
    'Один JSON с roles: массив ролей строго в порядке номеров зон, по одной на номер. door — створка, mirror — зеркальная створка, open — открытый проём, fixed — неподвижная облицовка.',
    'Пример формы для двух зон {"roles":["open","door"],"pulls":[],"accessories":[]}. Второе значение относится к слоту 2. Для текущего фото используй все номера из slots.',
    plan.push ? 'В нижней зоне low роль closed — отдельный закрытый фасад с нажимным открыванием. Не угадывай ящик или откидной механизм.' :
      'В нижней зоне low укажи drawer или flap только если их механизм виден.',
    'signed.mirrorDoors — число зеркальных створок, у которых зеркало занимает поверхность внутри рамки фасада. signed.wallMirrors — отдельные зеркала на стене, например над нижними фасадами, только в accessories. Крючки одного ряда — одна группа.',
    'В pulls указывай только существующие видимые ручки {slot,kind:bar|edge|knob,bbox,sameFinish?}. В accessories указывай только отдельные видимые детали {unit,kind:slats|shelf|mirror|hooks,bbox}. slot и unit — номера из таблицы.',
    'builtHorizontals — уже учтённые детали корпуса: крышка roof, настил низкой секции deck, пол антресоли tier-floor, основание base и внутренняя полка inside-shelf. spanMm — диапазон от левого края корпуса, levelMm — высота от пола в мм. edgePx — [x1,y,x2] на исходном фото по измеренной привязке.',
    'shelf в accessories — самостоятельная полка с передним торцом, собственной толщиной и примыканием к опоре. Кромка корпуса относится к builtHorizontals. Полоса, которая остаётся внутри плоскости зеркала и продолжается вместе с его отражением, относится к зеркалу.',
    ...(plan.separateShelves ? ['В signed.separateShelves указаны размеры полок sizesMm [ширина,глубина,толщина] в мм и подписанное количество count, если известно. Сопоставь с фото. Дополнительную полку отмечай, когда видны её собственный торец и место опоры.'] : []),
    'Сверь наблюдения с signed. При расхождении сохрани видимые роли. Если нужный признак скрыт и определить роль по фото невозможно, верни {"status":"unresolved"}.',
  ].join('\n');
  const request: ModelCall = { ...context, retryConnection: false, tools: [], jsonObject: true, visualRead: 'measured',
    responseFormat: measuredSlotObservationResponseFormat(units.reduce((total, unit) => total + unit.slots.length, 0), units.length, plan.size),
    messages: [{ role: 'system', content: guide }, { role: 'user', content: [
      { type: 'text', text: JSON.stringify(slotDescriptor(plan, units)) }, imageContent(photo),
    ] }],
    outputValidator: { operation, validate: message => {
      const checked = canonicalObservation(plan, units, message);
      if (checked.state === 'unresolved') return false;
      if (checked.state === 'disputed') {
        try {
          const normalized=onDisputedCanonical?.(checked.reply,checked.issue);
          if(normalized&&checked.reply&&checked.issue.problems.every(problem=>problem.field==='pulls'&&
            (problem.reason==='off-slot'||problem.reason==='duplicate-address'))){
            const untouched=partsOutsidePulls(checked.reply);
            if(untouched&&isDeepStrictEqual(untouched,partsOutsidePulls(normalized))&&
              (wallMirrors===undefined||untouched.accessories.filter(part=>record(part)&&part.kind==='mirror').length===wallMirrors)&&
              validateCanonical(normalized))return true;
          }
        }catch {/* Keep the original field diagnostic when the whole normalized command cannot be verified. */}
        fault(checked.issue.rejectionKind, checked.issue.schemaPath);
      }
      if (!validateCanonical(checked.reply)) return false;
      if (wallMirrors !== undefined && checked.wallMirrors !== wallMirrors) fault('count-mismatch', 'accessories');
      return true;
    } } };
  exactRegistrations.set(request, JSON.stringify(units));
  return { request, decode: (message: ProviderMessage) => {
    try {
      const checked = canonicalObservation(plan, units, message);
      if (checked.state !== 'disputed') return checked.reply;
    }
    catch { return undefined; }
  } };
}

const guideSide = 1000;
const guideFont = 17;
const overlay = ({ width, height }: ImageSize, svg: string) => Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${svg}</svg>`,
);
const digits = (index: number, x: number, baseline: number) =>
  `<text x="${x}" y="${baseline}" font-size="${guideFont}" font-family="sans-serif" font-weight="bold" fill="white" stroke="#101827" stroke-width="3" paint-order="stroke">${index}</text>`;

function labelledOverview(size: ImageSize, slots: Slot[]) {
  const outlines = slots.map(slot => {
    const [x, y, r, b] = slot.bbox;
    return `<rect x="${x}" y="${y}" width="${r - x}" height="${b - y}"/>`;
  }).join('');
  const labels = slots.map(slot => digits(slot.index, slot.bbox[0] + 4, slot.bbox[1] + guideFont + 3)).join('');
  return overlay(size, '<g fill="none" stroke="#102239" stroke-width="2" opacity=".85">' + outlines +
    '</g><g fill="none" stroke="#8ceeff" stroke-width="1">' + outlines + '</g>' + labels);
}

async function slotContactSheet(source: ReturnType<typeof sharp>, size: ImageSize, slots: Slot[]) {
  const oriented = await source.resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = oriented.info;
  const columns = Math.ceil(Math.sqrt(slots.length)), rows = Math.ceil(slots.length / columns);
  const cell = Math.min(136, Math.floor(guideSide / Math.max(columns, rows)));
  const canvas = { width: cell * columns, height: cell * rows };
  const labels: string[] = [], tiles: { input: Buffer; left: number; top: number }[] = [];
  for (const [i, slot] of slots.entries()) {
    const [l, t, r, b] = slot.bbox.map((value, axis) => value * (axis % 2 ? height / size.height : width / size.width));
    // Use only full cells inside the slot so a magnified tile cannot borrow a neighbour's surface.
    const left = Math.ceil(l), top = Math.ceil(t), w = Math.floor(r) - left, h = Math.floor(b) - top;
    if (w < 2 || h < 2) return;
    const { data, info } = await sharp(oriented.data, { raw: { width, height, channels } }).extract({ left, top, width: w, height: h })
      .resize({ width: cell - 8, height: cell - 27, fit: 'inside' }).png().toBuffer({ resolveWithObject: true });
    const column = i % columns * cell, row = Math.floor(i / columns) * cell;
    tiles.push({ input: data, left: column + Math.floor((cell - info.width) / 2), top: row + 23 });
    labels.push(digits(slot.index, column + 4, row + guideFont + 2));
  }
  const bytes = await sharp({ create: { ...canvas, channels: 3, background: '#edf0f3' } })
    .composite([...tiles, { input: overlay(canvas, labels.join('')) }]).jpeg({ quality: 78 }).toBuffer();
  return { bytes, sheet: true };
}

async function labelledSlotPhoto(bytes: Buffer, size: ImageSize, slots: Slot[]) {
  const image = sharp(bytes, { limitInputPixels: 40_000_000 });
  const metadata = await image.metadata(), oriented = metadata.autoOrient ?? metadata;
  if (oriented.width !== size.width || oriented.height !== size.height) return;
  const source = image.rotate().flatten({ background: 'white' }).toColourspace('srgb');
  const scale = Math.min(1, guideSide / Math.max(size.width, size.height));
  const canvas = { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) };
  const projected = slots.map(slot => ({ ...slot, bbox: slot.bbox.map((value, axis) => value *
    (axis % 2 ? canvas.height / size.height : canvas.width / size.width)) as Box }));
  if (projected.some(slot => slot.bbox[2] - slot.bbox[0] < 11 * String(slot.index).length + 8 || slot.bbox[3] - slot.bbox[1] < guideFont + 7))
    return slotContactSheet(source, size, slots);
  const marked = await source.resize(canvas.width, canvas.height, { fit: 'fill' })
    .composite([{ input: labelledOverview(canvas, projected) }]).jpeg({ quality: 78 }).toBuffer();
  return { bytes: marked, sheet: false };
}

/** Attach a second view of those exact registered pixels to the existing request. */
export async function addMeasuredSlotGuide(input: WebTurnInput, plan: MeasuredCaseworkPhotoPlan, registration: MeasuredSlotRegistration,
  request: ModelCall): Promise<ModelCall> {
  const photo = input.images[plan.photo - 1], units = orderedRegistration(plan, registration);
  const user = request.messages[1] as { role?: string; content?: unknown[] } | undefined;
  if (!photo || !units || request.outputValidator?.operation !== operation || user?.role !== 'user' || user.content?.length !== 2 ||
      exactRegistrations.get(request) !== JSON.stringify(units) || !referencesFitInline(input, [plan.photo])) return request;
  const description = user.content[0] as { type?: string; text?: string };
  const source = user.content[1] as { type?: string; image_url?: { url?: string } };
  if (description?.type !== 'text' || description.text !== JSON.stringify(slotDescriptor(plan, units)) || source?.type !== 'image_url' ||
      source.image_url?.url !== imageContent(photo).image_url.url) return request;

  try {
    const guide = await labelledSlotPhoto(Buffer.from(photo.data, 'base64'), plan.size, units.flatMap(unit => unit.slots));
    if (!guide || guide.bytes.length > 300_000) return request;
    const file = { mimeType: 'image/jpeg' as const, data: guide.bytes.toString('base64'), byteLength: guide.bytes.length };
    if (!referencesFitInline({ images: [photo, file] }, [1, 2])) return request;
    const caption = guide.sheet ? 'Второе вложение показывает пронумерованные фрагменты первого фото. Каждый номер соответствует slots.' :
      'Второе вложение показывает первое фото с рамками и номерами из slots.';
    const coordinates = `Координаты bbox укажи на чистом первом фото ${plan.size.width}×${plan.size.height}.`;
    return { ...request, messages: [request.messages[0], { ...user, content: [...user.content,
      { type: 'text', text: caption + ' ' + coordinates }, imageContent(file)] }, ...request.messages.slice(2)] };
  } catch {
    return request;
  }
}
