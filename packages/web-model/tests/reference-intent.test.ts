import { describe, expect, it, vi } from 'vitest';
import { buildKitchenLayout } from '../src/kitchen-layout.js';
import { planWebTurn } from '../src/planner.js';
import { checkReference, referenceSchema, verifiedReferenceCounts, type ReferenceIntent } from '../src/reference-intent.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema } from '../src/spec.js';

const reference = (changes: Partial<ReferenceIntent> = {}) => referenceSchema.parse({
  subject: 'Изделие по референсу', mounting: 'unclear', drawers: null, doors: null,
  drawerArrangement: 'unclear', frontMachining: 'unclear', ringsPerFront: null, handles: 'unclear',
  carcass: 'unclear', front: 'unclear', hardware: [], observations: [], allowScaleEstimate: true,
  wantsDesign: true, ...changes,
});

function ensemble() {
  const modules = [
    { id: 'ordinary', name: 'Тумба с четырьмя ящиками', kind: 'drawers', width: 780, drawers: 4, front: 'frame' },
    ...Array.from({ length: 6 }, (_, index) => ({ id: 'cargo' + index, name: `Секция карго ${index + 1}`,
      kind: 'pullout', width: 360, shelves: 2 })),
    { id: 'coffee', name: 'Кофейная ниша', kind: 'appliance', width: 480, equipment: { kind: 'coffee-machine', slideOut: true } },
    { id: 'glass', name: 'Стеклянная створка', kind: 'doors', width: 520, front: 'glass', glass: 'clear' },
    { id: 'plain', name: 'Гладкий фасад отдельной секции', kind: 'doors', width: 500, front: 'slab' },
  ];
  const { spec } = buildKitchenLayout({ name: 'Ансамбль с механизмами', plans: [{ id: 'bank', name: 'Ряд',
    kind: 'lower', origin: [0, 0, 0], yaw: 0, length: modules.reduce((n, module) => n + module.width, 0),
    height: 900, depth: 620, purpose: 'Разные механизмы и фасады' }] }, [
    { runId: 'bank', worktop: null, plinth: 100, modules },
  ]);
  spec.solids = [...(spec.solids ?? []), {
    id: 's-handle', name: 'Съёмная S-ручка', role: 'handle', x: -100, y: 120, z: 0, materialId: 'metal-brass',
    geometry: { kind: 'revolution', height: 25, bottomRadius: 6, topRadius: 6 },
  }];
  spec.motions = [...(spec.motions ?? []), { id: 's-handle-motion', label: 'Съёмная S-ручка', kind: 'drawer', base: 0,
    tracks: [{ type: 'slide', partIds: ['s-handle/solid'], offset: [0, 0, -25] }] }];
  return { spec, scene: compileScene(spec) };
}

function consoleSpec(yaw: 0 | 90 | 180 | 270) {
  return webSpecSchema.parse({ version: 1, name: 'Навесная консоль', modules: [{
    id: 'console', name: 'Консоль', width: 1050, height: 225, depth: 400, y: 580, yaw,
    boardMaterial: 'board-enamel-ivory', frontMaterial: 'front-enamel-ivory',
    drawers: 2, drawerLayout: 'side-by-side', partitions: 1,
    frontHandle: { section: 'rectangular', length: 180, centers: 128, projection: 23, barDiameter: 10, barDepth: 8,
      postDiameter: 10, materialId: 'metal-brass' },
    frontMilling: { count: 2, inset: 22, spacing: 22, cornerRadius: 7,
      profile: [[-3, 0], [-2, 2.2], [2, 2.2], [3, 0]] },
  }] });
}

describe('Сверка визуальных признаков с физическими деталями CAD', () => {
  it('устраняет ложное «8 из 12» на кухонных механизмах и сравнивает явные числа с четырьмя ящиками', () => {
    const { spec, scene } = ensemble();
    const guessed = reference({ coverage: 'ensemble', drawers: 8, doors: 20, mounting: 'wall',
      frontMachining: 'profiled-frame', ringsPerFront: 2, front: 'painted-mdf' });
    expect(scene.motions?.filter(motion => motion.kind === 'drawer')).toHaveLength(12);
    expect(scene.panels.filter(part => part.role === 'drawer-front')).toHaveLength(4);
    expect(checkReference(guessed, scene, spec)).toEqual([]);
    expect(checkReference(reference({ ...guessed, coverage: undefined }), scene, spec)).toEqual([]);
    expect(checkReference(guessed, scene, spec, false, { drawers: 4, doors: 2 })).toEqual([]);
    expect(checkReference(guessed, scene, spec, false, { drawers: 8 })).toEqual(['Требуется ящиков 8, построено 4.']);
  });

  it('проверяет точные фасады без переноса профиля на стекло или соседние гладкие секции', () => {
    const { spec, scene } = ensemble();
    const target = scene.panels.filter(panel => panel.role === 'drawer-front');
    const optical = reference({ coverage: 'partial', frontMachining: 'profiled-frame', ringsPerFront: 6, drawers: 9 });
    const frontIds = target.map(panel => panel.id);
    const required = { frontIds, frontMachining: 'profiled-frame', ringsPerFront: 1 } as const;
    expect(checkReference(optical, scene, spec, false, required)).toEqual([]);
    expect(checkReference(reference({ ...optical, machiningScope: 'door-fronts' }), scene, spec, false,
      { frontMachining: 'profiled-frame', ringsPerFront: 1 })).toEqual([]);
    expect(checkReference(optical, scene, spec, false, { ...required, ringsPerFront: 2 })).toEqual([expect.stringContaining('поясов на фасад — 2')]);
    const oneMissing = { ...scene, panels: scene.panels.map(p => p.id === target[0].id ? { ...p, milling: [] } : p) };
    expect(checkReference(optical, oneMissing, spec, false, required)).toHaveLength(1);
    expect(checkReference(reference({ ...optical, machiningScope: 'drawer-fronts' }), oneMissing, spec)).toEqual([]);
    const glass = scene.panels.find(panel => panel.materialId.startsWith('front-glass'))!;
    expect(checkReference(optical, scene, spec, false, { ...required, frontIds: [...frontIds, glass.id] })).toEqual([]);
    expect(checkReference(optical, scene, spec, false, { frontMachining: 'none', frontIds: [glass.id] })).toEqual([]);
    expect(checkReference(optical, scene, spec, false, { frontMachining: 'profiled-frame', frontIds: [glass.id] }))
      .toEqual([expect.stringContaining('непрозрачные фасады')]);
  });

  it.each([0, 90, 180, 270] as const)('сохраняет строгую проверку всей подвесной консоли при yaw=%d', yaw => {
    const spec = consoleSpec(yaw), scene = compileScene(spec);
    const complete = reference({ coverage: 'single-full', mounting: 'wall', drawers: 2, doors: 0,
      drawerArrangement: 'side-by-side', frontMachining: 'profiled-frame', ringsPerFront: 2,
      handles: 'bar', pullShape: 'flat', pullToFront: .35, widthToHeight: 4.67,
      carcass: 'painted-mdf', front: 'painted-mdf' });
    expect(checkReference(complete, scene, spec)).toEqual([]);
    expect(checkReference({ ...complete, coverage: undefined }, scene, spec)).toEqual([]);
    expect(checkReference({ ...complete, drawers: 1 }, scene, spec)).toContain('Требуется ящиков 1, построено 2.');
    expect(checkReference({ ...complete, drawers: 3 }, scene, spec)).toContain('Требуется ящиков 3, построено 2.');
    expect(checkReference({ ...complete, ringsPerFront: 1 }, scene, spec)).toEqual([expect.stringContaining('поясов на фасад — 1')]);
    expect(checkReference({ ...complete, drawerArrangement: 'stacked' }, scene, spec)).toEqual([expect.stringContaining('друг над другом')]);
    expect(checkReference({ ...complete, handles: 'none' }, scene, spec)).toEqual([expect.stringContaining('без видимых ручек')]);
    const backOnly = { ...scene, panels: scene.panels.map(panel => ({ ...panel, milling: panel.milling?.map(op => ({
      ...op, face: op.face === 'min' ? 'max' as const : 'min' as const,
    })) })) };
    expect(checkReference(complete, backOnly, spec)).toEqual([expect.stringContaining('лицевая фрезеровка')]);
    expect(checkReference({ ...complete, frontMachining: 'none' }, backOnly, spec)).toEqual([]);
  });

  it('применяет явно подтверждённые требования даже для неполного фото одного шкафа', () => {
    const spec = consoleSpec(0);
    const part = reference({ coverage: 'partial', drawers: 8, doors: 9, frontMachining: 'none', mounting: 'floor' });
    expect(checkReference(part, compileScene(spec), spec)).toEqual([]);
    expect(checkReference(part, compileScene(spec), spec, false, { drawers: 1, doors: 0 })).toEqual(['Требуется ящиков 1, построено 2.']);
    expect(checkReference(part, compileScene(spec), spec, false, { frontMachining: 'none' })).toEqual([expect.stringContaining('гладких фасадах')]);
    const wrongMaterial = { ...spec, modules: spec.modules.map(m => ({ ...m, boardMaterial: 'board-oak' })) };
    expect(checkReference(part, compileScene(wrongMaterial), wrongMaterial, false, { carcass: 'painted-mdf' }))
      .toEqual([expect.stringContaining('МДФ под эмаль')]);
  });

  it('считает раздвижную створку дверью с физическим фасадом', () => {
    const spec = webSpecSchema.parse({ version: 1, name: 'Раздвижной шкаф', modules: [{ id: 'case', name: 'Шкаф',
      width: 1050, height: 950, depth: 400, doors: 1 }], motions: [
      { id: 'sliding-leaf', label: 'Раздвижная дверца', kind: 'door', tracks: [
        { type: 'slide', partIds: ['case/door-0'], offset: [180, 0, 0] },
      ] },
    ] });
    expect(checkReference(reference({ doors: 1, drawers: 0 }), compileScene(spec), spec)).toEqual([]);
  });

  it('считает стеклянную створку, не превращая её рамку в требование фрезеровки', () => {
    const { spec } = buildKitchenLayout({ name: 'Витрина', plans: [{ id: 'frame', name: 'Витрина', kind: 'upper',
      length: 500, height: 600, depth: 330, origin: [0, 1400, 0], yaw: 0, purpose: 'Стеклянный фасад' }] }, [
      { runId: 'frame', modules: [{ id: 'glass', name: 'Створка', kind: 'doors', width: 500, front: 'glass', glass: 'graphite' }] },
    ]);
    const visual = reference({ coverage: 'single-full', doors: 1, drawers: 0, frontMachining: 'profiled-frame', ringsPerFront: 1 });
    expect(checkReference(visual, compileScene(spec), spec)).toEqual([]);
  });
});

describe('Подтверждённые количества из запроса пользователя', () => {
  it('различает вопрос о существующей форме, целевое число и относительное изменение', () => {
    expect(verifiedReferenceCounts('Почему восемь ящиков и шесть дверей? Исправь. Нужно четыре обычных ящика и две раздвижные дверцы.'))
      .toEqual({ drawers: 4, doors: 2 });
    expect(verifiedReferenceCounts('Добавь ещё 2 ящика и сними одну створку. Толщина двери 19 мм.'))
      .toEqual({ drawers: undefined, doors: undefined });
    expect(verifiedReferenceCounts('Убери один ящик, должно остаться три ящика. Створок: 2.'))
      .toEqual({ drawers: 3, doors: 2 });
  });

  it('исправляет план по числу пользователя, не принимая предположения ассистента и визуальной карточки', async () => {
    const attempts: number[] = [];
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    vi.stubGlobal('fetch', async (_url: unknown, options?: RequestInit) => {
      const request = JSON.parse(String(options?.body)) as { tools: { function: { name: string } }[] };
      const names = request.tools.map(tool => tool.function.name);
      function answer(name: string, payload: unknown) {
        return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
          tool_calls: [{ id: 'fixture', type: 'function', function: { name, arguments: JSON.stringify(payload) } }] } }] });
      }
      if (names.includes('furniture_read_reference'))
        return answer('furniture_read_reference', reference({ coverage: 'partial', drawers: 8, doors: 7 }));
      const count = attempts.length ? 4 : 3;
      attempts.push(count);
      if (names.includes('furniture_apply')) return answer('furniture_apply', { text: 'Шкаф собран.', modules: [
        { id: 'case', name: 'Шкаф', width: 720, height: 900, depth: 430, drawers: count, doors: 2 },
      ] });
      throw new Error('Неожиданный этап ' + names.join(', '));
    });
    try {
      const result = await planWebTurn({ text: 'По ТЗ нужно четыре ящика и две дверцы. Спроектируй шкаф по снимку.',
        images: [{ mimeType: 'image/png', data: Buffer.from('visual fixture').toString('base64') }],
        history: [{ role: 'assistant', text: 'Предполагаю, что нужно восемь ящиков и семь дверей.' }], current: null });
      expect(result.kind).toBe('propose');
      if (result.kind === 'propose') expect(result.spec.modules[0]).toMatchObject({ drawers: 4, doors: 2 });
      expect(attempts).toEqual([3, 4]);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});
