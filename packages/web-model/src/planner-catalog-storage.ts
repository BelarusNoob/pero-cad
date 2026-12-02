import { transformedAabb } from '@bazis/geometry';
import type { z } from 'zod';
import { kitchenSectionId } from './kitchen-layout.js';
import type { PlannerBlockPose, PlannerDimensions, PlannerStorageTemplateId } from './planner-catalog-types.js';
import { freePanelSchema, webSpecSchema, type Vec3, type WebSpec } from './spec.js';
import { buildStorageComposition, type storageCompositionSchema } from './storage-composition.js';

type StorageBlock = z.input<typeof storageCompositionSchema>['blocks'][number];
type Bay = StorageBlock['bays'][number];
type Zone = Bay['zones'][number];
type Front = NonNullable<Zone['front']>;
type Recipe = Pick<StorageBlock, 'bays' | 'back' | 'openNiche' | 'plinth' | 'topTier'>;
type StorageInput = { templateId: PlannerStorageTemplateId; instanceId: string; name: string;
  dimensions: PlannerDimensions; pose: PlannerBlockPose };

const doors = (count = 1): Front => ({ kind: 'doors', count });
const flap = (hinge: 'bottom' | 'top'): Front => ({ kind: 'flap', hinge });
const drawers = (count: number): Front => ({ kind: 'drawers', count,
  pull: { kind: 'recessed', profile: 'edge-notch', orientation: 'horizontal', length: 96, width: 14 } });

function zone(id: string, name: string, height: number, details: Omit<Zone, 'id' | 'name' | 'height'> = {}): Zone {
  return { id, name, height, ...details };
}

function bay(id: string, name: string, width: number, zones: Zone[], front?: Front): Bay {
  return { id, name, width, zones, front };
}

function hanging(id: string, name: string, height: number): Zone {
  return zone(id, name, height, { rods: [{ y: height - 90, diameter: 25 }] });
}

function wardrobe(template: PlannerStorageTemplateId, width: number, height: number): Recipe | undefined {
  const plinth = 80, clear = height - plinth;
  switch (template) {
    case 'wardrobe-long-hang': {
      const tall = clear * .82;
      return { plinth, bays: [bay('main', 'Длинная одежда', width, [
        hanging('long', 'Штанга для длинной одежды', tall), zone('hat', 'Верхнее отделение', clear - tall),
      ], doors(2))] };
    }
    case 'wardrobe-double-hang': {
      const lower = clear * .48;
      return { plinth, bays: [bay('main', 'Два ряда плечиков', width, [
        hanging('lower', 'Нижняя штанга', lower), hanging('upper', 'Верхняя штанга', clear - lower),
      ], doors(2))] };
    }
    case 'wardrobe-split': {
      const hangingWidth = width * .59;
      return { plinth, bays: [
        bay('clothes', 'Отделение со штангой', hangingWidth, [hanging('main', 'Плечики', clear)], doors()),
        bay('linen', 'Отделение для белья', width - hangingWidth, [zone('shelves', 'Полки для белья', clear, { shelves: 5 })], doors()),
      ] };
    }
    case 'wardrobe-drawers': {
      const drawerWidth = width * .58, lower = clear * .32;
      return { plinth, bays: [
        bay('clothes', 'Одежда над ящиками', drawerWidth, [
          zone('bank', 'Нижние ящики', lower, { front: drawers(3) }),
          { ...hanging('clothes', 'Плечики', clear - lower), front: doors() },
        ]),
        bay('linen', 'Бельевое отделение', width - drawerWidth, [zone('shelves', 'Полки для белья', clear, { shelves: 4 })], doors()),
      ] };
    }
    case 'wardrobe-mirror': {
      const lower = clear * .23;
      return { plinth, bays: [bay('mirror', 'Шкаф с зеркальной створкой', width, [
        zone('shoes', 'Полка для обуви', lower, { shelves: 1 }), hanging('clothes', 'Отделение со штангой', clear - lower),
      ], { kind: 'mirror', count: 1 })] };
    }
    case 'wardrobe-loft': {
      const loft = clear * .21, lower = clear - loft, span = width * .54;
      return { plinth, topTier: zone('loft', 'Антресоль', loft, { front: doors(2) }), bays: [
        bay('clothes', 'Одежда на плечиках', span, [hanging('main', 'Штанга', lower)], doors()),
        bay('linen', 'Полки под антресолью', width - span, [zone('main', 'Бельевые полки', lower, { shelves: 4 })], doors()),
      ] };
    }
    case 'wardrobe-open-dressing': {
      const middle = width * .44, side = (width - middle) / 2, lower = clear * .37;
      return { plinth, bays: [
        bay('shelves', 'Открытые полки', side, [zone('main', 'Полки', clear, { shelves: 5 })]),
        bay('clothes', 'Открытая секция с плечиками', middle, [hanging('main', 'Штанга', clear)]),
        bay('accessories', 'Ящики и полки', width - side - middle, [
          zone('bank', 'Ящики для аксессуаров', lower, { front: drawers(2) }),
          zone('top', 'Открытые полки', clear - lower, { shelves: 2 }),
        ]),
      ] };
    }
  }
}

function recipe(input: StorageInput): Recipe {
  const { templateId, dimensions: { widthMm: width, heightMm: height } } = input;
  const clothes = wardrobe(templateId, width, height);
  if (clothes) return clothes;
  switch (templateId) {
    case 'base-cargo': {
      const plinth = 100;
      return { plinth, bays: [bay('cargo', 'Бутылочница', width, [
        zone('main', 'Выдвижная бутылочница', height - plinth, { front: drawers(1) }),
      ])] };
    }
    case 'wall-top-flap':
      return { bays: [bay('upper', 'Подъёмная секция', width, [
        zone('main', 'Подъёмный фасад', height, { shelves: 1, front: flap('top') }),
      ])] };
    case 'tall-oven-stack': {
      const plinth = 100, oven = 620, lower = (height - plinth - oven) * .46;
      return { plinth, back: false, bays: [bay('tower', 'Пенал с нишей', width, [
        zone('lower', 'Отделение под духовкой', lower, { shelves: 1, front: doors() }),
        zone('oven', 'Вентилируемая ниша для духовки', oven),
        zone('upper', 'Отделение над духовкой', height - plinth - oven - lower, { shelves: 1, front: doors() }),
      ])] };
    }
    case 'chest-double': {
      const plinth = 55;
      return { plinth, bays: [
        bay('left', 'Левый ряд ящиков', width / 2, [zone('bank', 'Левый ряд', height - plinth, { front: drawers(3) })]),
        bay('right', 'Правый ряд ящиков', width / 2, [zone('bank', 'Правый ряд', height - plinth, { front: drawers(3) })]),
      ] };
    }
    case 'chest-drawer-door': {
      const plinth = 55, left = width * .6;
      return { plinth, bays: [
        bay('left', 'Ящики', left, [zone('bank', 'Ряд ящиков', height - plinth, { front: drawers(3) })]),
        bay('right', 'Отделение с дверцей', width - left, [zone('shelves', 'Отделение с полками', height - plinth, { shelves: 2, front: doors() })]),
      ] };
    }
    case 'chest-open-niche': {
      const plinth = 55, lower = (height - plinth) * .68;
      return { plinth, bays: [bay('main', 'Комод с нишей', width, [
        zone('bank', 'Нижние ящики', lower, { front: drawers(2) }), zone('open', 'Верхняя открытая ниша', height - plinth - lower),
      ])] };
    }
    case 'hall-flap-shoes': {
      const plinth = 40, lower = (height - plinth) / 2;
      return { plinth, bays: [bay('shoes', 'Обувница с откидными фасадами', width, [
        zone('lower', 'Нижний обувной отсек', lower, { shelves: 1, front: flap('bottom') }),
        zone('upper', 'Верхний обувной отсек', lower, { shelves: 1, front: flap('bottom') }),
      ])] };
    }
    case 'hall-open-shoes': {
      const plinth = 40;
      return { plinth, bays: [
        bay('daily', 'Полки для обуви', width * .63, [zone('main', 'Ежедневная обувь', height - plinth, { shelves: 3 })]),
        bay('boots', 'Высокие ячейки', width - width * .63, [zone('main', 'Высокая обувь', height - plinth, { shelves: 1 })]),
      ] };
    }
    case 'hall-bench':
      return { plinth: 30, bays: [
        bay('left', 'Левая ячейка скамьи', width / 3, [zone('open', 'Левая под сиденьем', height - 30)]),
        bay('middle', 'Средняя ячейка скамьи', width / 3, [zone('open', 'Средняя под сиденьем', height - 30)]),
        bay('right', 'Правая ячейка скамьи', width - 2 * width / 3, [zone('open', 'Правая под сиденьем', height - 30)]),
      ] };
    case 'hall-bench-drawer':
      return { plinth: 40, bays: [
        bay('drawer', 'Ящик под сиденьем', width * .59, [zone('main', 'Ящик скамьи', height - 40, { front: drawers(1) })]),
        bay('open', 'Ячейка под сиденьем', width - width * .59, [zone('main', 'Открытая обувная полка', height - 40, { shelves: 1 })]),
      ] };
    case 'hall-side-by-side': {
      const plinth = 50, seat = 370, left = width * .57, openHeight = height - plinth - seat;
      return { plinth, bays: [
        bay('bench', 'Скамья с вешалкой', left, [
          zone('shoes', 'Ящик под сиденьем', seat, { front: drawers(1) }),
          zone('coats', 'Открытая вешалка', openHeight, { front: { kind: 'open' } }),
        ]),
        bay('cabinet', 'Пенал прихожей', width - left, [zone('shelves', 'Закрытые полки', height - plinth, { shelves: 5 })], doors()),
      ], openNiche: { bayIds: ['bench'], lining: {
        id: kitchenSectionId(input.instanceId, 'coat-back'), name: 'Панель вешалки', x: 16, y: plinth + seat, width: left - 24,
        height: openHeight, materialId: 'board-oak', hookRows: [{ count: 4, x: 22, y: openHeight * .74, width: left - 68 }],
      } } };
    }
  }
  throw new Error('В рецептах хранения нет этого шаблона.');
}

function withBottleShelves(spec: WebSpec, { instanceId, dimensions, pose }: StorageInput): WebSpec {
  const motion = spec.motions!.find(item => item.kind === 'drawer')!;
  const track = motion.tracks[0];
  const { widthMm: width, heightMm: height, depthMm: depth } = dimensions;
  const shelfY = [height * .42, height * .7];
  const panels = shelfY.map((y, index) => {
    const min: Vec3 = [45, y, 42], max: Vec3 = [width - 45, y + 16, depth - 42];
    const world = transformedAabb(min, max, pose.yaw, [pose.x, pose.y, pose.z]);
    const id = kitchenSectionId(instanceId, 'cargo-shelf', String(index + 1));
    return freePanelSchema.parse({ id, groupId: motion.id, name: 'Полка бутылочницы ' + (index + 1), plane: 'xz', role: 'shelf',
      materialId: 'board-oak', band: true, x: world.min[0], y: world.min[1], z: world.min[2],
      uSize: world.max[0] - world.min[0], vSize: world.max[2] - world.min[2], thickness: 16 });
  });
  const motions = spec.motions!.map(item => item === motion ? { ...item, tracks: [
    { ...track, partIds: [...track.partIds, ...panels.map(panel => panel.id + '/panel')] }, ...item.tracks.slice(1),
  ] } : item);
  return webSpecSchema.parse({ ...spec, panels: [...spec.panels, ...panels], motions });
}

export function buildPlannerStorageRecipe(input: StorageInput): WebSpec {
  const { name, instanceId: id, templateId, pose, dimensions: { widthMm: width, heightMm: height, depthMm: depth } } = input;
  const { spec } = buildStorageComposition({
    name, blocks: [{ id, name, width, height, depth, ...pose, ...recipe(input) }],
    finishes: { boardMaterial: 'board-oak', backMaterial: 'back-hdf', frontMaterial: 'front-sage', edgeMaterial: 'edge-oak' },
  });
  return templateId === 'base-cargo' ? withBottleShelves(spec, input) : spec;
}
