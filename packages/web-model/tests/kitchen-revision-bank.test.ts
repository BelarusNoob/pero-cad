import { describe, expect, it } from 'vitest';
import { buildKitchenLayout } from '../src/kitchen-layout.js';
import { kitchenBankRevisionSchema, rebuildBank } from '../src/kitchen-revision-bank.js';
import { compileScene } from '../src/scene.js';
import { type WebSpec } from '../src/spec.js';
import { exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const names = ['glass-a', 'glass-b', 'glass-c', 'glass-d'];
const deviceColumn = ['tall-dev-base', 'tall-dev-niche', 'tall-dev-top'];
const coffee = 'tall-cof-niche';
const cargo = 'tall-cargo';
const storage = 'tall-storage';
const widths = { upper: 1850, cabinet: 600, cargo: 350, storage: 300 };
const bodyFinishes = { boardMaterial: 'board-white', frontMaterial: 'front-oak-veneer-19', edgeMaterial: 'edge-oak' };

function fixture(): WebSpec {
  const base = { origin: [500, 0, 2000], yaw: 90, length: widths.upper };
  const { spec } = buildKitchenLayout({ name: 'Пеналы с приборами', plans: [
    { ...base, id: 'tall', name: 'Кухонные пеналы', kind: 'tall', height: 2200, depth: 600, purpose: 'Корпуса' },
    { ...base, id: 'glass', name: 'Витрины', kind: 'upper', height: 500, depth: 340, origin: [500, 2200, 2000], purpose: 'Верх' },
  ] }, [{ runId: 'tall', finishes: bodyFinishes, modules: [
    { id: 'storage', name: 'Открытый стеллаж', kind: 'open', width: widths.storage, height: 2200, shelves: 4 },
    { id: 'cargo', name: 'Карго', kind: 'pullout', width: widths.cargo, height: 2200, shelves: 4 },
    { id: 'dev', name: 'Техника', kind: 'doors', width: widths.cabinet, height: 2200, zones: [
      { id: 'base', name: 'Низ духовки', kind: 'doors', height: 660, doors: 1 },
      { id: 'niche', name: 'Духовка', kind: 'appliance', height: 648,
        equipment: { kind: 'oven', width: 560, height: 596, depth: 560 } },
      { id: 'top', name: 'Верх духовки', kind: 'doors', height: 892, doors: 1 },
    ] },
    { id: 'cof', name: 'Кофейный пенал', kind: 'doors', width: widths.cabinet, height: 2200, zones: [
      { id: 'base', name: 'Низ кофейной ниши', kind: 'doors', height: 660, doors: 1 },
      { id: 'niche', name: 'Кофемашина с выкатной полкой', kind: 'appliance', height: 633,
        equipment: { kind: 'coffee-machine', width: 560, height: 560, depth: 450, slideOut: true } },
      { id: 'lift', name: 'Подъёмный фасад верхней ниши', kind: 'doors', front: 'lift', height: 440 },
      { id: 'top', name: 'Верх кофейной ниши', kind: 'doors', height: 467, doors: 1 },
    ] },
  ] }, { runId: 'glass', modules: ['a','b','c','d'].map(id => ({ id, name: `Витрина ${id}`, kind: 'doors',
    front: 'glass', doors: 1, width: widths.upper / 4, shelves: 1, lightingK: 3000 })) }]);
  return { ...spec, objectEdits: spec.modules.map(module => ({ action: 'translate', target: { kind: 'module', id: module.id }, delta: [40, 0, -80] })) };
}

const applianceColumn = { moduleIds: deviceColumn, zones: [
  { id: 'base', name: 'Низ новой колонны', kind: 'doors', height: 660, doors: 1 },
  { id: 'oven', name: 'Духовой шкаф', kind: 'appliance', height: 648,
    equipment: { kind: 'oven', width: 560, height: 596, depth: 560 } },
  { id: 'microwave', name: 'Верхний прибор', kind: 'appliance', height: 420, equipment: { kind: 'microwave' } },
  { id: 'top', name: 'Верх новой колонны', kind: 'doors', height: 472, doors: 1 },
] };
const storageColumn = { moduleIds: [storage], zones: [
  { id: 'low', name: 'Глухой нижний пенал', kind: 'doors', height: 900, doors: 1 },
  { id: 'niche', name: 'Ниша над столешницей', kind: 'open', height: 350, shelves: 0 },
  { id: 'top', name: 'Глухой верхний пенал', kind: 'doors', height: 950, doors: 1 },
] };

describe('Перестройка высоких мебельных рядов по выбранным модулям', () => {
  it('заменяет четыре витрины тремя равными, сохраняя свет, положение и ориентацию ряда', () => {
    const source = fixture();
    const before = compileScene(source);
    const initialPanes = before.panels.filter(panel => panel.materialId.startsWith('front-glass-'));
    const { spec, scene } = rebuildBank(source, { upper: { moduleIds: names.slice().reverse(), sections: 3, frameWidthMm: 16,
      glassMaterialId: 'front-glass-clear-6', frameMaterialId: 'metal-stainless' } });
    const panes = scene.panels.filter(panel => panel.materialId === 'front-glass-clear-6');
    expect(panes).toHaveLength(3);
    for (const part of panes) {
      expect(part.max[2] - part.min[2]).toBeCloseTo(widths.upper / 3 - 36, 6);
      expect(part.min[0]).toBeCloseTo(initialPanes[0].min[0], 6);
      expect(part.min[1]).toBeCloseTo(initialPanes[0].min[1] - 12, 6);
    }
    expect(Math.min(...panes.map(p => p.min[2]))).toBeCloseTo(Math.min(...initialPanes.map(p => p.min[2])) - 12, 6);
    expect(Math.max(...panes.map(p => p.max[2]))).toBeCloseTo(Math.max(...initialPanes.map(p => p.max[2])) + 12, 6);
    expect(scene.solids?.filter(part => part.materialId === 'component-light-diffuser' && part.name.includes('3000 K'))).toHaveLength(3);
    expect(scene.solids?.filter(part => part.materialId === 'metal-stainless' && panes.some(pane => pane.groupId === part.groupId))).toHaveLength(12);
    const rail = scene.solids!.find(part => part.groupId === panes[0].groupId && part.id.endsWith('-left/solid'))!;
    expect(rail.max[2] - rail.min[2]).toBeCloseTo(16, 7);
    expect(scene.motions?.filter(motion => motion.tracks.some(track => track.partIds.some(value => panes.some(pane => pane.id === value)))))
      .toHaveLength(3);
    expect(spec.objectEdits?.some(edit => names.includes(edit.target.id))).toBe(false);
    expect(scene.bounds).toEqual(before.bounds);
    if (hasB3dExporter) expect(exportB3dForTest(scene).length).toBeGreaterThan(scene.panels.length);
  });

  it('размещает видимые приборы в одном вертикальном ряду и сохраняет выкатной доступ за новым фасадом', () => {
    const source = fixture(), before = compileScene(source), original = JSON.stringify(source);
    const { spec, scene } = rebuildBank(source, { applianceColumn, conceal: [{ moduleId: coffee, opening: 'lift' }] });
    const bodies = (scene.solids ?? []).filter(part => part.id.endsWith('-device-box/solid') && part.moduleId !== coffee).sort((a, b) => a.min[1] - b.min[1]);
    expect(bodies).toHaveLength(2);
    expect(bodies[1].min[1]).toBeGreaterThan(bodies[0].max[1]);
    expect((bodies[0].min[2] + bodies[0].max[2]) / 2).toBeCloseTo((bodies[1].min[2] + bodies[1].max[2]) / 2, 7);
    const front = scene.panels.find(panel => panel.id === coffee + '/door-0')!;
    const tray = scene.panels.find(panel => panel.id === coffee + '-device-tray/panel')!;
    const device = scene.solids!.find(part => part.id === coffee + '-device-box/solid')!;
    expect(front.materialId).toBe(bodyFinishes.frontMaterial);
    expect(tray.min[0]).toBeGreaterThan(front.max[0]);
    expect(device.min[0]).toBeGreaterThan(front.max[0]);
    expect(tray.max[0]).toBeLessThanOrEqual(1138);
    const sliding = scene.motions!.find(motion => motion.id === coffee + '-device')!;
    const lift = scene.motions?.find(motion => motion.tracks.some(track => track.partIds.includes(front.id)));
    expect(sliding).toEqual({ ...before.motions?.find(motion => motion.id === sliding.id), requiresOpen: [lift?.id] });
    expect(lift?.tracks[0]).toMatchObject({ type: 'hinge', axis: [0, 0, -1], angleDegrees: 90 });
    const track = lift!.tracks[0];
    if (track.type !== 'hinge') throw new Error('Ожидалась траектория подъёма');
    const openDoorBottom = track.pivot[1] - (front.max[0] - track.pivot[0]);
    expect(device.max[1]).toBeLessThan(openDoorBottom);
    expect(scene.motions?.find(motion => motion.id === cargo + '-carriage')).toEqual(before.motions?.find(motion => motion.id === cargo + '-carriage'));
    expect(spec.modules.find(module => module.id === cargo)?.width).toBe(350);
    const ids = new Set([...scene.panels, ...(scene.solids ?? [])].map(part => part.id));
    expect(scene.motions!.every(motion => motion.tracks.every(track => track.partIds.every(id => ids.has(id))))).toBe(true);
    expect(JSON.stringify(source)).toBe(original);
  });

  it('связывает полку с распашным фасадом при достаточном боковом зазоре', () => {
    const { scene } = rebuildBank(fixture(), { conceal: [{ moduleId: coffee, opening: 'door' }] });
    const cover = scene.motions!.find(motion => motion.tracks.some(track => track.partIds.includes(coffee + '/door-0')))!;
    const tray = scene.motions!.find(motion => motion.id === coffee + '-device')!;
    expect(cover.tracks[0]).toMatchObject({ type: 'hinge', axis: [0, 1, 0], angleDegrees: 120 });
    expect(tray.requiresOpen).toEqual([cover.id]);
  });

  it('делит открытый стеллаж на глухие зоны и нишу без потери соседних механизмов', () => {
    const source = fixture(), before = compileScene(source);
    const { spec, scene } = rebuildBank(source, { storageColumn });
    const sections = spec.modules.filter(module => storageColumn.zones.some(part => part.name === module.name));
    expect(sections.map(({ y, height, width, depth, doors }) => [y, height, width, depth, doors])).toEqual([
      [0, 900, 300, 600, 1], [900, 350, 300, 600, 0], [1250, 950, 300, 600, 1],
    ]);
    const extent = (parts: typeof scene.panels) => [0, 1, 2].map(axis => [
      Math.min(...parts.map(part => part.min[axis])), Math.max(...parts.map(part => part.max[axis])),
    ]);
    expect(extent(scene.panels.filter(panel => sections.some(module => module.id === panel.moduleId))))
      .toEqual(extent(before.panels.filter(panel => panel.moduleId === storage)));
    expect(scene.motions?.find(motion => motion.id === cargo + '-carriage')).toEqual(before.motions?.find(motion => motion.id === cargo + '-carriage'));
    expect(scene.motions?.find(motion => motion.id === coffee + '-device')).toEqual(before.motions?.find(motion => motion.id === coffee + '-device'));
    expect(() => rebuildBank(source, { storageColumn: { ...storageColumn, moduleIds: deviceColumn } })).toThrow(/уже содержит технику/u);
  });

  it('создаёт глухой добор в недоступной нижней зоне', () => {
    const { scene, spec } = rebuildBank(fixture(), { storageColumn: { ...storageColumn, fixedZoneIds: ['low'] } });
    const low = spec.modules.find(module => module.name === storageColumn.zones[0].name)!;
    const fill = scene.panels.find(panel => panel.role === 'fixed-fascia' && panel.moduleId === low.id)!;
    expect(low).toMatchObject({ doors: 0, frontClearance: 19 });
    expect(fill.materialId).toBe(bodyFinishes.frontMaterial);
    expect(scene.motions?.some(motion => motion.tracks.some(track => track.partIds.includes(fill.id)))).toBe(false);
  });

  it('отклоняет неоднозначный выбор, разрыв ряда, изменение размеров стека и замену полки со связями', () => {
    const spec = fixture();
    expect(kitchenBankRevisionSchema.safeParse({ upper: { moduleIds: [names[0], names[0]], sections: 3 } }).success).toBe(false);
    expect(() => rebuildBank(spec, { upper: { moduleIds: [names[0], names[2]], sections: 2 } })).toThrow(/непрерывном ряду/u);
    expect(() => rebuildBank(spec, { applianceColumn: { ...applianceColumn, moduleIds: [cargo] } })).toThrow(/выкатную полку/u);
    const zones = applianceColumn.zones.map((section, index) => index === 0 ? { ...section, height: 661 } : section);
    expect(() => rebuildBank(spec, { applianceColumn: { ...applianceColumn, zones } })).toThrow(/высота зон/u);
    const processed = { ...spec, objectEdits: [...spec.objectEdits ?? [], {
      action: 'setAppearance' as const, target: { kind: 'module' as const, id: names[0] }, color: '#554411',
    }] };
    expect(() => rebuildBank(processed, { upper: { moduleIds: names, sections: 3 } })).toThrow(/собственная обработка/u);
  });
});
