import { z } from 'zod';
import { coordinate, id, scalar } from './geometry-schema.js';
import { buildPlannerStorageRecipe } from './planner-catalog-storage.js';
import { isPlannerStorageTemplate } from './planner-catalog-types.js';
import type { PlannerDimensions, PlannerStorageTemplateId, PlannerTemplate, PlannerTemplateGroup, PlannerTemplateId } from './planner-catalog-types.js';
import { modelError, webSpecSchema } from './spec.js';
import type { WebSpec, moduleSchema } from './spec.js';

export type { PlannerDimensions, PlannerTemplate, PlannerTemplateId } from './planner-catalog-types.js';
export { isPlannerStorageTemplate, legacyPlannerTemplateIds } from './planner-catalog-types.js';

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

type DimensionTuple = [widthMm: number, heightMm: number, depthMm: number];
type TemplateSizes = { defaults: DimensionTuple; min: DimensionTuple; max: DimensionTuple };

function template(id: PlannerTemplateId, name: string, group: PlannerTemplateGroup, aliases: string[],
  sizes: TemplateSizes, defaultElevationMm?: number): PlannerTemplate {
  return {
    id, version: 1, name, group, aliases: Object.freeze(aliases),
    defaults: dimensions(...sizes.defaults), min: dimensions(...sizes.min), max: dimensions(...sizes.max),
    ...(defaultElevationMm !== undefined && { defaultElevationMm }),
  };
}

const additionalTemplates = [
  template('base-open', 'Нижний открытый шкаф', 'lower', ['нижний стеллаж', 'полки под столешницей', 'base open shelves'], {
    defaults: [600, 900, 620], min: [350, 750, 450], max: [1100, 1000, 750],
  }),
  template('base-cooktop', 'Тумба под варочную панель', 'lower', ['плита', 'врезка', 'варочная поверхность', 'cooktop'], {
    defaults: [750, 900, 620], min: [620, 800, 560], max: [1100, 1000, 750],
  }),
  template('base-deep-drawers', 'Нижний шкаф с двумя глубокими ящиками', 'lower', ['тумба для кастрюль', 'посуда', 'deep drawers'], {
    defaults: [800, 900, 620], min: [450, 750, 450], max: [1100, 1000, 750],
  }),
  template('base-cargo', 'Выдвижной шкаф для бутылок', 'lower', ['бутылочница', 'карго', 'выкатная полка', 'pull-out pantry'], {
    defaults: [400, 870, 575], min: [300, 750, 450], max: [550, 1000, 750],
  }),
  template('wall-open', 'Навесной открытый шкаф', 'upper', ['верхний открытый шкаф', 'полки', 'open wall cabinet'], {
    defaults: [650, 645, 320], min: [330, 350, 220], max: [1100, 900, 450],
  }, 1450),
  template('wall-glazed', 'Навесная витрина', 'upper', ['стеклянные дверцы', 'шкаф со стеклом', 'glass cabinet'], {
    defaults: [760, 690, 350], min: [580, 420, 260], max: [1100, 965, 460],
  }, 1450),
  template('wall-top-flap', 'Навесной шкаф с подъёмным фасадом', 'upper', ['горизонтальная створка', 'откидной верх', 'lift-up cabinet'], {
    defaults: [700, 420, 350], min: [400, 300, 300], max: [1000, 620, 450],
  }, 1450),
  template('tall-oven-stack', 'Пенал с нишей для духовки', 'tall', ['духовой шкаф', 'колонна для духовки', 'oven tower'], {
    defaults: [700, 2250, 610], min: [600, 1800, 520], max: [900, 2600, 720],
  }),
  template('wardrobe-long-hang', 'Платяной шкаф для длинной одежды', 'wardrobes', ['гардероб', 'штанга', 'пальто', 'long-hang wardrobe'], {
    defaults: [850, 2200, 600], min: [550, 1800, 500], max: [1400, 2700, 720],
  }),
  template('wardrobe-double-hang', 'Платяной шкаф с двумя штангами', 'wardrobes', ['двухъярусное хранение', 'гардероб', 'double-rail wardrobe'], {
    defaults: [950, 2260, 610], min: [600, 1900, 500], max: [1450, 2750, 730],
  }),
  template('wardrobe-split', 'Платяной шкаф со штангой и полками', 'wardrobes', ['две секции', 'гардероб', 'split wardrobe'], {
    defaults: [1050, 2240, 610], min: [850, 1900, 500], max: [1600, 2700, 720],
  }),
  template('wardrobe-drawers', 'Платяной шкаф с ящиками', 'wardrobes', ['гардероб с комодом', 'штанга', 'wardrobe drawers'], {
    defaults: [950, 2250, 610], min: [800, 1900, 500], max: [1450, 2700, 720],
  }),
  template('wardrobe-mirror', 'Шкаф с зеркальной дверью', 'wardrobes', ['платяной', 'зеркало', 'mirror wardrobe'], {
    defaults: [700, 2140, 600], min: [500, 1700, 500], max: [950, 2600, 700],
  }),
  template('wardrobe-loft', 'Платяной шкаф с антресолью', 'wardrobes', ['верхние дверцы', 'чемоданы', 'loft wardrobe'], {
    defaults: [1000, 2380, 620], min: [750, 1850, 500], max: [1500, 2800, 750],
  }),
  template('wardrobe-open-dressing', 'Открытый гардероб', 'wardrobes', ['гардеробная', 'без дверей', 'open closet'], {
    defaults: [1100, 2160, 580], min: [800, 1750, 500], max: [1600, 2700, 720],
  }),
  template('chest-four', 'Комод с четырьмя ящиками', 'dressers', ['бельевой комод', 'тумба с ящиками', 'four-drawer chest'], {
    defaults: [900, 880, 450], min: [550, 680, 350], max: [1200, 1080, 580],
  }),
  template('chest-five', 'Высокий комод с пятью ящиками', 'dressers', ['узкий комод', 'вертикальное хранение', 'tall chest'], {
    defaults: [650, 1120, 470], min: [450, 850, 350], max: [950, 1450, 590],
  }),
  template('chest-double', 'Широкий комод с двумя рядами ящиков', 'dressers', ['двойной комод', 'две секции', 'double dresser'], {
    defaults: [1180, 920, 480], min: [780, 600, 380], max: [1600, 1150, 600],
  }),
  template('chest-drawer-door', 'Комод с ящиками и дверцей', 'dressers', ['буфет', 'комбинированная тумба', 'door and drawer dresser'], {
    defaults: [1120, 890, 465], min: [760, 600, 380], max: [1600, 1100, 620],
  }),
  template('chest-open-niche', 'Комод с открытой нишей', 'dressers', ['открытая полка', 'комод для гостиной', 'open niche dresser'], {
    defaults: [900, 790, 460], min: [600, 620, 380], max: [1400, 1050, 600],
  }),
  template('bookcase-closed-back', 'Книжный стеллаж с задней стенкой', 'shelves', ['книжный шкаф', 'библиотека', 'bookcase'], {
    defaults: [780, 1980, 335], min: [400, 1550, 235], max: [1150, 2450, 475],
  }),
  template('shelves-grid', 'Стеллаж с девятью ячейками', 'shelves', ['кубический стеллаж', 'три секции', 'cubby shelving'], {
    defaults: [1080, 1120, 350], min: [750, 800, 260], max: [1600, 1550, 500],
  }),
  template('shelves-staggered', 'Стеллаж со смещёнными перегородками', 'shelves', ['асимметричные ячейки', 'полки разной ширины', 'staggered shelving'], {
    defaults: [1050, 1570, 365], min: [720, 1050, 275], max: [1620, 2080, 490],
  }),
  template('shelves-open-divider', 'Сквозной стеллаж-перегородка', 'shelves', ['зонирование комнаты', 'двусторонний', 'room divider'], {
    defaults: [1280, 1850, 390], min: [800, 1300, 300], max: [1720, 2400, 530],
  }),
  template('shelves-wall-hollow', 'Навесной стеллаж без задней стенки', 'shelves', ['сквозные настенные полки', 'навесные ячейки', 'floating shelves'], {
    defaults: [820, 560, 280], min: [480, 340, 200], max: [1260, 840, 395],
  }, 1350),
  template('hall-flap-shoes', 'Обувница с откидными фасадами', 'hallway', ['галошница', 'полки для обуви', 'tilt-out shoe cabinet'], {
    defaults: [780, 850, 360], min: [500, 550, 300], max: [1200, 1100, 480],
  }),
  template('hall-open-shoes', 'Открытая обувница', 'hallway', ['обувные полки', 'прихожая', 'shoe rack'], {
    defaults: [750, 680, 360], min: [500, 550, 300], max: [1300, 1050, 490],
  }),
  template('hall-bench', 'Банкетка с открытыми ячейками', 'hallway', ['сиденье', 'лавка', 'открытая обувная полка', 'entry bench'], {
    defaults: [900, 460, 420], min: [600, 350, 350], max: [1500, 570, 580],
  }),
  template('hall-bench-drawer', 'Банкетка с выдвижным ящиком', 'hallway', ['скамья с хранением', 'прихожая', 'drawer bench'], {
    defaults: [930, 480, 440], min: [650, 420, 400], max: [1300, 580, 570],
  }),
  template('hall-side-by-side', 'Прихожая с открытой и закрытой секциями', 'hallway', ['встроенная прихожая', 'гардероб у входа', 'entry storage'], {
    defaults: [1200, 1980, 480], min: [900, 1500, 400], max: [1800, 2450, 620],
  }),
];

export const plannerTemplates: readonly PlannerTemplate[] = Object.freeze(
  [...templates, ...additionalTemplates].map(template => Object.freeze(template)),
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

function cabinetRecipe(templateId: Exclude<PlannerTemplateId, PlannerStorageTemplateId | 'corner-filler'>, width: number, depth: number):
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
    case 'base-open':
      return { ...lowerStock, shelves: 2 };
    case 'base-cooktop': {
      const opening = { width: 560, depth: 490, radius: 8 };
      return { ...lowerStock, doors: 2, shelves: 1, worktopOpenings: [{
        ...opening, x: (width - opening.width) / 2, z: (depth - opening.depth) / 2,
      }] };
    }
    case 'base-deep-drawers':
      return { ...lowerStock, drawers: 2, drawerLayout: 'stacked' };
    case 'wall-open':
      return { shelves: 2 };
    case 'wall-glazed':
      return { doors: 2, shelves: 2, frontMaterial: 'front-glass-clear-6' };
    case 'chest-four':
      return { drawers: 4, drawerLayout: 'stacked', plinth: 60, topStyle: 'overlap' };
    case 'chest-five':
      return { drawers: 5, drawerLayout: 'stacked', plinth: 90, topStyle: 'cover-fronts' };
    case 'bookcase-closed-back':
      return { shelves: 5, plinth: 70 };
    case 'shelves-grid':
      return { shelves: 2, partitions: 2 };
    case 'shelves-staggered':
      return { shelfGrid: {
        rows: [{ bottom: .28, dividers: [.34] }, { bottom: .63, dividers: [.65] }, { bottom: 1, dividers: [.39, .73] }],
        sideFraction: 0, endFraction: 0, verticalFraction: 0, shelfFraction: 0, baseFraction: 0,
        back: true, tone: 'natural-wood',
      } };
    case 'shelves-open-divider':
      return { back: false, shelves: 4, partitions: 1, plinth: 85 };
    case 'shelves-wall-hollow':
      return { back: false, shelves: 1, partitions: 1 };
  }
}

export function buildPlannerBlockSpec(input: z.input<typeof blockInput>): WebSpec {
  const parsed = blockInput.safeParse(input);
  if (!parsed.success) {
    if (parsed.error.issues[0]?.path[0] === 'pose')
      throw modelError('MODEL_INVALID', 'Укажите координаты блока от −30 000 до 30 000 мм и поворот на 0°, 90°, 180° или 270°.');
    throw modelError('MODEL_INVALID', 'Проверьте идентификатор, версию и размеры блока.');
  }
  const { instanceId, templateId, templateVersion, dimensions: dims, pose } = parsed.data;
  const template = plannerTemplates.find(item => item.id === templateId && item.version === templateVersion);
  if (!template) throw modelError('MODEL_INVALID', 'В каталоге нет блока этой версии.');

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
  if (isPlannerStorageTemplate(template.id)) {
    return buildPlannerStorageRecipe({ templateId: template.id, instanceId, name: template.name, dimensions: dims,
      pose: { x, y, z: depthOffset, yaw } });
  }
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
