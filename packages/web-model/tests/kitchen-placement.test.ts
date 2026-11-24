import { transformedAabb } from '@bazis/geometry';
import { describe, expect, it } from 'vitest';
import { buildKitchenLayout, kitchenOverviewSchema } from '../src/kitchen-layout.js';
import { kitchenPhotoPlacementSchema, kitchenPlacementSchema, kitchenRelativePlacementSchema, placeKitchenOverview, placeKitchenPhotoOverview } from '../src/kitchen-placement.js';
import { compileScene } from '../src/scene.js';

const room = { width: 5000, depth: 4600, height: 2850 };
const plan = (id: string, kind: string, length: number, depth: number, height: number) => ({
  id, name: id, kind, purpose: `Размещение ${id}`, length, depth, height,
});

type PlacedRow = ReturnType<typeof placeKitchenOverview>['plans'][number];
const bounds = (p: PlacedRow) => transformedAabb([0, 0, 0], [p.length!, p.height!, p.depth!], p.yaw, p.origin);
function planGap(a: PlacedRow, b: PlacedRow) {
  const A = bounds(a), B = bounds(b);
  return Math.hypot(...[0, 2].map(i => Math.max(0, A.min[i] - B.max[i], B.min[i] - A.max[i])));
}

describe('Привязка кухонных рядов', () => {
  it('в фото-компоновке устраняет зазор 2,67 м, полученный при неверном start соседней стены', () => {
    const draft = { name: 'Подоконный ряд и пеналы', room: { width: 5600, depth: 4400, height: 2700, estimated: true }, plans: [
      { ...plan('window', 'lower', 3200, 600, 900), placement: { type: 'wall', wall: 'left', start: 0 } },
      { ...plan('tall', 'tall', 2400, 600, 2200), placement: { type: 'wall', wall: 'back', start: 3200 } },
    ] };
    const previous = placeKitchenOverview(draft).plans;
    expect(previous[1].origin).toEqual([3200, 0, 3800]);
    expect(Math.round(planGap(previous[0], previous[1]))).toBe(2668);
    expect(kitchenPhotoPlacementSchema.safeParse(draft).success).toBe(false);

    const photo = { ...draft, plans: draft.plans.map(p => ({ ...p, placement: { type: 'wall', wall: p.placement.wall } })) };
    const arranged = placeKitchenPhotoOverview(photo);
    expect(arranged.plans[0]).toMatchObject({ length: 3200, origin: [600, 0, 600], yaw: 270 });
    expect(arranged.plans[1]).toMatchObject({ length: 2400, origin: [0, 0, 3800], yaw: 0 });
    expect(planGap(arranged.plans[0], arranged.plans[1])).toBe(0);

    const { spec } = buildKitchenLayout(arranged, arranged.plans.map(p => ({ runId: p.id,
      modules: [{ id: 'body', name: p.name, width: p.length, kind: 'doors' }] })));
    const scene = compileScene(spec);
    const worktop = scene.panels.find(p => p.role === 'countertop')!;
    const fascia = scene.panels.find(p => p.moduleId === 'tall-body' && p.role === 'front')!;
    expect(worktop.max[2]).toBe(fascia.min[2]);
    expect(worktop.max[2]).toBe(3800);
  });

  it('сохраняет явно требуемый проём в стыке на зеркальной паре стен', () => {
    const raw = { name: 'Передняя и правая стены', room, plans: [
      { ...plan('base', 'lower', 1800, 570, 900), placement: { type: 'wall', wall: 'front', corner: { withRun: 'column', gap: 760 } } },
      { ...plan('column', 'tall', 2200, 650, 2200), placement: { type: 'wall', wall: 'right' } },
    ] };
    expect(kitchenPhotoPlacementSchema.safeParse(raw).success).toBe(false);
    const result = placeKitchenOverview(raw);
    expect(result.plans[0]).toMatchObject({ yaw: 180, origin: [3590, 0, 570] });
    expect(result.plans[1]).toMatchObject({ yaw: 90, origin: [4350, 0, 2200] });
    expect(planGap(result.plans[0], result.plans[1])).toBe(760);
    expect(result.assumptions.some(line => line.includes('просветом 760 мм'))).toBe(true);
  });

  it('оставляет намеренно отдельные ряды и защищает явно заданный измеренный отступ', () => {
    const raw = { name: 'Два разнесённых ряда', room, plans: [
      { ...plan('left', 'lower', 1600, 600, 900), placement: { type: 'wall', wall: 'left', separate: true } },
      { ...plan('back', 'tall', 1800, 650, 2200), placement: { type: 'wall', wall: 'back' } },
    ] };
    const separate = placeKitchenPhotoOverview(raw);
    expect(planGap(separate.plans[0], separate.plans[1])).toBeGreaterThan(1000);
    const measured = placeKitchenOverview({ ...raw, plans: [raw.plans[0],
      { ...raw.plans[1], placement: { type: 'wall', wall: 'back', start: 1230 } },
    ] });
    expect(measured.plans[1].origin[0]).toBe(1230);
  });

  it('отклоняет стык не на смежной стене', () => {
    expect(() => placeKitchenPhotoOverview({ name: 'Противоположные стены', plans: [
      { ...plan('a', 'lower', 1600, 600, 900), placement: { type: 'wall', wall: 'left', corner: { withRun: 'b' } } },
      { ...plan('b', 'tall', 1800, 650, 2200), placement: { type: 'wall', wall: 'right' } },
    ] })).toThrow(expect.objectContaining({ runId: 'a', message: expect.stringContaining('смежной') }));
  });

  it('разводит ряды в углу, держит витрины в фасадной плоскости и оставляет проход острову', () => {
    const raw = { name: 'Угловая кухня', room, plans: [
      { ...plan('window', 'lower', 4400, 620, 900), placement: { type: 'wall', wall: 'left' } },
      { ...plan('tall', 'tall', 3000, 620, 2100), placement: { type: 'wall', wall: 'back' } },
      { ...plan('display', 'upper', 2600, 300, 450), placement: { type: 'above', aboveRun: 'tall', offset: 200 } },
      { ...plan('centre', 'island', 1600, 820, 900), placement: { type: 'island', parallelTo: 'window', aisle: 900 } },
    ] };
    const overview = placeKitchenOverview(raw);
    expect(overview.plans.map(p => p.id)).toEqual(['window', 'tall', 'display', 'centre']);
    expect(overview.plans[0]).toMatchObject({ yaw: 270, origin: [620, 0, 0] });
    expect(overview.plans[1]).toMatchObject({ yaw: 0, origin: [620, 0, 3980] });
    expect(overview.plans[2]).toMatchObject({ yaw: 0, origin: [820, 2100, 3980] });
    const island = overview.plans[3];
    expect(island.yaw).toBe(270);
    const box = transformedAabb([0, 0, 0], [island.length!, island.height!, island.depth!], island.yaw, island.origin);
    expect(box.min[0] - 620).toBeGreaterThanOrEqual(900);
    expect(box.min[2]).toBeGreaterThanOrEqual(900);
    expect(3980 - box.max[2]).toBeGreaterThanOrEqual(900);
    expect(room.width - box.max[0]).toBeGreaterThanOrEqual(900);

    const groups = overview.plans.map(p => ({ runId: p.id, modules: [{ id: 'body', name: p.name, width: p.length,
      kind: 'doors', ...(p.id === 'display' ? { front: 'glass' } : {}) }] }));
    const { spec } = buildKitchenLayout(overview, groups);
    const scene = compileScene(spec);
    const frames = scene.solids!.filter(p => p.materialId === 'metal-aluminum-graphite');
    expect(frames).toHaveLength(8);
    expect(Math.min(...frames.map(p => p.min[2]))).toBeCloseTo(3980, 7);
  });

  it('использует порядок вдоль стены и допускает верх с той же проекцией при разной отметке', () => {
    const overview = placeKitchenOverview({ name: 'Несколько рядов', room: { ...room, origin: [200, 50, -300] }, plans: [
      { ...plan('first', 'lower', 1200, 600, 900), placement: { type: 'wall', wall: 'right', start: 350 } },
      { ...plan('second', 'lower', 850, 580, 900), placement: { type: 'wall', wall: 'right' } },
      { ...plan('upper', 'upper', 800, 310, 720), placement: { type: 'above', aboveRun: 'first', offset: 100, align: 'wall', gap: 570 } },
    ] });
    expect(overview.plans[0]).toMatchObject({ yaw: 90, origin: [4600, 50, 3950] });
    expect(overview.plans[1]).toMatchObject({ yaw: 90, origin: [4620, 50, 2750] });
    expect(overview.plans[2]).toMatchObject({ yaw: 90, origin: [4890, 1520, 3850] });
  });

  it('сохраняет прежний формат точных координат и отклоняет физическое пересечение', () => {
    const original = { name: 'Точные координаты', plans: [
      { ...plan('bodies', 'tall', 2100, 610, 2500), origin: [-120, 10, -80], yaw: 180 },
      { ...plan('overhead', 'upper', 1600, 310, 500), origin: [-120, 2510, -80], yaw: 180 },
    ] };
    expect(placeKitchenOverview(original)).toEqual(kitchenOverviewSchema.parse(original));
    expect(kitchenRelativePlacementSchema.safeParse(original).success).toBe(false);
    original.plans[1].origin = [-120, 2010, -80];
    expect(() => placeKitchenOverview(original)).toThrow(expect.objectContaining({
      runId: 'overhead', message: expect.stringContaining('пересекается'),
    }));
  });

  it('выявляет явное пересечение стен и недостаточный проход до детализации', () => {
    expect(() => placeKitchenOverview({ name: 'Занятый угол', room, plans: [
      { ...plan('side', 'lower', 4600, 630, 900), placement: { type: 'wall', wall: 'left', start: 0 } },
      { ...plan('both', 'tall', 1900, 650, 2100), placement: { type: 'wall', wall: 'back', start: 0 } },
    ] })).toThrow(expect.objectContaining({ runId: 'both', message: expect.stringContaining('side') }));
    expect(() => placeKitchenOverview({ name: 'Тесное помещение', room: { width: 2600, depth: 2400 }, plans: [
      { ...plan('centre', 'island', 1400, 850, 900), placement: { type: 'island', parallelTo: 'front', aisle: 900 } },
    ] })).toThrow(expect.objectContaining({ runId: 'centre', message: expect.stringContaining('900 мм') }));
  });

  it('помечает расчётный контур, стандартные габариты и принятый проход', () => {
    const assumptions = Array.from({ length: 20 }, (_, i) => `Уточнение ${i + 1}.`);
    const raw = { name: 'Эскиз без обмера', assumptions, plans: [
      { id: 'lower', name: 'Ряд', kind: 'lower', purpose: 'Корпуса', length: 1800, placement: { type: 'wall', wall: 'back' } },
      { id: 'centre', name: 'Остров', kind: 'island', purpose: 'Рабочая зона', length: 1120, placement: { type: 'island', parallelTo: 'lower' } },
    ] };
    const result = placeKitchenOverview(raw);
    expect(result.assumptions.slice(0, 20)).toEqual(assumptions);
    expect(result.assumptions).toEqual(expect.arrayContaining([expect.stringContaining('Расчётная компоновка'),
      expect.stringContaining('глубина принята 620 мм'), expect.stringContaining('проход принят 950 мм')]));
    expect(result.plans[0]).toMatchObject({ height: 900, depth: 620 });
  });

  it('увеличивает только недостаточный эскизный контур и сохраняет точные габариты корпусов', () => {
    const draft = { name: 'Эскизное помещение', room: { width: 4200, depth: 5000, height: 2400, estimated: true }, plans: [
      { ...plan('left', 'lower', 2800, 600, 900), placement: { type: 'wall', wall: 'left', start: 200 } },
      { ...plan('tall', 'tall', 3000, 600, 2100), placement: { type: 'wall', wall: 'back', start: 600 } },
      { ...plan('glass', 'upper', 2500, 300, 450), placement: { type: 'above', aboveRun: 'tall' } },
      { ...plan('island', 'island', 1800, 900, 900), placement: { type: 'island', parallelTo: 'tall', aisle: 1000 } },
    ] };
    expect(kitchenRelativePlacementSchema.safeParse(draft).success).toBe(true);
    const result = placeKitchenOverview(draft);
    expect(result.plans[2]).toMatchObject({ length: 2500, depth: 300, height: 450, origin: [600, 2100, 4400] });
    expect(result.plans[3]).toMatchObject({ length: 1800, depth: 900, origin: [1600, 0, 2050] });
    expect(result.assumptions).toEqual(expect.arrayContaining([
      expect.stringContaining('4400 × 5000'), expect.stringContaining('ширина 4200 → 4400 мм, высота 2400 → 2550 мм'),
    ]));
    const known = { ...draft, room: { ...draft.room, estimated: false } };
    expect(() => placeKitchenOverview(known)).toThrow(expect.objectContaining({ runId: 'glass' }));
    const sufficient = placeKitchenOverview({ ...draft, room: { width: 4800, depth: 5000, height: 2600, estimated: true } });
    expect(sufficient.assumptions.some(line => line.includes('Увеличены'))).toBe(false);
  });

  it('отклоняет цикл, отсутствующую опору и безразмерный относительный ряд', () => {
    const upper = plan('upper', 'upper', 900, 310, 420);
    expect(kitchenPlacementSchema.safeParse({ name: 'Без длины', plans: [{ ...upper, length: undefined,
      placement: { type: 'wall', wall: 'front' } }] }).success).toBe(false);
    expect(() => placeKitchenOverview({ name: 'Неизвестная опора', plans: [{ ...upper, placement: { type: 'above', aboveRun: 'unknown' } }] }))
      .toThrow(expect.objectContaining({ runId: 'upper', message: expect.stringContaining('unknown') }));
    expect(() => placeKitchenOverview({ name: 'Кольцевая зависимость', plans: [
      { ...upper, placement: { type: 'above', aboveRun: 'other' } },
      { ...upper, id: 'other', placement: { type: 'above', aboveRun: 'upper' } },
    ] })).toThrow(expect.objectContaining({ runId: 'upper', message: expect.stringContaining('циклические') }));
  });
});
