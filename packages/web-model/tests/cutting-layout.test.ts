import { describe, expect, it } from 'vitest';
import { CuttingPlanError, planCutting, validateCuttingPlan } from '../src/cutting-layout.js';
import type { CuttingPart, CuttingPlacement, CuttingSettings, CuttingSource, CuttingStock } from '../src/cutting-types.js';

function part(partId: string, widthMm = 600, heightMm = 500, options: Partial<CuttingPart> = {}): CuttingPart {
  return { partId, name: partId, number: partId, materialId: 'oak', materialName: 'Дуб',
    widthMm, heightMm, thicknessMm: 18, blankOnly: false, ...options };
}
const source = (...parts: CuttingPart[]): CuttingSource => ({ parts, previewOnly: false, excluded: [], notes: [] });
function stock(id: string, widthMm: number, heightMm: number, options: Partial<CuttingStock> = {}): CuttingStock {
  return { id, label: id, widthMm, heightMm, thicknessMm: 18, materialId: 'oak', kind: 'sheet', grain: 'none',
    quantity: 1, ...options };
}
function placement(partId: string, stockId: string, xMm: number, yMm: number,
  options: Partial<CuttingPlacement> = {}): CuttingPlacement {
  return { partId, stockId, xMm, yMm, copy: 1, rotation: 0, ...options };
}
const fixture = source(part('p1'), part('p2'), part('p3'));
const setting = (options: Partial<CuttingSettings> = {}): CuttingSettings => ({
  allowanceMm: 2, trimMm: 5, kerfMm: 3, minOffcutMm: 50, grainByPart: {},
  stock: [stock('sheet', 1400, 514), stock('leftover', 604, 504, { kind: 'offcut', trimMm: 0 })],
  ...options,
});
const simpleSettings = (stock: CuttingStock[], options: Partial<CuttingSettings> = {}) =>
  setting({ stock, allowanceMm: 0, trimMm: 0, kerfMm: 0, minOffcutMm: 0, ...options });

describe('раскрой заготовок', () => {
  it('использует остаток первым и отделяет новый остаток с полноценным пропилом', () => {
    const config = setting();
    const plan = planCutting(fixture, config);
    expect(plan.unplacedPartIds).toEqual([]);
    expect(plan.sheets).toEqual([
      { stockId: 'leftover', copy: 1, usable: { xMm: 0, yMm: 0, widthMm: 604, heightMm: 504 },
        placements: [{ ...placement('p1', 'leftover', 0, 0), widthMm: 604, heightMm: 504 }],
        offcuts: [], offcutsConfirmed: true },
      { stockId: 'sheet', copy: 1, usable: { xMm: 5, yMm: 5, widthMm: 1390, heightMm: 504 },
        placements: [
          { ...placement('p2', 'sheet', 5, 5), widthMm: 604, heightMm: 504 },
          { ...placement('p3', 'sheet', 612, 5), widthMm: 604, heightMm: 504 },
        ], offcuts: [{ xMm: 1219, yMm: 5, widthMm: 176, heightMm: 504 }], offcutsConfirmed: true },
    ]);
    expect(validateCuttingPlan(fixture, config, plan.sheets.flatMap(sheet => sheet.placements))).toEqual(plan);
    expect(planCutting(fixture, config)).toEqual(plan);
  });

  it('сохраняет точный десятичный пропил и не принимает лист с недомером в последний знак', () => {
    const decimal = source(part('a', 100.1, 80), part('b', 100.2, 80));
    const exact = simpleSettings([stock('s', 200.4, 80)], { kerfMm: .1 });
    const at = [placement('a', 's', 0, 0), placement('b', 's', 100.2, 0)];
    expect(validateCuttingPlan(decimal, exact, at).unplacedPartIds).toEqual([]);
    expect(planCutting(decimal, exact).unplacedPartIds).toEqual([]);
    const short = simpleSettings([stock('s', 200.399999, 80)], { kerfMm: .1 });
    expect(planCutting(decimal, short).unplacedPartIds).toHaveLength(1);
    expect(() => validateCuttingPlan(decimal, short, at)).toThrow(/границ|выходит/iu);
  });

  it('убирает шум Float64 у ширины контура и сохраняет реальный дробный хвост', () => {
    const config = simpleSettings([stock('s', 64, 1204)], { allowanceMm: 2 });
    const roundoff = source(part('roundoff', 60.000000000000014, 1200));
    const fitted = planCutting(roundoff, config);
    expect(fitted.sheets[0].placements[0]).toMatchObject({ widthMm: 64, heightMm: 1204 });
    expect(fitted.unplacedPartIds).toEqual([]);
    const precise = source(part('precise', 60.0000002, 1200));
    expect(planCutting(precise, config).unplacedPartIds).toEqual(['precise']);
    const larger = simpleSettings([stock('s', 64.000001, 1204)], { allowanceMm: 2 });
    expect(planCutting(precise, larger).sheets[0].placements[0].widthMm).toBe(64.000001);
  });

  it('раскрывает неразмещённые позиции без добавления экземпляров листа', () => {
    const config = setting({ stock: [stock('one', 614, 514)] });
    const plan = planCutting(fixture, config);
    expect(plan.sheets.flatMap(sheet => sheet.placements.map(at => at.partId))).toEqual(['p1']);
    expect(plan.unplacedPartIds).toEqual(['p2', 'p3']);
    expect(() => validateCuttingPlan(fixture, config, [placement('p2', 'one', 5, 5, { copy: 2 })]))
      .toThrow(/экземпляр|тираж/iu);
  });

  it('поворачивает заготовку по направлению текстуры и отклоняет несовместимые волокна', () => {
    const input = source(part('grain'));
    const directed = simpleSettings([stock('g', 610, 610, { grain: 'x' })], { grainByPart: { grain: 'v' } });
    const plan = planCutting(input, directed);
    expect(plan.sheets[0].placements[0]).toMatchObject({ rotation: 90, widthMm: 500, heightMm: 600 });
    expect(() => validateCuttingPlan(input, directed, [placement('grain', 'g', 0, 0)])).toThrow(/волокон|текстур/iu);
    const unoriented = simpleSettings([stock('g', 610, 610)], { grainByPart: { grain: 'v' } });
    expect(planCutting(input, unoriented).unplacedPartIds).toEqual(['grain']);
    expect(() => validateCuttingPlan(input, unoriented, [placement('grain', 'g', 0, 0, { rotation: 90 })]))
      .toThrow(/волокон|текстур/iu);
  });

  it('проверяет материал, толщину, запас пропила, обрезку и повтор детали', () => {
    const config = setting();
    expect(() => validateCuttingPlan(fixture, config, [
      placement('p1', 'sheet', 5, 5), placement('p2', 'sheet', 611.999999, 5),
    ])).toThrow(/пересека|пропил/iu);
    expect(() => validateCuttingPlan(fixture, config, [placement('p1', 'sheet', 4.999999, 5)]))
      .toThrow(/границ|выходит/iu);
    expect(() => validateCuttingPlan(fixture, config, [
      placement('p1', 'sheet', 5, 5), placement('p1', 'leftover', 0, 0),
    ])).toThrow(/повтор|дважды/iu);
    const mismatch = simpleSettings([stock('wrong', 1400, 514, { thicknessMm: 18.000001 }),
      stock('other', 1400, 514, { materialId: 'beech' })]);
    expect(planCutting(fixture, mismatch).unplacedPartIds).toEqual(['p1', 'p2', 'p3']);
    expect(() => validateCuttingPlan(fixture, mismatch, [placement('p1', 'wrong', 0, 0)]))
      .toThrow(/материал|толщин/iu);
  });

  it('оставляет допустимое ручное негильотинное расположение без подтверждённых остатков', () => {
    const pinwheel = source(part('top', 400, 200), part('right', 200, 400),
      part('bottom', 400, 200), part('left', 200, 400));
    const config = simpleSettings([stock('s', 600, 600)]);
    const plan = validateCuttingPlan(pinwheel, config, [
      placement('top', 's', 0, 0), placement('right', 's', 400, 0),
      placement('bottom', 's', 200, 400), placement('left', 's', 0, 200),
    ]);
    expect(plan.unplacedPartIds).toEqual([]);
    expect(plan.sheets[0]).toMatchObject({ offcuts: [], offcutsConfirmed: false });
  });

  it('вычитает по пропилу на каждом резе вокруг отделённой пустой полосы', () => {
    const bounds = source(part('left', 100, 100), part('right', 100, 100));
    const config = simpleSettings([stock('s', 1000, 100)], { kerfMm: 3, minOffcutMm: 100 });
    const placements = [placement('left', 's', 0, 0), placement('right', 's', 400, 0)];
    const plan = validateCuttingPlan(bounds, config, placements);
    expect(plan.sheets[0]).toMatchObject({ offcutsConfirmed: true, offcuts: [
      { xMm: 103, yMm: 0, widthMm: 294, heightMm: 100 },
      { xMm: 503, yMm: 0, widthMm: 497, heightMm: 100 },
    ] });
    expect(validateCuttingPlan(bounds, { ...config, minOffcutMm: 101 }, placements).sheets[0].offcuts).toEqual([]);
  });

  it('отказывает на некорректных числах, тираже и параметрах, сохраняя доменный тип ошибки', () => {
    expect(() => planCutting(fixture, setting({ allowanceMm: NaN }))).toThrow(CuttingPlanError);
    expect(() => planCutting(fixture, setting({ trimMm: 258 }))).toThrow(/обрезк/iu);
    expect(() => planCutting(fixture, setting({ grainByPart: { missing: 'u' } }))).toThrow(/детал/iu);
    expect(() => planCutting(fixture, setting({ stock: [
      stock('s1', 1400, 514, { quantity: 2000 }), stock('s2', 1400, 514, { quantity: 1001 }),
    ] }))).toThrow(/экземпляр|тираж/iu);
    expect(() => validateCuttingPlan(fixture, setting(), [placement('p1', 'sheet', Infinity, 5)])).toThrow(CuttingPlanError);
  });
});
