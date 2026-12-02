import { describe, expect, it } from 'vitest';
import type { InteriorCatalogEntry, PlannerInteriorItem } from '../src/interior-catalog-types.js';
import { buildPlannerScene } from '../src/planner-layout.js';
import { plannerInteriorError, plannerInteriorFrame } from '../src/planner-interior.js';
import type { PlannerRoom } from '../src/planner-room-schema.js';
import { plannerWallGraphFromRectangle } from '../src/planner-wall-graph.js';

const room: PlannerRoom = { widthMm: 4000, depthMm: 2400, heightMm: 2600, wallThicknessMm: 100, openings: [] };
const chair: InteriorCatalogEntry = {
  id: 'sh3f-chair', version: 'sh3f-1.9.3', sha256: '0'.repeat(64), name: 'Стул', aliases: ['chair'], category: 'Гостиная',
  kind: 'object', dimensions: { widthMm: 500, heightMm: 800, depthMm: 400 },
  credit: { author: 'Тестовый автор', license: 'CC0', sourceUrl: 'https://example.com/model', licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/' },
};

describe('Размещение готовых моделей в комнате', () => {
  it('проверяет повёрнутый габарит свободной модели и соседей', () => {
    const item: PlannerInteriorItem = { id: 'one', asset: chair,
      anchor: { kind: 'floor', xMm: 1800, zMm: 1100, yawDegrees: 30, elevationMm: 0 } };
    const corner = plannerInteriorFrame(room, item)?.footprint.origin;
    expect(corner?.[0]).toBeCloseTo(1483.493649, 5);
    expect(corner?.[2]).toBeCloseTo(1051.794919, 5);
    expect(plannerInteriorError(room, [], item, [])).toBeUndefined();
    expect(plannerInteriorError(room, [], item, [{ ...item, id: 'two' }])).toMatch(/Пересекаются/u);
    const outside: PlannerInteriorItem = { ...item, anchor: { ...item.anchor as Extract<PlannerInteriorItem['anchor'], { kind: 'floor' }>, xMm: 40 } };
    expect(plannerInteriorError(room, [], outside, [])).toMatch(/границы/u);
  });

  it('подстраивает окно к проёму на косой стене и исключает повторное заполнение', () => {
    const wallGraph = plannerWallGraphFromRectangle(room);
    wallGraph.vertices.find(vertex => vertex.id === 'front-right')!.xMm = 2200;
    const windowRoom: PlannerRoom = { ...room, wallGraph, openings: [{
      id: 'opening', kind: 'window', wall: 'right', offsetMm: 600, bottomMm: 900, widthMm: 950, heightMm: 1100,
    }] };
    const window: PlannerInteriorItem = { id: 'window', asset: { ...chair, kind: 'window',
      dimensions: { widthMm: 1000, heightMm: 1000, depthMm: 80 } }, anchor: { kind: 'opening', openingId: 'opening' } };
    const frame = plannerInteriorFrame(windowRoom, window);
    expect(frame?.scale).toEqual([.95, 1.1, 1]);
    expect(frame?.footprint.origin[0]).toBeCloseTo(3142);
    expect(frame?.footprint.origin[2]).toBeCloseTo(1106);
    expect(frame?.footprint.yawDegrees).toBeCloseTo(-53.13010235);
    expect(plannerInteriorError(windowRoom, [], window, [])).toBeUndefined();
    expect(plannerInteriorError(windowRoom, [], window, [{ ...window, id: 'window-2' }])).toMatch(/уже занят/u);
  });

  it('поворачивает лицевую сторону готовой модели внутрь комнаты, сохраняя габарит привязки', () => {
    const item: PlannerInteriorItem = { id: 'cabinet', asset: chair,
      anchor: { kind: 'wall', wallId: 'back', offsetMm: 700, elevationMm: 0 } };
    const shape = plannerInteriorFrame(room, item)?.footprint;
    expect(shape?.origin).toEqual([1200, 0, 2400]);
    expect(Math.abs(shape?.yawDegrees ?? 0)).toBe(180);
    expect(shape?.min[2]).toBeCloseTo(2000);
    expect(shape?.max[2]).toBeCloseTo(2400);
  });

  it('проверяет выступающий габарит каталожной двери с обеих сторон пересечения', () => {
    const doorRoom: PlannerRoom = { ...room, openings: [{
      id: 'opening', kind: 'door', wall: 'back', offsetMm: 1500, bottomMm: 0, widthMm: 900, heightMm: 2100,
    }] };
    const door: PlannerInteriorItem = { id: 'door', asset: { ...chair, kind: 'door', name: 'Дверь',
      dimensions: { widthMm: 900, heightMm: 2100, depthMm: 300 } }, anchor: { kind: 'opening', openingId: 'opening' } };
    const item: PlannerInteriorItem = { id: 'chair', asset: chair,
      anchor: { kind: 'floor', xMm: 1950, zMm: 2150, yawDegrees: 0, elevationMm: 0 } };
    expect(plannerInteriorError(doorRoom, [], door, [item])).toMatch(/Пересекаются/u);
    expect(plannerInteriorError(doorRoom, [], item, [door])).toMatch(/Пересекаются/u);
  });

  it('проверяет готовые модели при расчёте нового размера параметрического шкафа', () => {
    const item: PlannerInteriorItem = { id: 'chair', asset: chair,
      anchor: { kind: 'floor', xMm: 990, zMm: 1750, yawDegrees: 0, elevationMm: 0 } };
    const snapshot = { schemaVersion: 1 as const, room, catalogItems: [item], blocks: [{
      id: 'cabinet', templateId: 'base-door' as const, templateVersion: 1, wall: 'back', offsetMm: 100, elevationMm: 0,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 },
    }] };
    expect(() => buildPlannerScene('Исходные габариты', snapshot)).not.toThrow();
    const block = snapshot.blocks[0];
    expect(() => buildPlannerScene('Правка ИИ', { ...snapshot, blocks: [{ ...block,
      dimensions: { ...block.dimensions, widthMm: 800 } }] })).toThrow(/пересекается с мебелью/u);
  });
});
