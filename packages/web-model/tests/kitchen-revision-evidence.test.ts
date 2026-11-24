import { describe, expect, it } from 'vitest';
import { buildKitchenLayout } from '../src/kitchen-layout.js';
import { kitchenRevisionEvidence, requestedKitchenEvidenceRevision } from '../src/kitchen-revision-evidence.js';
import { compileScene } from '../src/scene.js';

function fixture() {
  const handle = { length: 128, centers: 96, projection: 25, barDiameter: 10, postDiameter: 10, article: 'TEST-HANDLE-128' };
  const { spec } = buildKitchenLayout({ name: 'Кухня', plans: [
    { id: 'base', name: 'Нижний ряд', kind: 'lower', origin: [0, 0, 0], yaw: 0, length: 1450, depth: 620, height: 900, purpose: 'Хранение' },
    { id: 'wall', name: 'Витрины', kind: 'upper', origin: [0, 1400, 0], yaw: 0, length: 600, depth: 340, height: 500, purpose: 'Стекло' },
    { id: 'tower', name: 'Блок техники', kind: 'tall', origin: [2600, 0, 0], yaw: 0, length: 620, depth: 630, height: 1900, purpose: 'Техника и ниши' },
  ] }, [
    { runId: 'base', worktop: { materialId: 'worktop-quartz-light-20' }, finishes: { frontMaterial: 'front-enamel-white' }, modules: [
      { id: 'storage', name: 'Шкаф', kind: 'doors', width: 500, doors: 2, front: 'frame', shelves: 1, handle },
      { id: 'drawer', name: 'Ящики', kind: 'drawers', width: 600, drawers: 2, front: 'frame', handle },
      { id: 'cargo', name: 'Карго', kind: 'pullout', width: 350, front: 'frame', shelves: 2 },
    ] },
    { runId: 'wall', modules: [{ id: 'case', name: 'Витрина', kind: 'doors', width: 600, doors: 2, front: 'glass', glass: 'graphite' }] },
    { runId: 'tower', plinth: 0, worktop: null, modules: [{ id: 'column', name: 'Пенал', kind: 'doors', width: 620, zones: [
      { id: 'below', name: 'Хранение', kind: 'doors', height: 600, shelves: 1 },
      { id: 'coffee', name: 'Ниша с выкатной полкой', kind: 'appliance', height: 500, equipment: { kind: 'coffee-machine', slideOut: true } },
      { id: 'above', name: 'Подъёмная створка', kind: 'doors', front: 'lift', height: 800, shelves: 0 },
    ] }] },
  ]);
  return spec;
}

describe('Данные опубликованной редакции кухни', () => {
  it('описывает фактические фасады, материалы и разные физические механизмы по адресам рядов', () => {
    const spec = fixture();
    const scene = compileScene(spec);
    const evidence = kitchenRevisionEvidence(spec, scene, { number: 2, publishedAt: '2026-11-24T08:00:00.000Z' });
    expect(evidence.source).toBe('published-cad');
    expect(evidence.publication).toEqual({ number: 2, publishedAt: '2026-11-24T08:00:00.000Z' });
    expect(evidence.rows.map(row => row.id)).toEqual(['base', 'wall', 'tower']);
    const [base, wall, tower] = evidence.rows;
    expect(base).toMatchObject({ opaqueFronts: 5, glazedFronts: 0, milledFronts: 5, appliedHandleFronts: 4,
      milledModuleIds: ['base-storage', 'base-drawer', 'base-cargo'], handleModuleIds: ['base-storage', 'base-drawer'],
      frontMaterials: [{ id: 'front-enamel-white', parts: 5 }], worktopMaterials: [{ id: 'worktop-quartz-light-20', parts: 1 }],
      mechanisms: { ordinaryDrawers: 2, cargo: 1, appliancePullouts: 0, slidingShelves: 0, liftFronts: 0, fixedShelves: 1 } });
    expect(wall).toMatchObject({ opaqueFronts: 0, glazedFronts: 2, milledFronts: 0,
      frontMaterials: [{ id: 'front-glass-graphite-6', parts: 2 }] });
    expect(tower.mechanisms).toEqual({ ordinaryDrawers: 0, cargo: 0, appliancePullouts: 1, slidingShelves: 0,
      liftFronts: 1, fixedShelves: 1 });
    expect(JSON.stringify(evidence)).not.toMatch(/"(?:panels|solids|holes|contours|assumptions|data)"/u);
  });

  it('доверяет опубликованной геометрии при расхождении с параметрами и отделяет ручку от её ножек', () => {
    const spec = fixture();
    const scene = compileScene(spec);
    const face = 'base-storage/door-0';
    const edited = { ...scene, solids: scene.solids?.filter(part => part.id !== face + '-handle/bar'),
      panels: scene.panels.map(part => part.id === face ? { ...part, milling: part.milling?.map(op => ({ ...op, face: 'max' as const })) } : part) };
    const fromArchive = kitchenRevisionEvidence(spec, edited).rows[0];
    expect(spec.modules[0].frontMilling).toBeDefined();
    expect(spec.modules[0].frontHandle).toBeDefined();
    expect(fromArchive).toMatchObject({ milledFronts: 4, appliedHandleFronts: 3 });
    expect(kitchenRevisionEvidence(spec).rows[0]).toMatchObject({ milledFronts: 5, appliedHandleFronts: 4 });
  });

  it('принимает только явно названный целый номер из действующей просьбы', () => {
    expect(requestedKitchenEvidenceRevision('Верни рамочные фасады из редакции 02.')).toBe(2);
    expect(requestedKitchenEvidenceRevision('Покажи как в редакции № 2, с теми же ручками.')).toBe(2);
    expect(requestedKitchenEvidenceRevision('Не как в редакции 03, а как в редакции R2.')).toBe(2);
    expect(requestedKitchenEvidenceRevision('Из редакции 3 не бери фасады.')).toBeUndefined();
    expect(requestedKitchenEvidenceRevision('Переделай по фото, редактировали уже 2 раза.')).toBeUndefined();
    expect(requestedKitchenEvidenceRevision('Возьми из редакции 2.1.')).toBeUndefined();
    expect(requestedKitchenEvidenceRevision('Из редакции 2–3.')).toBeUndefined();
    expect(requestedKitchenEvidenceRevision('Сверь из редакции 2 и как в редакции 3.')).toBeUndefined();
    expect(requestedKitchenEvidenceRevision('Попробуй снова.', [{ role: 'user', text: 'Верни как в редакции 02.' }])).toBe(2);
    expect(requestedKitchenEvidenceRevision('Попробуй снова.', [{ role: 'assistant', text: 'Сделаю как в редакции 02.' }])).toBeUndefined();
  });
});
