import { expect, it } from 'vitest';
import { edgeFingerPull } from '../src/edge-recess.js';
import { verifyCaseworkConstruction } from '../src/casework-construction-check.js';
import type { FastPerception } from '../src/fast-perception.js';
import { compileScene } from '../src/scene.js';
import { buildStorageComposition } from '../src/storage-composition.js';
import type { Scene, Vec3 } from '../src/spec.js';

const layout: FastPerception = { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], accessories: [], blocks: [{
  id: 'bank', kind: 'cabinet', bbox: [80, 90, 920, 890],
  faces: [{ kind: 'drawer', bbox: [93, 103, 900, 480] }, { kind: 'drawer', bbox: [93, 482, 900, 885] }],
}] };
const complaint = 'В закрытых ящиках пальцы не входят и не за что ухватиться. Сделай обратный верхний захват.';

function cabinet(yaw: 0 | 90 | 180 | 270 = 0, reverse = true) {
  const { spec } = buildStorageComposition({ name: 'Комод', blocks: [{ id: 'bank', name: 'Корпус', width: 900,
    height: 550, depth: 410, yaw, finishes: { frontMaterial: 'front-oak-veneer-19' },
    bays: [{ id: 'main', name: 'Ящики', width: 900, zones: [{ id: 'row', name: 'Ряд', height: 550, front: {
      kind: 'drawers', count: 2, drawerHeights: [300, 250], drawerFrame: { left: 44, right: 44, bottom: 9, top: 30 },
      pull: { kind: 'recessed', openEdge: 'top', length: 630, ...(reverse && { profile: 'top-j' }) },
    } }] }],
  }] });
  return { spec, scene: compileScene(spec) };
}
const prove = ({ spec, scene }: ReturnType<typeof cabinet>, brief = complaint) => verifyCaseworkConstruction(layout, brief, spec, scene);

it.each([0, 90, 180, 270] as const)('меряет удерживающую поверхность и проход относительно фактического выдвижения при %s°', yaw => {
  expect(prove(cabinet(yaw))[0]).toMatch(/у 2 фасадов.*проход не менее 22 мм.*губа не тоньше 6 мм/u);
});

it('проверяет закрытую геометрию и для сохранённой выдвинутой позы', () => {
  const current = cabinet(), { scene } = current;
  const offsets = new Map(scene.motions!.flatMap(m => m.tracks.flatMap(t => t.type === 'slide' ? t.partIds.map(id => [id, t.offset] as const) : [])));
  const translated = scene.panels.map(part => {
    const travel = offsets.get(part.id);
    return travel ? { ...part, min: part.min.map((v, i) => v + travel[i]) as Vec3, max: part.max.map((v, i) => v + travel[i]) as Vec3 } : part;
  });
  const opened: Scene = { ...scene, panels: translated, motions: scene.motions!.map(m => ({ ...m, base: 1 })) };
  expect(prove({ ...current, scene: opened })).toEqual(prove(current));
});

it('отклоняет старый скос с новым названием, даже если обработку перенесли на заднюю пласть', () => {
  const { spec, scene } = cabinet(), first = scene.panels.find(p => p.role === 'drawer-front')!;
  const part: [number, number] = [first.max[0] - first.min[0], first.max[1] - first.min[1]];
  const label = first.milling![0].name, length = 630;
  const front = edgeFingerPull('top', part, length, 18, 8, (part[0] - length) / 2, 'min');
  const rear = edgeFingerPull('top', part, length, 18, 8, (part[0] - length) / 2, 'max');
  const bad = (cut: typeof front) => ({ ...scene, panels: scene.panels.map(p => p === first ? { ...p, milling: [{ ...cut, name: label }] } : p) });
  expect(() => prove({ spec, scene: bad(front) }, '')).toThrow(/с задней пласти/u);
  expect(() => prove({ spec, scene: bad(rear) }, '')).toThrow(/не образует удерживающую обратную губу/u);
  expect(() => prove(cabinet(0, false))).toThrow(/с задней пласти/u);
  expect(prove(cabinet(0, false), 'Оставь прежний декоративный V-паз. Обратный захват не нужен.')).toEqual([]);
});

it.each(['внутренняя стенка', 'царга', 'направляющая'] as const)('отклоняет присутствующую в модели преграду: %s', obstacle => {
  const { spec, scene } = cabinet(), tops = scene.panels.filter(p => p.role === 'drawer-front').sort((a, b) => b.max[1] - a.max[1]);
  const leaf = tops[0], top = leaf.max[1], strip = scene.panels.find(p => p.id.endsWith('frame-top/panel'))!;
  const inner = scene.panels.find(p => p.id === leaf.id.replace('face/panel', 'inner-front/panel'))!;
  let panels = scene.panels;
  if (obstacle === 'внутренняя стенка') panels = panels.map(p => p === inner ? { ...p, max: [p.max[0], top - 3, p.max[2]] } : p);
  if (obstacle === 'царга') panels = panels.map(p => p === strip ? { ...p, min: [p.min[0], top + 7, p.min[2]] } : p);
  const solids = obstacle === 'направляющая' ? [...scene.solids ?? [], {
    id: 'side-runner', moduleId: leaf.moduleId, name: 'Направляющая', role: 'hardware', materialId: 'metal-aluminum-graphite',
    min: [430, top - 17, 22], max: [470, top - 3, 39], frame: { origin: [450, top - 10, 22], rotation: [0, 0, 0, 1] },
    geometry: { kind: 'revolution', height: 17, bottomRadius: 7, topRadius: 7 },
  } as const] as NonNullable<Scene['solids']> : scene.solids;
  expect(() => prove({ spec, scene: { ...scene, panels, solids } }))
    .toThrow(obstacle === 'царга' ? /закрывает подход/u : /подход за губу перекрывает деталь/u);
});
