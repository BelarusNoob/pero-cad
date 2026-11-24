import { readFileSync } from 'node:fs';
import { centerRoundDrawerHandle } from './library-handle.js';
import {
  finishOptions,
  modelError,
  type Frame,
  type Group,
  type Material,
  type Motion,
  type Scene,
  type ScenePanel,
  type Solid,
  type Vec3,
  type WebSpec,
} from './spec.js';

type Instance = NonNullable<WebSpec['assemblies']>[number];
export type LibraryHandlePlacement = NonNullable<Instance['handlePlacement']>;
type LibraryScene = Pick<
  Scene,
  'modules' | 'panels' | 'materials' | 'groups' | 'solids' | 'motions'
>;
const sources = new Map<string, LibraryScene>();
const palette = finishOptions();
const plus = (a: Vec3, b: Vec3): Vec3 => [
  a[0] + b[0],
  a[1] + b[1],
  a[2] + b[2],
];

function readSource(config: Instance['configuration']): LibraryScene {
  const key =
    config === 'open' ? 'reference-tumba-open.json' : 'reference-tumba.json';
  let scene = sources.get(key);
  if (!scene) {
    try {
      scene = JSON.parse(
        readFileSync(
          new URL(
            '../../../crates/b3d-export/fixtures/' + key,
            import.meta.url,
          ),
          'utf8',
        ),
      ) as LibraryScene;
    } catch {
      throw modelError(
        'MODEL_INVALID',
        'Исходная инженерная сборка круглой тумбы недоступна.',
      );
    }
    if (!scene.panels?.length || !scene.solids?.length)
      throw modelError('MODEL_INVALID', 'Неполная инженерная сборка тумбы.');
    sources.set(key, scene);
  }
  return scene;
}

export function setLibraryHandlePlacement(
  spec: WebSpec,
  assemblyId: string,
  placement: LibraryHandlePlacement,
): WebSpec {
  const assemblies = spec.assemblies ?? [];
  const matches = assemblies.filter((item) => item.id === assemblyId);
  if (matches.length !== 1 || matches[0].template !== 'round-drawer-430')
    throw modelError('MODEL_INVALID', 'Укажите экземпляр круглой тумбы: ' + assemblyId);
  if ((matches[0].handlePlacement ?? 'original') === placement) return spec;
  return {
    ...spec,
    assemblies: assemblies.map((item) => item.id === assemblyId ? { ...item, handlePlacement: placement } : item),
  };
}

export function libraryInstance(inst: Instance): LibraryScene {
  const closed = readSource('closed'), open = readSource('open');
  const pose = inst.configuration === 'open' ? open : closed;
  const source = inst.handlePlacement === 'centered'
    ? centerRoundDrawerHandle(pose, closed, open)
    : pose;
  const offset: Vec3 = [inst.x, inst.y, inst.z];
  const scoped = (id: string) => inst.id + '~' + id;
  const mapMat = (id: string) => inst.finishes?.[id] ?? 'reference-' + id;
  const materials: Material[] = source.materials.map((m) => {
    const replacement = inst.finishes?.[m.id];
    if (replacement) {
      const target = palette.find((x) => x.id === replacement);
      if (!target || !target.id.startsWith('tone-' + m.id + '-'))
        throw modelError(
          'MODEL_INVALID',
          'Неизвестная отделка для библиотечного изделия.',
        );
      return { ...target };
    }
    return {
      ...m,
      id: mapMat(m.id),
      unit: m.unit ?? 'м²',
      kind: m.kind ?? 'component',
      thickness: m.thickness ?? 0,
    };
  });
  const moveFrame = <T extends Frame>(f: T): T => ({
    ...f,
    origin: plus(f.origin, offset),
  });
  const groups: Group[] = (source.groups ?? []).map((g) => ({
    ...g,
    id: scoped(g.id),
    moduleId: inst.id,
    parentId: g.parentId ? scoped(g.parentId) : undefined,
    translation: g.parentId
      ? g.translation
      : plus(g.translation ?? [0, 0, 0], offset),
  }));
  const common = <T extends ScenePanel | Solid>(p: T) => ({
    ...p,
    id: scoped(p.id),
    moduleId: inst.id,
    groupId: p.groupId ? scoped(p.groupId) : undefined,
    min: plus(p.min, offset),
    max: plus(p.max, offset),
    materialId: mapMat(p.materialId),
  });
  const panels = source.panels.map((p) => ({
    ...common(p),
    role: p.role ?? 'loose',
    edges: (p.edges ?? []).map((e) => ({
      ...e,
      materialId: mapMat(e.materialId),
    })),
    holes: p.holes ?? [],
    frame: p.frame ? moveFrame(p.frame) : undefined,
    bend: p.bend
      ? {
          ...p.bend,
          center: [p.bend.center[0] + inst.x, p.bend.center[1] + inst.z] as [
            number,
            number,
          ],
        }
      : undefined,
  }));
  const solids = (source.solids ?? []).map((p) => ({
    ...common(p),
    role: p.role ?? 'component',
    frame: moveFrame(p.frame),
  }));
  // Distances come from the two independently native-verified assembly poses.
  const target = new Map(
    [...open.panels, ...(open.solids ?? [])].map((p) => [p.id, p]),
  );
  const tracks = new Map<
    string,
    { type: 'slide'; offset: Vec3; partIds: string[] }
  >();
  for (const p of [...closed.panels, ...(closed.solids ?? [])]) {
    const next = target.get(p.id);
    if (!next)
      throw modelError(
        'MODEL_INVALID',
        'В открытом положении отсутствует деталь ' + p.name,
      );
    const offset = p.min.map(
      (value, i) => Math.round((next.min[i] - value) * 1000) / 1000,
    ) as Vec3;
    if (!offset.some((n) => n !== 0)) continue;
    const key = offset.join(',');
    if (!tracks.has(key))
      tracks.set(key, { type: 'slide', offset, partIds: [] });
    tracks.get(key)!.partIds.push(scoped(p.id));
  }
  const motions: Motion[] = [
    {
      id: scoped('drawer-motion'),
      label: inst.name + ' · ящик',
      kind: 'drawer',
      base: inst.configuration === 'open' ? 1 : 0,
      tracks: [...tracks.values()],
    },
  ];
  return {
    modules: [{ id: inst.id, name: inst.name }],
    materials,
    panels,
    groups,
    solids,
    motions,
  };
}
