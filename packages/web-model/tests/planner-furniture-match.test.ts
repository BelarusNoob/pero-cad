import { describe, expect, it } from 'vitest';
import { defaultDecorCatalog } from '../src/decor-catalog.js';
import { readGlbArtifact } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { nativeValue, readNativeArtifact } from '../src/native-artifact.js';
import { applyPlannerCommands } from '../src/planner-ai-commands.js';
import { createPlannerOwnerAppearanceRevision } from '../src/planner-appearance.js';
import { plannerFurnitureScene } from '../src/planner-export.js';
import { matchPlannerReferenceStyle, placeMeasuredFurniture } from '../src/planner-furniture-match.js';
import type { PlannerMeasuredFurnitureRow } from '../src/planner-furniture-vision-types.js';
import type { PlannerBlockInstance } from '../src/planner-layout-types.js';
import { roomContextId } from '../src/planner-room.js';
import type { PlannerSnapshot } from '../src/planner-room-schema.js';
import { plannerBlockFootprint } from '../src/planner-spatial.js';
import { plannerWallGraphFromRectangle } from '../src/planner-wall-graph.js';
import type { Scene } from '../src/spec.js';
import { getTextureAsset } from '../src/texture-library.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const dimensions = { widthMm: 4200, depthMm: 3000 };
const room = { ...dimensions, heightMm: 2600, wallThicknessMm: 120,
  wallGraph: plannerWallGraphFromRectangle(dimensions), openings: [
    { id: 'win', kind: 'window' as const, wall: 'back', offsetMm: 800, widthMm: 1100, heightMm: 1050, bottomMm: 950 },
    { id: 'door', kind: 'door' as const, wall: 'front', offsetMm: 350, widthMm: 900, heightMm: 2100, bottomMm: 0 },
  ] };
const existing: PlannerBlockInstance = { id: 'ai-block-1', templateId: 'base-door', templateVersion: 1, wall: 'front',
  offsetMm: 1700, elevationMm: 0, dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 } };
const original: PlannerSnapshot = { schemaVersion: 1, room, blocks: [existing],
  sourceInputs: [{ sourceId: 'previous-source', renditionId: 'previous-page', kind: 'room-plan', page: 2, sourceSha256: 'a'.repeat(64) }] };
const sketch: PlannerMeasuredFurnitureRow[] = [{ wall: 'back', offsetMm: 1500, items: [
  { name: 'Духовка', family: 'oven', widthMm: 600, heightMm: 900, depthMm: 620 },
  { name: 'Мойка', family: 'sink', widthMm: 800, heightMm: 900, depthMm: 620 },
  { name: 'Ящики', family: 'drawers', widthMm: 600, heightMm: 900, depthMm: 620 },
] }];

function existingTextures(scene: Scene) {
  const { doc, bytes, start } = readGlbArtifact(makeGlb(scene));
  const { images } = doc as typeof doc & { images: { name: string; mimeType: 'image/png' | 'image/jpeg'; bufferView: number }[] };
  return new Map(images.map(({ name, mimeType, bufferView }) => {
    const view = doc.bufferViews[bufferView];
    const offset = start + (view.byteOffset ?? 0);
    return [name, { mimeType, bytes: bytes.subarray(offset, offset + view.byteLength) }];
  }));
}

describe('Размещение мебели по обмерной схеме', () => {
  it('добавляет все три блока по порядку, сохраняет источник, существующую мебель и проёмы', () => {
    const result = placeMeasuredFurniture('Кухня', original, sketch);
    expect(result.blockIds).toEqual(['ai-block-2', 'ai-block-3', 'ai-block-4']);
    const placed = result.snapshot.blocks!.slice(1);
    expect(placed.map(block => block.templateId)).toEqual(['appliance-base', 'sink-base', 'base-drawers']);
    expect(placed.map(block => block.offsetMm)).toEqual([1500, 2100, 2900]);
    expect(placed.map(({ dimensions }) => dimensions)).toEqual(sketch[0].items.map(({ widthMm, heightMm, depthMm }) =>
      ({ widthMm, heightMm, depthMm })));
    expect(result.snapshot.blocks![0]).toEqual(existing);
    expect(result.snapshot.sourceInputs).toEqual(original.sourceInputs);
    expect(result.snapshot.room.openings).toEqual(room.openings);
    expect(result.scene.panels.filter(item => result.blockIds.includes(item.moduleId)).length).toBeGreaterThan(15);
    expect(result.summary.join(' ')).toContain('800 × 900 × 620');
    expect(original.blocks).toEqual([existing]);
  });

  it('подбирает подходящий шаблон при несовпадении предложенного и сообщает размеры из шаблона', () => {
    const placed = placeMeasuredFurniture('Кухня', { schemaVersion: 1, room }, [{ wall: 'left', offsetMm: 900,
      items: [{ name: 'Ящики', family: 'drawers', templateId: 'base-deep-drawers', widthMm: 400, heightMm: 920, depthMm: 615 },
        { name: 'Навесной открытый шкаф', family: 'open', templateId: 'wall-open', widthMm: 700 }],
    }]);
    expect(placed.snapshot.blocks).toEqual([
      expect.objectContaining({ templateId: 'base-drawers', offsetMm: 900, elevationMm: 0,
        dimensions: { widthMm: 400, heightMm: 920, depthMm: 615 } }),
      expect.objectContaining({ templateId: 'wall-open', offsetMm: 1300, elevationMm: 1450,
        dimensions: { widthMm: 700, heightMm: 645, depthMm: 320 } }),
    ]);
    expect(placed.summary[1]).toMatch(/высота 645 мм.*глубина 320 мм.*по шаблону/iu);
  });

  it('размещает точно измеренные блоки вдоль косой стены с дробным отступом', () => {
    const angled = applyPlannerCommands('Косые стены', { schemaVersion: 1, room: { ...room, openings: [], wallGraph: undefined } },
      [{ op: 'contour', closed: true, points: [{ xMm: 0, zMm: 3000 }, { xMm: 4000, zMm: 4100 },
        { xMm: 5100, zMm: 0 }, { xMm: 0, zMm: 0 }] }]).snapshot;
    const { snapshot, blockIds, scene } = placeMeasuredFurniture('Косая стена', angled, [{ wall: 'wall-1', offsetMm: 150.5,
      items: [{ name: 'Ящики', family: 'drawers', widthMm: 600.125, heightMm: 900, depthMm: 620 },
        { name: 'Дверцы', family: 'doors', widthMm: 700.05, heightMm: 900, depthMm: 620 }],
    }]);
    expect(snapshot.blocks!.map(block => [block.offsetMm, block.dimensions.widthMm])).toEqual([[150.5, 600.125], [750.625, 700.05]]);
    const first = plannerBlockFootprint(snapshot.room, snapshot.blocks![0]);
    expect(first?.yawDegrees).toBeCloseTo(-15.376, 2);
    const moving = scene.motions?.flatMap(motion => motion.tracks.flatMap(track => track.partIds)).filter(id => id.startsWith(blockIds[0]));
    expect(moving?.length).toBeGreaterThan(0);
  });

  it('отклоняет ряд целиком, если проём перекрыт или замер не подходит каталогу', () => {
    expect(() => placeMeasuredFurniture('Комната', original, [{ ...sketch[0], wall: 'front', offsetMm: 700 }]))
      .toThrow(/про[её]м/iu);
    expect(() => placeMeasuredFurniture('Комната', original, [...sketch,
      { wall: 'right', offsetMm: 1000, items: [{ name: 'Мойка', family: 'sink', widthMm: 373 }] }]))
      .toThrow(/мойка.*373/iu);
    expect(original.blocks).toEqual([existing]);
  });

  it('учитывает доступную высоту под окном, когда высота мебели не указана', () => {
    const result = placeMeasuredFurniture('Кухня', original, [{ wall: 'back', offsetMm: 1100,
      items: [{ name: 'Шкаф для хранения', family: 'pantry', templateId: 'tall-pantry', widthMm: 500 }] }]);
    expect(result.snapshot.blocks?.[1]).toMatchObject({ templateId: 'base-cargo', offsetMm: 1100,
      dimensions: { widthMm: 500, heightMm: 870, depthMm: 575 } });
    expect(result.summary[0]).toMatch(/высота 870 мм.*глубина 575 мм.*по шаблону/iu);
  });

  it('отклоняет мебель, пересекающую существующую интерьерную модель', () => {
    const occupied: PlannerSnapshot = { schemaVersion: 1, room: { ...room, openings: [] }, catalogItems: [{
      id: 'stool', anchor: { kind: 'floor', xMm: 1700, zMm: 2320, elevationMm: 0, yawDegrees: 0 },
      asset: { id: 'stool', version: '1', name: 'Табурет', category: 'chairs', aliases: [], kind: 'object',
        dimensions: { widthMm: 300, heightMm: 450, depthMm: 200 }, sha256: 'a'.repeat(64),
        credit: { author: 'Тест', license: 'CC0', licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/', sourceUrl: '' } },
    }] };
    expect(() => placeMeasuredFurniture('Комната', occupied, [{ ...sketch[0], items: [sketch[0].items[0]] }])).toThrow(/табурет.*пересекается/iu);
  });
});

describe('Отделка по референсу', () => {
  it('выбирает фактически доступный дубовый декор и меняет только фасады новых блоков', async () => {
    const result = placeMeasuredFurniture('Кухня', original, [...sketch, { wall: 'left', offsetMm: 900,
      items: [{ name: 'Витрина', family: 'glazed', widthMm: 760, heightMm: 690, depthMm: 350 }] }]);
    const style = await matchPlannerReferenceStyle(result.scene, result.blockIds, { category: 'wood', tone: 'light',
      material: 'Дуб', color: '#cdae87' });
    expect(style.changes.length).toBeGreaterThanOrEqual(3);
    expect(new Set(style.changes.map(change => change.decorId)).size).toBe(1);
    const decor = defaultDecorCatalog().find(style.changes[0].decorId!);
    expect(decor).toMatchObject({ category: 'wood' });
    expect(decor?.name).toMatch(/дуб|oak|rovere|eiche|chêne/iu);
    expect(style.summary).toContain(decor?.name);
    const one = await matchPlannerReferenceStyle(result.scene, result.blockIds, { category: 'wood', tone: 'light',
      material: 'Дуб', color: '#cdae87' }, style.changes[0].partId);
    expect(one.changes).toEqual([style.changes[0]]);
    expect(one.summary).toContain('(1 шт.)');
    expect(getTextureAsset(decor!.id)?.bytes.length).toBeGreaterThan(0);
    const selected = new Set(style.changes.map(change => change.partId));
    const appearance = createPlannerOwnerAppearanceRevision(result.snapshot, result.scene, style.changes, existingTextures(result.scene));
    for (const [index, panel] of result.scene.panels.entries()) {
      const next = appearance.scene.panels[index];
      expect(next.id).toBe(panel.id);
      expect(next.edges).toEqual(panel.edges);
      if (selected.has(panel.id)) {
        expect(result.blockIds).toContain(panel.moduleId);
        expect(['front', 'drawer-front', 'fixed-fascia']).toContain(panel.role);
        expect(panel.materialId).not.toMatch(/glass|mirror/iu);
        expect(next.materialId).not.toBe(panel.materialId);
      } else expect(next.materialId).toBe(panel.materialId);
      if (panel.moduleId === roomContextId || panel.moduleId === existing.id) expect(selected.has(panel.id)).toBe(false);
    }
    const dark = await matchPlannerReferenceStyle(result.scene, result.blockIds, { category: 'wood', tone: 'dark',
      material: 'oak', color: '#463226' });
    expect(dark.changes[0].decorId).not.toBe(decor?.id);
    expect(defaultDecorCatalog().find(dark.changes[0].decorId!)?.name).toMatch(/дуб|oak|rovere|eiche|chêne/iu);
  });

  it('оставляет открытый стеллаж без подмены отделки деталей корпуса', async () => {
    const placed = placeMeasuredFurniture('Комната', { schemaVersion: 1, room }, [{ wall: 'left', offsetMm: 500,
      items: [{ name: 'Стеллаж', family: 'shelves', templateId: 'shelves-grid', widthMm: 1000, heightMm: 1000, depthMm: 370 }] }]);
    const reference = await matchPlannerReferenceStyle(placed.scene, placed.blockIds, { category: 'plain', tone: 'light' });
    expect(reference.changes).toEqual([]);
    expect(reference.summary).toMatch(/фасад/iu);
  });

  it.skipIf(!hasB3dExporter)('сохраняет размеры, панели, кромку и каталоговый декор в нативном B3D', async () => {
    const placed = placeMeasuredFurniture('Кухня', original, sketch);
    const style = await matchPlannerReferenceStyle(placed.scene, placed.blockIds, { category: 'wood', tone: 'light',
      material: 'Дуб', color: '#cdae87' });
    const { scene, glb } = createPlannerOwnerAppearanceRevision(placed.snapshot, placed.scene, style.changes, existingTextures(placed.scene));
    verifyGlbParts(glb, scene);
    const furniture = plannerFurnitureScene(scene);
    const bytes = exportB3dBytesForTest(furniture);
    verifyB3dParts(bytes, furniture);
    const parts = readNativeArtifact(bytes);
    for (const { partId, decorId } of style.changes) {
      const part = parts.get(partId)!;
      const base = placed.scene.panels.find(panel => panel.id === partId)!;
      const material = placed.scene.materials.find(candidate => candidate.id === base.materialId)!;
      expect(part.kind).toBe('panel');
      expect(nativeValue(part.node, 'Thick')).toBe(material.thickness);
      expect(part.properties.get('PERO_TEXTURE_IMAGE')).toBe(decorId);
      expect(part.properties.get('PERO_MATERIAL_BASE_ID')).toBe(material.id);
    }
    expect(nativeValue(parts.get(`${placed.blockIds[0]}/side-l`)!.node, 'Thick')).toBe(16);
    expect(parts.size).toBe(furniture.panels.length + (furniture.solids?.length ?? 0));
    expect([...parts.keys()].some(id => id.startsWith(roomContextId))).toBe(false);
  });
});
