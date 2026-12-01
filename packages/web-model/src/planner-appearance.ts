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
import type { Scene } from './spec.js';
import { getTextureAsset } from './texture-library.js';

export type { PlannerAppearanceChoice } from './planner-room-schema.js';

const choicesSchema = z.array(z.object({
  partId: sceneEditTargetSchema.shape.id,
  decorId: sceneEditTextureSchema.shape.image,
}).strict());

type GlbImage = Pick<NonNullable<ReturnType<typeof getTextureAsset>>, 'bytes' | 'mimeType'>;

export function applyPlannerDecor(scene: Scene, choices: readonly PlannerAppearanceChoice[]): Scene {
  const parsed = choicesSchema.safeParse(choices);
  if (!parsed.success) throw modelError('MODEL_INVALID', 'Проверьте выбранные детали и декоры.');
  if (!parsed.data.length) return scene;

  const panels = new Map(scene.panels.map(part => [part.id, part]));
  const materials = new Map(scene.materials.map(material => [material.id, material]));
  const seen = new Set<string>();
  const catalogue = defaultDecorCatalog();
  const edits: SceneEdit[] = parsed.data.map(({ partId, decorId }) => {
    if (seen.has(partId)) throw modelError('MODEL_INVALID', 'Для одной детали указан повторный декор.');
    seen.add(partId);
    const part = panels.get(partId);
    if (!part || part.moduleId === roomContextId || !isReviewDecorMaterial(materials.get(part.materialId)))
      throw modelError('MODEL_INVALID', 'На выбранной детали нельзя изменить декор мебели.');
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

export function createPlannerAppearanceRevision(snapshot: PlannerSnapshot, base: Scene,
  changes: readonly PlannerAppearanceChoice[], archivedImages?: ReadonlyMap<string, GlbImage>):
  { snapshot: PlannerSnapshot; scene: Scene; glb: Buffer } {
  const scene = applyPlannerDecor(base, changes);
  let next = snapshot;
  if (changes.length) {
    const stored = new Map((snapshot.appearance ?? []).map(choice => [choice.partId, choice]));
    for (const choice of changes) stored.set(choice.partId, { ...choice });
    const appearance = [...stored.values()].sort((a, b) => a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0);
    next = { ...snapshot, appearance };
  }
  const images = archivedImages && new Map(archivedImages);
  if (images) {
    for (const { decorId } of changes) {
      if (images.has(decorId)) continue;
      const asset = getTextureAsset(decorId);
      if (!asset) throw modelError('MODEL_INVALID', 'Текстура выбранного декора недоступна.');
      images.set(decorId, { bytes: asset.bytes, mimeType: asset.mimeType });
    }
  }
  return { snapshot: next, scene, glb: makeGlb(scene, images) };
}
