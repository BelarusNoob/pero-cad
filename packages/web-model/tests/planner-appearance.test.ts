import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { decorTextureParams, defaultDecorCatalog } from '../src/decor-catalog.js';
import { readGlbTriangles } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { readNativeArtifact, nativeValue } from '../src/native-artifact.js';
import { applyPlannerDecor, createPlannerAppearanceRevision, createPlannerOwnerAppearanceRevision,
  reapplyArchivedPlannerAppearance } from '../src/planner-appearance.js';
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

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

describe('Перенос декоров в рабочую редакцию конструктора', () => {
  it('возвращает исходный материал выбранной панели из архива, сохраняя геометрию и соседний декор', async () => {
    const base = fixture(), oak = getTextureAsset('oak-veneer')!;
    const stock = { ...paint(base, target), id: 'archived-stock', name: 'Шпон из редакции', color: '#674a33',
      texture: { image: 'pinned-stock-map', scaleMm: 219, scaleMmY: 462, rotationDeg: 31 },
    };
    const saved: Scene = { ...base, materials: [...base.materials, stock],
      panels: base.panels.map(part => part.id === target ? { ...part, materialId: stock.id } : part),
    };
    const originalSnapshot: PlannerSnapshot = { ...snapshot, blocks: snapshot.blocks!.map((block, i) =>
      i === 0 ? { ...block, dimensions: { ...block.dimensions, widthMm: 720 } } : block),
    };
    const stockPng = await sharp({ create: { width: 7, height: 5, channels: 3, background: '#674a33' } }).png().toBuffer();
    const peerPng = await sharp({ create: { width: 6, height: 8, channels: 3, background: '#3b335b' } }).png().toBuffer();
    const archived = new Map([
      ['pinned-stock-map', { bytes: stockPng, mimeType: 'image/png' as const }],
      ['oak-veneer', { bytes: oak.bytes, mimeType: oak.mimeType }],
      [alternative, { bytes: peerPng, mimeType: 'image/png' as const }],
    ]);
    const peerChoice = { partId: peer, decorId: alternative };
    const first = createPlannerOwnerAppearanceRevision(originalSnapshot, saved, [peerChoice, choice], archived);
    expect(first.snapshot.appearance).toEqual([choice, peerChoice]);
    expect(originalSnapshot.appearance).toBeUndefined();
    expect(paint(first.scene, target)).toMatchObject({ baseMaterialId: stock.id, texture: { image: decor } });
    expect(digest(imageBytes(first.glb, 'pinned-stock-map')!)).toBe(digest(stockPng));
    const painted = { ...paint(first.scene, target) };

    const applied = getTextureAsset(decor)!;
    const firstArchive = new Map(archived).set(decor, { bytes: applied.bytes, mimeType: applied.mimeType });
    const reset = createPlannerOwnerAppearanceRevision(first.snapshot, first.scene, [{ partId: target, decorId: null }], firstArchive);
    expect(reset.snapshot.appearance).toEqual([peerChoice]);
    expect(reset.snapshot.blocks).toBe(first.snapshot.blocks);
    expect(reset.snapshot.room).toBe(first.snapshot.room);
    expect(first.snapshot.appearance).toEqual([choice, peerChoice]);
    expect(paint(first.scene, target)).toEqual(painted);
    expect(paint(reset.scene, target)).toEqual(stock);
    expect(panel(reset.scene, target)).toEqual(panel(saved, target));
    expect(panel(reset.scene, peer)).toEqual(panel(first.scene, peer));
    expect(paint(reset.scene, peer)).toEqual(paint(first.scene, peer));
    expect(digest(imageBytes(reset.glb, 'pinned-stock-map')!)).toBe(digest(stockPng));
    expect(digest(imageBytes(reset.glb, alternative)!)).toBe(digest(peerPng));
    expect([...readGlbTriangles(reset.glb, reset.scene)]).toEqual([...readGlbTriangles(first.glb, first.scene)]);
    verifyGlbParts(reset.glb, reset.scene);

    const candidate = buildPlannerScene('Чуть шире', { ...snapshot, room: { ...snapshot.room, widthMm: 4300 } });
    const geometrySave = reapplyArchivedPlannerAppearance(candidate, reset.scene, reset.snapshot.appearance!, firstArchive);
    expect(geometrySave.appearance).toEqual([peerChoice]);
    expect(paint(geometrySave.scene, target)).toEqual(paint(candidate, target));
    expect(digest(imageBytes(geometrySave.glb, alternative)!)).toBe(digest(peerPng));
    verifyGlbParts(geometrySave.glb, geometrySave.scene);
  });

  it('отклоняет чужую деталь, защищённый исходный материал и повторную команду при сбросе', () => {
    const base = fixture();
    const roomPart = base.panels.find(part => part.moduleId === 'room-context')!;
    const glass = { ...material('front-glass-clear-6'), id: 'protected-stock' };
    const glassVariant = { ...paint(base, target), id: 'stock-variant', baseMaterialId: glass.id };
    const withGlass = { ...base, materials: [...base.materials, glass, glassVariant],
      panels: base.panels.map(part => part.id === target ? { ...part, materialId: glassVariant.id } : part),
    };
    const withChoice = { ...snapshot, appearance: [choice] };
    const reset = { partId: target, decorId: null };
    for (const [scene, changes] of [[base, [{ ...reset, partId: roomPart.id }]], [base, [{ ...reset, partId: 'missing' }]],
      [withGlass, [reset]], [withGlass, [choice]], [base, [choice, reset]], [base, []]] as const) {
      expect(() => createPlannerOwnerAppearanceRevision(withChoice, scene, changes, new Map()))
        .toThrow(expect.objectContaining({ code: 'MODEL_INVALID' }));
    }
  });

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

  it('восстанавливает точный архивный декор поверх новых габаритов и материала корпуса при смене каталога', async () => {
    const first = applyPlannerDecor(fixture(), [choice]);
    const previous = paint(first, target);
    const archived = { ...first, materials: first.materials.map(item =>
      item.id === previous.id ? { ...item, roughness: 0.41 } : item) };
    const png = await sharp({ create: { width: 8, height: 5, channels: 3, background: '#c19072' } }).png().toBuffer();
    const oak = getTextureAsset('oak-veneer')!;
    const embedded = new Map([
      ['oak-veneer', { bytes: oak.bytes, mimeType: oak.mimeType }],
      [decor, { bytes: png, mimeType: 'image/png' as const }],
    ]);
    const archivedGlb = makeGlb(archived, embedded);
    const currentSnapshot: PlannerSnapshot = { ...snapshot, appearance: [choice], blocks: snapshot.blocks!.map((block, i) =>
      i === 0 ? { ...block, offsetMm: 150, dimensions: { ...block.dimensions, widthMm: 700 } } :
        { ...block, offsetMm: 1050 }) };
    const rebuilt = buildPlannerScene('Кухня после изменения размеров', currentSnapshot);
    const stock = { ...paint(rebuilt, target), id: 'candidate-stock', sourceMaterialId: 'approved-stock-code' };
    const candidate: Scene = { ...rebuilt, materials: [...rebuilt.materials, stock],
      panels: rebuilt.panels.map(item => item.id === target ? { ...item, materialId: stock.id } : item),
    };
    const catalogue = defaultDecorCatalog(), find = catalogue.find;
    const updated = vi.spyOn(catalogue, 'find').mockImplementation(id => {
      const current = find(id);
      return id !== decor || !current ? current :
        { ...current, look: { ...current.look, stepX: 211, stepY: 355, angleDeg: 8, color: '#235682' } };
    });
    try {
      expect(decorTextureParams(catalogue.find(decor)!)).toMatchObject({ scaleMm: 211, color: '#235682' });
      const restored = reapplyArchivedPlannerAppearance(candidate, archived, [choice], embedded);
      expect(restored.appearance).toEqual([choice]);
      const finish = paint(restored.scene, target);
      expect(finish).toMatchObject({ baseMaterialId: stock.id, sourceMaterialId: stock.sourceMaterialId, thickness: 16,
        color: previous.color, texture: previous.texture, roughness: 0.41 });
      expect(panel(restored.scene, target)).toEqual({ ...panel(candidate, target), materialId: finish.id });
      expect(panel(restored.scene, target).min).not.toEqual(panel(archived, target).min);
      expect(digest(imageBytes(restored.glb, decor)!)).toBe(digest(imageBytes(archivedGlb, decor)!));
      expect(imageBytes(restored.glb, decor)).toEqual(png);
      verifyGlbParts(restored.glb, restored.scene);

      const accepted = createPlannerAppearanceRevision(currentSnapshot, restored.scene,
        [{ partId: peer, decorId: alternative }], embedded);
      expect(paint(accepted.scene, target)).toEqual(finish);
      expect(paint(accepted.scene, peer).texture?.image).toBe(alternative);
      expect(digest(imageBytes(accepted.glb, decor)!)).toBe(digest(png));
      verifyGlbParts(accepted.glb, accepted.scene);
    } finally {
      updated.mockRestore();
    }
  });

  it('удаляет выбор для исчезнувшей детали и отклоняет потерю текстуры у сохранённого декора', () => {
    const archived = applyPlannerDecor(fixture(), [choice]);
    const removed = buildPlannerScene('Кухня', { ...snapshot, blocks: [snapshot.blocks![1]] });
    const result = reapplyArchivedPlannerAppearance(removed, archived, [choice]);
    expect(result.appearance).toEqual([]);
    expect(result.scene).toEqual(removed);
    expect(() => reapplyArchivedPlannerAppearance(fixture(), archived, [choice], new Map()))
      .toThrow(expect.objectContaining({ code: 'MODEL_INVALID', message: expect.stringMatching(/сохранённ.*текстур/i) }));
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
