import { describe, expect, it } from 'vitest';
import { applyKitchenFrontRequirement, requiredKitchenFront } from '../src/kitchen-front-requirement.js';
import { buildKitchenLayout, kitchenRunSchema } from '../src/kitchen-layout.js';
import { compileWebModel } from '../src/index.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const frame = { scope: 'lower', style: 'frame' } as const;
const written = 'Рамочные фасады нижнего яруса — МДФ, матовая эмаль.';
const lower = { id: 'base', name: 'Нижние шкафы', kind: 'lower', origin: [0, 0, 0], yaw: 0,
  length: 1500, height: 900, depth: 620, purpose: 'Рабочий ряд' } as const;

function opaqueRun() {
  return kitchenRunSchema.parse({ runId: lower.id, plinth: 100, finishes: { frontMaterial: 'front-enamel-white' },
    assumptions: ['Накладные ручки показаны эскизно.'], modules: [
      { id: 'sink', name: 'Тумба мойки', kind: 'sink', width: 900, front: 'slab', doors: 2 },
      { id: 'drawer', name: 'Тумба с ящиками', kind: 'drawers', width: 600, drawers: 2,
        handle: { length: 128, centers: 96, projection: 24, barDiameter: 10, postDiameter: 10 } },
    ] });
}

describe('Явное требование рамочных нижних фасадов', () => {
  it.each([
    written,
    'Нижний ярус: рамочные фасады, матовая эмаль. Верхний ярус: витрины.',
    'Фасады нижних тумб должны быть рамочными.',
    'Рамочные матовые фасады нижних модулей.',
    'Нижние фасады рамочные, верхний ярус — гладкие фасады, остров — глухие тумбы.',
    'Сделай нижний ярус с рамочными фасадами как на фото.',
  ])('распознаёт точное требование «%s»', value => expect(requiredKitchenFront(value)).toEqual(frame));

  it.each([
    'Верхний ярус: рамочные фасады. Нижний ряд: матовая эмаль.',
    'Рамочные фасады пеналов. Нижние шкафы белые.',
    'Фасады нижнего ряда гладкие, для острова рамочные фасады.',
    'Нижние фасады не рамочные.',
    'Рамочные фасады нижнего яруса только для левой секции.',
    'Рамочные фасады нижнего ряда под окном.',
    'У нижнего яруса рамочные профили крепления фасадов.',
    'Судя по фото, рамочные фасады нижнего яруса.',
    'Можно ли сделать рамочные фасады нижнего яруса?',
  ])('пропускает неподтверждённое или частное требование «%s»', value => expect(requiredKitchenFront(value)).toBeUndefined());

  it('учитывает только явные технические карточки и приоритет прямой правки пользователя', () => {
    const specification = { role: 'specification', requirements: [written] } as const;
    expect(requiredKitchenFront('', [{ role: 'appearance', requirements: [written] }])).toBeUndefined();
    expect(requiredKitchenFront('', [{ role: 'mixed', requirements: [written] }])).toBeUndefined();
    expect(requiredKitchenFront('', [{ role: 'mixed', requirements: [`Техкарта: ${written}`] }])).toEqual(frame);
    expect(requiredKitchenFront('Собери кухню по ТЗ.', [specification])).toEqual(frame);
    expect(requiredKitchenFront('Нижние фасады гладкие.', [specification])).toBeUndefined();
    expect(requiredKitchenFront('Рамочные фасады нижнего яруса кроме тумбы у острова.', [specification])).toBeUndefined();
    expect(requiredKitchenFront('', [specification, { role: 'specification', requirements: ['Нижние фасады без фрезеровки.'] }])).toBeUndefined();
  });

  it('применяет рамку к нижним створкам и ящикам и возвращает одну пометку эскизного профиля', () => {
    const initial = opaqueRun();
    const { run, assumption } = applyKitchenFrontRequirement(initial, lower, frame);
    expect(initial.modules.map(m => m.front)).toEqual(['slab', undefined]);
    expect(run.modules.map(m => m.front)).toEqual(['frame', 'frame']);
    expect(run.assumptions).toEqual([...initial.assumptions!, expect.stringContaining('эскизной фрезеровкой')]);
    expect(assumption).toContain('Профиль уточнить');
    expect(applyKitchenFrontRequirement(run, lower, frame).run).toBe(run);
    for (const kind of ['upper', 'tall', 'island'] as const) {
      expect(applyKitchenFrontRequirement(initial, { kind }, frame)).toEqual({ run: initial });
    }
    const { spec } = buildKitchenLayout({ name: 'Рамочные фасады', plans: [lower] }, [run]);
    const { scene, glb } = compileWebModel(spec);
    const fronts = scene.panels.filter(part => part.role === 'front' || part.role === 'drawer-front');
    expect(fronts).toHaveLength(4);
    for (const front of fronts) {
      expect(front.materialId).toBe('front-enamel-white');
      expect(front.milling?.[0].path.length).toBeGreaterThan(4);
    }
    expect(glb.toString('ascii', 0, 4)).toBe('glTF');
  });

  it('учитывает собственный режим зоны и назначение витрины, подъёмной створки, ниши и пенала', () => {
    const initial = kitchenRunSchema.parse({ runId: lower.id, modules: [
      { id: 'stack', name: 'Зонированный корпус', width: 600, kind: 'doors', zones: [
        { id: 'bottom', name: 'Распашные створки нижней секции', height: 300, kind: 'doors' },
        { id: 'middle', name: 'Отдельная гладкая секция', height: 150, kind: 'doors', front: 'slab' },
        { id: 'show', name: 'Витрина', height: 150, kind: 'doors', front: 'glass', glass: 'clear' },
        { id: 'lift', name: 'Подъёмная створка', height: 150, kind: 'doors', front: 'lift' },
        { id: 'open', name: 'Свободная ниша', height: 150, kind: 'open' },
      ] },
      { id: 'tall', name: 'Отдельный пенал', width: 600, kind: 'doors' },
      { id: 'plain', name: 'Гладкие фасады крайней тумбы', width: 600, kind: 'drawers' },
      { id: 'device', name: 'Ниша печи', width: 600, kind: 'appliance', equipment: { kind: 'oven' } },
    ] });
    const { run } = applyKitchenFrontRequirement(initial, lower, frame);
    expect(run.modules[0].zones?.map(z => z.front)).toEqual(['frame', 'slab', 'glass', 'lift', undefined]);
    expect(run.modules.slice(1)).toEqual(initial.modules.slice(1));
  });

  it.skipIf(!hasB3dExporter)('записывает по фрезерованному поясу для каждой нижней створки и фасада ящика в B3D', () => {
    const { run } = applyKitchenFrontRequirement(opaqueRun(), lower, frame);
    const { spec } = buildKitchenLayout({ name: 'Нативные фасады', plans: [lower] }, [run]);
    const { scene } = compileWebModel(spec);
    const parts = exportB3dForTest(scene);
    for (const front of scene.panels.filter(part => part.role === 'front' || part.role === 'drawer-front')) {
      const native = parts.find(part => child(part, 'Name')?.value === front.name)!;
      expect(child(native, 'Cuts').children).toHaveLength(1 + front.holes.length);
    }
  });
});
