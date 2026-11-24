import { rotateY, transformedAabb, yawMatrix } from '@bazis/geometry';
import { z } from 'zod';
import { coordinate, size } from './geometry-schema.js';
import { kitchenOverviewSchema, kitchenRunDefaults, type KitchenOverview } from './kitchen-layout.js';
import { modelError, type Vec3 } from './spec.js';

const exactPlan = kitchenOverviewSchema.shape.plans.element;
const wall = z.enum(['back', 'left', 'right', 'front']);
const distance = z.number().finite().min(0).max(12000);
const point = z.tuple([coordinate, coordinate, coordinate]);
const cornerJoin = z.object({ withRun: exactPlan.shape.id, gap: distance.optional() }).strict();
const wallPlacement = z.object({ type: z.literal('wall'), wall, start: distance.optional(), y: distance.optional(),
  corner: cornerJoin.optional(),
  separate: z.literal(true).optional(),
}).strict();
const abovePlacement = z.object({ type: z.literal('above'), aboveRun: exactPlan.shape.id, offset: distance.optional(), gap: distance.optional(),
  align: z.enum(['front', 'wall']).optional() }).strict();
const islandPlacement = z.object({ type: z.literal('island'), parallelTo: exactPlan.shape.id.optional(),
  aisle: distance.optional(), y: distance.optional() }).strict();
const placement = z.discriminatedUnion('type', [wallPlacement, abovePlacement, islandPlacement]);
const relativePlan = exactPlan.omit({ origin: true, yaw: true }).extend({ length: size, placement });
const photoPlan = relativePlan.extend({ placement: z.discriminatedUnion('type', [
  wallPlacement.omit({ start: true }).extend({ corner: cornerJoin.omit({ gap: true }).optional() }), abovePlacement, islandPlacement,
]) });
const roomSchema = z.object({ width: size.optional(), depth: size.optional(), height: size.optional(),
  origin: point.optional(), estimated: z.boolean().optional() }).strict();

export const kitchenPlacementSchema = kitchenOverviewSchema.omit({ plans: true }).extend({
  assumptions: kitchenOverviewSchema.shape.assumptions.removeDefault().max(20).default([]),
  room: roomSchema.optional(),
  plans: z.array(z.union([relativePlan, exactPlan])).min(1).max(12),
});
export const kitchenRelativePlacementSchema = kitchenPlacementSchema.extend({ plans: z.array(relativePlan).min(1).max(12) });
export const kitchenPhotoPlacementSchema = kitchenPlacementSchema.extend({ plans: z.array(photoPlan).min(1).max(12) });

export const kitchenPlacementGuidance = [
  'Задавай расположение рядов привязками placement, а длину, глубину и высоту — в мм. В room ширина идёт слева направо, глубина от передней стены к задней. room.estimated=true обозначает, что все переданные размеры помещения эскизные. При частичном обмере сохраняй известные размеры, остальные пропусти.',
  'Для стены используй {type:"wall",wall:"back"|"left"|"right"|"front",y?}. Если ряд примыкает торцом к другому ряду, задай corner:{withRun:<id>}. separate:true обозначает намеренно разнесённые ряды. y — высота от пола.',
  'В режиме фото отступ start вычисляет CAD. В формате для обмера start — измеренное начало вдоль той же стены: back от левого заднего угла, left от переднего левого, right от заднего правого, front от правого переднего. Для указанного просвета в формате обмера задай corner.gap в мм. Длина соседнего ряда не задаёт начало вдоль стены.',
  'Для верхнего ряда над существующим используй {type:"above",aboveRun:<id>,offset?,gap?,align?:"front"|"wall"}. Над пеналами align:"front" сохраняет плоскость фасадов. gap отсчитывается от верха опоры.',
  'Для острова используй {type:"island",parallelTo:<стена или id ряда>,aisle?}. aisle — минимальный эскизный проход вокруг острова; координаты рассчитываются внутри помещения.',
  'Указывай плоские origin:[x,y,z],yaw только для точных заданных координат. Сохраняй id рядов при уточнениях. У каждого ряда с привязкой нужна длина; неизвестные размеры и проходы помечай в assumptions.',
].join(' ');

type ExactPlan = KitchenOverview['plans'][number];
type RelativePlan = z.infer<typeof relativePlan>;
type InputPlan = ExactPlan | RelativePlan;
type WallPlan = RelativePlan & { placement: z.infer<typeof wallPlacement> };
type Wall = z.infer<typeof wall>;
type Yaw = ExactPlan['yaw'];
type Room = { width: number; depth: number; origin: Vec3; height?: number };
type Bounds = ReturnType<typeof transformedAabb>;
type Placed = { plan: ExactPlan; bounds?: Bounds; aisle: number };
type Dimensions = { length: number; height: number; depth: number };
type CornerJoint = { through: WallPlan; butt: WallPlan; gap: number };

const zero: Vec3 = [0, 0, 0];
const tolerance = 0.05;
const defaultAisle = 950;
const wallYaw: Record<Wall, Yaw> = { back: 0, left: 270, right: 90, front: 180 };
const startNeighbor: Record<Wall, Wall> = { back: 'left', left: 'front', right: 'back', front: 'right' };
const isWall = (value: string): value is Wall => Object.hasOwn(wallYaw, value);
const isRelative = (plan: InputPlan): plan is RelativePlan => 'placement' in plan;
const isWallPlan = (plan: InputPlan): plan is WallPlan => isRelative(plan) && plan.placement.type === 'wall';

function fail(message: string, plan?: InputPlan, roomFit = false): never {
  const prefix = plan ? `«${plan.name}» (${plan.id}) — ` : '';
  throw Object.assign(modelError('MODEL_INVALID', prefix + message), plan ? { runId: plan.id } : {}, roomFit ? { roomFit: true } : {});
}

function dimensions(plan: InputPlan) {
  const standard = kitchenRunDefaults[plan.kind];
  return { length: plan.length, depth: plan.depth ?? standard.depth, height: plan.height ?? standard.height };
}

function shareCorner(a: WallPlan, b: WallPlan) {
  const aBase = a.placement.y ?? 0, bBase = b.placement.y ?? 0;
  return wallYaw[a.placement.wall] % 180 !== wallYaw[b.placement.wall] % 180 &&
    Math.min(aBase + dimensions(a).height, bBase + dimensions(b).height) - Math.max(aBase, bBase) > tolerance;
}

function cornerJoints(plans: InputPlan[], byId: Map<string, InputPlan>, photo: boolean): CornerJoint[] {
  const wallRows = plans.filter(isWallPlan);
  const joints = wallRows.flatMap(butt => {
    const corner = butt.placement.corner;
    if (!corner) return [];
    const through = byId.get(corner.withRun);
    if (!through || !isWallPlan(through) || !shareCorner(butt, through))
      fail(`ряд ${corner.withRun} для стыка должен стоять на смежной стене и пересекаться по высоте.`, butt);
    if (butt.placement.separate || through.placement.separate)
      fail('стык задан с рядом, который требуется оставить отдельно.', butt);
    return [{ through, butt, gap: corner.gap ?? 0 }];
  });
  if (photo && !joints.length) {
    const floorRows = wallRows.filter(p => p.kind === 'lower' || p.kind === 'tall');
    if (floorRows.length === 2 && !floorRows.some(p => p.placement.separate) && shareCorner(floorRows[0], floorRows[1])) {
      // At a corner keep the tall bank continuous when the other bank is lower.
      const [through, butt] = floorRows[1].kind === 'tall' && floorRows[0].kind === 'lower'
        ? [floorRows[1], floorRows[0]] : floorRows;
      joints.push({ through, butt, gap: 0 });
    }
  }
  return joints;
}

function cornerStarts(room: Room, joints: CornerJoint[]) {
  const starts = new Map<string, number>();
  function bind(plan: WallPlan, neighbor: Wall, setback: number) {
    const side = plan.placement.wall;
    const span = wallYaw[side] % 180 === 0 ? room.width : room.depth;
    const start = startNeighbor[side] === neighbor ? setback : span - plan.length - setback;
    if (start < -tolerance || start + plan.length > span + tolerance)
      fail(`ряд длиной ${plan.length} мм со стыком не помещается вдоль стены ${side}.`, plan, true);
    const fixed = plan.placement.start ?? starts.get(plan.id);
    if (fixed !== undefined && Math.abs(start - fixed) > tolerance)
      fail('стык противоречит заданному началу или другому стыку этого ряда.', plan);
    starts.set(plan.id, fixed ?? Math.max(0, start));
  }
  for (const { through, butt, gap } of joints) {
    bind(through, butt.placement.wall, 0);
    bind(butt, through.placement.wall, dimensions(through).depth + gap);
  }
  return starts;
}

function world(origin: Vec3, local: Vec3, yaw: Yaw = 0): Vec3 {
  const [x, y, z] = rotateY(local, yawMatrix(yaw));
  return [origin[0] + x, origin[1] + y, origin[2] + z];
}

function envelope(dims: Dimensions, origin: Vec3, yaw: Yaw) {
  return transformedAabb(zero, [dims.length, dims.height, dims.depth], yaw, origin);
}

function intersects(a: Bounds, b: Bounds, clearance = 0) {
  return a.min.every((min, axis) => {
    const pad = axis === 1 ? 0 : clearance;
    return Math.min(a.max[axis] + pad, b.max[axis]) - Math.max(min - pad, b.min[axis]) > tolerance;
  });
}

function resolvedYaw(plan: InputPlan, byId: Map<string, InputPlan>, seen = new Set<string>()): Yaw | undefined {
  if (!isRelative(plan)) return plan.yaw;
  if (seen.has(plan.id)) return undefined;
  seen.add(plan.id);
  const anchor = plan.placement;
  if (anchor.type === 'wall') return wallYaw[anchor.wall];
  const reference = anchor.type === 'above' ? anchor.aboveRun : anchor.parallelTo ?? 'back';
  if (anchor.type === 'island' && isWall(reference)) return wallYaw[reference];
  const base = byId.get(reference);
  return base && resolvedYaw(base, byId, seen);
}

function verticalGap(support: InputPlan, gap?: number) {
  return gap ?? (support.kind === 'lower' || support.kind === 'island' ? 550 : 0);
}

function resolvedTop(plan: InputPlan, byId: Map<string, InputPlan>, floor: number, seen = new Set<string>()): number | undefined {
  const { height } = dimensions(plan);
  if (!isRelative(plan)) return plan.origin[1] + height;
  const anchor = plan.placement;
  if (anchor.type !== 'above') return floor + (anchor.y ?? 0) + height;
  if (seen.has(plan.id)) return undefined;
  seen.add(plan.id);
  const base = byId.get(anchor.aboveRun);
  const top = base && resolvedTop(base, byId, floor, seen);
  return base && top !== undefined ? top + verticalGap(base, anchor.gap) + height : undefined;
}

function roomFor(input: z.infer<typeof roomSchema> | undefined, plans: InputPlan[], byId: Map<string, InputPlan>, joints: CornerJoint[], expand = false): Room {
  const origin = input?.origin ?? zero;
  const wallRows = plans.filter(isRelative).filter(p => p.placement.type === 'wall');
  const wallDepth = (side: Wall) => Math.max(0, ...wallRows.flatMap(p =>
    p.placement.type === 'wall' && p.placement.wall === side ? [dimensions(p).depth] : []));
  const wallLength = (side: Wall) => {
    const rows = wallRows.flatMap(p => p.placement.type === 'wall' && p.placement.wall === side
      ? [{ start: p.placement.start, length: p.length }] : []);
    return Math.max(0, ...rows.flatMap(r => r.start !== undefined ? [r.start + r.length] : [])) +
      rows.reduce((sum, r) => sum + (r.start === undefined ? r.length : 0), 0);
  };
  const sideDepth = wallDepth('left') + wallDepth('right');
  const endDepth = wallDepth('front') + wallDepth('back');
  const islands = plans.filter(isRelative).flatMap(p => {
    if (p.placement.type !== 'island') return [];
    const yaw = resolvedYaw(p, byId) ?? 0;
    const d = dimensions(p);
    return [{ x: yaw % 180 === 0 ? p.length : d.depth, z: yaw % 180 === 0 ? d.depth : p.length, aisle: p.placement.aisle ?? defaultAisle }];
  });
  const aisle = Math.max(0, ...islands.map(body => body.aisle));
  const islandWidth = islands.reduce((sum, body) => sum + body.x, 0) + (islands.length + 1) * aisle;
  const packAlongDepth = !expand && input?.width !== undefined && input.width - sideDepth < islandWidth;
  const islandDepth = (packAlongDepth ? islands.reduce((sum, body) => sum + body.z, 0) : Math.max(0, ...islands.map(body => body.z))) +
    (packAlongDepth ? islands.length + 1 : 2) * aisle;
  const exact = plans.flatMap(p => {
    const d = dimensions(p);
    return !isRelative(p) && d.length !== undefined ? [envelope({ ...d, length: d.length }, p.origin, p.yaw)] : [];
  });
  const horizontalSize = (given: number | undefined, minimum: number) => given === undefined
    ? Math.ceil(Math.max(1800, minimum) / 100) * 100
    : expand ? Math.max(given, minimum) : given;
  const jointSpan = (parallelX: boolean) => Math.max(0, ...joints.flatMap(({ through, butt, gap }) =>
    (wallYaw[butt.placement.wall] % 180 === 0) === parallelX ? [butt.length + dimensions(through).depth + gap] : []));
  const width = horizontalSize(input?.width, Math.max(Math.max(wallLength('back'), wallLength('front')) + sideDepth,
    jointSpan(true), islandWidth + sideDepth, ...exact.map(box => box.max[0] - origin[0])));
  const depth = horizontalSize(input?.depth, Math.max(Math.max(wallLength('left'), wallLength('right')) + endDepth,
    jointSpan(false), islandDepth + endDepth, ...exact.map(box => box.max[2] - origin[2])));
  const requiredHeight = expand ? Math.max(...plans.map(p => (resolvedTop(p, byId, origin[1]) ?? origin[1]) - origin[1])) : 0;
  return {
    origin, width, depth, height: input?.height === undefined ? undefined : Math.max(input.height, requiredHeight),
  };
}

function wallBase(room: Room, side: Wall, depth: number, y: number) {
  const local: Record<Wall, Vec3> = { back: [0, y, room.depth - depth], left: [depth, y, 0],
    right: [room.width - depth, y, room.depth], front: [room.width, y, depth] };
  return world(room.origin, local[side]);
}

function wallPosition(plan: RelativePlan, anchor: Extract<RelativePlan['placement'], { type: 'wall' }>, room: Room,
  dims: Dimensions, existing: Placed[]) {
  const { wall: side, y = 0 } = anchor;
  const yaw = wallYaw[side];
  const axis = yaw % 180 === 0 ? 0 : 2;
  const sign = side === 'back' || side === 'left' ? 1 : -1;
  const width = axis === 0 ? room.width : room.depth;
  const base = wallBase(room, side, dims.depth, y);
  let start = anchor.start ?? 0;
  if (anchor.start === undefined) {
    const band = envelope({ ...dims, length: width }, base, yaw);
    const blocked = existing.flatMap(({ bounds, aisle }) => {
      if (!bounds || !intersects(band, bounds, aisle)) return [];
      const a = sign * (bounds.min[axis] - base[axis]);
      const b = sign * (bounds.max[axis] - base[axis]);
      return [{ lo: Math.min(a, b) - aisle, hi: Math.max(a, b) + aisle }];
    }).sort((a, b) => a.lo - b.lo);
    for (const block of blocked) {
      if (start + dims.length <= block.lo + tolerance) break;
      start = Math.max(start, block.hi);
    }
  }
  if (start + dims.length > width + tolerance)
    fail(`на стене ${side} нет свободного отрезка длиной ${dims.length} мм. Уточните габарит помещения или начало ряда.`, plan, true);
  return { origin: world(base, [start, 0, 0], yaw), yaw };
}

function islandPosition(plan: RelativePlan, dims: Dimensions, yaw: Yaw, y: number, aisle: number,
  room: Room, existing: Placed[]) {
  const bounds = envelope(dims, zero, yaw);
  const spanX = bounds.max[0] - bounds.min[0], spanZ = bounds.max[2] - bounds.min[2];
  const loX = room.origin[0] + aisle, loZ = room.origin[2] + aisle;
  const hiX = room.origin[0] + room.width - aisle - spanX, hiZ = room.origin[2] + room.depth - aisle - spanZ;
  const centerX = (loX + hiX) / 2, centerZ = (loZ + hiZ) / 2;
  const xs = new Set([loX, centerX, hiX]), zs = new Set([loZ, centerZ, hiZ]);
  for (const { bounds, aisle: occupiedAisle } of existing) {
    if (!bounds || Math.min(bounds.max[1], y + dims.height) - Math.max(bounds.min[1], y) <= tolerance) continue;
    const pad = Math.max(aisle, occupiedAisle);
    xs.add(bounds.min[0] - pad - spanX).add(bounds.max[0] + pad);
    zs.add(bounds.min[2] - pad - spanZ).add(bounds.max[2] + pad);
  }
  let result: Vec3 | undefined, best = Infinity;
  for (const x of xs) for (const z of zs) {
    if (x < loX - tolerance || x > hiX + tolerance || z < loZ - tolerance || z > hiZ + tolerance) continue;
    const origin: Vec3 = [x - bounds.min[0], y, z - bounds.min[2]];
    const candidate = envelope(dims, origin, yaw);
    if (existing.some(p => p.bounds && intersects(candidate, p.bounds, Math.max(aisle, p.aisle)))) continue;
    const score = Math.hypot(x - centerX, z - centerZ);
    if (score < best) { result = origin; best = score; }
  }
  if (!result) fail(`остров с проходом ${aisle} мм не помещается в контур ${room.width} × ${room.depth} мм.`, plan, true);
  return result;
}

function place(input: z.infer<typeof kitchenPlacementSchema>, byId: Map<string, InputPlan>, joints: CornerJoint[], room?: Room, expanded = false): KitchenOverview {
  const relative = input.plans.filter(isRelative);
  const placed = new Map<string, Placed>();
  const notes = new Map<string, string[]>();
  function note(plan: InputPlan, value: string) {
    const lines = notes.get(plan.id) ?? [];
    lines.push(value);
    notes.set(plan.id, lines);
  }
  function put(plan: ExactPlan, source: InputPlan, aisle = 0) {
    const d = dimensions(plan);
    const bounds = d.length !== undefined ? envelope({ ...d, length: d.length }, plan.origin, plan.yaw) : undefined;
    if (bounds && room) {
      const floor = room.origin;
      const ceiling = room.height === undefined ? Infinity : floor[1] + room.height;
      const upper = [floor[0] + room.width, ceiling, floor[2] + room.depth];
      if (bounds.min.some((lo, axis) => lo < floor[axis] - tolerance || bounds.max[axis] > upper[axis] + tolerance))
        fail('габарит ряда выходит за контур помещения.', source, true);
    }
    if (bounds) {
      const overlap = [...placed.values()].find(p => p.bounds && intersects(bounds, p.bounds, Math.max(p.aisle, aisle)));
      if (overlap) fail(`пересекается с рядом «${overlap.plan.name}» (${overlap.plan.id}) или его проходом.`, source, true);
    }
    placed.set(plan.id, { plan, bounds, aisle });
  }
  function putRelative(source: RelativePlan, origin: Vec3, yaw: Yaw, aisle = 0) {
    const { placement, ...summary } = source;
    const { depth, height } = dimensions(source);
    if (source.depth === undefined) note(source, `глубина принята ${depth} мм`);
    if (source.height === undefined) note(source, `высота принята ${height} мм`);
    put({ ...summary, origin, yaw, depth, height }, source, aisle);
  }

  for (const plan of input.plans) {
    if (isRelative(plan)) {
      const anchor = plan.placement;
      if (anchor.type === 'above' && !byId.has(anchor.aboveRun)) fail(`опорный ряд ${anchor.aboveRun} не найден.`, plan);
      if (anchor.type === 'island' && plan.kind !== 'island') fail('привязка island предназначена для отдельного острова.', plan);
      if (anchor.type === 'island' && anchor.parallelTo && !isWall(anchor.parallelTo) && !byId.has(anchor.parallelTo))
        fail(`ориентир острова ${anchor.parallelTo} не найден.`, plan);
      continue;
    }
    if (relative.length && plan.length === undefined) fail('для совместной привязки укажите длину ряда с точными координатами.', plan);
    put(plan, plan);
  }
  if (relative.length && room) {
    const cornerOffsets = cornerStarts(room, joints);
    for (const { through, butt, gap } of joints)
      note(butt, `примыкание к ряду «${through.name}» с просветом ${gap} мм по габаритам корпусов`);
    for (const plan of relative) {
      const anchor = plan.placement;
      if (anchor.type !== 'wall') continue;
      const start = cornerOffsets.get(plan.id) ?? anchor.start;
      if (start === undefined) continue;
      const pose = wallPosition(plan, { ...anchor, start }, room, { ...dimensions(plan), length: plan.length }, [...placed.values()]);
      putRelative(plan, pose.origin, pose.yaw);
    }
    while (placed.size < input.plans.length) {
      const pending = relative.filter(p => !placed.has(p.id));
      const next = pending.find(p => p.placement.type === 'above' && placed.has(p.placement.aboveRun)) ??
        pending.find(p => p.placement.type === 'wall') ?? pending.find(p => p.placement.type === 'island' &&
          (!p.placement.parallelTo || isWall(p.placement.parallelTo) || placed.has(p.placement.parallelTo)));
      if (!next) fail('проверьте циклические ссылки между рядами.', pending[0]);
      const anchor = next.placement;
      const dims = { ...dimensions(next), length: next.length };
      if (anchor.type === 'wall') {
        const pose = wallPosition(next, anchor, room, dims, [...placed.values()]);
        putRelative(next, pose.origin, pose.yaw);
      } else if (anchor.type === 'above') {
        const support = placed.get(anchor.aboveRun)!.plan;
        const base = dimensions(support);
        const offset = anchor.offset ?? 0;
        if (base.length === undefined || offset + next.length > base.length + tolerance)
          fail(`верх выходит за длину опорного ряда «${support.name}». Проверьте длину и смещение.`, next);
        const gap = verticalGap(support, anchor.gap);
        const align = anchor.align ?? (support.kind === 'tall' ? 'front' : 'wall');
        const depthOffset = align === 'front' ? 0 : base.depth - dims.depth;
        if (anchor.gap === undefined && gap > 0) note(next, `зазор над опорой принят ${gap} мм`);
        putRelative(next, world(support.origin, [offset, base.height + gap, depthOffset], support.yaw), support.yaw);
      } else {
        const direction = anchor.parallelTo ?? 'back';
        const yaw = isWall(direction) ? wallYaw[direction] : placed.get(direction)!.plan.yaw;
        const aisle = anchor.aisle ?? defaultAisle;
        if (anchor.aisle === undefined) note(next, `проход принят ${aisle} мм`);
        const origin = islandPosition(next, dims, yaw, room.origin[1] + (anchor.y ?? 0), aisle, room, [...placed.values()]);
        putRelative(next, origin, yaw, aisle);
      }
    }
  }

  const assumptions = [...input.assumptions];
  if (room && (input.room?.estimated || input.room?.width === undefined || input.room.depth === undefined))
    assumptions.push(`Расчётная компоновка помещения ${room.width} × ${room.depth} мм. Контур и проходы сверить по обмеру.`);
  if (expanded && room) {
    const parts = [
      [input.room?.width, room.width, 'ширина'], [input.room?.depth, room.depth, 'глубина'], [input.room?.height, room.height, 'высота'],
    ].filter(([old, value]) => old !== undefined && value !== undefined && old !== value);
    if (parts.length) assumptions.push(`Увеличены эскизные размеры помещения для размещения рядов и проходов (${parts.map(([old, value, name]) => `${name} ${old} → ${value} мм`).join(', ')}).`);
  }
  for (const plan of input.plans) {
    const terms = notes.get(plan.id);
    if (terms?.length) assumptions.push(`${plan.name} — ${terms.join(', ')}.`);
  }
  return kitchenOverviewSchema.parse({ name: input.name, finishes: input.finishes, assumptions: [...new Set(assumptions)],
    plans: input.plans.map(p => placed.get(p.id)!.plan) });
}

function solve(input: z.infer<typeof kitchenPlacementSchema>, photo: boolean): KitchenOverview {
  const byId = new Map(input.plans.map(plan => [plan.id, plan]));
  if (byId.size !== input.plans.length) fail('Идентификаторы рядов повторяются.');
  const joints = cornerJoints(input.plans, byId, photo);
  const room = input.plans.some(isRelative) || input.room ? roomFor(input.room, input.plans, byId, joints) : undefined;
  try {
    return place(input, byId, joints, room);
  } catch (error) {
    if (!input.room?.estimated || !room || !(error instanceof Error) || !('roomFit' in error)) throw error;
    const expanded = roomFor(input.room, input.plans, byId, joints, true);
    if (expanded.width <= room.width && expanded.depth <= room.depth && expanded.height === room.height) throw error;
    return place(input, byId, joints, expanded, true);
  }
}

export function placeKitchenOverview(raw: unknown): KitchenOverview {
  return solve(kitchenPlacementSchema.parse(raw), false);
}

export function placeKitchenPhotoOverview(raw: unknown): KitchenOverview {
  return solve(kitchenPhotoPlacementSchema.parse(raw), true);
}
