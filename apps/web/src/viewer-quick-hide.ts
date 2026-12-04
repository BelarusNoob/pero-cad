import { groupHierarchy, panelLocalSize, partGroup, sceneParts } from './geometry';
import { fastenerPartIds } from './part-tree';
import type { Scene } from './types';

const facadeName = /(?:^| )(?:фасад|дверь)(?= |$)/u;
const frameName = /(?:^| )(?:ал рамка|рамочный профиль)(?= |$)/u;
const framedFacadeName = /^(?:фасад алюминиевый|алюминиевый фасад|рамочный фасад)(?= |$)/u;
const fillingName = /(?:^| )(?:стекло|заполнение|вставка)(?= |$)/u;
const backName = /(?:^| )(?:задняя стенка|задник|зс|зад|хдф|двп)(?= |$)/u;
// В старых сценах толщина получается вычитанием дробных координат пластей.
const legacyThicknessRoundoffMm = 1e-8;

function normalizedName(name: string) {
  return name.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}]+/gu, ' ').trim();
}

export function quickHideParts(scene: Scene | undefined, visible: ReadonlySet<string>, backThickness: number | undefined): {
  facades: string[];
  backs: string[];
} {
  const facades: string[] = [], backs: string[] = [];
  if (!scene || !visible.size) return { facades, backs };

  const groups = new Map(scene.groups?.map(group => [group.id, group]));
  const parents = new Map<string, string | undefined>();
  const facadeGroups = new Set<string>();
  const framedFacadeGroups = new Set<string>();
  for (const group of groups.values()) {
    const parent = group.parentId ? groups.get(group.parentId) : undefined;
    parents.set(group.id, parent?.moduleId === group.moduleId ? parent.id : undefined);
    const name = normalizedName(group.name);
    if (facadeName.test(name) || frameName.test(name)) facadeGroups.add(group.id);
    if (framedFacadeName.test(name)) framedFacadeGroups.add(group.id);
  }

  const parts = sceneParts(scene);
  const fasteners = new Set(fastenerPartIds(parts));
  const candidates = parts.flatMap(part => {
    if (!part.id || fasteners.has(part.id) || part.moduleId === 'room-context' ||
        part.role === 'room-wall' || part.role === 'room-floor') return [];
    const name = normalizedName(part.name);
    const frame = frameName.test(name);
    const group = part.groupId ? groups.get(part.groupId) : undefined;
    const groupId = group?.moduleId === part.moduleId ? group.id : undefined;
    if (frame && groupId) facadeGroups.add(groupId);
    return [{ part, name, frame, groupId }];
  });
  const fillingMaterials = new Set(scene.materials.filter(material => fillingName.test(normalizedName(material.name)))
    .map(material => material.id));
  const panels = new Map(scene.panels.map(panel => [panel.id, panel]));
  const limit = backThickness !== undefined && backThickness >= 0.1 && backThickness <= 100 ? backThickness : undefined;

  for (const { part, name, frame, groupId } of candidates) {
    if (!visible.has(part.id)) continue;
    const category = partGroup(part, scene);
    const filling = fillingName.test(name) || fillingMaterials.has(part.materialId);
    const ancestors = groupId && (filling || framedFacadeGroups.size > 0) ? groupHierarchy(parents, groupId) : undefined;
    const framedFacade = ancestors?.some(id => framedFacadeGroups.has(id));
    const facadeFilling = filling && ancestors?.some(id => facadeGroups.has(id));
    if (category === 'front' || frame || facadeName.test(name) || framedFacade || facadeFilling) {
      facades.push(part.id);
      continue;
    }
    const panel = panels.get(part.id);
    if (limit === undefined || panel !== part || (category !== 'back' && !backName.test(name))) continue;
    const thickness = panelLocalSize(panel)?.[2];
    const roundoff = panel.frame || panel.bend ? 0 : legacyThicknessRoundoffMm;
    if (thickness !== undefined && thickness <= limit + roundoff) backs.push(part.id);
  }
  return { facades, backs };
}
