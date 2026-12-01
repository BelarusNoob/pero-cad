import { z } from 'zod';
import { coordinate, id, scalar } from './geometry-schema.js';
import type { PlannerDimensions, PlannerTemplate, PlannerTemplateId } from './planner-catalog-types.js';
import { modelError, webSpecSchema } from './spec.js';
import type { WebSpec, moduleSchema } from './spec.js';

export type { PlannerDimensions, PlannerTemplate, PlannerTemplateId } from './planner-catalog-types.js';

function dimensions(widthMm: number, heightMm: number, depthMm: number): Readonly<PlannerDimensions> {
  return Object.freeze({ widthMm, heightMm, depthMm });
}

const templates: PlannerTemplate[] = [
  {
    id: 'base-door', version: 1, name: 'Нижний шкаф с дверцами', group: 'lower',
    defaults: dimensions(600, 900, 620), min: dimensions(300, 750, 450), max: dimensions(1200, 1000, 750),
  },
  {
    id: 'base-drawers', version: 1, name: 'Нижний шкаф с ящиками', group: 'lower',
    defaults: dimensions(600, 900, 620), min: dimensions(400, 750, 450), max: dimensions(900, 1000, 750),
  },
  {
    id: 'sink-base', version: 1, name: 'Тумба под мойку', group: 'lower',
    defaults: dimensions(800, 900, 620), min: dimensions(600, 800, 550), max: dimensions(1200, 1000, 750),
  },
  {
    id: 'appliance-base', version: 1, name: 'Модуль под технику', group: 'lower',
    defaults: dimensions(600, 900, 620), min: dimensions(450, 750, 450), max: dimensions(800, 1000, 750),
  },
  {
    id: 'wall-door', version: 1, name: 'Навесной шкаф', group: 'upper',
    defaults: dimensions(600, 720, 340), min: dimensions(300, 300, 240), max: dimensions(1200, 1000, 450),
  },
  {
    id: 'tall-pantry', version: 1, name: 'Пенал', group: 'tall',
    defaults: dimensions(600, 2400, 620), min: dimensions(400, 1800, 500), max: dimensions(900, 2600, 750),
  },
  {
    id: 'corner-filler', version: 1, name: 'Угловой добор', group: 'filler',
    defaults: dimensions(100, 900, 18), min: dimensions(30, 750, 18), max: dimensions(250, 1000, 18),
  },
];

export const plannerTemplates: readonly PlannerTemplate[] = Object.freeze(
  templates.map(template => Object.freeze(template)),
);

const blockInput = z.object({
  instanceId: id,
  templateId: id,
  templateVersion: z.number().int().positive(),
  dimensions: z.object({ widthMm: scalar, heightMm: scalar, depthMm: scalar }).strict(),
  pose: z.object({
    x: coordinate, y: coordinate, z: coordinate,
    yaw: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
  }).strict().optional(),
}).strict();

const dimensionNames = { widthMm: 'ширина', heightMm: 'высота', depthMm: 'глубина' } as const;
const stock = {
  boardMaterial: 'board-oak', frontMaterial: 'front-sage',
  backMaterial: 'back-hdf', edgeMaterial: 'edge-oak', topMaterial: 'worktop-quartz-light-20',
};
const lowerStock = { plinth: 100, countertop: true, worktopThickness: 20 };

function cabinetRecipe(templateId: Exclude<PlannerTemplateId, 'corner-filler'>, width: number, depth: number):
  Partial<z.input<typeof moduleSchema>> {
  switch (templateId) {
    case 'base-door':
      return { ...lowerStock, doors: width >= 700 ? 2 : 1, shelves: 1 };
    case 'base-drawers':
      return { ...lowerStock, drawers: 3, drawerLayout: 'stacked' };
    case 'sink-base': {
      const opening = { width: 480, depth: 390, radius: 12 };
      return { ...lowerStock, doors: 2, back: false, worktopOpenings: [{
        ...opening, x: (width - opening.width) / 2, z: (depth - opening.depth) / 2,
      }] };
    }
    case 'appliance-base':
      return { ...lowerStock, back: false };
    case 'wall-door':
      return { doors: width >= 700 ? 2 : 1, shelves: 1 };
    case 'tall-pantry':
      return { plinth: 100, doors: width >= 570 ? 2 : 1, shelves: 4 };
  }
}

export function buildPlannerBlockSpec(input: z.input<typeof blockInput>): WebSpec {
  const parsed = blockInput.safeParse(input);
  if (!parsed.success) {
    if (parsed.error.issues[0]?.path[0] === 'pose')
      throw modelError('MODEL_INVALID', 'Укажите координаты блока от −30 000 до 30 000 мм и поворот на 0°, 90°, 180° или 270°.');
    throw modelError('MODEL_INVALID', 'Проверьте идентификатор, версию и размеры кухонного блока.');
  }
  const { instanceId, templateId, templateVersion, dimensions: dims, pose } = parsed.data;
  const template = plannerTemplates.find(item => item.id === templateId && item.version === templateVersion);
  if (!template) throw modelError('MODEL_INVALID', 'В каталоге нет кухонного блока этой версии.');

  for (const axis of Object.keys(dimensionNames) as (keyof PlannerDimensions)[]) {
    const min = template.min[axis], max = template.max[axis];
    if (dims[axis] >= min && dims[axis] <= max) continue;
    const range = min === max ? `${min} мм` : `от ${min} до ${max} мм`;
    throw modelError('MODEL_INVALID', `«${template.name}» — ${dimensionNames[axis]} должна быть ${range}.`);
  }

  const { widthMm: width, heightMm: height, depthMm: depth } = dims;
  const { x, y, z: depthOffset, yaw } = pose ?? { x: 0, y: 0, z: 0, yaw: 0 };
  const placement = { id: instanceId, name: template.name, x, y, z: depthOffset };
  const header = { version: 1, name: template.name };
  if (template.id === 'corner-filler') {
    const angle = yaw * Math.PI / 360;
    return webSpecSchema.parse({ ...header, panels: [{
      ...placement, plane: 'xy', uSize: width, vSize: height, thickness: depth,
      role: 'fixed-fascia', materialId: stock.frontMaterial, edgeMaterial: stock.edgeMaterial, band: true,
      rotation: yaw === 0 ? undefined : [0, Math.sin(angle), 0, Math.cos(angle)],
    }] });
  }
  return webSpecSchema.parse({ ...header, modules: [{
    ...placement, ...stock, width, height, depth, yaw, ...cabinetRecipe(template.id, width, depth),
  }] });
}
