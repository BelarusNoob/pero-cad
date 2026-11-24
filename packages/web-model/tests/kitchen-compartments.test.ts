import { describe, expect, it, vi } from 'vitest';
import { compactCompartmentsSchema, moduleFromCompartments } from '../src/kitchen-compartments.js';
import { buildKitchenLayout } from '../src/kitchen-layout.js';
import { compileScene } from '../src/scene.js';

const slot = { id: 'tower', name: 'Пенал для техники', width: 650 };
const appliance = { id: 'coffee', name: 'Ниша кофемашины', kind: 'appliance' as const, height: 410,
  equipment: 'coffee-machine' as const, slideOut: true };
const doors = { id: 'display', name: 'Витрина', kind: 'doors' as const, height: 390, doors: 1,
  shelves: 1, glass: 'graphite' as const };
const planning = (height: number) => ({ name: 'Пенал', plans: [{ id: 'wall', name: 'Стена', kind: 'tall',
  origin: [0, 0, 0], yaw: 0, length: 650, height, depth: 600, purpose: 'Хранение и техника' }] });

describe('Компактные секции шкафа', () => {
  it('переносит проверенное оборудование в одиночный модуль и сохраняет его посадочные размеры', () => {
    const equipment = { kind: 'coffee-machine' as const, label: 'Встроенная кофемашина', width: 440, height: 280, depth: 370 };
    const { parts } = compactCompartmentsSchema.parse({ parts: [appliance] });
    const module = moduleFromCompartments({ ...slot, height: 410, depth: 600, equipment }, parts);
    expect(module).toMatchObject({ ...slot, height: 410, depth: 600, kind: 'appliance', equipment: { ...equipment, slideOut: true } });
    expect(module).not.toHaveProperty('zones');
    expect(module).not.toHaveProperty('doors');
    const { spec } = buildKitchenLayout(planning(410), [{ runId: 'wall', plinth: 0, modules: [module] }]);
    expect(spec.motions).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'wall-tower-device' })]));
    expect(spec.solids?.some(solid => solid.id === 'wall-tower-device-box')).toBe(true);
  });

  it('собирает секции снизу вверх, передаёт габарит и отделку через корень и оставляет механизмы в зонах', () => {
    const { parts } = compactCompartmentsSchema.parse({ parts: [
      { id: 'storage', name: 'Выдвижная колонна', kind: 'pullout', height: 950, trays: 3, front: 'frame' }, appliance, doors,
    ] });
    const dimensions = { height: 1750, depth: 600, finishes: { boardMaterial: 'board-light-laminate-18' } };
    const module = moduleFromCompartments({ ...slot, ...dimensions }, parts);
    expect(module).toMatchObject({ ...slot, ...dimensions, zones: [
      { id: 'storage', height: 950, shelves: 3, front: 'frame' },
      { id: 'coffee', height: 410, equipment: { kind: 'coffee-machine', slideOut: true } },
      { id: 'display', height: 390, front: 'glass', glass: 'graphite', doors: 1 },
    ] });
    for (const field of ['front', 'glass', 'doors', 'shelves', 'equipment']) expect(module).not.toHaveProperty(field);
    for (const section of module.zones!) {
      for (const field of ['width', 'depth', 'finishes']) expect(section).not.toHaveProperty(field);
    }
    const { spec } = buildKitchenLayout(planning(1750), [{ runId: 'wall', modules: [module] }]);
    expect(spec.modules.map(({ id, y }) => [id, y])).toEqual([
      ['wall-tower-storage', 0], ['wall-tower-coffee', 950], ['wall-tower-display', 1360],
    ]);
    const scene = compileScene(spec);
    expect(scene.motions?.map(motion => motion.id)).toEqual(expect.arrayContaining(['wall-tower-storage-carriage', 'wall-tower-coffee-device']));
    expect(scene.panels.some(panel => panel.moduleId === 'wall-tower-display' && panel.materialId === 'front-glass-graphite-6')).toBe(true);
  });

  it('помечает неизвестные высоту и глубину как эскизные и проверяет подтверждённую высоту', () => {
    const note = vi.fn();
    const module = moduleFromCompartments(slot, [appliance, doors], note);
    expect(module.height).toBe(800);
    expect(module).not.toHaveProperty('depth');
    expect(note.mock.calls.map(call => call[0])).toEqual([
      expect.stringMatching(/эскизная высота 800 мм/u), expect.stringMatching(/Глубина.*для эскиза/u),
    ]);
    expect(() => moduleFromCompartments({ ...slot, height: 802 }, [appliance, doors]))
      .toThrow('сумма высот зон 800 мм, высота шкафа 802 мм');
  });

  it('принимает лишь непустой ограниченный перечень уникальных зон с согласованными полями', () => {
    const parse = (parts: unknown[]) => compactCompartmentsSchema.safeParse({ parts }).success;
    expect(parse([])).toBe(false);
    expect(parse(Array.from({ length: 9 }, (_, i) => ({ ...doors, id: `d${i}` })))).toBe(false);
    expect(parse([doors, { ...appliance, id: doors.id }])).toBe(false);
    expect(parse([{ ...doors, front: 'lift' }])).toBe(false);
    expect(parse([{ ...doors, front: 'lift', glass: undefined }])).toBe(true);
    expect(parse([{ ...appliance, height: 99 }])).toBe(false);
    expect(parse([{ ...appliance, equipment: 'hob' }])).toBe(false);
    expect(parse([{ ...appliance, equipment: { kind: 'oven', width: 550 } }])).toBe(false);
    expect(parse([{ ...appliance, cutout: { width: 550 }, doors: 1 }])).toBe(false);
    expect(parse([{ id: 'drawer', name: 'Ящики', height: 400, kind: 'drawers', drawers: 0 }])).toBe(false);
  });

  it('отклоняет пустую нишу, подмену и неоднозначное дублирование известной техники', () => {
    const expected = { ...slot, equipment: { kind: 'coffee-machine' as const, slideOut: true } };
    expect(() => moduleFromCompartments(expected, [{ id: 'niche', name: 'Ниша', kind: 'open', height: 410 }]))
      .toThrow('отсутствует заявленная техника');
    expect(() => moduleFromCompartments(expected, [{ ...appliance, equipment: 'oven' }])).toThrow('отсутствует заявленная техника');
    expect(() => moduleFromCompartments(expected, [appliance, { ...appliance, id: 'another' }]))
      .toThrow('должна относиться к одной зоне');
    expect(() => moduleFromCompartments(expected, [{ ...appliance, slideOut: false }])).toThrow('отличается от заявленного');
  });

  it('сохраняет ранее заданный вырез варочной панели в подходящей верхней зоне', () => {
    const equipment = { kind: 'cooktop' as const, cutout: { x: 75, z: 65, width: 480, depth: 360, radius: 8 } };
    const drawers = { id: 'drawers', kind: 'drawers' as const, name: 'Два нижних ящика', height: 510, drawers: 2 };
    const top = { id: 'hob', kind: 'open' as const, name: 'Варочная панель', height: 390 };
    const module = moduleFromCompartments({ ...slot, height: 900, equipment }, [drawers, top]);
    expect(module.zones?.map(section => section.equipment)).toEqual([undefined, equipment]);
    expect(() => moduleFromCompartments({ ...slot, height: 900, equipment }, [top, drawers]))
      .toThrow('нужна свободная верхняя зона');
  });
});
