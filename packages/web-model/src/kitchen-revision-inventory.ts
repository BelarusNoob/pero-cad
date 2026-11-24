import { compileScene } from './scene.js';
import type { Module, Scene, WebSpec } from './spec.js';

export type RowKind = 'lower' | 'upper' | 'tall' | 'island';
export interface RevisionColumn {
  id: string;
  name: string;
  moduleIds: string[];
  width: number;
  height: number;
  niches: { id: string; name: string; sliding: boolean }[];
}
export interface RevisionRow {
  id: string;
  name: string;
  kind: RowKind;
  moduleIds: string[];
  worktops: string[];
  columns: RevisionColumn[];
}

const islandName = /остров|\bisland/i;
const highName = /пенал|высок(?:ая|ий|ие)|карго|антресол|витрин|встроенн.*техник/iu;
const upperName = /антресол|верхн.*(?:ряд|шкаф)|настенн/iu;
const kitchenName = /кухн|кухонн|kitchen/iu;
function sameLine(a: Module, b: Module) {
  if (a.yaw !== b.yaw) return false;
  return Math.abs(a.yaw % 180 === 0 ? a.z - b.z : a.x - b.x) < 55;
}
function station(m: Module) {
  return m.yaw === 0 ? m.x : m.yaw === 90 ? -m.z : m.yaw === 180 ? -m.x : m.z;
}
function alongRows(items: Module[]): Module[][] {
  const result: Module[][] = [];
  for (const m of [...items].sort((a, b) => station(a) - station(b))) {
    const group = result.find(
      (g) =>
        sameLine(g[0], m) &&
        g.some(
          (other) =>
            station(m) <= station(other) + other.width + 2 && station(other) <= station(m) + m.width + 2,
        ),
    );
    if (group) group.push(m);
    else result.push([m]);
  }
  return result;
}

export function isKitchenAssembly(spec: WebSpec): boolean {
  return (
    spec.modules.some((m) => m.kitchenRow) ||
    kitchenName.test(spec.name) ||
    Boolean(
      spec.modules.some((m) => m.countertop || m.worktopOpenings?.length) &&
        (spec.modules.some((m) => islandName.test(m.name) || /мойк|варочн/i.test(m.name)) ||
          spec.solids?.some((p) => p.role === 'appliance-envelope')),
    )
  );
}

/** New kitchens carry row ownership. For archived projects use shared worktops and adjoining source cabinets. */
export function kitchenRevisionRows(spec: WebSpec, scene: Scene = compileScene(spec)): RevisionRow[] {
  const result: RevisionRow[] = [],
    used = new Set<string>(),
    byId = new Map(spec.modules.map((m) => [m.id, m]));
  const byOwner = new Map<string, string[]>();
  for (const g of scene.groups ?? []) byOwner.set(g.moduleId, [...(byOwner.get(g.moduleId) ?? []), g.name]);
  const appliances = new Map<string, Set<string>>();
  for (const item of scene.solids ?? []) {
    if (item.role !== 'appliance-envelope') continue;
    const set = appliances.get(item.moduleId) ?? new Set<string>();
    set.add(item.groupId ?? item.id);
    appliances.set(item.moduleId, set);
  }
  function add(id: string, name: string, kind: RowKind, modules: Module[]) {
    const items = modules.filter((m) => !used.has(m.id));
    if (!items.length) return;
    items.forEach((m) => used.add(m.id));
    const ids = new Set(items.map((m) => m.id));
    const tops = new Set([
      ...ids,
      ...(spec.sharedRuns ?? [])
        .filter((r) => r.kind === 'countertop' && r.moduleIds.every((mid) => ids.has(mid)))
        .map((r) => r.id),
    ]);
    const columns: RevisionColumn[] = [];
    for (const m of [...items].sort((a, b) => station(a) - station(b) || a.y - b.y)) {
      let col = columns.find((c) => {
        const first = byId.get(c.id)!;
        return (
          sameLine(first, m) && Math.abs(station(first) - station(m)) < 1 && Math.abs(first.width - m.width) < 1
        );
      });
      if (!col) {
        col = { id: m.id, name: m.name, moduleIds: [], width: m.width, height: 0, niches: [] };
        columns.push(col);
      }
      col.moduleIds.push(m.id);
      const levels = col.moduleIds.map((k) => byId.get(k)!);
      col.height = Math.max(...levels.map((l) => l.y + l.height)) - Math.min(...levels.map((l) => l.y));
      if (appliances.has(m.id)) {
        const groups = byOwner.get(m.id) ?? [];
        const label =
          groups
            .filter((n) => /кофе|духов|свч|микроволн|холодил|coffee|oven|microwave|fridge/i.test(n))
            .join(' · ') || m.name;
        const sliding = (scene.motions ?? []).some((x) =>
          x.tracks.some(
            (t) =>
              t.type === 'slide' &&
              t.partIds.some((part) =>
                (scene.solids ?? []).some(
                  (s) => s.moduleId === m.id && s.id === part && s.role === 'appliance-envelope',
                ),
              ),
          ),
        );
        col.niches.push({ id: m.id, name: label.slice(0, 200), sliding });
      }
    }
    result.push({
      id,
      name,
      kind,
      moduleIds: [...ids],
      worktops: scene.panels.filter((p) => tops.has(p.moduleId) && p.role === 'countertop').map((p) => p.id),
      columns,
    });
  }
  const tagged = new Map<string, Module[]>();
  for (const m of spec.modules)
    if (m.kitchenRow) tagged.set(m.kitchenRow.id, [...(tagged.get(m.kitchenRow.id) ?? []), m]);
  for (const [id, ms] of tagged) {
    const tag = ms[0].kitchenRow!;
    add(id, tag.name, tag.kind, ms);
  }
  for (const run of spec.sharedRuns ?? []) {
    if (run.kind !== 'countertop') continue;
    const ms = run.moduleIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
    const name = run.name.split(' · ')[0];
    add(run.id, name, islandName.test([name, ...ms.map((m) => m.name)].join(' ')) ? 'island' : 'lower', ms);
  }
  const remaining = spec.modules.filter((m) => !used.has(m.id));
  const glazed = new Set(
    scene.panels
      .filter((p) => p.role === 'front' && p.materialId.startsWith('front-glass-'))
      .map((p) => p.moduleId),
  );
  const buckets: Record<RowKind, Module[]> = { island: [], lower: [], upper: [], tall: [] };
  for (const m of remaining) {
    const lowerSibling = remaining.some(
      (n) =>
        n.id !== m.id &&
        sameLine(m, n) &&
        Math.abs(station(m) - station(n)) < 1 &&
        Math.abs(n.width - m.width) < 1 &&
        n.y < m.y,
    );
    const stacked = remaining.some(
      (n) =>
        n.id !== m.id &&
        sameLine(m, n) &&
        Math.abs(station(m) - station(n)) < 1 &&
        Math.abs(n.width - m.width) < 1,
    );
    const kind: RowKind = islandName.test(m.name)
      ? 'island'
      : glazed.has(m.id) || upperName.test(m.name) || (m.y >= 850 && !lowerSibling && !stacked)
        ? 'upper'
        : m.height >= 1350 || stacked || highName.test(m.name)
          ? 'tall'
          : 'lower';
    buckets[kind].push(m);
  }
  const names: Record<RowKind, string> = {
    island: 'Остров',
    lower: 'Нижний ряд',
    upper: 'Верхний ряд / витрины',
    tall: 'Пеналы',
  };
  for (const kind of Object.keys(buckets) as RowKind[])
    for (const group of alongRows(buckets[kind])) add(kind + '-' + group[0].id, names[kind], kind, group);
  return result;
}
