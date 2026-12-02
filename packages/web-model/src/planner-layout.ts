import { z } from 'zod';
import { id, scalar } from './geometry-schema.js';
import { kitchenSectionId } from './kitchen-layout.js';
import { buildPlannerBlockSpec, plannerTemplates } from './planner-catalog.js';
import type { PlannerTemplateId } from './planner-catalog-types.js';
import { plannerBlockPlacement } from './planner-layout-types.js';
import type { PlannerBlockInstance } from './planner-layout-types.js';
import { aperture, plannerRoomSchema, sum, walls } from './planner-room-schema.js';
import type { PlannerRoom, PlannerSnapshot, Wall } from './planner-room-schema.js';
import { buildRoomScene, roomContextId } from './planner-room.js';
import { plannerWallGraphMatchesRectangle } from './planner-wall-graph.js';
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
  wall: z.enum(walls),
  offsetMm: scalar.min(0).max(100_000),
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

function wallContact(bounds: Bounds, room: PlannerRoom, wall: Wall) {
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
const topLevel = (module: Module) => sum(module.y, module.height);

function sharedTops(placed: PlacedBlock[]): SharedTop[] {
  const used = new Set(placed.map(item => item.block.id));
  const result: SharedTop[] = [];
  const rows = new Map<string, TopBlock[]>();
  for (const item of placed) {
    const module = item.spec.modules[0];
    if (!module?.countertop) continue;
    const section = JSON.stringify([item.block.wall, topLevel(module), module.depth, topThickness(module), module.topMaterial]);
    const row = rows.get(section) ?? [];
    row.push({ ...item, module });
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
        const stem = `planner-top-${wall}`;
        let runId = kitchenSectionId(stem, first.block.id);
        for (let suffix = 2; used.has(runId); suffix++)
          runId = kitchenSectionId(stem, first.block.id, String(suffix));
        used.add(runId);
        const top = topLevel(first.module), bottom = top - topThickness(first.module);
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

export function buildPlannerScene(name: string, snapshot: PlannerSnapshot): Scene {
  if (snapshot.schemaVersion !== 1)
    throw modelError('MODEL_INVALID', 'Эта версия плана помещения не поддерживается.');
  const room = plannerRoomSchema.parse(snapshot.room);
  const context = buildRoomScene(name, room);
  const blocks = plannerBlocksSchema.safeParse(snapshot.blocks === undefined ? [] : snapshot.blocks);
  if (!blocks.success)
    throw modelError('MODEL_INVALID', blocks.error.issues[0]?.message ?? 'Проверьте параметры размещённых блоков.');
  if (!blocks.data.length) return context;
  if (!plannerWallGraphMatchesRectangle(room)) {
    throw modelError('MODEL_INVALID', 'Сохранённые блоки требуют привязки к стенам изменённого контура.');
  }

  const placed = blocks.data
    .sort((a, b) => walls.indexOf(a.wall) - walls.indexOf(b.wall) || a.offsetMm - b.offsetMm ||
      a.elevationMm - b.elevationMm || (a.id < b.id ? -1 : 1))
    .map(block => {
      const { pose, min, max } = plannerBlockPlacement(room, block);
      const spec = buildPlannerBlockSpec({
        instanceId: block.id, templateId: block.templateId, templateVersion: block.templateVersion,
        dimensions: block.dimensions, pose,
      });
      return { block, spec, bounds: { min, max } };
    });
  assertPlacements(placed, room);
  const tops = sharedTops(placed);
  const furniture = compileScene(webSpecSchema.parse({
    version: 1, name,
    modules: placed.flatMap(item => item.spec.modules),
    panels: placed.flatMap(item => item.spec.panels),
    sharedRuns: tops.map(item => item.run),
  }));
  const bounds = new Map(placed.map(item => [item.block.id, item.bounds]));
  for (const item of tops) bounds.set(item.run.id, item.bounds);
  for (const part of [...furniture.panels, ...(furniture.solids ?? [])]) {
    const envelope = bounds.get(part.moduleId);
    if (!envelope || !contains(envelope, part))
      throw modelError('MODEL_INVALID', `Деталь «${part.name}» вышла за габариты блока при построении.`);
  }
  return {
    ...context,
    modules: [...context.modules, ...furniture.modules],
    materials: [...context.materials, ...furniture.materials],
    groups: [...(context.groups ?? []), ...(furniture.groups ?? [])],
    panels: [...context.panels, ...furniture.panels],
    solids: context.solids?.length ? [...context.solids, ...(furniture.solids ?? [])] : furniture.solids,
    motions: furniture.motions,
    motionWarnings: furniture.motionWarnings,
  };
}
