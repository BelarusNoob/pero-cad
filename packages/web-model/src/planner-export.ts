import { roomContextId } from './planner-room.js';
import { modelError } from './spec.js';
import type { Scene, Vec3 } from './spec.js';

export function plannerFurnitureScene(scene: Scene): Scene {
  const panels = scene.panels.filter(item => item.moduleId !== roomContextId);
  const solids = scene.solids?.filter(item => item.moduleId !== roomContextId);
  const parts = [...panels, ...(solids ?? [])];
  if (!parts.length) throw modelError('MODEL_INVALID', 'В сохранённой редакции нет мебели для выгрузки в БАЗИС.');

  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const usedMaterials = new Set<string>();
  for (const part of parts) {
    usedMaterials.add(part.materialId);
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis], part.min[axis]);
      max[axis] = Math.max(max[axis], part.max[axis]);
    }
  }
  for (const panel of panels) for (const edge of panel.edges) usedMaterials.add(edge.materialId);
  const materialById = new Map(scene.materials.map(material => [material.id, material]));
  // Основа отделки может понадобиться, даже если ни одна деталь не ссылается на неё напрямую.
  for (const id of usedMaterials) {
    const baseId = materialById.get(id)?.baseMaterialId;
    if (baseId) usedMaterials.add(baseId);
  }
  const contextMaterialPrefix = roomContextId + '/';
  const materials = scene.materials.filter(material => usedMaterials.has(material.id) ||
    (material.id !== roomContextId && !material.id.startsWith(contextMaterialPrefix)));

  // Вход нативного экспортёра ограничен геометрией и её метаданными.
  return {
    units: scene.units,
    name: scene.name,
    modules: scene.modules.filter(item => item.id !== roomContextId),
    groups: scene.groups?.filter(item => item.moduleId !== roomContextId),
    materials,
    panels,
    solids,
    bounds: { min, max },
    motions: scene.motions,
    motionWarnings: scene.motionWarnings,
  };
}
