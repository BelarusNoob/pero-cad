import { describe, expect, it } from 'vitest';
import { decorTextureParams, defaultDecorCatalog } from '../src/decor-catalog.js';
import { makeGlb } from '../src/glb.js';
import { readNativeArtifact, nativeValue } from '../src/native-artifact.js';
import { applyPlannerDecor, createPlannerAppearanceRevision } from '../src/planner-appearance.js';
import { plannerFurnitureScene } from '../src/planner-export.js';
import { buildPlannerScene } from '../src/planner-layout.js';
import type { PlannerSnapshot } from '../src/planner-room-schema.js';
import { material } from '../src/spec.js';
import type { Scene } from '../src/spec.js';
import { getTextureAsset } from '../src/texture-library.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const decor = 'facade-egger-h1113', alternative = 'facade-egger-h1180';
const target = 'base-a/side-l', peer = 'base-b/side-l';
const choice = { partId: target, decorId: decor };
const snapshot: PlannerSnapshot = {
  schemaVersion: 1,
  room: { widthMm: 4000, depthMm: 3000, heightMm: 2800, wallThicknessMm: 100, openings: [] },
  blocks: [0, 1].map((i) => ({
    id: i === 0 ? 'base-a' : 'base-b', templateId: 'base-door', templateVersion: 1, wall: 'back',
    dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, offsetMm: 100 + i * 600, elevationMm: 0,
  })),
};
const fixture = () => buildPlannerScene('Кухня', snapshot);

function panel(scene: Scene, id: string) {
  return scene.panels.find(part => part.id === id)!;
}

function paint(scene: Scene, partId: string) {
  return scene.materials.find(item => item.id === panel(scene, partId).materialId)!;
}

function imageBytes(glb: Buffer, name: string) {
  const end = 20 + glb.readUInt32LE(12);
  const document = JSON.parse(glb.toString('utf8', 20, end)) as {
    images?: { name: string; bufferView: number }[];
    bufferViews: { byteOffset: number; byteLength: number }[];
  };
  const image = document.images?.find(item => item.name === name);
  if (!image) return;
  const view = document.bufferViews[image.bufferView], offset = end + 8 + view.byteOffset;
  return glb.subarray(offset, offset + view.byteLength);
}

describe('Перенос декоров в рабочую редакцию конструктора', () => {
  it('меняет только наружный декор конкретной панели и сохраняет физическую основу', () => {
    const base = fixture(), archived = structuredClone(base);
    const styled = applyPlannerDecor(base, [choice]);
    expect(base).toEqual(archived);
    const selected = panel(styled, target);
    const stock = paint(base, target), selectedPaint = paint(styled, target);
    const params = decorTextureParams(defaultDecorCatalog().find(decor)!);
    expect(selected).toEqual({ ...panel(base, target), materialId: selectedPaint.id });
    expect(selectedPaint).toMatchObject({ baseMaterialId: stock.id, thickness: 16,
      color: params.color.toLowerCase(), texture: { image: decor, scaleMm: params.scaleMm,
        scaleMmY: params.scaleMmY, rotationDeg: params.rotationDeg },
    });
    expect(styled.panels.filter(item => item.id !== target)).toEqual(base.panels.filter(item => item.id !== target));
    const changed = applyPlannerDecor(styled, [{ partId: target, decorId: alternative }]);
    expect(paint(changed, target).baseMaterialId).toBe(stock.id);
    verifyGlbParts(makeGlb(styled), styled);
  });

  it('переносит принятое изменение на точную сцену и побайтно сохраняет прежнюю встроенную текстуру', () => {
    const base = fixture(), image = getTextureAsset('oak-veneer')!;
    const priorStock = { ...paint(base, peer), id: 'archived-stock', baseMaterialId: 'board-oak',
      texture: { image: 'archived-face-map', scaleMm: 250, scaleMmY: 470, rotationDeg: 31 },
    };
    const saved: Scene = { ...base, materials: [...base.materials, priorStock],
      panels: base.panels.map(item => item.id === peer ? { ...item, materialId: priorStock.id } : item),
      motionWarnings: [{ motionId: 'saved-motion', partId: peer, againstId: target, at: 0.4,
        message: 'Сохранённое предупреждение' }],
    };
    const storedImage = { bytes: image.bytes, mimeType: image.mimeType };
    const embedded = new Map([['archived-face-map', storedImage], ['oak-veneer', storedImage]]);
    const originalGlb = makeGlb(saved, embedded);
    // В редакции хранится уже скомпилированный габарит панели, а не указание пересобрать её из текущего шаблона.
    const prior: PlannerSnapshot = { ...snapshot, blocks: snapshot.blocks!.map((block, i) =>
      i === 0 ? { ...block, dimensions: { ...block.dimensions, widthMm: 720 } } : block),
      appearance: [{ partId: peer, decorId: alternative }, { partId: target, decorId: alternative }],
    };
    const revision = createPlannerAppearanceRevision(prior, saved, [choice], embedded);
    expect(revision.snapshot.appearance).toEqual([choice, { partId: peer, decorId: alternative }]);
    expect(prior.appearance?.[1].decorId).toBe(alternative);
    expect(revision.snapshot.blocks).toBe(prior.blocks);
    expect(revision.scene.bounds).toEqual(saved.bounds);
    expect(revision.scene.motionWarnings).toEqual(saved.motionWarnings);
    expect(panel(revision.scene, peer)).toEqual(panel(saved, peer));
    expect(panel(revision.scene, target).max).toEqual(panel(saved, target).max);
    expect(imageBytes(revision.glb, 'archived-face-map')).toEqual(imageBytes(originalGlb, 'archived-face-map'));
    expect(imageBytes(revision.glb, decor)).toEqual(getTextureAsset(decor)?.bytes);
    expect(embedded.has(decor)).toBe(false);
    verifyGlbParts(revision.glb, revision.scene);
  });

  it('отклоняет чужую деталь, материалы помещения, стекло, неизвестный декор и дубли', () => {
    const base = fixture();
    const forbidden = material('front-glass-clear-6');
    const glass = { ...base, materials: [...base.materials, forbidden],
      panels: base.panels.map(item => item.id === target ? { ...item, materialId: forbidden.id } : item),
    };
    const roomPanel = base.panels.find(item => item.moduleId === 'room-context')!;
    for (const [scene, choices] of [
      [base, [{ ...choice, partId: 'нет-детали' }]],
      [base, [{ ...choice, partId: roomPanel.id }]],
      [glass, [choice]],
      [base, [{ ...choice, decorId: 'facade-missing' }]],
      [base, [choice, { ...choice, decorId: alternative }]],
    ] as const) {
      expect(() => applyPlannerDecor(scene, choices)).toThrow(expect.objectContaining({ code: 'MODEL_INVALID' }));
    }
    expect(applyPlannerDecor(base, [])).toBe(base);
  });

  it.skipIf(!hasB3dExporter)('сохраняет редактируемую панель БАЗИС 16 мм после переноса декора', () => {
    const scene = plannerFurnitureScene(applyPlannerDecor(fixture(), [choice]));
    const bytes = exportB3dBytesForTest(scene);
    verifyB3dParts(bytes, scene);
    const side = readNativeArtifact(bytes).get(target)!;
    expect(nativeValue(side.node, 'Thick')).toBe(16);
    expect(side.properties.get('PERO_MATERIAL_BASE_ID')).toBe('board-oak');
    expect(side.properties.get('PERO_TEXTURE_IMAGE')).toBe(decor);
  });
});
