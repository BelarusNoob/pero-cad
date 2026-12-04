import { groupHierarchy, sceneParts } from './geometry';
import type { Part, Scene } from './types';

type Branch = {
  kind: 'module' | 'group' | 'legacy';
  value: string;
  label: string;
  groupId?: string;
  children: PartTreeNode[];
};
type Leaf = { kind: 'part'; value: string; label: string; number: string; ordinal: number; part: Part; children?: undefined };
export type PartTreeNode = Branch | Leaf;

export function displayPartNumber(part: Pick<Part, 'sourcePartNumber'>, ordinal: number): string {
  return part.sourcePartNumber?.trim() || String(ordinal);
}

export function buildPartTree(scene: Scene): PartTreeNode[] {
  const modules = new Map<string, Branch>(scene.modules.map(module => [
    module.id, { kind: 'module', value: 'module:' + module.id, label: module.name, children: [] },
  ]));
  const legacy: Branch = { kind: 'legacy', value: 'legacy:parts', label: 'Детали', children: [] };
  const groups = new Map(scene.groups?.map(group => [group.id, group]));
  const groupNodes = new Map<string, Branch>([...groups.values()].map(group => [
    group.id, { kind: 'group', value: 'group:' + group.id, groupId: group.id, label: group.name, children: [] },
  ]));
  const parents = new Map([...groups.values()].map(group => [group.id,
    group.parentId && groups.get(group.parentId)?.moduleId === group.moduleId ? group.parentId : undefined]));
  for (const group of groups.values()) {
    const parentId = parents.get(group.id);
    const parent = parentId && !groupHierarchy(parents, parentId).includes(group.id) ? groupNodes.get(parentId) : undefined;
    (parent ?? modules.get(group.moduleId) ?? legacy).children.push(groupNodes.get(group.id)!);
  }
  for (const [index, part] of sceneParts(scene).entries()) {
    const ordinal = index + 1;
    const group = part.groupId && groups.get(part.groupId)?.moduleId === part.moduleId ? groupNodes.get(part.groupId) : undefined;
    (group ?? modules.get(part.moduleId) ?? legacy).children.push({
      kind: 'part', value: 'part:' + part.id, label: part.name, part, ordinal, number: displayPartNumber(part, ordinal),
    });
  }
  return [...modules.values(), legacy].filter(module => module.children.length);
}

const textKey = (text: string) => text.normalize('NFC').trim().toLocaleLowerCase('ru');

export function filterPartTree(nodes: PartTreeNode[], query: string) {
  const term = textKey(query);
  const number = term.replace(/^(?:№|#)\s*/u, '');
  const expanded: Record<string, boolean> = {};
  function filter(items: PartTreeNode[]): PartTreeNode[] {
    return items.flatMap<PartTreeNode>(node => {
      if (node.kind === 'part') {
        return !term || textKey(node.label).includes(term) || !!number && textKey(node.number).includes(number) ? [node] : [];
      }
      const children = filter(node.children);
      if (!children.length) return [];
      expanded[node.value] = true;
      return [{ ...node, children }];
    });
  }
  return { nodes: filter(nodes), expanded };
}

export function fastenerPartIds(parts: readonly Part[]) {
  return parts.filter(part => part.role === 'hardware' || part.role === 'fastener' || part.role === 'hardware_proxy').map(part => part.id);
}
