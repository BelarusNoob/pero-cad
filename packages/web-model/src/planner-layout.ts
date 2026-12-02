import { z } from 'zod';
import { id, scalar } from './geometry-schema.js';
import { kitchenSectionId } from './kitchen-layout.js';
import { buildPlannerBlockSpec, isPlannerStorageTemplate, plannerTemplates } from './planner-catalog.js';
import { plannerInteriorError } from './planner-interior.js';
import type { PlannerTemplateId } from './planner-catalog-types.js';
import { plannerBlockPlacement } from './planner-layout-types.js';
import type { PlannerBlockInstance } from './planner-layout-types.js';
import { diagnoseMotions } from './motion.js';
import { aperture, isCardinalWall, maxPlannerWallSpanMm, plannerRoomSchema, plannerWallIdSchema, sum, walls } from './planner-room-schema.js';
import type { PlannerRoom, PlannerSnapshot } from './planner-room-schema.js';
import { buildRoomScene, roomContextId } from './planner-room.js';
import { plannerBlockFootprint, plannerBlocksSpatialError, plannerPlacementWalls } from './planner-spatial.js';
import { plannerWallGraphMatchesRectangle } from './planner-wall-graph.js';
import { applySceneEdits, sceneBounds } from './scene-edits.js';
import type { SceneEdit } from './scene-edits-schema.js';
import { compileScene } from './scene.js';
import { material, modelError, webSpecSchema } from './spec.js';
import type { Module, Scene, Vec3, WebSpec } from './spec.js';

export type { PlannerBlockInstance, PlannerBlockPlacement } from './planner-layout-types.js';
export { plannerBlockPlacement } from './planner-layout-types.js';

const blockSchema = z.object({
  id: id.refine(value => value !== roomContextId, 'Этот идентификатор зарезервирован для помещения.'),
  templateId: id.refine((value): value is PlannerTemplateId => plannerTemplates.some(item => item.id === value),
    'В каталоге нет такого кухонного блока.'),
  templateVersion: z.number().int().positive(),
  dimensions: z.object({ widthMm: scalar.positive(), heightMm: scalar.positive(), depthMm: scalar.positive() }).strict(),
  wall: plannerWallIdSchema,
  offsetMm: scalar.min(0).max(maxPlannerWallSpanMm),
  elevationMm: scalar.min(0).max(100_000),
}).strict();

export const plannerBlocksSchema = z.array(blockSchema).max(80).superRefine((blocks, ctx) => {
  const ids = new Set<string>();
  for (const [index, block] of blocks.entries()) {
    if (ids.has(block.id))
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'id'], message: 'Идентификаторы блоков должны различаться.' });
    ids.add(block.id);
  }
});

type Bounds = Scene['bounds'];
type PlacedBlock = { block: PlannerBlockInstance; spec: WebSpec; bounds: Bounds };
type TopBlock = PlacedBlock & { module: Module };
type SharedRun = NonNullable<WebSpec['sharedRuns']>[number];
type SharedTop = { run: SharedRun; bounds: Bounds };
const axes = [0, 1, 2] as const;
// Допуск в миллиметрах только для погрешности операций с координатами и поворотами.
const contact = 1e-6;
const maxTopModules = 40; // Предел WebSpec.sharedRuns[].moduleIds.

function overlap(lo1: number, hi1: number, lo2: number, hi2: number) {
  return Math.min(hi1, hi2) - Math.max(lo1, lo2) > contact;
}

function contains(outer: Bounds, inner: Bounds) {
  return axes.every(axis => inner.min[axis] >= outer.min[axis] - contact && inner.max[axis] <= outer.max[axis] + contact);
}

function wallContact(bounds: Bounds, room: PlannerRoom, wall: string) {
  switch (wall) {
    case 'back': return Math.abs(bounds.max[2] - room.depthMm) <= contact;
    case 'left': return Math.abs(bounds.min[0]) <= contact;
    case 'right': return Math.abs(bounds.max[0] - room.widthMm) <= contact;
    case 'front': return Math.abs(bounds.min[2]) <= contact;
  }
}

function assertPlacements(placed: PlacedBlock[], room: PlannerRoom) {
  const interior: Bounds = { min: [0, 0, 0], max: [room.widthMm, room.heightMm, room.depthMm] };
  const openings = room.openings.map(item => ({ ...aperture(room, item), wall: item.wall,
    along: item.wall === 'back' || item.wall === 'front' ? 0 : 2 }));
  for (const [index, item] of placed.entries()) {
    const { bounds, spec } = item;
    if (!contains(interior, bounds))
      throw modelError('MODEL_INVALID', `«${spec.name}» выходит за внутренние границы помещения.`);
    const obstruction = openings.find(opening => wallContact(bounds, room, opening.wall) &&
      overlap(bounds.min[opening.along], bounds.max[opening.along], opening.start, opening.end) &&
      overlap(bounds.min[1], bounds.max[1], opening.bottom, opening.top));
    if (obstruction) throw modelError('MODEL_INVALID', `«${spec.name}» перекрывает проём в стене.`);
    const other = placed.slice(0, index).find(other => axes.every(axis =>
      overlap(bounds.min[axis], bounds.max[axis], other.bounds.min[axis], other.bounds.max[axis])));
    if (other) throw modelError('MODEL_INVALID', `Пересекаются блоки «${spec.name}» и «${other.spec.name}».`);
  }
}

const topThickness = (module: Module) => module.worktopThickness ?? material(module.topMaterial).thickness;
const topLevel = (item: TopBlock) => sum(item.block.elevationMm, item.module.height);

function sharedTops(placed: PlacedBlock[], canonical: boolean): SharedTop[] {
  const used = new Set(placed.map(item => item.block.id));
  const result: SharedTop[] = [];
  const rows = new Map<string, TopBlock[]>();
  for (const item of placed) {
    if (isPlannerStorageTemplate(item.block.templateId)) continue;
    const module = item.spec.modules[0];
    if (!module?.countertop) continue;
    const top = { ...item, module };
    const section = JSON.stringify([item.block.wall, topLevel(top), module.depth, topThickness(module), module.topMaterial]);
    const row = rows.get(section) ?? [];
    row.push(top);
    rows.set(section, row);
  }
  for (const row of rows.values()) {
    const wall = row[0].block.wall;
    let start = 0;
    for (let end = 1; end <= row.length; end++) {
      const before = row[end - 1], next = row[end];
      if (next && end - start < maxTopModules &&
          Math.abs(sum(before.block.offsetMm, before.module.width) - next.block.offsetMm) <= contact) continue;

      if (end - start > 1) {
        const first = row[start], last = row[end - 1];
        const stem = canonical ? `planner-top-${wall}` : 'planner-top';
        let runId = kitchenSectionId(stem, first.block.id);
        for (let suffix = 2; used.has(runId); suffix++)
          runId = kitchenSectionId(stem, first.block.id, String(suffix));
        used.add(runId);
        const top = topLevel(first), bottom = top - topThickness(first.module);
        const min: Vec3 = [Math.min(first.bounds.min[0], last.bounds.min[0]), bottom,
          Math.min(first.bounds.min[2], last.bounds.min[2])];
        const max: Vec3 = [Math.max(first.bounds.max[0], last.bounds.max[0]), top,
          Math.max(first.bounds.max[2], last.bounds.max[2])];
        result.push({
          run: { id: runId, name: 'Общая столешница', kind: 'countertop',
            moduleIds: row.slice(start, end).map(item => item.module.id) },
          bounds: { min, max },
        });
      }
      start = end;
    }
  }
  return result;
}

function buildBlock({ id: instanceId, templateId, templateVersion, dimensions }: PlannerBlockInstance,
  pose?: { x: number; y: number; z: number; yaw: 0 | 90 | 180 | 270 }) {
  return buildPlannerBlockSpec({ instanceId, templateId, templateVersion, dimensions, pose });
}

function assertGeometryBounds(furniture: Scene, bounds: ReadonlyMap<string, Bounds>) {
  for (const part of [...furniture.panels, ...(furniture.solids ?? [])]) {
    const envelope = bounds.get(part.moduleId);
    if (!envelope || !contains(envelope, part))
      throw modelError('MODEL_INVALID', `Деталь «${part.name}» вышла за габариты блока при построении.`);
  }
}

function compileFurniture(name: string, placed: PlacedBlock[], tops: SharedTop[]) {
  const furniture = compileScene(webSpecSchema.parse({
    version: 1, name,
    modules: placed.flatMap(item => item.spec.modules),
    panels: placed.flatMap(item => item.spec.panels),
    sharedRuns: tops.map(item => item.run),
  }));
  const bounds = new Map(placed.map(item => [item.block.id, item.bounds]));
  for (const item of tops) bounds.set(item.run.id, item.bounds);
  assertGeometryBounds(furniture, bounds);
  return furniture;
}

function orientFurniture(compiled: Scene, delta: Vec3, yaw: number): Scene {
  const edits = compiled.modules.flatMap<SceneEdit>(({ id }) => {
    const target = { kind: 'module' as const, id };
    return [
      { action: 'rotate', target, axis: [0, 1, 0], pivot: [0, 0, 0], angleDeg: yaw },
      { action: 'translate', target, delta },
    ];
  });
  return { ...applySceneEdits(compiled, edits), motionWarnings: compiled.motionWarnings };
}

function compileDetailedBlock({ block, spec }: PlacedBlock, origin: Vec3, yaw: number): Scene {
  // Полный рецепт сохраняет группы, тела, присадки и движения. Каждый такой
  // блок компилируется отдельно, в том числе в расстановке из десятков шкафов.
  const compiled = compileScene(spec);
  const { widthMm, heightMm, depthMm } = block.dimensions;
  assertGeometryBounds(compiled, new Map([[block.id, { min: [0, 0, 0], max: [widthMm, heightMm, depthMm] }]]));
  return orientFurniture(compiled, origin, yaw);
}

function diagnoseBetweenBlocks(furniture: Scene, fragments: readonly Scene[]) {
  if (fragments.length < 2 || !furniture.motions?.length) return furniture.motionWarnings;
  // Внутренние движения проверены в локальных координатах. Здесь ищем только
  // столкновения с деталями, построенными в другой группе сборки.
  const scopes = new Map<string, string>();
  for (const [index, item] of fragments.entries()) {
    for (const part of [...item.panels, ...(item.solids ?? [])]) scopes.set(part.id, String(index));
  }
  const collisions = diagnoseMotions({
    ...furniture,
    panels: furniture.panels.map(part => ({ ...part, groupId: scopes.get(part.id) })),
    solids: furniture.solids?.map(part => ({ ...part, groupId: scopes.get(part.id) })),
    motions: furniture.motions.map(motion => ({ ...motion, requiresOpen: undefined })),
  });
  const closest = new Map((furniture.motionWarnings ?? []).map(warning => [warning.motionId, warning]));
  const base = new Map(furniture.motions.map(motion => [motion.id, motion.base]));
  for (const warning of collisions) {
    const origin = base.get(warning.motionId)!;
    const previous = closest.get(warning.motionId);
    if (!previous || Math.abs(warning.at - origin) < Math.abs(previous.at - origin)) closest.set(warning.motionId, warning);
  }
  return [...closest.values()];
}

function combineFurniture(name: string, parts: readonly Scene[], checkDetailCollisions: boolean): Scene {
  const panels = parts.flatMap(part => part.panels), solids = parts.flatMap(part => part.solids ?? []);
  const motions = parts.flatMap(part => part.motions ?? []);
  const motionWarnings = parts.flatMap(part => part.motionWarnings ?? []);
  const furniture: Scene = {
    name, units: 'mm', modules: parts.flatMap(part => part.modules), panels, groups: parts.flatMap(part => part.groups ?? []),
    materials: [...new Map(parts.flatMap(part => part.materials.map(stock => [stock.id, stock] as const))).values()],
    solids, motions, motionWarnings, bounds: sceneBounds([...panels, ...solids]),
  };
  return checkDetailCollisions ? { ...furniture, motionWarnings: diagnoseBetweenBlocks(furniture, parts) } : furniture;
}

function straightFurniture(name: string, room: PlannerRoom, blocks: PlannerBlockInstance[]) {
  const placed = blocks.map(block => {
    if (!isCardinalWall(block.wall)) throw modelError('MODEL_INVALID', 'Выберите существующую стену для блока.');
    const { pose, min, max } = plannerBlockPlacement(room, block);
    const detailed = isPlannerStorageTemplate(block.templateId);
    return { block, pose, detailed, spec: buildBlock(block, detailed ? undefined : pose), bounds: { min, max } };
  });
  assertPlacements(placed, room);
  const details = placed.filter(item => item.detailed);
  if (!details.length) return compileFurniture(name, placed, sharedTops(placed, true));
  const classic = placed.filter(item => !item.detailed);
  const parts = classic.length ? [compileFurniture(name, classic, sharedTops(placed, true))] : [];
  for (const item of details) {
    const { x, y, z, yaw } = item.pose;
    parts.push(compileDetailedBlock(item, [x, y, z], yaw));
  }
  return combineFurniture(name, parts, true);
}

function localPlacement(block: PlannerBlockInstance, xOrigin = 0, yOrigin = 0): PlacedBlock {
  const { widthMm, heightMm, depthMm } = block.dimensions;
  const x = block.offsetMm - xOrigin, y = block.elevationMm - yOrigin, z = -depthMm;
  return {
    block, spec: buildBlock(block, { x, y, z, yaw: 0 }),
    bounds: { min: [x, y, z], max: [sum(x, widthMm), sum(y, heightMm), 0] },
  };
}

function graphFurniture(name: string, room: PlannerRoom, blocks: PlannerBlockInstance[]): Scene {
  const issue = plannerBlocksSpatialError(room, blocks);
  if (issue) throw modelError('MODEL_INVALID', issue);
  const byWall = new Map(plannerPlacementWalls(room).map(wall => [wall.id, wall]));
  // Каталог собирает панели вдоль локальной оси X. Группы общей столешницы
  // строятся вместе и затем поворачиваются как единое целое.
  const placed = blocks.map(block => ({
    block, spec: buildBlock(block),
    bounds: { min: [block.offsetMm, block.elevationMm, -block.dimensions.depthMm] as Vec3,
      max: [sum(block.offsetMm, block.dimensions.widthMm), sum(block.elevationMm, block.dimensions.heightMm), 0] as Vec3 },
  }));
  const tops = sharedTops(placed, false);
  const byId = new Map(blocks.map(block => [block.id, block]));
  const runs = new Map(tops.map(top => [top.run.moduleIds[0], top]));
  const inRuns = new Set(tops.flatMap(top => top.run.moduleIds.slice(1)));
  const parts: Scene[] = [];
  for (const item of placed) {
    const { block } = item;
    if (isPlannerStorageTemplate(block.templateId)) {
      const { origin, yawDegrees } = plannerBlockFootprint(room, block)!;
      parts.push(compileDetailedBlock(item, origin, yawDegrees));
      continue;
    }
    if (inRuns.has(block.id)) continue;
    const top = runs.get(block.id);
    const row = top ? top.run.moduleIds.map(id => byId.get(id)!) : [block];
    const end = row[row.length - 1];
    // Центр ряда оставляет даже самую длинную допустимую столешницу в локальном
    // диапазоне координат шаблонов. Мировой сдвиг применяется после сборки.
    const x = (block.offsetMm + sum(end.offsetMm, end.dimensions.widthMm)) / 2;
    const y = block.elevationMm;
    const local = row.map(item => localPlacement(item, x, y));
    const localTop = top && { run: top.run, bounds: {
      min: [top.bounds.min[0] - x, top.bounds.min[1] - y, top.bounds.min[2]] as Vec3,
      max: [top.bounds.max[0] - x, top.bounds.max[1] - y, top.bounds.max[2]] as Vec3,
    } };
    const compiled = compileFurniture(name, local, localTop ? [localTop] : []);
    const wall = byWall.get(block.wall)!;
    const yaw = -Math.atan2(wall.tangent[1], wall.tangent[0]) * 180 / Math.PI;
    const delta: Vec3 = [wall.start.xMm + wall.tangent[0] * x, y, wall.start.zMm + wall.tangent[1] * x];
    parts.push(orientFurniture(compiled, delta, yaw));
  }
  return combineFurniture(name, parts, blocks.some(block => isPlannerStorageTemplate(block.templateId)));
}

export function buildPlannerScene(name: string, snapshot: PlannerSnapshot): Scene {
  if (snapshot.schemaVersion !== 1)
    throw modelError('MODEL_INVALID', 'Эта версия плана помещения не поддерживается.');
  const room = plannerRoomSchema.parse(snapshot.room);
  const context = buildRoomScene(name, room);
  const blocks = plannerBlocksSchema.safeParse(snapshot.blocks === undefined ? [] : snapshot.blocks);
  if (!blocks.success)
    throw modelError('MODEL_INVALID', blocks.error.issues[0]?.message ?? 'Проверьте параметры размещённых блоков.');
  const interiors = snapshot.catalogItems ?? [];
  for (const item of interiors) {
    const error = plannerInteriorError(room, blocks.data, item, interiors);
    if (error) throw modelError('MODEL_INVALID', error);
  }
  if (!blocks.data.length) return context;
  const canonical = plannerWallGraphMatchesRectangle(room);
  const order = new Map((canonical ? walls : room.wallGraph!.walls.map(wall => wall.id)).map((wall, index) => [wall, index]));
  const ordered = blocks.data.sort((a, b) => (order.get(a.wall) ?? -1) - (order.get(b.wall) ?? -1) ||
    a.offsetMm - b.offsetMm || a.elevationMm - b.elevationMm || (a.id < b.id ? -1 : 1));
  const furniture = canonical ? straightFurniture(name, room, ordered) : graphFurniture(name, room, ordered);
  return {
    ...context,
    ...(!canonical && { bounds: sceneBounds([context.bounds, furniture.bounds]) }),
    modules: [...context.modules, ...furniture.modules],
    materials: [...context.materials, ...furniture.materials],
    groups: [...(context.groups ?? []), ...(furniture.groups ?? [])],
    panels: [...context.panels, ...furniture.panels],
    solids: context.solids?.length ? [...context.solids, ...(furniture.solids ?? [])] : furniture.solids,
    motions: furniture.motions,
    motionWarnings: furniture.motionWarnings,
  };
}
