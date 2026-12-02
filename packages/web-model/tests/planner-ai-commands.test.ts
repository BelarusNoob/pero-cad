import { describe, expect, it } from 'vitest';
import { defaultDecorCatalog } from '../src/decor-catalog.js';
import { applyPlannerCommands, plannerAiCommandsSchema } from '../src/planner-ai-commands.js';
import type { PlannerSnapshot } from '../src/planner-room-schema.js';

const empty: PlannerSnapshot = { schemaVersion: 1, room: {
  widthMm: 3600, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [], wallGraph: { vertices: [], walls: [] },
} };

describe('Проверяемые команды конструктора', () => {
  it('строит стены, окно и шкаф в одном предложении', () => {
    const commands = [
      { op: 'room', widthMm: 4000, depthMm: 3000, heightMm: 2700 },
      { op: 'opening.add', kind: 'window', wall: 'left', offsetMm: 1000, widthMm: 900, heightMm: 950, bottomMm: 900 },
      { op: 'block.add', templateId: 'base-door', wall: 'back', offsetMm: 1200, dimensions: { widthMm: 800 } },
    ];
    const planned = applyPlannerCommands('Кухня', empty, commands);
    expect(planned.snapshot.room.wallGraph?.walls.map(wall => wall.id)).toEqual(['back', 'right', 'front', 'left']);
    expect(planned.snapshot.room.openings).toHaveLength(1);
    expect(planned.snapshot.blocks?.[0]).toMatchObject({ wall: 'back', dimensions: { widthMm: 800 } });
    expect(planned.scene.panels.some(part => part.id.endsWith('/side-l'))).toBe(true);
    expect(planned.summary).toEqual(expect.arrayContaining([expect.stringContaining('4000 × 3000 × 2700'), expect.stringContaining('800 × 900 × 620')]));
    expect(empty.room.wallGraph?.walls).toEqual([]);
  });

  it('использует нормальные имена стен для прямоугольника и предсказуемые номера для косого контура', () => {
    const rectangle = applyPlannerCommands('Прямоугольник', empty, [{ op: 'contour', closed: true,
      points: [{ xMm: 0, zMm: 0 }, { xMm: 4000, zMm: 0 }, { xMm: 4000, zMm: 3000 }, { xMm: 0, zMm: 3000 }],
    }]);
    expect(rectangle.snapshot.room.widthMm).toBe(4000);
    expect(rectangle.snapshot.room.depthMm).toBe(3000);
    expect(rectangle.snapshot.room.wallGraph?.walls.map(item => item.id)).toEqual(['back', 'right', 'front', 'left']);
    const diagonal = applyPlannerCommands('Диагональ', empty, [
      { op: 'contour', closed: false, points: [{ xMm: 0, zMm: 0 }, { xMm: 3200, zMm: 2400 }, { xMm: 5000, zMm: 0 }] },
      { op: 'opening.add', kind: 'window', wall: 'wall-1', offsetMm: 2000, widthMm: 800, bottomMm: 900, heightMm: 950 },
    ]);
    expect(diagonal.snapshot.room.wallGraph?.walls.map(item => item.id)).toEqual(['wall-1', 'wall-2']);
    expect(diagonal.snapshot.room.openings[0].wall).toBe('wall-1');
    expect(diagonal.scene.solids?.filter(part => part.role === 'room-floor')).toHaveLength(0);
  });

  it('меняет выбранные шкаф, окно и фасады, сохраняя остальные части и прежний декор', () => {
    const before = applyPlannerCommands('Кухня', empty, [
      { op: 'room', widthMm: 4300, depthMm: 3000 },
      { op: 'opening.add', kind: 'window', wall: 'left', offsetMm: 1000, widthMm: 800, heightMm: 950 },
      { op: 'block.add', templateId: 'base-door', wall: 'back', offsetMm: 600 },
      { op: 'block.add', templateId: 'base-door', wall: 'back', offsetMm: 1800 },
    ]).snapshot;
    const [existing, newDecor] = defaultDecorCatalog().page({ limit: 2 }).items;
    before.appearance = [{ partId: 'ai-block-2/side-l', decorId: existing.id }];
    const original = structuredClone(before);
    const result = applyPlannerCommands('Кухня', before, [
      { op: 'block.update', dimensions: { widthMm: 810 } },
      { op: 'opening.update', wall: 'right', offsetMm: 1250 },
      { op: 'decor', decorId: newDecor.id },
    ], { blockId: 'ai-block-1', openingId: 'ai-opening-1' });
    expect(result.snapshot.blocks?.[0]).toMatchObject({ dimensions: { widthMm: 810 } });
    expect(result.snapshot.room.openings[0]).toMatchObject({ wall: 'right', offsetMm: 1250, widthMm: 800 });
    expect(result.snapshot.blocks?.[1]).toEqual(original.blocks?.[1]);
    expect(result.snapshot.appearance).toEqual(original.appearance);
    expect(result.appearanceChanges).toEqual([
      { partId: 'ai-block-1/door-0', decorId: newDecor.id },
      { partId: 'ai-block-1/door-1', decorId: newDecor.id },
    ]);
    expect(before).toEqual(original);
  });

  it('сохраняет неизменённые стены и требует явную привязку блока к новой стене', () => {
    const start = [{ xMm: 0, zMm: 0 }, { xMm: 3200, zMm: 2400 }, { xMm: 5000, zMm: 0 }];
    const base = applyPlannerCommands('Контур', empty, [
      { op: 'contour', closed: false, points: start },
      { op: 'block.add', templateId: 'base-door', wall: 'wall-1', offsetMm: 900 },
    ]).snapshot;
    const sameWall = applyPlannerCommands('Контур', base, [{ op: 'contour', closed: false,
      points: [start[0], start[1], { xMm: 5050, zMm: 0 }] }]);
    expect(sameWall.snapshot.blocks?.[0].wall).toBe('wall-1');
    expect(() => applyPlannerCommands('Контур', base, [{ op: 'contour', closed: false,
      points: [{ xMm: 0, zMm: 20 }, start[1], start[2]] }])).toThrow(/существующую стену/iu);
    expect(base.room.wallGraph?.vertices.map(({ xMm, zMm }) => ({ xMm, zMm }))).toEqual(start);
  });

  it('добавляет рассчитанную кухню и оставляет существующие шкафы в проекте', () => {
    const result = applyPlannerCommands('Кухня', empty, [
      { op: 'room', widthMm: 4200, depthMm: 3000 },
      { op: 'block.add', templateId: 'base-door', wall: 'front', offsetMm: 1000 },
      { op: 'kitchen', intent: { shape: 'straight', legs: [{ wall: 'back', lengthMm: 2200,
        roles: [{ templateId: 'sink-base', widthMm: 800 }, { templateId: 'base-door' }, { templateId: 'base-drawers' }],
      }] } },
    ]);
    expect(result.snapshot.blocks).toHaveLength(4);
    expect(result.snapshot.blocks?.[0]).toMatchObject({ id: 'ai-block-1', wall: 'front' });
    expect(result.summary.at(-1)).toMatch(/2200 мм/iu);
  });

  it('удаляет только явно названный объект и не переиспользует его идентификатор в том же предложении', () => {
    const result = applyPlannerCommands('Кухня', empty, [
      { op: 'room', widthMm: 4200, depthMm: 3000 },
      { op: 'block.add', templateId: 'base-door', wall: 'back', offsetMm: 100 },
      { op: 'block.add', templateId: 'base-door', wall: 'back', offsetMm: 800 },
      { op: 'block.remove', id: 'ai-block-1' },
      { op: 'block.add', templateId: 'base-door', wall: 'back', offsetMm: 1600 },
    ]);
    expect(result.snapshot.blocks?.map(item => item.id)).toEqual(['ai-block-2', 'ai-block-3']);
    expect(result.summary).toContain('Удалён блок ai-block-1.');
  });

  it('отклоняет посторонние поля, неизвестные цели и пересечения до создания предложения', () => {
    expect(plannerAiCommandsSchema.safeParse([{ op: 'room', heightMm: 2700, ownerKey: 'foreign' }]).success).toBe(false);
    expect(plannerAiCommandsSchema.safeParse([{ op: 'block.update', id: 'ai-block-1' }]).success).toBe(false);
    expect(plannerAiCommandsSchema.safeParse(Array.from({ length: 17 }, () => ({ op: 'room', widthMm: 4000 }))).success).toBe(false);
    expect(plannerAiCommandsSchema.safeParse([{ op: 'decor', partId: 'a', blockId: 'b', decorId: null }]).success).toBe(false);
    expect(() => applyPlannerCommands('План', empty, [{ op: 'opening.remove', id: 'missing' }])).toThrow(/существующий проём/iu);
    expect(() => applyPlannerCommands('План', empty, [
      { op: 'room', widthMm: 4000, depthMm: 3000 },
      { op: 'block.add', templateId: 'base-door', wall: 'back', offsetMm: 1000 },
      { op: 'block.add', templateId: 'base-door', wall: 'back', offsetMm: 1100 },
    ])).toThrow(/пересекаются/iu);
    expect(empty.blocks).toBeUndefined();
  });

  it('сохраняет положение каталожного объекта и не позволяет удалить занятый проём', () => {
    const initial = applyPlannerCommands('План', empty, [
      { op: 'room', widthMm: 4500, depthMm: 3100 },
      { op: 'opening.add', kind: 'door', wall: 'front', offsetMm: 1700, widthMm: 900, heightMm: 2050 },
    ]).snapshot;
    initial.catalogItems = [{ id: 'catalog-door', anchor: { kind: 'opening', openingId: 'ai-opening-1' }, asset: {
      id: 'sh3f-door', name: 'Каталожная дверь', kind: 'door', version: 'sh3f-1.9.3', sha256: '0'.repeat(64),
      category: 'Двери', aliases: [], dimensions: { widthMm: 900, heightMm: 2100, depthMm: 100 },
      credit: { author: 'Контроль', license: 'CC0-1.0', licenseUrl: 'https://example.test/license', sourceUrl: 'https://example.test/source' },
    } }];
    const result = applyPlannerCommands('План', initial, [
      { op: 'block.add', templateId: 'base-door', wall: 'back', offsetMm: 900 },
    ]);
    expect(result.snapshot.catalogItems).toEqual(initial.catalogItems);
    expect(() => applyPlannerCommands('План', initial, [{ op: 'opening.remove', id: 'ai-opening-1' }]))
      .toThrow(/снимите каталожную модель/iu);
  });
});
