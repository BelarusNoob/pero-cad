import { z } from 'zod';
import { defaultDecorCatalog } from './decor-catalog.js';
import { id } from './geometry-schema.js';
import type { PlannerAiSelection } from './planner-ai-types.js';
import type { PlannerOwnerAppearanceChange } from './planner-appearance.js';
import { plannerTemplates } from './planner-catalog.js';
import { plannerKitchenIntentSchema } from './planner-kitchen-contract.js';
import { solvePlannerKitchen } from './planner-kitchen-layout.js';
import { buildPlannerScene } from './planner-layout.js';
import type { PlannerBlockInstance } from './planner-layout-types.js';
import { roomContextId } from './planner-room.js';
import { maxPlannerWallSpanMm, plannerRoomSchema, plannerWallIdSchema } from './planner-room-schema.js';
import type { PlannerRoom, PlannerSnapshot } from './planner-room-schema.js';
import { plannerPlacementWalls } from './planner-spatial.js';
import { plannerWallGraphFromRectangle, plannerWallGraphMatchesRectangle, plannerWallGraphSchema } from './planner-wall-graph.js';
import type { PlannerWallGraph, PlannerWallSpan } from './planner-wall-graph.js';
import { isReviewDecorMaterial } from './review-decor-material.js';
import { modelError, type Scene, type ScenePanel } from './spec.js';

const mm = z.number().finite();
const roomSize = mm.min(100).max(100_000);
const coordinate = mm.min(-100_000).max(100_000);
const alongWall = mm.min(0).max(maxPlannerWallSpanMm);
const vertical = mm.min(0).max(100_000);
const openingSize = mm.min(1).max(100_000);
const openingId = z.string().trim().min(1).max(128);
const partId = z.string().regex(/^[A-Za-z0-9._~:/-]{1,200}$/u);
const blockSize = mm.positive().max(12_000);
const dimensions = z.object({ widthMm: blockSize.optional(), heightMm: blockSize.optional(), depthMm: blockSize.optional() })
  .strict().refine(value => Object.values(value).some(item => item !== undefined), 'Укажите хотя бы один размер блока.');

const commandSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('room'), widthMm: roomSize.optional(), depthMm: roomSize.optional(), heightMm: roomSize.optional(),
    wallThicknessMm: mm.min(1).max(1000).optional() }).strict(),
  z.object({ op: z.literal('contour'), points: z.array(z.object({ xMm: coordinate, zMm: coordinate }).strict()).min(2).max(128),
    closed: z.boolean() }).strict(),
  z.object({ op: z.literal('opening.add'), kind: z.enum(['door', 'window']), wall: plannerWallIdSchema,
    offsetMm: alongWall, widthMm: openingSize, heightMm: openingSize, bottomMm: vertical.optional() }).strict(),
  z.object({ op: z.literal('opening.update'), id: openingId.optional(), wall: plannerWallIdSchema.optional(),
    offsetMm: alongWall.optional(), widthMm: openingSize.optional(), heightMm: openingSize.optional(), bottomMm: vertical.optional() }).strict(),
  z.object({ op: z.literal('opening.remove'), id: openingId.optional() }).strict(),
  z.object({ op: z.literal('block.add'), templateId: id, wall: plannerWallIdSchema,
    offsetMm: alongWall, elevationMm: vertical.optional(), dimensions: dimensions.optional() }).strict(),
  z.object({ op: z.literal('block.update'), id: id.optional(), wall: plannerWallIdSchema.optional(),
    offsetMm: alongWall.optional(), elevationMm: vertical.optional(), dimensions: dimensions.optional() }).strict(),
  z.object({ op: z.literal('block.remove'), id: id.optional() }).strict(),
  z.object({ op: z.literal('kitchen'), intent: plannerKitchenIntentSchema }).strict(),
  z.object({ op: z.literal('decor'), partId: partId.optional(), blockId: id.optional(),
    decorId: z.string().regex(/^facade-[a-z0-9-]{1,56}$/u).nullable() }).strict(),
]);

type Command = z.infer<typeof commandSchema>;
type DecorCommand = Extract<Command, { op: 'decor' }>;
type Opening = PlannerRoom['openings'][number];

export const plannerAiCommandsSchema = z.array(commandSchema).min(1).max(16).superRefine((commands, ctx) => {
  for (const [index, command] of commands.entries()) {
    const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message });
    if (command.op === 'decor' && command.partId && command.blockId)
      issue('Выберите деталь или фасады одного блока.');
    if (command.op === 'contour' && command.closed && command.points.length < 3)
      issue('У замкнутого контура должны быть хотя бы три вершины.');
    if ((command.op === 'room' || command.op === 'opening.update' || command.op === 'block.update') &&
        !Object.entries(command).some(([key, value]) => key !== 'id' && key !== 'op' && value !== undefined))
      issue('Укажите параметры, которые нужно изменить.');
  }
});

function invalid(message: string): never {
  throw modelError('MODEL_INVALID', message);
}

const describeMm = (value: number) => String(Number(value.toFixed(3))).replace('.', ',');

function elementId(prefix: string, reserved: Set<string>) {
  let suffix = 1;
  while (reserved.has(`${prefix}-${suffix}`)) suffix++;
  const key = `${prefix}-${suffix}`;
  reserved.add(key);
  return key;
}

function resizeRoom(room: PlannerRoom, { op, ...changes }: Extract<Command, { op: 'room' }>): PlannerRoom {
  const updated = { ...room, ...changes };
  const { wallGraph } = room;
  if (!wallGraph || (changes.widthMm === undefined && changes.depthMm === undefined)) return updated;
  if (!wallGraph.walls.length) return { ...updated, wallGraph: plannerWallGraphFromRectangle(updated) };
  if (!plannerWallGraphMatchesRectangle(room))
    invalid('Чтобы изменить ширину или глубину помещения со сложным контуром, укажите новые точки стен.');
  return { ...updated, wallGraph: { ...wallGraph, vertices: wallGraph.vertices.map(vertex => ({ ...vertex,
    xMm: vertex.xMm === room.widthMm ? updated.widthMm : vertex.xMm,
    zMm: vertex.zMm === room.depthMm ? updated.depthMm : vertex.zMm,
  })) } };
}

function rectangleSize(graph: PlannerWallGraph, closed: boolean) {
  if (!closed || graph.vertices.length !== 4) return;
  const widthMm = Math.max(...graph.vertices.map(point => point.xMm));
  const depthMm = Math.max(...graph.vertices.map(point => point.zMm));
  if (!roomSize.safeParse(widthMm).success || !roomSize.safeParse(depthMm).success) return;
  if (!graph.vertices.every(point => (point.xMm === 0 || point.xMm === widthMm) && (point.zMm === 0 || point.zMm === depthMm))) return;
  const byId = new Map(graph.vertices.map(vertex => [vertex.id, vertex]));
  if (graph.walls.every(wall => {
    const start = byId.get(wall.startVertexId)!, end = byId.get(wall.endVertexId)!;
    return start.xMm === end.xMm || start.zMm === end.zMm;
  })) return { widthMm, depthMm };
}

function sameSpan(a: PlannerWallSpan, b: PlannerWallSpan) {
  const near = (x: PlannerWallSpan['start'], y: PlannerWallSpan['start']) => Math.hypot(x.xMm - y.xMm, x.zMm - y.zMm) <= 1e-6;
  return near(a.start, b.start) && near(a.end, b.end);
}

function replaceContour(room: PlannerRoom, { points, closed }: Extract<Command, { op: 'contour' }>, usedWalls: ReadonlySet<string>): PlannerRoom {
  const vertices = points.map((point, index) => ({ id: `vertex-${index + 1}`, ...point }));
  const walls = (closed ? vertices : vertices.slice(0, -1)).map((point, index) => ({
    id: `wall-${index + 1}`, startVertexId: point.id, endVertexId: vertices[(index + 1) % vertices.length].id,
  }));
  const input = plannerWallGraphSchema.safeParse({ vertices, walls });
  if (!input.success) invalid(input.error.issues[0]?.message ?? 'Проверьте контур стен.');
  const roomSize = rectangleSize(input.data, closed);
  if (roomSize) return { ...room, ...roomSize, wallGraph: plannerWallGraphFromRectangle(roomSize) };

  const next = { ...room, wallGraph: input.data };
  if (!usedWalls.size) return next;
  const prior = plannerPlacementWalls(room).filter(span => usedWalls.has(span.id));
  const reserved = new Set(usedWalls);
  const spans = plannerPlacementWalls(next);
  // Сохраняем привязку только к той же физической стене. Новый отрезок
  // не наследует занятый идентификатор только потому, что стоит на том же месте в списке.
  const renamed = walls.map((wall, index) => {
    const match = prior.find(span => sameSpan(span, spans[index]));
    if (match) return { ...wall, id: match.id };
    const id = reserved.has(wall.id) ? elementId('wall', reserved) : wall.id;
    reserved.add(id);
    return { ...wall, id };
  });
  return { ...next, wallGraph: { vertices, walls: renamed } };
}

function describeOpening(opening: Opening) {
  return `${opening.kind === 'door' ? 'Дверь' : 'Окно'} ${opening.id} — ${describeMm(opening.widthMm)} × ${describeMm(opening.heightMm)} мм, ` +
    `стена ${opening.wall}, отступ ${describeMm(opening.offsetMm)} мм, высота от пола ${describeMm(opening.bottomMm)} мм.`;
}

function describeBlock(block: PlannerBlockInstance) {
  const name = plannerTemplates.find(item => item.id === block.templateId)?.name ?? block.templateId;
  const { widthMm, heightMm, depthMm } = block.dimensions;
  return `«${name}» ${block.id} — ${[widthMm, heightMm, depthMm].map(describeMm).join(' × ')} мм, ` +
    `стена ${block.wall}, отступ ${describeMm(block.offsetMm)} мм, высота от пола ${describeMm(block.elevationMm)} мм.`;
}

function selectedOpening(openings: Opening[], key?: string) {
  const opening = openings.find(item => item.id === key);
  if (!opening) invalid('Выберите существующий проём.');
  return opening;
}

function selectedBlock(blocks: PlannerBlockInstance[], key?: string) {
  const block = blocks.find(item => item.id === key);
  if (!block) invalid('Выберите существующий блок мебели.');
  return block;
}

const editableFront = new Set(['front', 'drawer-front', 'fixed-fascia']);

function decorParts(scene: Scene, command: DecorCommand, selection: PlannerAiSelection | undefined): ScenePanel[] {
  const targetPartId = command.partId ?? (command.blockId === undefined ? selection?.partId : undefined);
  const targetBlockId = command.blockId ?? selection?.blockId;
  const panels = targetPartId ? scene.panels.filter(panel => panel.id === targetPartId)
    : targetBlockId ? scene.panels.filter(panel => panel.moduleId === targetBlockId && editableFront.has(panel.role)) : [];
  const materials = new Map(scene.materials.map(material => [material.id, material]));
  const editable = panels.filter(panel => panel.moduleId !== roomContextId && isReviewDecorMaterial(materials.get(panel.materialId)));
  if (!editable.length) invalid('Выберите деталь или фасады блока, на которых можно менять декор.');
  return editable;
}

export function applyPlannerCommands(name: string, snapshot: PlannerSnapshot, commands: unknown, selection?: PlannerAiSelection):
  { snapshot: PlannerSnapshot; scene: Scene; summary: string[]; appearanceChanges: PlannerOwnerAppearanceChange[] } {
  const parsed = plannerAiCommandsSchema.safeParse(commands);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    invalid(issue?.code === 'custom' ? issue.message : 'Проверьте команды конструктора и их параметры.');
  }
  const planned: PlannerSnapshot = { ...snapshot };
  const blocks = [...(snapshot.blocks ?? [])];
  const usedBlocks = new Set(blocks.map(item => item.id));
  const usedOpenings = new Set(snapshot.room.openings.map(item => item.id));
  const summary: string[] = [];
  const decor: DecorCommand[] = [];

  for (const command of parsed.data) {
    const room = planned.room;
    switch (command.op) {
      case 'room': {
        const next = resizeRoom(room, command);
        planned.room = next;
        const measurements = plannerWallGraphMatchesRectangle(next)
          ? `Размеры помещения — ${[next.widthMm, next.depthMm, next.heightMm].map(describeMm).join(' × ')} мм.`
          : `Высота стен — ${describeMm(next.heightMm)} мм.`;
        summary.push(`${measurements} Толщина стен — ${describeMm(next.wallThicknessMm)} мм.`);
        break;
      }
      case 'contour': {
        const usedWalls = new Set([...room.openings.map(item => item.wall), ...blocks.map(item => item.wall),
          ...(planned.catalogItems ?? []).flatMap(item => item.anchor.kind === 'wall' ? [item.anchor.wallId] : [])]);
        planned.room = replaceContour(room, command, usedWalls);
        const walls = plannerPlacementWalls(planned.room);
        summary.push(`${command.closed ? 'Замкнутый контур' : 'Открытый контур'} — стен ${walls.length}, ` +
          `общая длина ${describeMm(walls.reduce((total, wall) => total + wall.lengthMm, 0))} мм.`);
        break;
      }
      case 'opening.add': {
        const { op, ...fields } = command;
        const item = { ...fields, id: elementId('ai-opening', usedOpenings), bottomMm: fields.bottomMm ?? (fields.kind === 'door' ? 0 : 900) };
        planned.room = { ...room, openings: [...room.openings, item] };
        summary.push(describeOpening(item));
        break;
      }
      case 'opening.update': {
        const { op, id, ...changes } = command;
        const old = selectedOpening(room.openings, id ?? selection?.openingId), item = { ...old, ...changes };
        planned.room = { ...room, openings: room.openings.map(opening => opening === old ? item : opening) };
        summary.push(describeOpening(item));
        break;
      }
      case 'opening.remove': {
        const old = selectedOpening(room.openings, command.id ?? selection?.openingId);
        if (planned.catalogItems?.some(item => item.anchor.kind === 'opening' && item.anchor.openingId === old.id))
          invalid('Сначала снимите каталожную модель с выбранного проёма.');
        planned.room = { ...room, openings: room.openings.filter(opening => opening !== old) };
        summary.push(`Удалён проём ${old.id}.`);
        break;
      }
      case 'block.add': {
        const template = plannerTemplates.find(item => item.id === command.templateId);
        if (!template) invalid('В каталоге нет указанного шаблона блока.');
        const item = { id: elementId('ai-block', usedBlocks), templateId: template.id, templateVersion: template.version,
          wall: command.wall, offsetMm: command.offsetMm, elevationMm: command.elevationMm ?? 0,
          dimensions: { ...template.defaults, ...command.dimensions } };
        blocks.push(item);
        planned.blocks = blocks;
        summary.push(describeBlock(item));
        break;
      }
      case 'block.update': {
        const { op, id, dimensions, ...changes } = command;
        const old = selectedBlock(blocks, id ?? selection?.blockId);
        const item = { ...old, ...changes, dimensions: { ...old.dimensions, ...dimensions } };
        blocks[blocks.indexOf(old)] = item;
        planned.blocks = blocks;
        summary.push(describeBlock(item));
        break;
      }
      case 'block.remove': {
        const item = selectedBlock(blocks, command.id ?? selection?.blockId);
        blocks.splice(blocks.indexOf(item), 1);
        planned.blocks = blocks;
        summary.push(`Удалён блок ${item.id}.`);
        break;
      }
      case 'kitchen': {
        const kitchen = solvePlannerKitchen(name, { ...planned, blocks }, command.intent);
        for (const block of kitchen.blocks) {
          const id = usedBlocks.has(block.id) ? elementId('ai-block', usedBlocks) : block.id;
          usedBlocks.add(id);
          blocks.push({ ...block, id });
        }
        planned.blocks = blocks;
        const shape = kitchen.shape === 'straight' ? 'Прямая кухня' : 'Г-образная кухня';
        summary.push(`${shape} — ${kitchen.legs.map(leg => `стена ${leg.wall}, ${describeMm(leg.lengthMm)} мм, отступ ${describeMm(leg.offsetMm)} мм`).join(' · ')}. ` +
          `Добавлено блоков ${kitchen.blocks.length}.`);
        break;
      }
      case 'decor':
        decor.push(command);
        break;
    }
  }

  const room = plannerRoomSchema.safeParse(planned.room);
  if (!room.success) {
    const issue = room.error.issues[0];
    invalid(issue?.code === 'custom' ? issue.message : 'Проверьте размеры помещения и проёмов.');
  }
  planned.room = room.data;
  const scene = buildPlannerScene(name, planned);
  const parts = new Set(scene.panels.map(part => part.id));
  if (planned.appearance) planned.appearance = planned.appearance.filter(item => parts.has(item.partId));
  const appearance = new Map<string, { change: PlannerOwnerAppearanceChange; partName: string; caption: string }>();
  for (const command of decor) {
    const affected = decorParts(scene, command, selection);
    const finish = command.decorId === null ? undefined : defaultDecorCatalog().find(command.decorId);
    if (command.decorId !== null && !finish) invalid('Выбранного декора нет в каталоге.');
    const caption = finish ? `Декор «${finish.name}»` : 'Исходный декор';
    for (const part of affected) appearance.set(part.id, {
      change: { partId: part.id, decorId: command.decorId }, partName: part.name, caption,
    });
  }
  if (appearance.size > 128) invalid('Сократите выбор до 128 деталей за одно применение декора.');
  const finishes = new Map<string, string[]>();
  for (const { caption, partName } of appearance.values()) {
    const list = finishes.get(caption) ?? [];
    list.push(partName);
    finishes.set(caption, list);
  }
  for (const [caption, names] of finishes) {
    const scope = names.length === 1 ? `деталь «${names[0]}»` : `деталей ${names.length}`;
    summary.push(`${caption} — ${scope}.`);
  }
  return { snapshot: planned, scene, summary, appearanceChanges: [...appearance.values()].map(item => item.change) };
}
