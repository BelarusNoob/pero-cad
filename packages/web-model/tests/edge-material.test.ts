import { describe, expect, it } from 'vitest';
import { estimateScene, type RateSnapshot } from '../src/estimate.js';
import { compileWebModel } from '../src/index.js';
import { compileScene } from '../src/scene.js';
import { changeWebMaterial, material, materialOptions, resolveEdgeMaterial, webSpecSchema, type Scene } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const rates: RateSnapshot = {
  version: 'qa-edge-stock', effectiveFrom: '2026-02-01', currency: 'BYN',
  items: [
    { id: 'edge-oak', sku: 'QA-ABS-OAK-1', unit: 'м', purchaseUnitSize: '1', price: '3.00' },
    { id: 'edge-oak-2', sku: 'QA-ABS-OAK-2', unit: 'м', purchaseUnitSize: '1', price: '8.00' },
    { id: 'edge-white-2', sku: 'QA-ABS-WHITE-2', unit: 'м', purchaseUnitSize: '1', price: '7.00' },
  ],
};
const target = { kind: 'part' as const, id: 'shelf/panel' };

function edge(side: 'left' | 'right' | 'top' | 'bottom', materialId: string, thickness: number) {
  return {
    action: 'setEdge' as const, target, selector: { kind: 'side' as const, side },
    edge: { materialId, thickness, width: 22 },
  };
}

function shelf(objectEdits: ReturnType<typeof edge>[]) {
  return webSpecSchema.parse({
    version: 1, name: 'Полка',
    panels: [{ id: 'shelf', name: 'Полка', plane: 'xy', uSize: 500, vSize: 250, thickness: 18, materialId: 'board-oak' }],
    objectEdits,
  });
}

describe('Кромка и исходная закупочная позиция', () => {
  it('сохраняет прежние позиции 1 мм и регистрирует отдельные позиции 2 мм', () => {
    expect(materialOptions().filter((item) => item.kind === 'edge' && item.id !== 'edge-graphite-sketch').map(({ id, thickness }) => [id, thickness]))
      .toEqual([['edge-beige-matte-preview', 1], ['edge-wood-light-preview', 1], ['edge-oak-pale', 1],
        ['edge-oak', 1], ['edge-white', 1], ['edge-oak-2', 2], ['edge-white-2', 2]]);
    expect(resolveEdgeMaterial('edge-oak', 2)).toMatchObject({
      id: 'edge-oak-2', name: 'Кромка ABS Дуб 2 мм', thickness: 2, unit: 'м',
    });
    expect(resolveEdgeMaterial('edge-white-2', 1)).toEqual(material('edge-white'));
  });

  it('учитывает графитовую кромку эскиза отдельно без заимствования цены дуба', () => {
    const id='edge-graphite-sketch';
    expect(resolveEdgeMaterial(id,1)).toMatchObject({id,kind:'edge',thickness:1,unit:'м',appearanceEstimate:true});
    const compiled=compileWebModel(shelf([edge('bottom',id,1)]),rates);
    expect(compiled.estimate.groups[1].items).toMatchObject([{id,quantity:.5,amount:null,unitPrice:null}]);
  });

  it('использует фактический Mat в сцене, GLB и смете прежней спецификации, сохраняя старые команды', () => {
    const spec = shelf([edge('bottom', 'edge-oak', 1), edge('top', 'edge-oak', 2), edge('right', 'edge-oak', 1.5)]);
    const frozen = JSON.stringify(spec);
    const compiled = compileWebModel(spec, rates);
    expect(JSON.stringify(spec)).toBe(frozen);
    expect(compiled.scene.panels[0].edges).toMatchObject([
      { materialId: 'edge-oak', thickness: 1, width: 22 },
      { materialId: 'edge-oak-2', thickness: 2, width: 22 },
      { materialId: 'edge-oak-custom-1p5', thickness: 1.5, width: 22 },
    ]);
    const unnamed = compiled.scene.materials.find(({ id }) => id === 'edge-oak-custom-1p5')!;
    expect(unnamed).toMatchObject({ name: 'Кромка ABS Дуб 1,5 мм', thickness: 1.5, unit: 'м' });
    expect(unnamed).not.toHaveProperty('baseMaterialId');
    expect(compiled.estimate.groups[1].items).toMatchObject([
      { id: 'edge-oak', quantity: 0.5, amount: '1.50', rate: { sku: 'QA-ABS-OAK-1' } },
      { id: 'edge-oak-2', quantity: 0.5, amount: '4.00', rate: { sku: 'QA-ABS-OAK-2' } },
      { id: 'edge-oak-custom-1p5', quantity: 0.25, amount: null, unitPrice: null },
    ]);
    const jsonLength = compiled.glb.readUInt32LE(12);
    const gltf = JSON.parse(compiled.glb.toString('utf8', 20, 20 + jsonLength).trimEnd());
    const names = Object.fromEntries(gltf.meshes[0].primitives.slice(1).map((primitive: {
      material: number; extras: { edgeMaterialId: string };
    }) => [primitive.extras.edgeMaterialId, gltf.materials[primitive.material].name]));
    expect(names).toEqual({
      'edge-oak': 'Кромка ABS Дуб 1 мм',
      'edge-oak-2': 'Кромка ABS Дуб 2 мм',
      'edge-oak-custom-1p5': 'Кромка ABS Дуб 1,5 мм',
    });
    if (hasB3dExporter) {
      const panel = exportB3dForTest(compiled.scene).find(n => child(n,'Type').value === 4002)!;
      const thickBand = child(panel,'Butts').children.find(n => child(n,'Thick').value === 2)!;
      expect(child(thickBand,'Mat').value).toBe(names['edge-oak-2']);
      expect(child(thickBand,'Sign').value).toBe(names['edge-oak-2']);
    }
  });

  it('оценивает сохранённую сцену по измеренной толщине без подстановки цены 1 мм', () => {
    const spec = shelf([edge('bottom', 'edge-oak', 2)]);
    const current = compileScene(spec);
    const archived: Scene = {
      ...current,
      materials: [...current.materials.filter(({ id }) => id !== 'edge-oak-2'), material('edge-oak')],
      panels: current.panels.map((panel) => ({
        ...panel, edges: panel.edges.map((existing) => ({ ...existing, materialId: 'edge-oak' })),
      })),
    };
    const frozen = JSON.stringify(archived);
    const legacyQuote = estimateScene(archived, spec, { ...rates, items: rates.items.slice(0, 1) });
    expect(legacyQuote.groups[1].items).toMatchObject([{ id: 'edge-oak-2', quantity: 0.5, amount: null }]);
    expect(estimateScene(archived, spec, rates).groups[1].items).toMatchObject([
      { id: 'edge-oak-2', amount: '4.00', rate: { sku: 'QA-ABS-OAK-2' } },
    ]);
    expect(JSON.stringify(archived)).toBe(frozen);
  });

  it('заменяет кромку по фактическому ID, оставляя соседнюю кромку другого калибра', () => {
    const spec = shelf([edge('bottom', 'edge-oak', 1), edge('top', 'edge-oak', 2)]);
    const current = compileScene(spec);
    const editOne = compileScene(changeWebMaterial(spec, 'edge-oak', 'edge-white', current));
    expect(editOne.panels[0].edges).toMatchObject([
      { materialId: 'edge-white', thickness: 1 }, { materialId: 'edge-oak-2', thickness: 2 },
    ]);
    const editTwo = compileScene(changeWebMaterial(spec, 'edge-oak-2', 'edge-white-2', current));
    expect(editTwo.panels[0].edges).toMatchObject([
      { materialId: 'edge-oak', thickness: 1 }, { materialId: 'edge-white-2', thickness: 2 },
    ]);
    const changedGauge = compileScene(changeWebMaterial(spec, 'edge-oak-2', 'edge-white', current));
    expect(changedGauge.panels[0].edges[1]).toMatchObject({ materialId: 'edge-white', thickness: 1, width: 22 });
  });

  it('сохраняет физическую толщину при смене декора у исторического ошибочного Mat', () => {
    const spec = shelf([edge('bottom', 'edge-oak', 2)]);
    const current = compileScene(spec);
    const legacy: Scene = {
      ...current, materials: [...current.materials, material('edge-oak')],
      panels: current.panels.map((panel) => ({
        ...panel, edges: panel.edges.map((edge) => ({ ...edge, materialId: 'edge-oak' })),
      })),
    };
    const changed = compileScene(changeWebMaterial(spec, 'edge-oak', 'edge-white', legacy));
    expect(changed.panels[0].edges).toMatchObject([{ thickness: 2, materialId: 'edge-white-2', width: 22 }]);
  });
});
