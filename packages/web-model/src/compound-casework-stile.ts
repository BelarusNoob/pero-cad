import { rotateY, transformedAabb, yawMatrix } from '@bazis/geometry';
import { readCompoundContactSurfaces } from './compound-geometry-mesh.js';
import type { CompoundAssemblyInput } from './compound-geometry.js';
import { makeGlb } from './glb.js';
import { diagnoseMotions } from './motion.js';
import { compileScene } from './scene.js';
import { modelError, type Scene, type Vec3 } from './spec.js';
import { buildStorageComposition, storageCompositionSchema, storageFrontStileId, storageFrontStileSeats } from './storage-composition.js';

type CaseworkNode = Extract<CompoundAssemblyInput['nodes'][number], { kind: 'casework' }>;
type Cabinet = Pick<CaseworkNode, 'id' | 'block'> & Partial<Pick<CaseworkNode, 'name'>>;
type Block = CaseworkNode['block'];
type AllocatedStile = NonNullable<Block['frontStile']>;
type Bounds = { min: Vec3; max: Vec3 };
type StileRequest = { frontOverlap: Bounds; bayId?: string } | { allocated: AllocatedStile };
type Seat = ReturnType<typeof storageFrontStileSeats>[number];

const tolerance = .05;
const blockSchema = storageCompositionSchema.shape.blocks.element;

function localBounds(bounds: Bounds, block: Block): Bounds {
  const yaw = ((360 - (block.yaw ?? 0)) % 360) as 0 | 90 | 180 | 270;
  const offset = rotateY([-block.x, -(block.y ?? 0), -(block.z ?? 0)], yawMatrix(yaw));
  return transformedAabb(bounds.min, bounds.max, yaw, offset);
}

function storageBlock(node: Cabinet) {
  return { ...blockSchema.parse({ ...node.block, id: node.id, name: node.name ?? node.id }), x: node.block.x };
}

function chooseStile(block: ReturnType<typeof storageBlock>, seats: Seat[], request: StileRequest) {
  if ('allocated' in request) return blockSchema.shape.frontStile.safeParse(request.allocated).data;
  const { min, max } = request.frontOverlap;
  if (min.some((value, i) => !Number.isFinite(value) || !Number.isFinite(max[i]) || value > max[i])) return;
  const patch = localBounds(request.frontOverlap, block);
  if (Math.abs(patch.min[2]) > tolerance || Math.abs(patch.max[2]) > tolerance ||
      patch.min[1] < block.plinth - tolerance || patch.max[1] > block.height + tolerance ||
      patch.max[0] - patch.min[0] <= tolerance || patch.max[1] - patch.min[1] <= tolerance) return;

  const choices = seats.flatMap(({ bayId, side, start, end }) => {
    if (request.bayId && request.bayId !== bayId || patch.min[0] < start - tolerance || patch.max[0] > end + tolerance) return [];
    const width = side === 'left' ? patch.max[0] - start : end - patch.min[0];
    const existing = block.frontStile;
    if (existing && (existing.bayId !== bayId || existing.side !== side || existing.width + tolerance < width)) return [];
    return [{ bayId, side, width: existing?.width ?? width }];
  }).sort((a, b) => a.width - b.width);
  if (choices[1] && choices[1].width - choices[0].width <= tolerance) return;
  return choices[0];
}

const sameBounds = (a: Bounds, b: Bounds) => a.min.every((value, i) =>
  Math.abs(value - b.min[i]) <= tolerance && Math.abs(a.max[i] - b.max[i]) <= tolerance);

/** Prove that the fixed receiver reaches the divider and stays clear of the actual cabinet motions. */
export function verifyCaseworkStile(node: Cabinet, scene: Scene, glb: Buffer) {
  const stile = node.block.frontStile;
  if (!stile) return;
  const fail = (message: string): never => {
    throw modelError('MODEL_INVALID', (node.name ?? node.id) + ' — ' + message);
  };
  const block = storageBlock(node);
  const seat = storageFrontStileSeats(node.id, block).find(({ bayId, side }) => bayId === stile.bayId && side === stile.side);
  if (!seat) return fail('У опорной стойки нет смежной неподвижной перегородки.');

  const partId = storageFrontStileId(node.id, stile.bayId);
  const dividerPartId = seat.dividerPartId;
  const receiver = scene.panels.find(part => part.id === partId);
  const divider = scene.panels.find(part => part.id === dividerPartId);
  if (!receiver || receiver.moduleId !== node.id || receiver.role !== 'partition' ||
      !divider || divider.moduleId !== node.id || divider.role !== 'partition')
    return fail('В модели отсутствует опорная стойка или её перегородка.');

  const local = localBounds(receiver, node.block);
  const start = stile.side === 'left' ? seat.start : seat.end - stile.width;
  if (!sameBounds(local, { min: [start, block.plinth, 0], max: [start + stile.width, block.height, local.max[2]] }) ||
      local.max[2] <= tolerance) return fail('Опорная стойка смещена с наружной плоскости тумбы.');

  const inward = rotateY([0, 0, 1], yawMatrix(block.yaw));
  const axis = inward[0] ? 0 : 2;
  const dividerContactAreaMm2 = readCompoundContactSurfaces(scene, glb)(partId, dividerPartId, axis, inward[axis]);
  if (dividerContactAreaMm2 <= tolerance) return fail('Опорная стойка не стыкуется с неподвижной перегородкой по плоскости.');

  const parts = [...scene.panels, ...scene.solids ?? []];
  const overlap = parts.find(part => part.id !== partId && part.moduleId === node.id && part.min.every((value, i) =>
    Math.min(part.max[i], receiver.max[i]) - Math.max(value, receiver.min[i]) > tolerance));
  if (overlap) return fail('Опорная стойка пересекается с деталью «' + overlap.name + '».');
  const motions = scene.motions ?? [];
  const door = motions.find(motion => motion.id === seat.doorMotionId);
  if (!door || door.kind !== 'door' || door.tracks.length !== 1 || door.tracks[0].type !== 'hinge' ||
      Math.abs(door.tracks[0].angleDegrees) !== 90 || scene.motionWarnings?.some(warning => warning.motionId === door.id))
    return fail('Опорная стойка должна сохранять ход распашной двери на 90°.');
  for (const motion of motions) {
    const moving = new Set(motion.tracks.flatMap(track => track.partIds));
    if (moving.has(partId) || moving.has(dividerPartId)) return fail('Опорная стойка и перегородка должны оставаться неподвижными.');
    const hit = diagnoseMotions({ ...scene,
      panels: scene.panels.filter(part => part.id === partId || moving.has(part.id)),
      solids: scene.solids?.filter(part => moving.has(part.id)),
      motions: [{ ...motion, requiresOpen: undefined }],
    })[0];
    if (hit) return fail(hit.message);
  }
  return { ...stile, partId, dividerPartId, worldBounds: { min: receiver.min, max: receiver.max }, dividerContactAreaMm2 };
}

/** Allocate a fixed receiver only within the selected door bay and rebuild its existing leaf. */
export function integrateCaseworkStile<T extends Block>(node: Omit<Cabinet, 'block'> & { block: T }, request: StileRequest) {
  const block = storageBlock(node);
  const allocated = chooseStile(block, storageFrontStileSeats(node.id, block), request);
  if (!allocated || block.frontStile && (allocated.bayId !== block.frontStile.bayId || allocated.side !== block.frontStile.side)) return;
  const next = { ...node.block, frontStile: allocated };
  const compile = (block: Block) => compileScene(buildStorageComposition({ name: node.name ?? node.id,
    blocks: [{ ...block, id: node.id, name: node.name ?? node.id }],
  }).spec);
  try {
    const before = compile(node.block), after = compile(next);
    if (!sameBounds(before.bounds, after.bounds)) return;
    const stile = verifyCaseworkStile({ ...node, block: next }, after, makeGlb(after));
    if (stile) return { block: next, stile };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID') return;
    throw error;
  }
}
