import { describe, expect, it } from 'vitest';
import { solvePlannerKitchen } from '../src/planner-kitchen-layout.js';
import type { PlannerKitchenIntent } from '../src/planner-kitchen-contract.js';
import { buildPlannerScene } from '../src/planner-layout.js';
import type { PlannerRoom, PlannerSnapshot } from '../src/planner-room-schema.js';

const room: PlannerRoom = { widthMm: 4000, depthMm: 3000, heightMm: 2800, wallThicknessMm: 100, openings: [] };
const snapshot = (value: PlannerRoom = room): PlannerSnapshot => ({ schemaVersion: 1, room: value });
const door = { templateId: 'base-door' } as const;
const sink = { templateId: 'sink-base', widthMm: 800 } as const;
const draw = { templateId: 'base-drawers' } as const;

describe('Расчёт кухни из каталожных блоков', () => {
  it('заполняет прямой ряд точно, сохраняя заказанные роли и фиксированную ширину', () => {
    const intent: PlannerKitchenIntent = { shape: 'straight', legs: [
      { wall: 'back', lengthMm: 2400, offsetMm: 150, roles: [sink, draw, door] },
    ] };
    const current: PlannerSnapshot = { ...snapshot(), blocks: [{
      id: 'kitchen-1-floor-1', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 },
      wall: 'back', offsetMm: 90, elevationMm: 0,
    }] };
    const before = structuredClone(current);
    const result = solvePlannerKitchen('Кухня', current, intent);
    expect(result.legs).toEqual([{ wall: 'back', lengthMm: 2400, offsetMm: 150, reservedMm: 0 }]);
    expect(result.blocks.map(block => [block.templateId, block.dimensions.widthMm, block.offsetMm]))
      .toEqual([['sink-base', 800, 150], ['base-drawers', 900, 950], ['base-door', 700, 1850]]);
    expect(result.blocks.every(block => block.templateVersion === 1 && block.id !== current.blocks![0].id)).toBe(true);
    expect(solvePlannerKitchen('Кухня', current, intent)).toEqual(result);
    expect(current).toEqual(before);
  });

  it('ищет первый свободный отступ у проёма и сохраняет дробные миллиметры', () => {
    const withOpenings: PlannerRoom = { ...room, openings: [
      { id: 'door', wall: 'back', kind: 'door', offsetMm: 0, widthMm: 800.3, bottomMm: 0, heightMm: 2100 },
      { id: 'window', wall: 'back', kind: 'window', offsetMm: 900, widthMm: 900, bottomMm: 1000, heightMm: 1000 },
    ] };
    const leg = { wall: 'back', lengthMm: 1120.5,
      roles: [{ ...door, widthMm: 520.2 }, { ...door, widthMm: 600.3 }] } as const;
    const result = solvePlannerKitchen('Кухня', snapshot(withOpenings), {
      shape: 'straight', legs: [{ ...leg, roles: [...leg.roles] }],
    });
    expect(result.legs[0].offsetMm).toBe(800.3);
    expect(result.blocks.map(block => block.offsetMm)).toEqual([800.3, 1320.5]);
    expect(() => solvePlannerKitchen('Кухня', snapshot(withOpenings), {
      shape: 'straight', legs: [{ ...leg, roles: [...leg.roles], offsetMm: 800.2 }],
    })).toThrow(/проём/iu);
  });

  it('добавляет допустимый нижний блок, а слишком узкий остаток отклоняет', () => {
    const intent = (lengthMm: number): PlannerKitchenIntent => ({
      shape: 'straight', legs: [{ wall: 'back', lengthMm, roles: [sink] }],
    });
    const result = solvePlannerKitchen('Кухня', snapshot(), intent(1200));
    expect(result.blocks.map(block => [block.templateId, block.dimensions.widthMm]))
      .toEqual([['sink-base', 800], ['base-door', 400]]);
    expect(() => solvePlannerKitchen('Кухня', snapshot(), intent(1000))).toThrow(/длин|остат|габарит/iu);
    expect(() => solvePlannerKitchen('Кухня', snapshot(), intent(4400))).toThrow(/стен/iu);
  });

  it('заполняет предельный ряд 30 000 мм без выхода за границы модулей', () => {
    const wide = snapshot({ ...room, widthMm: 32_000 });
    const intent = (lengthMm: number): PlannerKitchenIntent => ({
      shape: 'straight', legs: [{ wall: 'back', lengthMm, roles: [door] }],
    });
    const result = solvePlannerKitchen('Кухня', wide, intent(30_000));
    expect(result.legs[0].lengthMm).toBe(30_000);
    expect(result.blocks).toHaveLength(25);
    expect(result.blocks.every(block => block.dimensions.widthMm === 1200)).toBe(true);
    const last = result.blocks.at(-1)!;
    expect(last.offsetMm + last.dimensions.widthMm).toBe(30_000);
    expect(() => solvePlannerKitchen('Кухня', wide, intent(30_001))).toThrow(/длин/iu);
  });

  it.each([
    ['right', 2600, 3400, 620, 620],
    ['left', 0, 0, 1180, 1780],
  ] as const)('стыкует Г-образную кухню по стене %s с сохранением порядка от угла', (wall, through, nearest, returnStart, returnNearest) => {
    const result = solvePlannerKitchen('Кухня', snapshot(), { shape: 'corner', legs: [
      { wall: 'back', lengthMm: 1400, roles: [{ ...draw, widthMm: 600 }, sink] },
      { wall, lengthMm: 1820, roles: [{ ...door, widthMm: 600 }, { ...draw, widthMm: 600 }] },
    ] });
    expect(result.legs).toEqual([
      { wall: 'back', lengthMm: 1400, offsetMm: through, reservedMm: 0 },
      { wall, lengthMm: 1820, offsetMm: returnStart, reservedMm: 620 },
    ]);
    expect(result.blocks[0].offsetMm).toBe(nearest);
    expect(result.blocks[2].offsetMm).toBe(returnNearest);
    const scene = buildPlannerScene('Кухня', { ...snapshot(), blocks: result.blocks });
    expect(scene.panels.filter(part => part.role === 'countertop')).toHaveLength(2);
  });

  it('не двигает угол при препятствии и не принимает разорванный или закрытый добором угол', () => {
    const intent: PlannerKitchenIntent = { shape: 'corner', legs: [
      { wall: 'back', lengthMm: 1400, roles: [door, sink] },
      { wall: 'right', lengthMm: 1820, roles: [door, draw] },
    ] };
    const withWindow: PlannerRoom = { ...room, openings: [
      { id: 'window', wall: 'right', kind: 'window', offsetMm: 650, widthMm: 400, bottomMm: 800, heightMm: 700 },
    ] };
    expect(() => solvePlannerKitchen('Кухня', snapshot(withWindow), intent)).toThrow(/проём/iu);
    expect(() => solvePlannerKitchen('Кухня', snapshot(), {
      ...intent, legs: [intent.legs[0], { ...intent.legs[1], wall: 'front' }],
    })).toThrow(/смеж|угол/iu);
    expect(() => solvePlannerKitchen('Кухня', snapshot(), {
      ...intent, legs: [{ ...intent.legs[0], roles: [{ templateId: 'corner-filler' }, door, sink] }, intent.legs[1]],
    })).toThrow(/нижн|угол/iu);
    expect(() => solvePlannerKitchen('Кухня', snapshot(), {
      ...intent, legs: [intent.legs[0], { ...intent.legs[1], offsetMm: 680 }],
    })).toThrow(/угол|отступ/iu);
  });

  it('выбирает места навесных шкафов мимо пенала и окна с учётом размеров нижнего ряда', () => {
    const window: PlannerRoom = { ...room, openings: [
      { id: 'window', wall: 'back', kind: 'window', offsetMm: 1200, widthMm: 600, bottomMm: 1100, heightMm: 1300 },
    ] };
    const result = solvePlannerKitchen('Кухня', snapshot(window), {
      shape: 'straight', lowerHeightMm: 950, lowerDepthMm: 600,
      legs: [{ wall: 'back', lengthMm: 2400, offsetMm: 0, upperCount: 2, roles: [
        { templateId: 'tall-pantry', widthMm: 600 },
        { ...door, widthMm: 600 }, { ...door, widthMm: 600 }, { ...door, widthMm: 600 },
      ] }],
    });
    expect(result.blocks[0].dimensions).toEqual({ widthMm: 600, heightMm: 2400, depthMm: 620 });
    expect(result.blocks[1].dimensions).toEqual({ widthMm: 600, heightMm: 950, depthMm: 600 });
    expect(result.blocks.filter(block => block.templateId === 'wall-door').map(block => [block.offsetMm, block.elevationMm]))
      .toEqual([[600, 1500], [1800, 1500]]);
    expect(() => solvePlannerKitchen('Кухня', snapshot(), {
      shape: 'straight', lowerDepthMm: 500, legs: [{ wall: 'back', lengthMm: 800, roles: [sink] }],
    })).toThrow(/глубин/iu);
  });

  it('сдвигает свободный нижний ряд, когда только так помещаются запрошенные верхние шкафы', () => {
    const withWindow: PlannerRoom = { ...room, openings: [
      { id: 'window', wall: 'back', kind: 'window', offsetMm: 0, widthMm: 2400, bottomMm: 1200, heightMm: 1200 },
    ] };
    const leg = { wall: 'back', lengthMm: 2400, roles: [door, draw, sink], upperCount: 1 } as const;
    const result = solvePlannerKitchen('Кухня', snapshot(withWindow), {
      shape: 'straight', legs: [{ ...leg, roles: [...leg.roles] }],
    });
    expect(result.legs[0].offsetMm).toBe(300);
    expect(result.blocks.find(item => item.templateId === 'wall-door')).toMatchObject({
      offsetMm: 2400, dimensions: { widthMm: 300 },
    });
    expect(() => solvePlannerKitchen('Кухня', snapshot(withWindow), {
      shape: 'straight', legs: [{ ...leg, roles: [...leg.roles], offsetMm: 0 }],
    })).toThrow(/навесн/iu);
  });

  it('учитывает глубокий шкаф за добором и проверяет физическое примыкание плеч', () => {
    const shape = (fillerWidth: number): PlannerKitchenIntent => ({
      shape: 'corner', lowerDepthMm: 500, legs: [
        { wall: 'back', lengthMm: 1300, roles: [
          { ...door, widthMm: 300 }, { templateId: 'tall-pantry', widthMm: 400 }, { ...door, widthMm: 600 },
        ] },
        { wall: 'right', lengthMm: 1100 + fillerWidth, roles: [{ templateId: 'corner-filler', widthMm: fillerWidth },
          { ...door, widthMm: 600 }] },
      ],
    });
    const result = solvePlannerKitchen('Кухня', snapshot(), shape(120));
    expect(result.legs[1].reservedMm).toBe(500);
    expect(result.blocks.slice(3).map(block => block.offsetMm)).toEqual([500, 620]);
    expect(() => solvePlannerKitchen('Кухня', snapshot(), shape(100))).toThrow(/угол|длин|габарит/iu);
  });
});
