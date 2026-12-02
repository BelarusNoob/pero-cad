import { createHash } from 'node:crypto';
import { z } from 'zod';
import { decorTextureParams, defaultDecorCatalog } from './decor-catalog.js';
import { makeGlb } from './glb.js';
import type { PlannerAppearanceChoice, PlannerSnapshot } from './planner-room-schema.js';
import { roomContextId } from './planner-room.js';
import { isReviewDecorMaterial } from './review-decor-material.js';
import { applySceneEdits } from './scene-edits.js';
import { sceneEditTargetSchema, sceneEditTextureSchema } from './scene-edits-schema.js';
import type { SceneEdit } from './scene-edits-schema.js';
import { modelError } from './spec.js';
import type { Material, Scene, ScenePanel } from './spec.js';
import { getTextureAsset } from './texture-library.js';

export type { PlannerAppearanceChoice } from './planner-room-schema.js';
export type PlannerOwnerAppearanceChange = { partId: string; decorId: string | null };

const choiceSchema = z.object({
  partId: sceneEditTargetSchema.shape.id,
  decorId: sceneEditTextureSchema.shape.image,
}).strict();
const choicesSchema = z.array(choiceSchema);
const ownerChangesSchema = z.array(choiceSchema.extend({ decorId: choiceSchema.shape.decorId.nullable() })).min(1);

type GlbImage = Pick<NonNullable<ReturnType<typeof getTextureAsset>>, 'bytes' | 'mimeType'>;

function checkedChoices<T extends PlannerOwnerAppearanceChange>(choices: readonly T[], schema: z.ZodType<T[]>): T[] {
  const parsed = schema.safeParse(choices);
  if (!parsed.success) throw modelError('MODEL_INVALID', 'Проверьте выбранные детали и декоры.');
  const seen = new Set<string>();
  for (const { partId } of parsed.data) {
    if (seen.has(partId)) throw modelError('MODEL_INVALID', 'Для одной детали указан повторный декор.');
    seen.add(partId);
  }
  return parsed.data;
}

const byPartId = (a: PlannerAppearanceChoice, b: PlannerAppearanceChoice) => a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0;

function editablePanelMaterial(partId: string, panels: ReadonlyMap<string, ScenePanel>, materials: ReadonlyMap<string, Material>) {
  const part = panels.get(partId);
  const selected = part && materials.get(part.materialId);
  if (!part || !selected || part.moduleId === roomContextId || !isReviewDecorMaterial(selected))
    throw modelError('MODEL_INVALID', 'На выбранной детали нельзя изменить декор мебели.');
  return selected;
}

export function applyPlannerDecor(scene: Scene, choices: readonly PlannerAppearanceChoice[]): Scene {
  const checked = checkedChoices(choices, choicesSchema);
  if (!checked.length) return scene;

  const panels = new Map(scene.panels.map(part => [part.id, part]));
  const materials = new Map(scene.materials.map(material => [material.id, material]));
  const catalogue = defaultDecorCatalog();
  const edits: SceneEdit[] = checked.map(({ partId, decorId }) => {
    editablePanelMaterial(partId, panels, materials);
    const decor = catalogue.find(decorId);
    if (!decor) throw modelError('MODEL_INVALID', 'Выбранного декора нет в каталоге.');
    const { image, scaleMm, scaleMmY, rotationDeg, color } = decorTextureParams(decor);
    return {
      action: 'setAppearance', target: { kind: 'part', id: partId },
      color, texture: { image, scaleMm, scaleMmY, rotationDeg },
    };
  });
  const styled = applySceneEdits(scene, edits);
  // Перенос отделки сохраняет исходные габариты, механизмы и их предупреждения.
  return { ...scene, panels: styled.panels, materials: styled.materials };
}

function imagesForChanges(archivedImages: ReadonlyMap<string, GlbImage> | undefined, changes: readonly PlannerAppearanceChoice[]) {
  if (!archivedImages) return undefined;
  const images = new Map(archivedImages);
  for (const { decorId } of changes) {
    if (images.has(decorId)) continue;
    const asset = getTextureAsset(decorId);
    if (!asset) throw modelError('MODEL_INVALID', 'Текстура выбранного декора недоступна.');
    images.set(decorId, { bytes: asset.bytes, mimeType: asset.mimeType });
  }
  return images;
}

export function createPlannerAppearanceRevision(snapshot: PlannerSnapshot, base: Scene,
  changes: readonly PlannerAppearanceChoice[], archivedImages?: ReadonlyMap<string, GlbImage>):
  { snapshot: PlannerSnapshot; scene: Scene; glb: Buffer } {
  const scene = applyPlannerDecor(base, changes);
  let next = snapshot;
  if (changes.length) {
    const stored = new Map((snapshot.appearance ?? []).map(choice => [choice.partId, choice]));
    for (const choice of changes) stored.set(choice.partId, { ...choice });
    const appearance = [...stored.values()].sort(byPartId);
    next = { ...snapshot, appearance };
  }
  return { snapshot: next, scene, glb: makeGlb(scene, imagesForChanges(archivedImages, changes)) };
}

export function createPlannerOwnerAppearanceRevision(snapshot: PlannerSnapshot, base: Scene,
  changes: readonly PlannerOwnerAppearanceChange[], archivedImages: ReadonlyMap<string, GlbImage>):
  { snapshot: PlannerSnapshot; scene: Scene; glb: Buffer } {
  const checked = checkedChoices(changes, ownerChangesSchema);
  const appearance = new Map((snapshot.appearance ?? []).map(choice => [choice.partId, choice]));
  const parts = new Map(base.panels.map(part => [part.id, part]));
  const materials = new Map(base.materials.map(material => [material.id, material]));
  const selections: PlannerAppearanceChoice[] = [];
  const resets = new Map<string, string>();
  for (const { partId, decorId } of checked) {
    const current = editablePanelMaterial(partId, parts, materials);
    const stock = current.baseMaterialId ? materials.get(current.baseMaterialId) : current;
    if (!stock) throw modelError('MODEL_INVALID', 'В редакции не найден исходный материал детали.');
    if (!isReviewDecorMaterial(stock)) throw modelError('MODEL_INVALID', 'На выбранной детали нельзя изменить декор мебели.');
    if (decorId === null) {
      if (appearance.delete(partId) && stock.id !== current.id) resets.set(partId, stock.id);
    } else {
      const choice = { partId, decorId };
      selections.push(choice);
      appearance.set(partId, choice);
    }
  }

  const restored = resets.size ? { ...base, panels: base.panels.map(part => {
    const materialId = resets.get(part.id);
    return materialId ? { ...part, materialId } : part;
  }) } : base;
  const scene = applyPlannerDecor(restored, selections);
  const next = { ...snapshot, appearance: [...appearance.values()].sort(byPartId) };
  return { snapshot: next, scene, glb: makeGlb(scene, imagesForChanges(archivedImages, selections)) };
}

class PlannerPreviewImages extends Map<string, GlbImage> {
  override get(id: string) {
    // В новой геометрии могут появиться штатные материалы, которых ещё не было в архиве.
    return super.get(id) ?? getTextureAsset(id);
  }
}

export function reapplyArchivedPlannerAppearance(candidate: Scene, archived: Scene,
  choices: readonly PlannerAppearanceChoice[], archivedImages?: ReadonlyMap<string, GlbImage>):
  { scene: Scene; appearance: PlannerAppearanceChoice[]; glb: Buffer } {
  const selected = new Map(checkedChoices(choices, choicesSchema).map(choice => [choice.partId, choice]));
  const previousParts = new Map(archived.panels.map(part => [part.id, part]));
  const previousMaterials = new Map(archived.materials.map(material => [material.id, material]));
  const materials = new Map(candidate.materials.map(material => [material.id, material]));
  const appearance: PlannerAppearanceChoice[] = [];

  const panels = candidate.panels.map(part => {
    const selectedDecor = selected.get(part.id);
    const stock = materials.get(part.materialId);
    if (!selectedDecor || part.moduleId === roomContextId || !stock || !isReviewDecorMaterial(stock)) return part;
    const priorPart = previousParts.get(part.id);
    const saved = priorPart && previousMaterials.get(priorPart.materialId);
    if (!saved || priorPart.moduleId === roomContextId || !isReviewDecorMaterial(saved))
      throw modelError('MODEL_INVALID', 'Не найдена сохранённая отделка детали.');
    const image = saved.texture?.image;
    if (image && image !== 'none' && !archivedImages?.has(image))
      throw modelError('MODEL_INVALID', 'В архиве отсутствуют байты сохранённой текстуры детали.');

    const baseMaterialId = stock.baseMaterialId ?? stock.id;
    const { color, texture, roughness, appearanceEstimate } = saved;
    const materialId = saved.baseMaterialId === baseMaterialId && saved.id !== baseMaterialId ? saved.id :
      'appearance-' + createHash('sha256').update(JSON.stringify([baseMaterialId, color, texture, roughness, appearanceEstimate]))
        .digest('hex').slice(0, 24);
    materials.set(materialId, { ...stock, id: materialId, baseMaterialId, color, texture, roughness, appearanceEstimate });
    appearance.push(selectedDecor);
    return { ...part, materialId };
  });

  const scene = appearance.length ? { ...candidate, panels, materials: [...materials.values()] } : candidate;
  const images = archivedImages ? new PlannerPreviewImages(archivedImages) : undefined;
  return { scene, appearance: appearance.sort(byPartId), glb: makeGlb(scene, images) };
}
