import { describe, expect, it } from 'vitest';
import { estimateScene, type RateSnapshot } from '../src/estimate.js';
import { compileScene } from '../src/scene.js';
import { changeWebMaterial, material, webSpecSchema, type Scene } from '../src/spec.js';

const plain = {
  version: 1, name: 'Фасады',
  panels: [
    { id: 'first', name: 'Первая панель', plane: 'xy', uSize: 500, vSize: 500, thickness: 16, materialId: 'board-oak' },
    { id: 'second', name: 'Вторая панель', plane: 'xy', uSize: 500, vSize: 500, thickness: 16, materialId: 'board-oak', x: 550 },
  ],
};
const rates: RateSnapshot = {
  version: 'qa-stock', effectiveFrom: '2026-02-01', currency: 'BYN',
  items: [
    { id: 'board-oak', sku: 'OAK', unit: 'м²', purchaseUnitSize: '1', price: '20' },
    { id: 'board-white', sku: 'WHITE', unit: 'м²', purchaseUnitSize: '1', price: '30' },
  ],
};

function part(id: string) {
  return { kind: 'part' as const, id };
}

function assigned(scene: Scene, partId: string) {
  const panel = scene.panels.find((entry) => entry.id === partId)!;
  return scene.materials.find((entry) => entry.id === panel.materialId)!;
}

describe('Смена материала подтверждённой модели', () => {
  it('обновляет ранее записанные setMaterial и setEdge, сохраняя явный вид и раскрой кромки', () => {
    const first = part('first/panel');
    const stored = webSpecSchema.parse({
      ...plain, objectEdits: [
        { action: 'setMaterial', target: first, materialId: 'board-white' },
        { action: 'setAppearance', target: first, color: '#ebcead', texture: { image: 'none' } },
        { action: 'setEdge', target: first, selector: { kind: 'side', side: 'top' },
          edge: { materialId: 'edge-white', thickness: 2, width: 23 } },
      ],
    });
    const updated = changeWebMaterial(stored, 'board-white', 'board-graphite', compileScene(stored));
    const edged = changeWebMaterial(updated, 'edge-white-2', 'edge-oak-2', compileScene(updated));
    const output = compileScene(edged);
    expect(assigned(output, first.id)).toMatchObject({
      baseMaterialId: 'board-graphite', color: '#ebcead', texture: { image: 'none' },
    });
    expect(output.panels.find((panel) => panel.id === first.id)?.edges).toMatchObject([
      { materialId: 'edge-oak-2', thickness: 2, width: 23 },
    ]);
    expect(assigned(output, 'second/panel').id).toBe('board-oak');
    expect(stored.objectEdits?.[0]).toMatchObject({ materialId: 'board-white' });
  });

  it('заменяет только выбранный внешний вариант и пересчитывает его отдельный артикул', () => {
    const first = part('first/panel');
    const stored = webSpecSchema.parse({
      ...plain, objectEdits: [
        { action: 'setAppearance', target: first, texture: { image: 'oak-veneer', rotationDeg: 24, scaleMm: 360 } },
      ],
    });
    const current = compileScene(stored);
    const target = assigned(current, first.id);
    const updated = changeWebMaterial(stored, target.id, 'board-white', current);
    const scene = compileScene(updated);
    expect(assigned(scene, first.id)).toMatchObject({
      baseMaterialId: 'board-white', color: material('board-white').color,
      texture: { image: 'oak-veneer', rotationDeg: 24, scaleMm: 360 },
    });
    expect(assigned(scene, 'second/panel').id).toBe('board-oak');
    const estimate = estimateScene(scene, updated, rates);
    expect(estimate.groups[0].items).toMatchObject([
      { id: 'board-white', quantity: 0.25, amount: '7.50', rate: { sku: 'WHITE' } },
      { id: 'board-oak', quantity: 0.25, amount: '5.00', rate: { sku: 'OAK' } },
    ]);
  });

  it('сохраняет точный оформленный вид из старой операции setMaterial при глобальной замене основы', () => {
    const first = part('first/panel'), second = part('second/panel');
    const styled = webSpecSchema.parse({
      ...plain, objectEdits: [{ action: 'setAppearance', target: first, color: '#bba877', texture: { image: 'none' } }],
    });
    const appearanceId = assigned(compileScene(styled), first.id).id;
    const stored = webSpecSchema.parse({
      ...styled, objectEdits: [...styled.objectEdits!, { action: 'setMaterial', target: second, materialId: appearanceId }],
    });
    const changed = changeWebMaterial(stored, 'board-oak', 'board-white', compileScene(stored));
    const scene = compileScene(changed);
    for (const { id } of [first, second]) expect(assigned(scene, id)).toMatchObject({
      baseMaterialId: 'board-white', color: '#bba877', texture: { image: 'none' },
    });
    expect(changed.objectEdits).toHaveLength(3);
  });

  it('разрешает новую библиотечную отделку только у явно выбранного оформленного варианта', () => {
    const assembly = webSpecSchema.parse({
      version: 1, name: 'Круглая тумба',
      assemblies: [{ id: 't', name: 'Тумба', template: 'round-drawer-430' }],
    });
    const initial = compileScene(assembly);
    const oak = initial.panels.filter((panel) => panel.materialId === 'reference-oak');
    expect(oak.length).toBeGreaterThan(1);
    const styled = webSpecSchema.parse({
      ...assembly, objectEdits: [{ action: 'setAppearance', target: part(oak[0].id), color: '#ccb997' }],
    });
    const current = compileScene(styled);
    const appearanceId = assigned(current, oak[0].id).id;
    const changed = changeWebMaterial(styled, appearanceId, 'tone-oak-smoked', current);
    const scene = compileScene(changed);
    expect(assigned(scene, oak[0].id)).toMatchObject({ baseMaterialId: 'tone-oak-smoked', color: '#ccb997' });
    expect(assigned(scene, oak[1].id).id).toBe('reference-oak');
    expect(changed.assemblies).toEqual(styled.assemblies);
    expect(() => changeWebMaterial(styled, appearanceId, 'front-oak', current)).toThrow(/совместимую отделку/);
  });
});
