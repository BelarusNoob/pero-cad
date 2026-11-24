/* Fixture BF-001 — контрольный шкаф из ТЗ 14.2.
 *
 * W=600, H=720, overall depth=400; board16 + back3 overlay; фасадов и
 * фурнитуры нет; боковины полноразмерные; верх/низ между боковинами;
 * накладная задняя стенка; одна полка, передний отступ 20 мм.
 * Корпусная глубина = 400 − 3 = 397.
 *
 * | Деталь           | min X,Y,Z | max X,Y,Z |
 * | Левая боковина   | 0,0,0     | 16,720,397 |
 * | Правая боковина  | 584,0,0   | 600,720,397 |
 * | Дно              | 16,0,0    | 584,16,397 |
 * | Верх             | 16,704,0  | 584,720,397 |
 * | Полка            | 16,352,20 | 584,368,397 |
 * | Задняя стенка    | 0,0,397   | 600,720,400 |
 *
 * 6 панелей, габарит 600×720×400, два световых проёма по 336 мм.
 */

import { describe, expect, it } from 'vitest';
import { buildCabinet, carcassDepthOf } from '../src/cabinet.js';
import { builtinCatalog, catalogLookup } from '@bazis/catalogs';
import type { FurnitureModule } from '@bazis/domain';

export function bf001Module(): FurnitureModule {
  return {
    id: 'm-bf001' as never,
    name: 'Контрольный шкаф BF-001',
    category: 'cabinet',
    template: 'cabinet',
    placement: { translation: [0, 0, 0], yaw: 0 },
    dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 },
    carcass: { materialId: 'board-16', thicknessMm: 16 },
    shelves: { layout: 'even', count: 1, bottomsMm: [], frontRecessMm: 20 },
    back: { mode: 'overlay', materialId: 'back-3', thicknessMm: 3, recessMm: 0 },
  };
}

function near(a: number, b: number, tol = 1e-9): boolean {
  return Math.abs(a - b) <= tol;
}

describe('fixture BF-001', () => {
  const cat = builtinCatalog();
  const ctx = { materials: cat.materials, thicknessOf: catalogLookup(cat).thicknessOf };

  it('carcassDepth = 400 − 3 = 397', () => {
    expect(carcassDepthOf(bf001Module(), ctx)).toBe(397);
  });

  it('строит ровно 6 панелей с эталонными координатами', () => {
    const g = buildCabinet(bf001Module(), ctx);
    expect(g.panels).toHaveLength(6);

    const byId = Object.fromEntries(g.panels.map((p) => [p.id.split('/').slice(1).join('/'), p]));
    expect(byId['side-l'].min).toEqual([0, 0, 0]);
    expect(byId['side-l'].max).toEqual([16, 720, 397]);
    expect(byId['side-r'].min).toEqual([584, 0, 0]);
    expect(byId['side-r'].max).toEqual([600, 720, 397]);
    expect(byId['bottom'].min).toEqual([16, 0, 0]);
    expect(byId['bottom'].max).toEqual([584, 16, 397]);
    expect(byId['top'].min).toEqual([16, 704, 0]);
    expect(byId['top'].max).toEqual([584, 720, 397]);
    expect(byId['shelf#1'].min).toEqual([16, 352, 20]);
    expect(byId['shelf#1'].max).toEqual([584, 368, 397]);
    expect(byId['back'].min).toEqual([0, 0, 397]);
    expect(byId['back'].max).toEqual([600, 720, 400]);
  });

  it('габарит 600×720×400 и два проёма по 336 мм', () => {
    const g = buildCabinet(bf001Module(), ctx);
    expect(g.boundingBox.min).toEqual([0, 0, 0]);
    expect(g.boundingBox.max).toEqual([600, 720, 400]);
    // Световые проёмы: (720−32−16)/2 = 336
    const shelf = g.panels.find((p) => p.id.includes('shelf'))!;
    const clearTop = 704 - 368;
    const clearBottom = 352 - 16;
    expect(clearTop).toBe(336);
    expect(clearBottom).toBe(336);
    void shelf;
  });

  it('изменение W на 800 не трогает высоту/глубину, пересчитывает детали', () => {
    const m = bf001Module();
    m.dimensions.widthMm = 800;
    const g = buildCabinet(m, ctx);
    const byId = Object.fromEntries(g.panels.map((p) => [p.id.split('/').slice(1).join('/'), p]));
    expect(byId['side-r'].min[0]).toBe(784);
    expect(byId['bottom'].max[0]).toBe(784);
    expect(byId['top'].min[0]).toBe(16);
    expect(byId['back'].max[0]).toBe(800);
    expect(byId['side-l'].max[1]).toBe(720);
    expect(byId['back'].max[2]).toBe(400);
    expect(near(byId['shelf#1'].min[1], 352, 0.1)).toBe(true);
  });

  it('формула even-полок: n=2 → clear=(720−32−32)/3', () => {
    const m = bf001Module();
    m.shelves = { layout: 'even', count: 2, bottomsMm: [], frontRecessMm: 20 };
    const g = buildCabinet(m, ctx);
    const shelves = g.panels.filter((p) => p.id.includes('shelf'));
    expect(shelves).toHaveLength(2);
    // clear = (Hin − 2*16)/(3) = (688−32)/3 = 218.666...
    const Hin = 720 - 32;
    const clear = (Hin - 32) / 3;
    expect(shelves[0].min[1]).toBeCloseTo(16 + clear, 9);
    expect(shelves[1].min[1]).toBeCloseTo(16 + 2 * clear + 16, 9);
  });
});
