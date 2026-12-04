import { panelLocalSize } from './geometry';
import { displayPartNumber, fastenerPartIds } from './part-tree';
import type { Scene } from './types';

export type PanelArea = {
  id: string;
  name: string;
  number: string;
  widthMm: number;
  heightMm: number;
  areaMm2: number;
};

export function collectPanelAreas(scene: Scene | undefined): Map<string, PanelArea> {
  const areas = new Map<string, PanelArea>();
  if (!scene) return areas;
  const fasteners = new Set(fastenerPartIds(scene.panels));
  for (const [index, panel] of scene.panels.entries()) {
    const { id, name, moduleId, role } = panel;
    if (!id || moduleId === 'room-context' || role === 'room-wall' || role === 'room-floor' || fasteners.has(id)) continue;
    const size = panelLocalSize(panel);
    if (!size) continue;
    const [widthMm, heightMm] = size;
    areas.set(id, { id, name, number: displayPartNumber(panel, index + 1), widthMm, heightMm, areaMm2: widthMm * heightMm });
  }
  return areas;
}

export function summarizePanelArea(ids: ReadonlySet<string>, areas: ReadonlyMap<string, PanelArea>): { count: number; areaMm2: number } {
  let count = 0;
  let areaMm2 = 0;
  for (const id of ids) {
    const area = areas.get(id);
    if (!area) continue;
    count++;
    areaMm2 += area.areaMm2;
  }
  return { count, areaMm2 };
}
