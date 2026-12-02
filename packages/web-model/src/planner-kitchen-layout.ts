import { Decimal } from 'decimal.js';
import { plannerTemplates } from './planner-catalog.js';
import type { PlannerDimensions, PlannerTemplate, PlannerTemplateId } from './planner-catalog-types.js';
import { plannerKitchenIntentSchema } from './planner-kitchen-contract.js';
import type { PlannerKitchenIntent, PlannerKitchenLayout, PlannerKitchenLegIntent } from './planner-kitchen-contract.js';
import { plannerBlockPlacement, type PlannerBlockInstance } from './planner-layout-types.js';
import { buildPlannerScene } from './planner-layout.js';
import { acrossX, aperture, isCardinalWall, plannerRoomSchema } from './planner-room-schema.js';
import type { PlannerRoom, PlannerSnapshot, Wall } from './planner-room-schema.js';
import { plannerWallGraphMatchesRectangle } from './planner-wall-graph.js';
import { modelError } from './spec.js';

type Role = PlannerKitchenLegIntent['roles'][number];
type Slot = { template: PlannerTemplate; dimensions: PlannerDimensions; minWidth: number; maxWidth: number };
type Span = { start: number; end: number };
type Leg = PlannerKitchenLayout['legs'][number];
type Opening = ReturnType<typeof aperture> & { wall: Wall };
const contact = 1e-6;
// При свободном отступе у смежного проёма нужен положительный зазор.
const edgeInset = .1;
const wallStart: Record<Wall, Wall> = { back: 'left', left: 'front', right: 'back', front: 'right' };
const wallEnd: Record<Wall, Wall> = { back: 'right', left: 'back', right: 'front', front: 'left' };

function fail(message: string): never {
  throw modelError('MODEL_INVALID', message);
}

function template(id: PlannerTemplateId) {
  const found = plannerTemplates.find(item => item.id === id);
  if (!found) fail('В каталоге отсутствует требуемый кухонный блок.');
  return found;
}

function wallLength(room: PlannerRoom, wall: Wall) {
  return acrossX(wall) ? room.widthMm : room.depthMm;
}

function overlap(lo: number, hi: number, otherLo: number, otherHi: number) {
  return Math.min(hi, otherHi) - Math.max(lo, otherLo) > contact;
}

function slotFor(role: Role, intent: PlannerKitchenIntent): Slot {
  const item = template(role.templateId);
  const width = role.widthMm ?? item.defaults.widthMm;
  const height = item.group === 'lower' || item.group === 'filler'
    ? intent.lowerHeightMm ?? item.defaults.heightMm : item.defaults.heightMm;
  const depth = item.group === 'lower' ? intent.lowerDepthMm ?? item.defaults.depthMm : item.defaults.depthMm;
  const dimensions = { widthMm: width, heightMm: height, depthMm: depth };
  for (const [axis, label] of [['widthMm', 'ширина'], ['heightMm', 'высота'], ['depthMm', 'глубина']] as const) {
    if (dimensions[axis] < item.min[axis] || dimensions[axis] > item.max[axis]) {
      fail(`«${item.name}» — ${label} должна быть от ${item.min[axis]} до ${item.max[axis]} мм.`);
    }
  }
  return {
    template: item, dimensions, minWidth: role.widthMm ?? item.min.widthMm, maxWidth: role.widthMm ?? item.max.widthMm,
  };
}

function allocate(roles: readonly Slot[], available: Decimal, intent: PlannerKitchenIntent): Slot[] {
  if (available.lte(0)) fail('После углового стыка для второго ряда не остаётся места.');
  const sumWidths = (key: 'minWidth' | 'maxWidth') => roles.reduce((total, item) => total.plus(item[key]), new Decimal(0));
  const maxRequested = sumWidths('maxWidth');
  const extra = maxRequested.lt(available) ? slotFor({ templateId: 'base-door' }, intent) : undefined;
  const extraCount = extra ? available.minus(maxRequested).div(extra.maxWidth).ceil().toNumber() : 0;
  const minTotal = sumWidths('minWidth').plus(extraCount * (extra?.minWidth ?? 0));
  if (minTotal.gt(available)) fail('Заказанные блоки и остаток свободного места не укладываются в длину ряда.');
  const slots = extra ? [...roles, ...Array.from({ length: extraCount }, () => extra)] : roles;
  let delta = available.minus(slots.reduce((total, item) => total.plus(item.dimensions.widthMm), new Decimal(0)));
  const fitted = slots.map(item => {
    const minDelta = new Decimal(item.minWidth).minus(item.dimensions.widthMm);
    const maxDelta = new Decimal(item.maxWidth).minus(item.dimensions.widthMm);
    const adjustment = Decimal.max(minDelta, Decimal.min(maxDelta, delta));
    delta = delta.minus(adjustment);
    const widthMm = new Decimal(item.dimensions.widthMm).plus(adjustment).toNumber();
    return { ...item, dimensions: { ...item.dimensions, widthMm } };
  });
  if (!delta.isZero()) fail('Каталог не позволяет заполнить заданную длину ряда.');
  return fitted;
}

function makeBlocks(snapshot: PlannerSnapshot) {
  const occupied = new Set((snapshot.blocks ?? []).map(item => item.id));
  return (key: string, item: PlannerTemplate, dimensions: PlannerDimensions, wall: Wall, offsetMm: number,
    elevationMm = 0): PlannerBlockInstance => {
    let id = 'kitchen-' + key;
    for (let suffix = 2; occupied.has(id); suffix++) id = `kitchen-${key}-${suffix}`;
    occupied.add(id);
    return { id, templateId: item.id, templateVersion: item.version, dimensions, wall, offsetMm, elevationMm };
  };
}

function floorOffsets(blocks: PlannerBlockInstance[], start: Decimal, length: Decimal, fromEnd: boolean) {
  let offset = fromEnd ? start.plus(length) : start;
  return blocks.map(block => {
    const width = block.dimensions.widthMm;
    if (fromEnd) offset = offset.minus(width);
    const result = { ...block, offsetMm: offset.toNumber() };
    if (!fromEnd) offset = offset.plus(width);
    return result;
  });
}

function touchesWall(room: PlannerRoom, bounds: ReturnType<typeof plannerBlockPlacement>, wall: Wall) {
  switch (wall) {
    case 'back': return Math.abs(bounds.max[2] - room.depthMm) <= contact;
    case 'front': return Math.abs(bounds.min[2]) <= contact;
    case 'left': return Math.abs(bounds.min[0]) <= contact;
    case 'right': return Math.abs(bounds.max[0] - room.widthMm) <= contact;
  }
}

function hitsOpening(room: PlannerRoom, block: PlannerBlockInstance, openings: readonly Opening[]) {
  const bounds = plannerBlockPlacement(room, block);
  return openings.some(opening => {
    const axis = acrossX(opening.wall) ? 0 : 2;
    return touchesWall(room, bounds, opening.wall) &&
      overlap(bounds.min[axis], bounds.max[axis], opening.start, opening.end) &&
      overlap(bounds.min[1], bounds.max[1], opening.bottom, opening.top);
  });
}

function* straightOffsets(room: PlannerRoom, leg: PlannerKitchenLegIntent,
  blocks: PlannerBlockInstance[], openings: readonly Opening[], lowerHeight: number) {
  const maximum = new Decimal(wallLength(room, leg.wall)).minus(leg.lengthMm);
  if (leg.offsetMm !== undefined) {
    if (maximum.lt(leg.offsetMm)) fail('Ряд с заданным отступом выходит за длину стены.');
    yield new Decimal(leg.offsetMm);
    return;
  }
  const fixed = floorOffsets(blocks, new Decimal(0), new Decimal(leg.lengthMm), false);
  const choices = new Set([0, edgeInset]);
  const upper = template('wall-door');
  const upperBottom = lowerHeight + 550, upperTop = Math.min(room.heightMm, upperBottom + upper.defaults.heightMm);
  const freeEnds = [leg.lengthMm, ...fixed.filter(block => block.dimensions.heightMm > upperBottom).map(block => block.offsetMm)];
  for (const opening of room.openings) {
    if (opening.wall !== leg.wall) continue;
    const end = new Decimal(opening.offsetMm).plus(opening.widthMm);
    for (const block of fixed) {
      if (overlap(0, block.dimensions.heightMm, opening.bottomMm, opening.bottomMm + opening.heightMm))
        choices.add(end.minus(block.offsetMm).toNumber());
    }
    if (leg.upperCount && overlap(upperBottom, upperTop, opening.bottomMm, opening.bottomMm + opening.heightMm)) {
      // Новый шкаф помещается, когда за проёмом открылась ещё одна минимальная ширина.
      for (const freeEnd of freeEnds) for (let count = 1; count <= leg.upperCount; count++) {
        choices.add(end.plus(upper.min.widthMm * count).minus(freeEnd).toNumber());
      }
    }
  }
  for (const value of [...choices].sort((a, b) => a - b)) {
    const position = new Decimal(value);
    if (position.lt(0) || position.gt(maximum)) continue;
    if (fixed.every(block => !hitsOpening(room, { ...block, offsetMm: position.plus(block.offsetMm).toNumber() }, openings)))
      yield position;
  }
}

function cornerOffset(room: PlannerRoom, leg: PlannerKitchenLegIntent, fromEnd: boolean, reserved: Decimal) {
  const offset = fromEnd ? new Decimal(wallLength(room, leg.wall)).minus(leg.lengthMm) : reserved;
  if (leg.offsetMm !== undefined && !offset.eq(leg.offsetMm))
    fail('Заданный отступ не позволяет соединить ряды в общем углу.');
  return offset;
}

function reservedDepth(through: readonly Slot[], returnDepth: number) {
  let along = new Decimal(0), depth = 0;
  for (const item of through) {
    if (along.gte(returnDepth)) break;
    depth = Math.max(depth, item.dimensions.depthMm);
    along = along.plus(item.dimensions.widthMm);
  }
  return new Decimal(depth);
}

function returnRow(through: readonly Slot[], roles: Slot[], length: number, intent: PlannerKitchenIntent) {
  const nearest = reservedDepth(through, roles[0].dimensions.depthMm);
  const lengthAt = (offset: Decimal) => new Decimal(length).minus(offset);
  const slots = allocate(roles, lengthAt(nearest), intent);
  let along = nearest;
  for (const slot of slots) {
    if (along.lt(reservedDepth(through, slot.dimensions.depthMm))) {
      // Более глубокий шкаф за добором тоже должен пройти мимо первого плеча.
      const depth = Math.max(...slots.map(item => item.dimensions.depthMm));
      const reserve = reservedDepth(through, depth);
      return { reserve, slots: allocate(roles, lengthAt(reserve), intent) };
    }
    along = along.plus(slot.dimensions.widthMm);
  }
  return { reserve: nearest, slots };
}

function connectedCorner(room: PlannerRoom, through: PlannerBlockInstance[], side: PlannerBlockInstance[]) {
  const wall = through[0].wall;
  const axis = acrossX(wall) ? 2 : 0;
  const direction = wall === 'left' || wall === 'front';
  const along = axis === 2 ? 0 : 2;
  const a = through.map(block => plannerBlockPlacement(room, block));
  const b = side.map(block => plannerBlockPlacement(room, block));
  return a.some(primary => b.some(secondary => {
    const front = direction ? primary.max[axis] : primary.min[axis];
    const joint = direction ? secondary.min[axis] : secondary.max[axis];
    return Math.abs(front - joint) <= contact &&
      overlap(primary.min[along], primary.max[along], secondary.min[along], secondary.max[along]) &&
      overlap(primary.min[1], primary.max[1], secondary.min[1], secondary.max[1]);
  }));
}

function availableSpans(range: Span, obstacles: Span[]) {
  const gaps: Span[] = [];
  let cursor = range.start;
  for (const item of obstacles.sort((a, b) => a.start - b.start)) {
    if (!overlap(range.start, range.end, item.start, item.end)) continue;
    if (item.start > cursor) gaps.push({ start: cursor, end: Math.min(item.start, range.end) });
    cursor = Math.max(cursor, item.end);
  }
  if (cursor < range.end) gaps.push({ start: cursor, end: range.end });
  return gaps;
}

function upperBlocks(room: PlannerRoom, leg: PlannerKitchenLegIntent, view: Leg, floor: PlannerBlockInstance[],
  openings: readonly Opening[], makeBlock: ReturnType<typeof makeBlocks>, legNumber: number, lowerHeight: number) {
  const count = leg.upperCount ?? 0;
  if (!count) return [];
  const item = template('wall-door');
  const elevationMm = new Decimal(lowerHeight).plus(550).toNumber();
  const heightMm = Math.min(item.defaults.heightMm, new Decimal(room.heightMm).minus(elevationMm).toNumber());
  if (heightMm < item.min.heightMm) fail('По высоте не помещаются указанные навесные шкафы.');
  const depthMm = item.defaults.depthMm;
  const axis = acrossX(leg.wall) ? 0 : 2;
  const normal = axis === 0 ? 2 : 0;
  const length = wallLength(room, leg.wall);
  const width = new Decimal(leg.lengthMm).minus(view.reservedMm).toNumber();
  const dimensions = { widthMm: width, heightMm, depthMm };
  const probe: PlannerBlockInstance = {
    id: 'upper-probe', templateId: item.id, templateVersion: item.version, dimensions, wall: leg.wall,
    offsetMm: view.offsetMm, elevationMm,
  };
  const envelope = plannerBlockPlacement(room, probe);
  const asOffset = (lo: number, hi: number) => leg.wall === 'front' || leg.wall === 'right'
    ? { start: new Decimal(length).minus(hi).toNumber(), end: new Decimal(length).minus(lo).toNumber() }
    : { start: lo, end: hi };
  const obstacles = openings.filter(opening => opening.wall === leg.wall &&
    overlap(envelope.min[1], envelope.max[1], opening.bottom, opening.top)).map(opening => asOffset(opening.start, opening.end));
  for (const block of floor) {
    const bounds = plannerBlockPlacement(room, block);
    if (overlap(envelope.min[normal], envelope.max[normal], bounds.min[normal], bounds.max[normal]) &&
        overlap(envelope.min[1], envelope.max[1], bounds.min[1], bounds.max[1])) {
      obstacles.push(asOffset(bounds.min[axis], bounds.max[axis]));
    }
  }
  const range = { start: view.offsetMm, end: new Decimal(view.offsetMm).plus(width).toNumber() };
  if (range.start <= contact && hitsOpening(room, probe, openings.filter(opening => opening.wall === wallStart[leg.wall])))
    range.start = edgeInset;
  if (length - range.end <= contact && hitsOpening(room, probe, openings.filter(opening => opening.wall === wallEnd[leg.wall])))
    range.end = length - edgeInset;
  const gaps = availableSpans(range, obstacles);
  const capacity = (gap: Span, w: number) => new Decimal(gap.end).minus(gap.start).div(w).floor().toNumber();
  const targetWidth = gaps.reduce((total, gap) => total + capacity(gap, item.defaults.widthMm), 0) >= count
    ? item.defaults.widthMm : item.min.widthMm;
  if (gaps.reduce((total, gap) => total + capacity(gap, targetWidth), 0) < count)
    return undefined;
  const built: PlannerBlockInstance[] = [];
  for (const gap of gaps) {
    const pieces = Math.min(count - built.length, capacity(gap, targetWidth));
    if (!pieces) continue;
    const space = new Decimal(gap.end).minus(gap.start);
    const widthMm = Decimal.min(item.defaults.widthMm, space.div(pieces).toDecimalPlaces(3, Decimal.ROUND_FLOOR)).toNumber();
    for (let index = 0; index < pieces; index++) {
      const offsetMm = new Decimal(gap.start).plus(new Decimal(widthMm).times(index)).toNumber();
      built.push(makeBlock(`${legNumber}-upper-${built.length + 1}`, item, { widthMm, heightMm, depthMm }, leg.wall, offsetMm, elevationMm));
    }
  }
  return built;
}

/** Собирает предложение из параметров каталога и проверяет тем же расчётом, что ручную расстановку. */
export function solvePlannerKitchen(projectName: string, snapshot: PlannerSnapshot, intent: PlannerKitchenIntent): PlannerKitchenLayout {
  const proposal = plannerKitchenIntentSchema.safeParse(intent);
  const checked = plannerRoomSchema.safeParse(snapshot.room);
  if (snapshot.schemaVersion !== 1 || !checked.success) fail('Сохранённые размеры и проёмы комнаты недопустимы.');
  if (!proposal.success) fail('Проверьте длины стен, число и размеры блоков предложения кухни.');
  const room = checked.data;
  if (!plannerWallGraphMatchesRectangle(room)) fail('Для автоматической компоновки задайте прямоугольное помещение.');
  const { shape, legs } = proposal.data;
  const [main, side] = legs;
  for (const leg of legs) {
    if (leg.lengthMm > wallLength(room, leg.wall)) fail('Длина кухонного ряда больше выбранной стены.');
  }
  const openings = room.openings.flatMap(opening => isCardinalWall(opening.wall)
    ? [{ ...aperture(room, opening), wall: opening.wall }] : []);
  const mainRequested = main.roles.map(role => slotFor(role, proposal.data));
  const mainSlots = allocate(mainRequested, new Decimal(main.lengthMm), proposal.data);
  const makeBlock = makeBlocks(snapshot);
  const row = (slots: Slot[], wall: Wall, index: number) => slots.map((item, position) =>
    makeBlock(`${index}-floor-${position + 1}`, item.template, item.dimensions, wall, 0));
  const mainRow = row(mainSlots, main.wall, 1);
  const lowerHeight = proposal.data.lowerHeightMm ?? 900;
  if (!side) {
    let foundFloor = false;
    for (const offset of straightOffsets(room, main, mainRow, openings, lowerHeight)) {
      foundFloor = true;
      const floor = floorOffsets(mainRow, offset, new Decimal(main.lengthMm), false);
      const view = { wall: main.wall, lengthMm: main.lengthMm, offsetMm: offset.toNumber(), reservedMm: 0 };
      const upper = upperBlocks(room, main, view, floor, openings, makeBlock, 1, lowerHeight);
      if (!upper) continue;
      const blocks = [...floor, ...upper];
      buildPlannerScene(projectName, { ...snapshot, blocks });
      return { shape, legs: [view], blocks };
    }
    if (foundFloor) fail('Для навесных шкафов недостаточно места между проёмами и пеналами.');
    fail('На стене не найден непрерывный отрезок нужной длины без перекрытия проёмов.');
  }

  if (wallStart[main.wall] !== side.wall && wallEnd[main.wall] !== side.wall)
    fail('Для Г-образной кухни выберите две смежные стены.');
  if (mainSlots[0].template.group !== 'lower')
    fail('В общем углу на первом плече нужен обычный нижний шкаф.');
  const sideRequested = side.roles.map(role => slotFor(role, proposal.data));
  const { reserve: reserved, slots: sideSlots } = returnRow(mainSlots, sideRequested, side.lengthMm, proposal.data);
  const sideLength = new Decimal(side.lengthMm).minus(reserved);
  const mainFromEnd = wallEnd[main.wall] === side.wall, sideFromEnd = wallEnd[side.wall] === main.wall;
  const mainOffset = cornerOffset(room, main, mainFromEnd, new Decimal(0));
  const sideOffset = cornerOffset(room, side, sideFromEnd, reserved);
  const through = floorOffsets(mainRow, mainOffset, new Decimal(main.lengthMm), mainFromEnd);
  const returning = floorOffsets(row(sideSlots, side.wall, 2), sideOffset, sideLength, sideFromEnd);
  if (!connectedCorner(room, through, returning)) fail('При этих глубинах ряды не соединяются в общем углу.');
  const views: Leg[] = [
    { wall: main.wall, lengthMm: main.lengthMm, offsetMm: mainOffset.toNumber(), reservedMm: 0 },
    { wall: side.wall, lengthMm: side.lengthMm, offsetMm: sideOffset.toNumber(), reservedMm: reserved.toNumber() },
  ];
  const blocks = [...through, ...returning];
  for (const [index, leg] of legs.entries()) {
    const upper = upperBlocks(room, leg, views[index], blocks, openings, makeBlock, index + 1, lowerHeight);
    if (!upper) fail('Для навесных шкафов недостаточно места между проёмами и пеналами.');
    blocks.push(...upper);
  }
  buildPlannerScene(projectName, { ...snapshot, blocks });
  return { shape, legs: views, blocks };
}
