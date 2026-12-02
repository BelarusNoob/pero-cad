import { makeGlb } from '../../../../packages/web-model/src/glb.js';
import { createPlannerOwnerAppearanceRevision, reapplyArchivedPlannerAppearance } from '../../../../packages/web-model/src/planner-appearance.js';
import type { PlannerOwnerAppearanceChange } from '../../../../packages/web-model/src/planner-appearance.js';
import { buildPlannerScene, plannerBlocksSchema } from '../../../../packages/web-model/src/planner-layout.js';
import { plannerRoomSchema, type PlannerSnapshot } from '../../../../packages/web-model/src/planner-room.js';
import { archivedPreviewTextures } from './bazis-package.js';
import { attachPlannerInterior, parsePlannerInterior, withoutReplacedOpenings } from './cad-planner-interior.js';
import type { PlannerProjection } from './cad-planner-store.js';
import { WebError, type Scene } from './types.js';

export const plannerBodyLimit = 192 * 1024;

export async function readPlannerSnapshot(
  value: unknown, selected: unknown, catalog: unknown, base?: PlannerSnapshot,
): Promise<PlannerSnapshot> {
  const parsed = plannerRoomSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new WebError(422, issue?.code === 'custom' ? issue.message : 'Проверьте размеры помещения и проёмов в миллиметрах.');
  }
  if (base?.room.wallGraph && !parsed.data.wallGraph) {
    throw new WebError(422, 'Сохраните контур стен через актуальный конструктор.');
  }
  const blocks = plannerBlocksSchema.safeParse(selected === undefined ? [] : selected);
  if (!blocks.success) {
    const issue = blocks.error.issues[0];
    throw new WebError(422, issue?.code === 'custom' ? issue.message : 'Проверьте параметры и положение блоков.');
  }
  const snapshot: PlannerSnapshot = { schemaVersion: 1, room: parsed.data };
  if (blocks.data.length || base?.blocks !== undefined) snapshot.blocks = blocks.data;
  const catalogItems = await parsePlannerInterior(catalog, base);
  if (catalogItems !== undefined) snapshot.catalogItems = catalogItems;
  if (base?.sourceInputs) snapshot.sourceInputs = base.sourceInputs;
  if (base?.appearance) snapshot.appearance = base.appearance;
  return snapshot;
}

export async function projectPlannerScene(name: string, snapshot: PlannerSnapshot, archived?: PlannerProjection,
  structural?: Scene, changes: readonly PlannerOwnerAppearanceChange[] = []): Promise<PlannerProjection> {
  const baseScene = withoutReplacedOpenings(structural ?? buildPlannerScene(name, snapshot), snapshot);
  const textures = archived && archivedPreviewTextures(archived.glb);
  let projection: PlannerProjection;
  if (archived?.snapshot.appearance?.length) {
    const { scene, appearance, glb } = reapplyArchivedPlannerAppearance(baseScene, archived.scene, archived.snapshot.appearance, textures);
    projection = { snapshot: { ...snapshot, appearance }, scene, glb };
  } else {
    projection = { snapshot: snapshot.appearance ? { ...snapshot, appearance: [] } : snapshot, scene: baseScene, glb: makeGlb(baseScene) };
  }
  if (changes.length) projection = createPlannerOwnerAppearanceRevision(
    projection.snapshot, projection.scene, changes, archivedPreviewTextures(projection.glb) ?? new Map(),
  );
  return attachPlannerInterior(projection);
}

export async function preparePlannerRevision(
  name: string, value: unknown, selected: unknown, catalog: unknown, base?: PlannerSnapshot, archived?: PlannerProjection,
): Promise<PlannerProjection> {
  try {
    return await projectPlannerScene(name, await readPlannerSnapshot(value, selected, catalog, base), archived);
  } catch (failure) {
    if (failure instanceof WebError) throw failure;
    throw new WebError(422, failure instanceof Error ? failure.message : 'Проверьте размещение мебели.');
  }
}
