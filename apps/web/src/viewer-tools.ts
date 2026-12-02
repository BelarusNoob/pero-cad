import { groupHierarchy } from './geometry';

type Movement = { id: string; tracks: readonly { partIds: readonly string[] }[] };
type Group = { id: string; name: string; parentId?: string };
export type MotionGroup = { id: string; name: string; motionIds: string[] };

export function motionGroups(motions: readonly Movement[], parts: readonly { id: string; groupId?: string }[],
  groups: readonly Group[] = []): MotionGroup[] {
  const parents = new Map(groups.map(group => [group.id, group.parentId]));
  const byPart = new Map(parts.map(part => [part.id, groupHierarchy(parents, part.groupId)]));
  const members = new Map<string, string[]>();
  for (const motion of motions) {
    const ids = [...new Set(motion.tracks.flatMap(track => track.partIds))];
    for (const ancestor of byPart.get(ids[0]) ?? []) {
      if (!ids.every(id => byPart.get(id)?.includes(ancestor))) continue;
      const list = members.get(ancestor) ?? [];
      list.push(motion.id);
      members.set(ancestor, list);
    }
  }
  // Если несколько вложенных групп управляют теми же движениями, показываем ближайшую.
  const unique = new Map<string, { group: MotionGroup; depth: number }>();
  for (const group of groups) {
    const motionIds = members.get(group.id);
    if (!motionIds || motionIds.length < 2) continue;
    const signature = JSON.stringify(motionIds);
    const depth = groupHierarchy(parents, group.id).length;
    if ((unique.get(signature)?.depth ?? -1) < depth) unique.set(signature, {
      group: { id: group.id, name: group.name, motionIds }, depth,
    });
  }
  return [...unique.values()].map(item => item.group);
}
