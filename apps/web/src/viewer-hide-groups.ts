import { groupHierarchy } from './geometry';

export function toggleHideGroup(
  selected: ReadonlySet<string>,
  groupId: string,
  parents: ReadonlyMap<string, string | undefined>,
): Set<string> {
  const next = new Set(selected);
  if (next.delete(groupId)) return next;

  const ancestors = new Set(groupHierarchy(parents, groupId));
  for (const marked of selected) {
    if (ancestors.has(marked) || groupHierarchy(parents, marked).includes(groupId)) next.delete(marked);
  }
  next.add(groupId);
  return next;
}

export function hideGroupLabel(
  groupId: string,
  parents: ReadonlyMap<string, string | undefined>,
  names: ReadonlyMap<string, string>,
): string {
  return groupHierarchy(parents, groupId).reverse().map(id => names.get(id) || id).join(' / ');
}
