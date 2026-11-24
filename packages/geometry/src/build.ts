/* Компиляция модуля в геометрию: dispatch по template. */

import type { FurnitureModule } from '@bazis/domain';
import type { ModuleGeometry } from './kernel.js';
import { buildCabinet, type BuildContext } from './cabinet.js';

export function buildModuleGeometry(module: FurnitureModule, ctx: BuildContext): ModuleGeometry {
  switch (module.template) {
    case 'cabinet':
      return buildCabinet(module, ctx);
    case 'panel-set': {
      // Только customPanels/rods; габарит — проверяемый bounding box.
      const panels = (module.customPanels ?? []).map((cp) => ({
        id: `${module.id}/custom/${cp.id}`,
        name: cp.name,
        materialId: cp.materialId,
        min: cp.box.min as [number, number, number],
        max: cp.box.max as [number, number, number],
        edges: cp.edges,
      }));
      const extrudes = (module.rods ?? []).map((r) => ({
        id: `${module.id}/rod/${r.id}`,
        name: r.name,
        materialId: r.materialId,
        diameter: r.diameterMm,
        axis: r.axis,
        span: { axisMin: r.span.axisMin, axisMax: r.span.axisMax },
        center: r.span.center as [number, number, number],
      }));
      const bbMin: [number, number, number] = [Infinity, Infinity, Infinity];
      const bbMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
      for (const p of panels) {
        for (let i = 0; i < 3; i++) {
          bbMin[i] = Math.min(bbMin[i], p.min[i]);
          bbMax[i] = Math.max(bbMax[i], p.max[i]);
        }
      }
      return { moduleId: module.id, boundingBox: { min: bbMin, max: bbMax }, panels, extrudes, openings: [], warnings: [] };
    }
  }
}
