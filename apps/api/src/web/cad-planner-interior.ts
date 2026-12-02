import { z } from 'zod';
import { id } from '../../../../packages/web-model/src/geometry-schema.js';
import type { PlannerInteriorItem } from '../../../../packages/web-model/src/interior-catalog-types.js';
import { appendPlannerCatalogGlb, appendPlannerCatalogScene } from '../../../../packages/web-model/src/planner-catalog-glb.js';
import type { PlannerCatalogGlbPlacement } from '../../../../packages/web-model/src/planner-catalog-glb.js';
import { plannerInteriorFrame } from '../../../../packages/web-model/src/planner-interior.js';
import { plannerWallIdSchema } from '../../../../packages/web-model/src/planner-room-schema.js';
import type { PlannerSnapshot } from '../../../../packages/web-model/src/planner-room-schema.js';
import { sceneBounds } from '../../../../packages/web-model/src/scene-edits.js';
import type { PlannerProjection } from './cad-planner-store.js';
import { interiorReference, readInteriorGlb, resolveInteriorAsset } from './cad-interior-catalog.js';
import { WebError, type Scene } from './types.js';

const coordinate = z.number().finite().min(-100_000).max(100_000);
const elevation = z.number().finite().min(0).max(100_000);
const anchor = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('floor'), xMm: coordinate, zMm: coordinate, elevationMm: elevation,
    yawDegrees: z.number().finite().min(-180).max(180) }).strict(),
  z.object({ kind: z.literal('wall'), wallId: plannerWallIdSchema,
    offsetMm: z.number().finite().min(0).max(283_000), elevationMm: elevation }).strict(),
  z.object({ kind: z.literal('opening'), openingId: z.string().trim().min(1).max(128) }).strict(),
]);
const placementInputs = z.array(z.object({ id, asset: interiorReference, anchor }).strict()).max(24);
const maxMergedCatalogBytes = 72 * 1024 * 1024;
const catalogPrefix = 'room-context/catalog/';
const catalogMaterialPrefix = 'room-context/catalog-material/';

export async function parsePlannerInterior(input: unknown, base?: PlannerSnapshot): Promise<PlannerInteriorItem[] | undefined> {
  if (input === undefined) return base?.catalogItems;
  const parsed = placementInputs.safeParse(input);
  if (!parsed.success) throw new WebError(422, 'Проверьте версии и положение интерьерных моделей. В комнате помещается до 24 моделей.');
  const ids = new Set(parsed.data.map(item => item.id));
  if (ids.size !== parsed.data.length) throw new WebError(422, 'Идентификаторы интерьерных моделей должны различаться.');
  const frozen = new Map((base?.catalogItems ?? []).map(item => [item.id, item.asset]));
  return Promise.all(parsed.data.map(async ({ id, asset, anchor }) => {
    const previous = frozen.get(id);
    const unchanged = previous?.id === asset.id && previous.version === asset.version && previous.sha256 === asset.sha256;
    return { id, asset: unchanged ? previous : await resolveInteriorAsset(asset), anchor };
  }));
}

export function withoutPlannerCatalogPreview(scene: Scene): Scene {
  return {
    ...scene,
    groups: scene.groups?.filter(group => !group.id.startsWith(catalogPrefix)),
    materials: scene.materials.filter(material => !material.id.startsWith(catalogMaterialPrefix)),
    previewParts: scene.previewParts?.filter(part => !part.id.startsWith(catalogPrefix)),
  };
}

export function withoutReplacedOpenings(scene: Scene, snapshot: PlannerSnapshot): Scene {
  const openingIds = new Set((snapshot.catalogItems ?? []).flatMap(item =>
    item.anchor.kind === 'opening' ? [item.anchor.openingId] : []));
  if (!openingIds.size) return scene;
  const excluded = new Set((scene.groups ?? []).filter(group => group.properties?.openingId &&
    openingIds.has(group.properties.openingId)).map(group => group.id));
  const groups = scene.groups?.filter(group => !excluded.has(group.id));
  const solids = scene.solids?.filter(part => !part.groupId || !excluded.has(part.groupId));
  const parts = [...scene.panels, ...(solids ?? [])];
  const used = new Set(parts.map(part => part.materialId));
  const materials = scene.materials.filter(material => !material.id.startsWith('room-context/fixtures/') || used.has(material.id));
  return { ...scene, groups, solids, materials, bounds: parts.length ? sceneBounds(parts) : scene.bounds };
}

export async function attachPlannerInterior(projection: PlannerProjection): Promise<PlannerProjection> {
  const snapshot = projection.snapshot;
  const items = snapshot.catalogItems;
  if (!items?.length) return projection;
  const unique = new Map<string, Buffer>();
  let bytes = 0;
  const placements: PlannerCatalogGlbPlacement[] = [];
  for (const item of items) {
    const frame = plannerInteriorFrame(snapshot.room, item);
    if (!frame) throw new WebError(422, 'Проверьте положение интерьерной модели.');
    let glb = unique.get(item.asset.sha256);
    if (!glb) {
      glb = await readInteriorGlb(item.asset);
      bytes += glb.length;
      if (bytes > maxMergedCatalogBytes) throw new WebError(422, 'Модели интерьера слишком велики для одного проекта.');
      unique.set(item.asset.sha256, glb);
    }
    placements.push({ id: item.id, name: item.asset.name, sha256: item.asset.sha256, glb,
      dimensionsMm: frame.dimensionsMm, originMm: frame.footprint.origin, yawDegrees: frame.footprint.yawDegrees, scale: frame.scale,
      credit: item.asset.credit });
  }
  const scene = appendPlannerCatalogScene(projection.scene, placements);
  for (const group of scene.groups ?? []) {
    if (!group.id.startsWith(catalogPrefix)) continue;
    const item = items.find(item => group.id === catalogPrefix + item.id);
    if (!item) continue;
    group.properties = { ...group.properties, ...item.asset.credit, catalogItemId: item.id,
      ...(item.anchor.kind === 'opening' ? { openingId: item.anchor.openingId } : {}) };
  }
  return { snapshot, scene, glb: appendPlannerCatalogGlb(projection.glb, placements) };
}
