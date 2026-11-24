import { describe, expect, it } from 'vitest';
import { compileWebModel } from '../src/index.js';
import { buildKitchenLayout, kitchenModuleSchema, kitchenOverviewSchema, kitchenRunHeaderSchema, kitchenRunSchema, validateKitchenRun } from '../src/kitchen-layout.js';
import { compileScene } from '../src/scene.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

function multipleRuns() {
  const overview = kitchenOverviewSchema.parse({ name: 'Угловая кухня с островом',
    assumptions: ['Положение оконной ниши задано предварительно. Артикул светлого кварца согласовать.'],
    plans: [
      { id: 'base', name: 'Подоконная стена', kind: 'lower', purpose: 'Мойка и хранение', origin: [0, 0, 0], yaw: 0,
        length: 2200, height: 900, depth: 630 },
      { id: 'columns', name: 'Стена пеналов', kind: 'tall', purpose: 'Вставки техники и стеклянные верхи', origin: [2200, 0, 0], yaw: 90,
        length: 1000, height: 2450, depth: 600 },
      { id: 'island', name: 'Остров', kind: 'island', purpose: 'Готовка и рабочая поверхность', origin: [520, 0, -1600], yaw: 0,
        length: 1400, height: 900, depth: 820 },
    ] });
  const runs = [{ runId: 'base', plinth: 100, worktop: { materialId: 'worktop-quartz-light-20', thickness: 20,
    windowSill: { start: 160, width: 1240, extraDepth: 105 } }, modules: [
    { id: 'sink', name: 'Секция мойки', kind: 'sink', width: 800, doors: 2, front: 'frame',
      equipment: { kind: 'sink', width: 552, depth: 450, height: 185, cutout: { x: 132, z: 105, width: 520, depth: 424, radius: 12 } } },
    { id: 'drawers', name: 'Ящики', kind: 'drawers', width: 600, drawers: 4, front: 'frame',
      hardware: [{ name: 'Комплекты направляющих BOYARD', quantity: 4 }] },
    { id: 'storage', name: 'Хранение', kind: 'doors', width: 800, doors: 2, shelves: 1 },
  ] }, { runId: 'columns', modules: [
    { id: 'pantry', name: 'Узкий пенал', kind: 'doors', width: 350, zones: [
      { id: 'slide', name: 'Выдвижная колонна', kind: 'pullout', height: 1990 },
      { id: 'display', name: 'Графитовая витрина', kind: 'doors', front: 'glass', lightingK: 3000, height: 460 },
    ] },
    { id: 'oven', name: 'Пенал техники', kind: 'doors', width: 650, zones: [
      { id: 'drawers', name: 'Нижний пенал', kind: 'doors', height: 1330 },
      { id: 'niche', name: 'Ниша духовки', kind: 'appliance', height: 660, equipment: { kind: 'oven', width: 560, height: 600, depth: 520 } },
      { id: 'display', name: 'Вторая витрина', kind: 'doors', front: 'glass', glass: 'clear', height: 460 },
    ] },
  ] }, { runId: 'island', modules: [
    { id: 'hob', name: 'Секция варочной', kind: 'doors', width: 700, equipment: { kind: 'cooktop',
      width: 598, depth: 490, cutout: { x: 67, z: 165, width: 566, depth: 470 } } },
    { id: 'storage', name: 'Закрытое хранение', kind: 'doors', width: 700 },
  ] }];
  return { overview, runs };
}

function oneTower(height: number) {
  return { name: 'Составной шкаф', plans: [{ id: 'wall', kind: 'tall', name: 'Пеналы', length: 650,
    height, depth: 600, origin: [0, 0, 0], yaw: 0, purpose: 'Зонирование по высоте' }] };
}

describe('Композиция кухни по рядам', () => {
  it('отклоняет придуманные каталожные идентификаторы при разборе обзора', () => {
    const { overview } = multipleRuns();
    const bad = kitchenOverviewSchema.safeParse({ ...overview, finishes: {
      boardMaterial: 'Egger_LDSP', edgeMaterial: 'ABS', frontMaterial: 'matte_enamel_RAL',
      topMaterial: 'AVANT_5800', backMaterial: 'oak_veneer_dark',
    } });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(bad.error.issues.map(issue => issue.path.join('.')).sort()).toEqual([
      'finishes.backMaterial', 'finishes.boardMaterial', 'finishes.edgeMaterial', 'finishes.frontMaterial', 'finishes.topMaterial',
    ]);
    expect(kitchenOverviewSchema.safeParse({ ...overview, finishes: { boardMaterial: 'worktop-oak' } }).success).toBe(false);
    expect(kitchenOverviewSchema.parse({ ...overview, finishes: { boardMaterial: 'board-light-laminate-18' },
      assumptions: ['Корпус ЛДСП Egger, столешница AVANT 5800. Точные позиции уточнить.'],
    }).assumptions[0]).toContain('AVANT 5800');
  });

  it('проверяет назначение материала в заголовке, фасаде, ящике и ручке до компиляции ряда', () => {
    const { overview, runs } = multipleRuns();
    const bad = { ...runs[0], worktop: { materialId: 'AVANT_5800' }, finishes: { frontMaterial: 'edge-white' }, modules: [{
      id: 'fixture', name: 'Материалы вложенной детали', width: 2200, kind: 'drawers',
      drawerBox: { materialId: 'back-white', bottomMaterialId: 'metal-brass' },
      handle: { length: 128, centers: 96, projection: 25, barDiameter: 10, postDiameter: 10, materialId: 'board-oak' },
    }] };
    const parsed = kitchenRunSchema.safeParse(bad);
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues.map(issue => issue.path.join('.')).sort()).toEqual([
      'finishes.frontMaterial', 'modules.0.drawerBox.bottomMaterialId', 'modules.0.drawerBox.materialId', 'modules.0.handle.materialId', 'worktop.materialId',
    ]);
    expect(() => validateKitchenRun(overview, bad)).toThrow(expect.objectContaining({ runId: 'base' }));
    const valid = kitchenModuleSchema.parse({ ...bad.modules[0],
      drawerBox: { materialId: 'board-plain-white-15', bottomMaterialId: 'back-white' },
      handle: { ...bad.modules[0].handle, materialId: 'metal-brass' },
    });
    expect(valid.drawerBox?.bottomMaterialId).toBe('back-white');
    expect(valid.handle?.materialId).toBe('metal-brass');
  });

  it('принимает дубли счётчиков, наследует фасад с ручкой и размещает конкретное оборудование один раз', () => {
    const useHardware = { name: 'Направляющие', sku: 'CAT-0217', quantity: 4 };
    const handle = { length: 128, centers: 96, projection: 28, barDiameter: 10, postDiameter: 10 };
    const row = { runId: 'wall', modules: [{ id: 'combo', name: 'Шкаф ящиков и кофемашины', width: 650, kind: 'drawers',
      drawers: 4, shelves: 1, front: 'frame', handle, lightingK: 3000, hardware: [useHardware],
      equipment: { kind: 'coffee-machine', width: 440, height: 270, depth: 360, slideOut: true },
      zones: [
        { id: 'drawers', name: 'Четыре ящика', kind: 'drawers', height: 850, drawers: 4, hardware: [useHardware] },
        { id: 'coffee', name: 'Кофейная ниша', kind: 'open', height: 400 },
        { id: 'display', name: 'Стеклянный верх', kind: 'doors', height: 450, front: 'glass', shelves: 1 },
      ] }] };
    const before = JSON.stringify(row);
    const { spec } = buildKitchenLayout(oneTower(1700), [row]);
    const drawer = spec.modules.find(m => m.id === 'wall-combo-drawers')!;
    expect(drawer.drawers).toBe(4);
    expect(drawer.frontMilling?.count).toBe(1);
    expect(drawer.frontHandle?.centers).toBe(96);
    expect(spec.modules.find(m => m.id === 'wall-combo-display')?.frontHandle).toBeUndefined();
    expect(spec.fittings).toMatchObject([{ sku: 'CAT-0217', quantity: 4, moduleId: drawer.id }]);
    expect(spec.groups?.filter(g => g.id.endsWith('-device')).map(g => g.moduleId)).toEqual(['wall-combo-coffee']);
    expect(spec.groups?.filter(g => g.id.endsWith('-lighting')).map(g => g.moduleId)).toEqual(['wall-combo-display']);
    expect(spec.motions?.find(m => m.id === 'wall-combo-coffee-device')?.tracks[0]).toMatchObject({ type: 'slide' });
    const scene = compileScene(spec);
    expect(scene.panels.filter(p => p.role === 'drawer-front')).toHaveLength(4);
    expect(scene.panels.filter(p => p.materialId === 'front-glass-graphite-6')).toHaveLength(1);
    expect(JSON.stringify(row)).toBe(before);
    const [stack] = row.modules;
    const inherited = { ...stack, zones: stack.zones.map(zone => ({ ...zone, hardware: undefined })) };
    expect(buildKitchenLayout(oneTower(1700), [{ runId: 'wall', modules: [inherited] }]).spec.fittings).toEqual(spec.fittings);
    expect(() => buildKitchenLayout(oneTower(1700), [{ runId: 'wall', modules: [{
      ...stack, hardware: [{ ...useHardware, quantity: 5 }],
    }] }])).toThrow(expect.objectContaining({ moduleId: 'combo', path: 'modules.0.hardware.0.quantity', zoneIds: ['drawers'] }));
  });

  it('дополняет совпадающее оборудование и адресует поле при противоречивой присадке', () => {
    const setup = { id: 'range', name: 'Шкаф техники', kind: 'doors', width: 650, doors: 1,
      equipment: { kind: 'oven', width: 540, height: 425 }, zones: [
        { id: 'closed', name: 'Хранение', kind: 'doors', height: 500 },
        { id: 'appliance', name: 'Духовой шкаф', kind: 'appliance', height: 620, equipment: { kind: 'oven', depth: 500 } },
      ] };
    const layout = (module: unknown) => buildKitchenLayout(oneTower(1120), [{ runId: 'wall', modules: [module] }]);
    const { spec } = layout(setup);
    const body = spec.solids?.find(s => s.id === 'wall-range-appliance-device-box');
    expect(body?.geometry).toMatchObject({ kind: 'extrusion', height: 500 });
    expect(spec.modules.find(m => m.id === 'wall-range-closed')?.doors).toBe(1);
    const zones = [setup.zones[0], { ...setup.zones[1], equipment: { ...setup.zones[1].equipment, height: 430 } }];
    expect(() => layout({ ...setup, zones })).toThrow(expect.objectContaining({
      code: 'MODEL_INVALID', runId: 'wall', moduleId: 'range', field: 'equipment.height', path: 'modules.0.equipment.height',
      relatedPaths: ['modules.0.zones.1.equipment.height'], zoneIds: ['appliance'],
    }));
    expect(() => buildKitchenLayout(oneTower(1670), [{ runId: 'wall', modules: [{ ...setup,
      equipment: { ...setup.equipment, label: 'Другое название' }, zones: [setup.zones[0],
        { ...setup.zones[1], equipment: { ...setup.zones[1].equipment, label: 'Исходный шкаф' } },
        { id: 'spare', name: 'Свободная ниша', kind: 'open', height: 550 },
      ],
    }] }])).toThrow(expect.objectContaining({ path: 'modules.0.equipment.label', zoneIds: ['appliance'] }));
  });

  it('выбирает единственную нишу по монтажному габариту и отклоняет две подходящие ниши', () => {
    const short = { id: 'short', name: 'Нижняя полость', kind: 'open', height: 260 };
    const tall = { id: 'tall', name: 'Высокая ниша', kind: 'open', height: 620 };
    const setup = { id: 'range', name: 'Две ниши', kind: 'open', width: 650,
      equipment: { kind: 'oven', width: 540, height: 425, depth: 500 }, zones: [short, tall] };
    const layout = (module: unknown, height: number) => buildKitchenLayout(oneTower(height), [{ runId: 'wall', modules: [module] }]);
    const { spec } = layout(setup, 880);
    expect(spec.groups?.filter(g => g.id.endsWith('-device')).map(g => g.moduleId)).toEqual(['wall-range-tall']);
    expect(() => layout({ ...setup, zones: [{ ...short, height: 620 }, tall] }, 1240)).toThrow(expect.objectContaining({
      runId: 'wall', moduleId: 'range', field: 'equipment', path: 'modules.0.equipment',
      relatedPaths: ['modules.0.zones.0.equipment', 'modules.0.zones.1.equipment'], zoneIds: ['short', 'tall'],
    }));
  });

  it('принимает суммарное число створок и не угадывает выдачу общего артикула между двумя корпусами', () => {
    const zones = [
      { id: 'a', name: 'Нижние дверцы', kind: 'doors', height: 600, doors: 1 },
      { id: 'b', name: 'Верхние дверцы', kind: 'doors', height: 600, doors: 2 },
    ];
    const combined = { id: 'doors', name: 'Составные секции', kind: 'doors', width: 650, doors: 3, zones };
    const compose = (module: unknown) => buildKitchenLayout(oneTower(1200), [{ runId: 'wall', modules: [module] }]);
    expect(compose(combined).spec.modules.map(m => m.doors)).toEqual([1, 2]);
    expect(() => compose({ ...combined, hardware: [{ name: 'Механизм корпуса', sku: 'TEST-1', quantity: 2 }] }))
      .toThrow(expect.objectContaining({ moduleId: 'doors', path: 'modules.0.hardware.0', zoneIds: ['a', 'b'] }));
  });

  it('оставляет явную полку под чашей мойки при единственной верхней зоне', () => {
    const overview = { name: 'Мойка в верхней зоне', plans: [{ ...oneTower(900).plans[0], kind: 'lower' }] };
    const { spec } = buildKitchenLayout(overview, [{ runId: 'wall', plinth: 80, modules: [{
      id: 'stack', name: 'Шкаф мойки', kind: 'sink', width: 650, shelves: 1,
      equipment: { kind: 'sink', width: 550, depth: 470, height: 165, cutout: { x: 70, z: 75, width: 510, depth: 450 } },
      zones: [
        { id: 'base', name: 'Нижняя секция', kind: 'doors', height: 250, shelves: 0 },
        { id: 'sink', name: 'Секция мойки', kind: 'sink', height: 650, shelves: 1 },
      ],
    }] }]);
    const zone = spec.modules.find(m => m.id === 'wall-stack-sink')!;
    expect(zone.shelves).toBe(1);
    expect(zone.worktopOpenings).toHaveLength(1);
    const scene = compileScene(spec);
    const shelf = scene.panels.find(p => p.moduleId === zone.id && p.role === 'shelf')!;
    const floor = scene.solids!.find(p => p.id.endsWith('-device-floor/solid'))!;
    expect(shelf.max[1]).toBeLessThan(floor.min[1]);
  });

  it('собирает несколько независимых рядов с редактируемыми вырезами, корпусами и стеклом', () => {
    const { overview, runs } = multipleRuns();
    const { spec, text } = buildKitchenLayout(overview, runs);
    expect(spec.modules).toHaveLength(10);
    expect(spec.modules.find(m => m.id === 'columns-pantry-slide')).toMatchObject({ yaw: 90, x: 2200, y: 0, z: 0, width: 350 });
    expect(spec.modules.find(m => m.id === 'columns-oven-niche')).toMatchObject({ yaw: 90, x: 2200, y: 1330, z: -350, doors: 0 });
    expect(spec.modules.some(m => m.name === 'Ящики' && m.drawers === 4)).toBe(true);
    expect(spec.fittings ?? []).toEqual([]);
    expect(text).toContain('Комплекты направляющих BOYARD (4 шт.)');
    expect(text).toContain('Артикул светлого кварца согласовать');
    const { scene, glb, estimate } = compileWebModel(spec);
    expect(scene.motions?.find(motion => motion.id === 'columns-pantry-slide-carriage')?.tracks[0]).toMatchObject({ type: 'slide' });
    const tops = scene.panels.filter(p => p.role === 'countertop');
    expect(tops).toHaveLength(2);
    const main = tops.find(p => p.moduleId === 'base-worktop')!;
    expect(main.min).toEqual([0, 880, 0]);
    expect(main.max).toEqual([2200, 900, 735]);
    expect(main.contours?.[0]).toHaveLength(8);
    expect(main.contours).toHaveLength(2);
    expect(scene.panels.find(p => p.id === 'base-sink/top')?.contours).toHaveLength(2);
    expect(scene.panels.find(p => p.id === 'base-drawers/drawer-0-front')?.milling).toHaveLength(1);
    expect(scene.panels.filter(p => p.materialId.startsWith('front-glass-'))).toHaveLength(2);
    expect(scene.solids?.filter(p => p.materialId === 'metal-aluminum-graphite')).toHaveLength(8);
    const appliances = scene.solids!.filter(p => p.role === 'appliance-envelope');
    expect(appliances.filter(p => p.name.includes('Смотровое стекло'))).toHaveLength(1);
    expect(appliances.filter(p => p.name.includes('Ручка дверцы прибора'))).toHaveLength(1);
    expect(appliances).toHaveLength(14);
    expect(estimate.groups.flatMap(group => group.items).some(l => l.name.includes('Установочный объём техники'))).toBe(false);
    const doc = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
    const glass = doc.materials.find((m: { extras: { materialId: string } }) => m.extras.materialId === 'front-glass-graphite-6');
    expect(glass.alphaMode).toBe('BLEND');
    expect(glass.pbrMetallicRoughness.baseColorFactor[3]).toBe(0.38);
    expect(compileScene(buildKitchenLayout(overview, [...runs].reverse()).spec)).toEqual(scene);
  });

  it('допускает раздельную генерацию заголовка ряда и каждого модуля', () => {
    const { overview, runs } = multipleRuns();
    const { modules, ...header } = runs[0];
    const chunked = { ...kitchenRunHeaderSchema.parse(header), modules: modules.map(module => kitchenModuleSchema.parse(module)) };
    expect(() => validateKitchenRun(overview, chunked)).not.toThrow();
    const { spec } = buildKitchenLayout(overview, [chunked, ...runs.slice(1)]);
    expect(spec.objectEdits).toHaveLength(1);
    expect(spec).toEqual(buildKitchenLayout(overview, runs).spec);
  });

  it('указывает неверный ряд при расхождении габарита, выреза или состава', () => {
    const { overview, runs } = multipleRuns();
    const wrong = { ...runs[0], modules: runs[0].modules.slice(1) };
    expect(() => validateKitchenRun(overview, wrong)).toThrow(expect.objectContaining({ runId: 'base', message: expect.stringContaining('2200') }));
    const oversize = { ...runs[0], modules: [{ ...runs[0].modules[0], equipment: { kind: 'sink', cutout: { x: 10, z: 70, width: 785, depth: 400 } } }, ...runs[0].modules.slice(1)] };
    expect(() => validateKitchenRun(overview, oversize)).toThrow(expect.objectContaining({ runId: 'base', message: expect.stringContaining('вырез') }));
    expect(() => buildKitchenLayout(overview, runs.slice(1))).toThrow(expect.objectContaining({ runId: 'base' }));
  });

  it('проверяет пересечение нескольких рядов в мировых координатах', () => {
    const { overview, runs } = multipleRuns();
    overview.plans[2].origin = [380, 0, 460];
    try {
      buildKitchenLayout(overview, runs);
      throw new Error('Пересечение корпусов не обнаружено');
    } catch (error) {
      expect(error).toMatchObject({ code: 'MODEL_INVALID', message: expect.stringContaining('пересекаются') });
      expect(error).not.toHaveProperty('runId');
    }
  });

  it('сообщает фактически принятые размеры самостоятельной навесной секции', () => {
    const { spec, text } = buildKitchenLayout({ name: 'Навесная зона', plans: [
      { id: 'wall', kind: 'upper', name: 'Верхний ряд', origin: [260, 1510, 610], yaw: 180, purpose: 'Подъёмные фасады и посуда' },
    ] }, [{ runId: 'wall', modules: [{ id: 'single', name: 'Подъёмная створка', width: 550, kind: 'doors', front: 'lift' }] }]);
    expect(text).toContain('720 мм');
    expect(text).toContain('340 мм');
    const scene = compileScene(spec);
    const motion = scene.motions?.find(m => m.id === 'wall-single-lift-1');
    expect(motion?.tracks[0]).toMatchObject({ type: 'hinge', axis: [-1, 0, 0], angleDegrees: 90 });
    expect(scene.bounds.min).toEqual([-290, 1510, 270]);
    expect(scene.bounds.max).toEqual([260, 2230, 610]);
  });

  it('сохраняет реальную толщину, повёрнутый переход столешницы и ящики под верхней зоной варочной', () => {
    const { spec } = buildKitchenLayout({ name: 'Ряд вдоль стены', plans: [
      { id: 'wall', name: 'Кухонный ряд', kind: 'lower', purpose: 'Ящики и варочная под окном', origin: [220, 0, -160], yaw: 270,
        length: 850, height: 900, depth: 640 },
    ] }, [{ runId: 'wall', worktop: { thickness: 31, windowSill: { start: 150, width: 400, extraDepth: 110 } }, modules: [
      { id: 'cook', name: 'Стол под варочную', kind: 'doors', width: 850, zones: [
        { id: 'drawers', name: 'Нижние ящики', kind: 'drawers', height: 750, drawers: 3 },
        { id: 'hob', name: 'Монтажный пояс варочной', kind: 'open', height: 150,
          equipment: { kind: 'cooktop', height: 60, cutout: { x: 135, z: 110, width: 560, depth: 490 } } },
      ] },
    ] }]);
    const scene = compileScene(spec);
    const top = scene.panels.find(p => p.role === 'countertop')!;
    expect(top.min).toEqual([-530, 869, -160]);
    expect(top.max).toEqual([220, 900, 690]);
    expect(top.materialId).toBe('worktop-quartz-light');
    expect(top.contours).toHaveLength(2);
    expect(scene.panels.filter(p => p.role === 'drawer-front')).toHaveLength(3);
    const housing = scene.solids?.find(p => p.id.endsWith('-housing/solid'))!;
    expect(housing.min[1]).toBeCloseTo(840, 7);
    expect(housing.max[1]).toBeCloseTo(900, 7);
  });

  it('оставляет полные допущения в тексте при ограничении длины WebSpec', () => {
    const { overview, runs } = multipleRuns();
    overview.assumptions = Array.from({ length: 20 }, (_, i) => `Уточнение ${i + 1}. ${'Проверить размер после обмера. '.repeat(8)}`);
    const { spec, text } = buildKitchenLayout(overview, runs);
    expect(spec.assumptions.length).toBeLessThanOrEqual(20);
    expect(spec.assumptions.at(-1)).toContain('Полный список');
    expect(text).toContain('Уточнение 20.');
    expect(text).toContain('монтажная высота под столешницей');
  });

  it.skipIf(!hasB3dExporter)('записывает в B3D отдельное стекло и сквозные вырезы столешниц', () => {
    const { overview, runs } = multipleRuns();
    const { spec } = buildKitchenLayout(overview, runs);
    const objects = exportB3dForTest(compileScene(spec));
    const pane = objects.find(p => child(p, 'Mat')?.value === 'Стекло графитовое 6 мм')!;
    expect(child(pane, 'Type').value).toBe(4002);
    expect(child(pane, 'Thick').value).toBe(6);
    expect(objects.filter(p => child(p, 'Mat')?.value === 'Алюминиевый профиль, графит')).toHaveLength(8);
    const worktops = objects.filter(p => child(p, 'Mat')?.value === 'Кварцевый агломерат светлый 20 мм');
    expect(worktops).toHaveLength(2);
    expect(worktops.every(p => (child(p, 'Contour').value as Buffer).readUInt32LE(0) > 4)).toBe(true);
  });
});
