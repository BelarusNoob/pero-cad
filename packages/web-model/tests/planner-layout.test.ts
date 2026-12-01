import { describe, expect, it } from 'vitest';
import { makeGlb } from '../src/glb.js';
import { buildPlannerScene, plannerBlockPlacement, plannerBlocksSchema } from '../src/planner-layout.js';
import type { PlannerBlockInstance } from '../src/planner-layout-types.js';
import { buildRoomScene, roomContextId } from '../src/planner-room.js';
import type { PlannerRoom, PlannerSnapshot } from '../src/planner-room.js';
import type { Scene, Vec3 } from '../src/spec.js';
import { verifyGlbParts } from '../src/verify-glb.js';

const room: PlannerRoom = { widthMm: 4000, depthMm: 3000, heightMm: 2800, wallThicknessMm: 100, openings: [] };
const closed = { widthMm: 600, heightMm: 900, depthMm: 620 };

function block(id: string, wall: PlannerBlockInstance['wall'], offsetMm: number,
  extra: Partial<PlannerBlockInstance> = {}): PlannerBlockInstance {
  return { id, wall, offsetMm, templateId: 'base-door', templateVersion: 1,
    dimensions: { ...closed }, elevationMm: 0, ...extra };
}
function snapshot(blocks?: PlannerBlockInstance[], inRoom = room): PlannerSnapshot {
  return { schemaVersion: 1, room: inRoom, blocks };
}
function boundsOf(scene: Scene, moduleId: string): { min: Vec3; max: Vec3 } {
  const parts = [...scene.panels, ...(scene.solids ?? [])].filter(item => item.moduleId === moduleId);
  return {
    min: [0, 1, 2].map(axis => Math.min(...parts.map(item => item.min[axis]))) as Vec3,
    max: [0, 1, 2].map(axis => Math.max(...parts.map(item => item.max[axis]))) as Vec3,
  };
}

describe('Размещение кухонных блоков в помещении', () => {
  it('сохраняет прежнюю сцену помещения без блоков', () => {
    const expected = buildRoomScene('Кухня', room);
    expect(buildPlannerScene('Кухня', { schemaVersion: 1, room })).toEqual(expected);
    expect(buildPlannerScene('Кухня', snapshot([]))).toEqual(expected);
  });

  it('точно размещает блоки на четырёх стенах и сохраняет контекст и физические панели', () => {
    const blocks = [
      block('back-base', 'back', 150),
      block('left-upper', 'left', 900, {
        templateId: 'wall-door', elevationMm: 1400, dimensions: { widthMm: 600, heightMm: 720, depthMm: 340 },
      }),
      block('right-base', 'right', 1200),
      block('front-base', 'front', 300),
    ];
    const scene = buildPlannerScene('Кухня', snapshot(blocks));
    const expected = [
      { min: [150, 0, 2380], max: [750, 900, 3000] },
      { min: [0, 1400, 900], max: [340, 2120, 1500] },
      { min: [3380, 0, 1200], max: [4000, 900, 1800] },
      { min: [3100, 0, 0], max: [3700, 900, 620] },
    ];
    for (const [index, item] of blocks.entries()) {
      expect(boundsOf(scene, item.id)).toEqual(expected[index]);
      const { min, max } = plannerBlockPlacement(room, item);
      expect({ min, max }).toEqual(expected[index]);
    }
    const side = scene.panels.find(part => part.id === 'back-base/side-l')!;
    expect(side.max[0] - side.min[0]).toBe(16);
    expect(side.materialId).toBe('board-oak');
    expect(scene.panels.filter(item => item.moduleId === roomContextId)).toEqual(buildRoomScene('Кухня', room).panels);
    expect(scene.referenceView?.flipDepth).toBe(false);
    verifyGlbParts(makeGlb(scene), scene);
  });

  it('стыкует две прямые общие столешницы в Г-образной кухне и сохраняет вырез', () => {
    const first = block('sink', 'back', 2600, {
      templateId: 'sink-base', dimensions: { ...closed, widthMm: 800 },
    });
    const second = block('back-end', 'back', 3400);
    const right = block('right-start', 'right', 620);
    const rightEnd = block('right-end', 'right', 1220, { templateId: 'base-drawers' });
    const scene = buildPlannerScene('Кухня', snapshot([first, second, right, rightEnd]));
    const tops = scene.panels.filter(p => p.role === 'countertop');
    expect(tops.map(p => [p.min, p.max, p.contours?.length ?? 0])).toEqual([
      [[2600, 880, 2380], [4000, 900, 3000], 2],
      [[3380, 880, 1180], [4000, 900, 2380], 0],
    ]);
    expect(scene.modules.some(m => m.id === tops[0].moduleId)).toBe(true);
    expect(buildPlannerScene('Кухня', snapshot([rightEnd, second, first, right]))).toEqual(scene);
    verifyGlbParts(makeGlb(scene), scene);

    expect(() => buildPlannerScene('Кухня', snapshot([first, second, { ...right, offsetMm: 619.99999 }, rightEnd])))
      .toThrow(/пересекаются/i);
  });

  it('держит отдельные столешницы при разной глубине или разрыве и допускает навесной шкаф над тумбой', () => {
    const base = block('base', 'back', 100);
    const differentDepth = block('shallow', 'back', 700, { dimensions: { ...closed, depthMm: 570 } });
    const afterGap = block('after-gap', 'back', 1310);
    const upper = block('upper', 'back', 100, {
      templateId: 'wall-door', elevationMm: 1450, dimensions: { widthMm: 600, heightMm: 720, depthMm: 340 },
    });
    const scene = buildPlannerScene('Кухня', snapshot([base, differentDepth, afterGap, upper]));
    expect(scene.panels.filter(p => p.role === 'countertop').map(p => p.moduleId)).toEqual(['base', 'shallow', 'after-gap']);
    expect(boundsOf(scene, 'upper').min[1]).toBe(1450);
    verifyGlbParts(makeGlb(scene), scene);
    expect(() => buildPlannerScene('Кухня', snapshot([base, { ...upper, elevationMm: 899 }])))
      .toThrow(/пересекаются/i);
  });

  it('объединяет смежные столешницы независимо для каждого уровня', () => {
    const scene = buildPlannerScene('Кухня', snapshot([
      block('low-1', 'back', 100),
      block('high-1', 'back', 100, { elevationMm: 1000 }),
      block('low-2', 'back', 700),
      block('high-2', 'back', 700, { elevationMm: 1000 }),
    ]));
    const tops = scene.panels.filter(item => item.role === 'countertop');
    expect(tops.map(part => [part.max[0] - part.min[0], part.max[1]])).toEqual([[1200, 900], [1200, 1900]]);
  });

  it('сохраняет непрерывный ряд, когда один участок столешницы достиг предела WebSpec', () => {
    const blocks = Array.from({ length: 41 }, (_, i) =>
      block(`base-${i}`, 'back', i * 300, { dimensions: { ...closed, widthMm: 300 } }));
    const scene = buildPlannerScene('Длинный ряд', snapshot(blocks, { ...room, widthMm: 14000 }));
    const tops = scene.panels.filter(item => item.role === 'countertop').sort((a, b) => a.min[0] - b.min[0]);
    expect(tops.map(part => [part.min[0], part.max[0]])).toEqual([[0, 12000], [12000, 12300]]);
  });

  it('проверяет дверь на своей стене и окно на смежной стене только при положительном перекрытии', () => {
    const withDoor = { ...room, openings: [
      { id: 'door', kind: 'door', wall: 'back', offsetMm: 100, widthMm: 600, bottomMm: 0, heightMm: 2100 },
    ] } satisfies PlannerRoom;
    expect(() => buildPlannerScene('Комната', snapshot([block('door-hit', 'back', 650)], withDoor))).toThrow(/проём/i);
    expect(() => buildPlannerScene('Комната', snapshot([block('door-touch', 'back', 700)], withDoor))).not.toThrow();

    const withWindow = { ...room, openings: [
      { id: 'window', kind: 'window', wall: 'left', offsetMm: 2460, widthMm: 500, bottomMm: 800, heightMm: 500 },
    ] } satisfies PlannerRoom;
    expect(() => buildPlannerScene('Комната', snapshot([block('window-hit', 'back', 0)], withWindow))).toThrow(/проём/i);
    expect(() => buildPlannerScene('Комната', snapshot([block('next-to-window', 'back', 1)], withWindow))).not.toThrow();
    expect(() => buildPlannerScene('Комната', snapshot([block('sill', 'back', 0, {
      dimensions: { ...closed, heightMm: 800 },
    })], withWindow))).not.toThrow();
  });

  it('отклоняет повторы и зарезервированный ID, неверную версию и выход за габариты', () => {
    const good = block('base', 'back', 100);
    expect(plannerBlocksSchema.safeParse([good]).success).toBe(true);
    for (const malformed of [[good, good], [{ ...good, id: roomContextId }], [{ ...good, offsetMm: -1 }],
      [{ ...good, elevationMm: Number.NaN }], [{ ...good, templateId: 'unknown' }]]) {
      expect(plannerBlocksSchema.safeParse(malformed).success).toBe(false);
    }
    for (const variant of [
      snapshot([{ ...good, offsetMm: 3900 }]),
      snapshot([{ ...good, elevationMm: 2000 }]),
      snapshot([{ ...good, templateVersion: 2 }]),
      snapshot([good], { ...room, depthMm: 500 }),
      snapshot([{ ...good, offsetMm: 40_000 }], { ...room, widthMm: 100_000 }),
    ]) expect(() => buildPlannerScene('Кухня', variant)).toThrow(expect.objectContaining({ code: 'MODEL_INVALID' }));
  });
});
