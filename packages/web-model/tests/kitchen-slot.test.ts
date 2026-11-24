import { describe, expect, it } from 'vitest';
import { compileWebModel } from '../src/index.js';
import { buildKitchenLayout } from '../src/kitchen-layout.js';
import { resolveKitchenSlot, type KitchenSlot, type KitchenSlotPlan } from '../src/kitchen-slot.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const compactCoffee: KitchenSlot = {
  id: 'coffee', name: 'Колонна с кофемашиной', kind: 'appliance', width: 600, depth: 600, height: 2400,
  purpose: 'Выдвижная секция-полка под кофемашину в нижней части, ниша техники в верхней части корпуса. Фасады в шпоне, ручку-профиль уточнить.',
};
const tall: KitchenSlotPlan = { kind: 'tall', height: 2400, depth: 600, plinth: 100, worktop: null };
const lower: KitchenSlotPlan = { kind: 'lower', height: 720, depth: 620, plinth: 100 };

function fromSlot(slot: KitchenSlot, plan = tall, brief = '') {
  const resolved = resolveKitchenSlot(slot, plan, brief);
  if (!resolved) throw new Error(`No deterministic module for ${slot.name}`);
  const { worktop, plinth, finishes, assumptions, ...placement } = plan;
  const result = buildKitchenLayout({ name: 'Проверка ведомости шкафов', plans: [
    { ...placement, name: 'Ряд с техникой', id: 'wall', origin: [200, 0, 850], yaw: 90,
      length: slot.width, height: slot.height ?? plan.height, depth: slot.depth ?? plan.depth, purpose: 'Монтаж техники' },
  ] }, [{ runId: 'wall', worktop, plinth, finishes, modules: [resolved.module], assumptions: [...assumptions ?? [], ...resolved.assumptions] }]);
  return { ...resolved, ...result, ...compileWebModel(result.spec) };
}

describe('Сборка шкафа из краткой ведомости', () => {
  it('собирает колонну кофемашины с отдельной верхней нишей, фасадами и выкатной полкой', () => {
    const { module, assumptions, scene, glb } = fromSlot(compactCoffee);
    expect(module.width).toBe(600);
    expect(module.zones?.map(zone => zone.kind)).toEqual(['doors', 'appliance', 'open', 'doors']);
    expect(module.zones?.reduce((height, zone) => height + zone.height, 0)).toBe(2400);
    const bay = module.zones?.[1];
    expect(bay?.equipment).toMatchObject({ kind: 'coffee-machine', slideOut: true });
    expect(bay?.equipment).not.toHaveProperty('height');
    expect(assumptions.join(' ')).toContain('для эскиза');
    expect(scene.panels.filter(p => p.role === 'front').map(p => p.moduleId)).toEqual(['wall-coffee-base', 'wall-coffee-top']);
    expect(scene.solids?.some(s => s.role === 'handle')).toBe(false);
    const movingPart = scene.panels.find(p => p.id.includes('device-tray'))!;
    expect(movingPart).toMatchObject({ role: 'shelf', groupId: 'wall-coffee-niche-device' });
    expect(movingPart.max[1] - movingPart.min[1]).toBeCloseTo(18, 5);
    const device = scene.solids?.find(s => s.role === 'appliance-envelope');
    expect(device?.min[1]).toBeCloseTo(movingPart.max[1], 5);
    const motion = scene.motions?.find(m => m.id === 'wall-coffee-niche-device');
    expect(motion?.tracks).toEqual([{ type: 'slide', offset: [expect.any(Number), 0, 0], partIds: [device?.id, movingPart.id] }]);
    if (motion?.tracks[0].type === 'slide') expect(motion.tracks[0].offset[0]).toBeLessThan(0);
    const doc = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
    expect(doc.nodes).toEqual(expect.arrayContaining([expect.objectContaining({ extras: expect.objectContaining({ partId: movingPart.id }) })]));
  });

  it('различает одну выкатную полку и стационарную, сохраняет известные размеры и снимает ошибочный вырез', () => {
    const measured = { width: 560, height: 450, depth: 550 };
    const slot: KitchenSlot = { ...compactCoffee, shelves: 1, equipment: { kind: 'coffee-machine', ...measured,
      cutout: { x: 20, z: 0, width: 560, depth: 550 } },
      hardware: [{ name: 'Комплект направляющих по спецификации', quantity: 1, sku: 'RAILS-125' }] };
    const unchanged = JSON.stringify(slot);
    const { module, spec, scene } = fromSlot(slot);
    const bay = module.zones?.find(zone => zone.equipment);
    expect(bay?.equipment).toEqual({ kind: 'coffee-machine', slideOut: true, ...measured });
    expect(bay).not.toHaveProperty('shelves');
    expect(scene.panels.filter(p => p.role === 'shelf')).toHaveLength(1);
    expect(spec.fittings).toEqual([expect.objectContaining({ sku: 'RAILS-125', quantity: 1 })]);
    expect(scene.panels.some(p => p.role === 'countertop')).toBe(false);
    expect(JSON.stringify(slot)).toBe(unchanged);
    const stationary = fromSlot({ ...slot, purpose: `${slot.purpose} Отдельная стационарная полка в секции хранения.` });
    expect(stationary.scene.panels.filter(p => p.role === 'shelf')).toHaveLength(2);
  });

  it('берёт паспортный размер из прямого указания с размерным порядком и единицами', () => {
    const resolved = fromSlot(compactCoffee, tall, [
      'Шкаф для мойки: ширина 910 мм.',
      'Кофемашина (Ш×Г×В): 54 × 51 × 38 см.',
      'Пенал духовки: высота шкафа 2500 мм.',
    ].join('\n'));
    expect(resolved.module.zones?.find(zone => zone.equipment)?.equipment).toMatchObject({ width: 540, height: 380, depth: 510 });
    const appliance = resolved.scene.solids?.find(s => s.role === 'appliance-envelope');
    expect(appliance!.max[1] - appliance!.min[1]).toBeCloseTo(380, 6);
    expect(resolveKitchenSlot(compactCoffee, tall, 'Кофемашина: высота 400 мм.\nКофемашина: высота 450 мм.')).toBeUndefined();
  });

  it.each([
    ['Пенал духовки', 'Ниша под духовой шкаф', 'oven'],
    ['Секция под СВЧ', 'Монтаж микроволновой печи', 'microwave'],
    ['Отсек ПММ', 'Встраиваемая посудомоечная машина', 'dishwasher'],
    ['Шкаф холодильника', 'Встраиваемый холодильник', 'refrigerator'],
  ] as const)('строит монтажную нишу по назначению «%s»', (name, purpose, deviceKind) => {
    const plan = deviceKind === 'refrigerator' ? tall : lower;
    const { module, scene } = fromSlot({ id: 'equipment', name, purpose, width: 630 }, plan);
    expect((module.equipment ?? module.zones?.find(zone => zone.equipment)?.equipment)?.kind).toBe(deviceKind);
    expect(scene.solids?.some(s => s.role === 'appliance-envelope')).toBe(true);
  });

  it.each([['Тумба под мойку', 'sink'], ['Тумба под варочную поверхность', 'cooktop']] as const)(
    'сохраняет явно заданный вырез столешницы для «%s»', (name, kind) => {
      const cutout = { x: 170, z: 120, width: 560, depth: 400, radius: 10 };
      const { module, spec } = fromSlot({ id: 'top', name, purpose: 'Монтаж по заданному вырезу', width: 900,
        equipment: { kind, cutout } }, lower);
      expect(module.equipment?.cutout).toEqual(cutout);
      expect(spec.modules[0].worktopOpenings).toEqual([cutout]);
    },
  );

  it('создаёт подъёмный фасад только на отдельной зоне выше выкатной полки', () => {
    const { module, scene } = fromSlot(compactCoffee, { ...tall,
      assumptions: ['Подъёмный фасад размещён над выдвижной секцией под кофемашину.'] });
    const lift = module.zones?.find(z => z.front === 'lift');
    expect(lift).toMatchObject({ doors: 1, shelves: 0 });
    expect(scene.motions?.some(m => m.tracks.some(t => t.type === 'hinge' && t.axis[1] === 0 && t.angleDegrees === 90))).toBe(true);
    expect(scene.motions?.some(m => m.tracks.some(t => t.type === 'slide'))).toBe(true);
  });

  it('оставляет явные специальные операции, несколько приборов и неизвестное назначение полному конструктору', () => {
    expect(resolveKitchenSlot({ ...compactCoffee, purpose: 'Ниши под духовку и кофемашину' }, tall, '')).toBeUndefined();
    expect(resolveKitchenSlot({ ...compactCoffee, purpose: 'Кофемашина и второй прибор' }, tall, '')).toBeUndefined();
    expect(resolveKitchenSlot(compactCoffee, tall, 'Колонна с кофемашиной: просверлить отверстие Ø60 в выкатной полке.')).toBeUndefined();
    expect(resolveKitchenSlot({ ...compactCoffee, name: 'Пенал', purpose: 'Место под невыбранную технику' }, tall, 'Мойка в другом ряду.')).toBeUndefined();
    expect(resolveKitchenSlot({ ...compactCoffee, form: 'detailed' }, tall, '')).toBeUndefined();
    expect(resolveKitchenSlot({ ...compactCoffee, equipment: { kind: 'coffee-machine' } }, tall, 'Кофемашина не нужна.')).toBeUndefined();
    expect(resolveKitchenSlot({ id: 'top', name: 'Тумба под варочную', purpose: 'Вырез по заданному шаблону', width: 900 }, lower, '')).toBeUndefined();
  });

  it('не переносит технику соседнего шкафа и сохраняет параметры обычного модуля', () => {
    const fixture: KitchenSlot = { id: 'storage', name: 'Пенал с фасадами', kind: 'doors', width: 650, shelves: 4, doors: 2,
      purpose: 'Распашные фасады и полки рядом с холодильником.', overlayPull: true };
    const { module, assumptions } = fromSlot(fixture, tall, 'Ниша: посудомойка.\nКолонна: духовой шкаф.');
    expect(module).toMatchObject({ kind: 'doors', doors: 2, shelves: 4, width: 650, handle: { length: 128 } });
    expect(module.equipment).toBeUndefined();
    expect(assumptions).toHaveLength(1);
    expect(fromSlot({ id: 'pull', name: 'Высокий шкаф', width: 350, purpose: 'Выдвижная высокая колонна, три лотка.', shelves: 3 })
      .module).toMatchObject({ kind: 'pullout', shelves: 3 });
  });

  it('принимает прямое описание через идентификатор слота', () => {
    const slot: KitchenSlot = { id: 'cup', name: 'Кухонный пенал', kind: 'appliance', purpose: 'Монтажный отсек', width: 660 };
    const { module } = fromSlot(slot, tall, 'cup: Кофемашина: ширина 430 мм, высота 365 мм, глубина 475 мм, выкатная полка.');
    expect(module.zones?.find(z => z.equipment)?.equipment).toMatchObject({ kind: 'coffee-machine', width: 430, height: 365, depth: 475, slideOut: true });
  });

  it('сохраняет явное число ящиков и положение единственной верхней ниши', () => {
    const drawers = fromSlot({ id: 'drawers', name: 'Обычная тумба', width: 630, purpose: 'Два выдвижных ящика.' }, lower);
    expect(drawers.module.drawers).toBe(2);
    expect(drawers.scene.panels.filter(p => p.role === 'drawer-front')).toHaveLength(2);
    const coffee = fromSlot({ ...compactCoffee, purpose: 'В верхней нише — выкатная полка с кофемашиной.' });
    expect(coffee.module.zones?.map(zone => zone.kind)).toEqual(['doors', 'appliance', 'doors']);
    expect(coffee.scene.solids?.find(s => s.role === 'appliance-envelope')?.min[1]).toBeGreaterThan(1200);
  });

  it.skipIf(!hasB3dExporter)('экспортирует реальную полку, фасады и объём прибора в нативный B3D', () => {
    const { scene } = fromSlot(compactCoffee);
    const objects = exportB3dForTest(scene);
    const shelf = objects.find(object => String(child(object, 'Name')?.value).endsWith('Выкатная полка'));
    const device = objects.find(object => String(child(object, 'Name')?.value).endsWith('Условный монтажный габарит'));
    expect(child(shelf!, 'Thick').value).toBe(18);
    expect(child(device!, 'Type').value).toBe(2004);
    expect(objects.filter(object => /Фасад \d+/u.test(String(child(object, 'Name')?.value)))).toHaveLength(2);
  });
});
