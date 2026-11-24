import { describe, expect, it } from 'vitest';
import { line, offsetPath, rectangle } from '../src/contours.js';
import { deriveMotions } from '../src/motion.js';
import { compileScene } from '../src/scene.js';
import { demoWebSpec, webSpecSchema, type Module, type Scene, type Vec2 } from '../src/spec.js';

const profile: Vec2[] = [[-9, 0], [-6, 1.4], [-2, 1.4], [0, 3.2], [5, 3.2], [9, 0]];

function consoleSpec(overrides: Partial<Module> = {}) {
  return webSpecSchema.parse({
    version: 1, name: 'Навесная консоль',
    modules: [{
      id: 'case', name: 'Корпус', width: 1050, height: 225, depth: 400, y: 580,
      drawers: 2, partitions: 1, drawerLayout: 'side-by-side', topStyle: 'overlap',
      boardMaterial: 'board-enamel-ivory', frontMaterial: 'front-enamel-ivory',
      drawerBox: {
        materialId: 'board-plain-white-15', bottomMaterialId: 'board-plain-white-15',
        runner: { family: 'blum-movento', nominalLength: 350, article: '760H3500S' },
      },
      hanging: { family: 'camar', series: '807', railSeries: '897' },
      frontHandle: {
        length: 185, centers: 128, projection: 25, barDiameter: 11, barDepth: 5,
        section: 'rectangular', postDiameter: 10,
      },
      frontMilling: { count: 3, inset: 16, spacing: 27, cornerRadius: 12, profile },
      ...overrides,
    }],
  });
}

describe('Параметрический корпус и присадка', () => {
  it('строит два независимых ящика в одном корпусе с одной перегородкой и цеховым расчётом MOVENTO', () => {
    const scene = compileScene(consoleSpec());
    const parts = new Map(scene.panels.map((panel) => [panel.id, panel]));
    expect(scene.panels.filter((panel) => panel.role === 'partition')).toHaveLength(1);
    expect(parts.get('case/top')?.min).toEqual([0, 787, 22]);
    expect(parts.get('case/top')?.max).toEqual([1050, 805, 397]);
    const first = parts.get('case/drawer-0-front')!, second = parts.get('case/drawer-1-front')!;
    expect(first.min).toEqual([2, 582, 0]);
    expect(first.max).toEqual([523, 803, 22]);
    expect(second.min).toEqual([527, 582, 0]);
    for (const front of [first, second]) {
      expect(front.materialId).toBe('front-enamel-ivory');
      expect(front.edges).toEqual([]);
      expect(front.milling).toHaveLength(3);
      expect(front.milling?.every((ring) => ring.face === 'min')).toBe(true);
      expect(front.holes.map(({ center, face, depth }) => [center[0], face, depth])).toEqual([
        [196.5, 'max', 22], [324.5, 'max', 22],
      ]);
    }
    for (const number of [0, 1]) {
      const prefix = `case/drawer-${number}-`;
      const left = parts.get(prefix + 'left')!, right = parts.get(prefix + 'right')!;
      expect(right.min[0] - left.max[0]).toBe(498 - 42);
      expect(left.max[2] - left.min[2]).toBe(340);
      expect(left.max[0] - left.min[0]).toBe(15);
      for (const side of ['left', 'right', 'inner-front', 'rear', 'floor'])
        expect(parts.get(prefix + side)).toMatchObject({ materialId: 'board-plain-white-15', groupId: 'case/drawer-' + number });
      expect(parts.get(prefix + 'inner-front')?.holes).toHaveLength(2);
      const handle = scene.solids?.find((part) => part.id === prefix + 'front-handle/bar')!;
      expect(handle.geometry.kind).toBe('extrusion');
      expect(handle.min[2]).toBeCloseTo(-25);
      expect(handle.max[2]).toBeCloseTo(-20);
      expect(scene.groups?.find((group) => group.id === prefix + 'front-handle')?.parentId).toBe('case/drawer-' + number);
    }
    expect(scene.groups?.filter((group) => group.name.startsWith('Blum MOVENTO'))).toHaveLength(2);
    expect(scene.groups?.filter((group) => group.name.startsWith('CAMAR'))).toHaveLength(2);
    expect(scene.solids?.filter((part) => part.sku === '760H3500S')).toHaveLength(2);
    expect(scene.motions).toHaveLength(2);
    const [left, right] = scene.motions!;
    expect(left.tracks[0]).toMatchObject({ type: 'slide', offset: [0, 0, -350] });
    expect(right.tracks[0]).toMatchObject({ type: 'slide', offset: [0, 0, -350] });
    expect(left.tracks[0].partIds).toContain('case/drawer-0-front-handle/bar');
    expect(left.tracks[0].partIds).toContain('case/drawer-0-runners/moving-1');
    expect(left.tracks[0].partIds).not.toContain('case/drawer-0-runners/fixed-1');
    expect(left.tracks[1]).toMatchObject({ type: 'slide', offset: [0, 0, -175] });
    expect(left.tracks[1].partIds).toContain('case/drawer-0-runners/intermediate-0');
    expect(left.tracks[0].partIds.some((id) => right.tracks[0].partIds.includes(id))).toBe(false);
    expect(scene.motionWarnings).toBeUndefined();
  });

  it('пересчитывает ширину и глубину фрезерованного корпуса при смене ширины и развороте', () => {
    const scene = compileScene(consoleSpec({ width: 1100, height: 245, yaw: 270 }));
    const front = scene.panels.find((panel) => panel.id === 'case/drawer-0-front')!;
    expect(front.plane).toBe('yz');
    expect(front.min).toEqual([-22, 582, 2]);
    expect(front.max).toEqual([0, 823, 548]);
    expect(front.milling?.[0]).toMatchObject({ face: 'max', profile: profile.map(([u, v]) => [-u, v]) });
    expect(front.holes[0]).toMatchObject({ face: 'min', center: [120.5, 209] });
    expect(scene.motions?.[0].tracks[0]).toMatchObject({ type: 'slide', offset: [350, 0, 0] });
    expect(compileScene(consoleSpec({ drawers: 1, partitions: 0 })).motions).toHaveLength(1);
    expect(() => compileScene(consoleSpec({ depth: 365 }))).toThrow(/монтажную глубину/);
    expect(() => compileScene(consoleSpec({ partitions: 0 }))).toThrow(/отдельная секция/);
    expect(() => compileScene(consoleSpec({ drawerBox: {
      materialId: 'board-enamel-ivory', runner: { family: 'blum-movento', nominalLength: 350, sideStabilizer: false },
    } }))).toThrow(/12–16 мм/);
  });

  it.each([
    { yaw: 0, countertop: false },
    { yaw: 0, countertop: true },
    { yaw: 270, countertop: false },
    { yaw: 270, countertop: true },
  ] as const)('накрывает фасады и спинку без пересечений при yaw=$yaw, столешница=$countertop', ({ yaw, countertop }) => {
    const scene = compileScene(consoleSpec({
      topStyle: 'cover-fronts', yaw, countertop, depth: 430, x: 700, z: 200,
    }));
    const panels = new Map(scene.panels.map((part) => [part.id, part]));
    const cover = panels.get('case/top')!;
    const top = 805 - (countertop ? 38 : 0), underside = top - 18;
    const depthShift = countertop ? 15 : 0;
    expect(scene.bounds.max[1]).toBe(805);
    expect(cover.min).toEqual(yaw === 0 ? [700, underside, 200 + depthShift] : [270, underside, 200]);
    expect(cover.max).toEqual(yaw === 0 ? [1750, top, 630] : [700 - depthShift, top, 1250]);
    if (countertop) expect(panels.get('case/countertop')?.min[1]).toBe(cover.max[1]);
    else expect(panels.get('case/countertop')).toBeUndefined();
    for (const role of ['side-l', 'side-r', 'back', 'divider-1']) {
      expect(panels.get('case/' + role)?.max[1]).toBe(underside);
    }
    for (const i of [0, 1]) {
      const front = panels.get('case/drawer-' + i + '-front')!;
      expect(cover.min[1] - front.max[1]).toBe(2);
      expect(yaw === 0 ? front.min[2] : front.max[0]).toBe(yaw === 0 ? cover.min[2] : cover.max[0]);
      expect(front.milling).toHaveLength(3);
      expect(front.holes).toHaveLength(2);
    }
    for (const part of [...scene.panels, ...scene.solids ?? []]) {
      if (part === cover) continue;
      const intersects = cover.min.every((value, i) => Math.min(cover.max[i], part.max[i]) - Math.max(value, part.min[i]) > 0.01);
      expect(intersects, part.id).toBe(false);
    }
    expect(scene.motionWarnings).toBeUndefined();
  });

  it('оставляет над распашной дверцей 2 мм до нижней стороны крышки', () => {
    const scene = compileScene(consoleSpec({
      topStyle: 'cover-fronts', doors: 1, drawers: 0, partitions: 0, drawerBox: undefined,
    }));
    const cover = scene.panels.find((part) => part.id === 'case/top')!;
    const door = scene.panels.find((part) => part.id === 'case/door-0')!;
    expect(cover.min[1] - door.max[1]).toBe(2);
    expect(scene.motions?.[0].kind).toBe('door');
    expect(scene.motionWarnings).toBeUndefined();
  });
});

describe('Произвольные детали и механизмы', () => {
  it('применяет произвольный профиль к наклонной панели и строит тела в общей группе', () => {
    const spec = webSpecSchema.parse({
      version: 1, name: 'Сборка по параметрам',
      groups: [{ id: 'assembly', name: 'Сборка' }, { id: 'movable', name: 'Подвижная', parentId: 'assembly' }],
      panels: [{
        id: 'slab', name: 'Наклонная панель', groupId: 'movable', plane: 'xy', x: 100,
        rotation: [Math.sin(Math.PI / 12), 0, 0, Math.cos(Math.PI / 12)],
        uSize: 400, vSize: 200, thickness: 18, materialId: 'board-enamel-ivory',
        milling: [{ id: 'line', name: 'Канавка', face: 'min', path: [line([30, 50], [370, 50])], profile }],
      }],
      solids: [
        { id: 'extrude', name: 'Тело выдавливания', groupId: 'movable', materialId: 'metal-brass',
          geometry: { kind: 'extrusion', height: 15, contours: [rectangle(20, 40)] } },
        { id: 'rotate', name: 'Тело вращения', groupId: 'assembly', materialId: 'metal-brass', x: 1100,
          geometry: { kind: 'revolution', height: 60, bottomRadius: 30, topRadius: 10 } },
      ],
      motions: [{
        id: 'lift', label: 'Подъём', kind: 'door', base: 1,
        tracks: [{ type: 'hinge', partIds: ['slab/panel', 'extrude/solid'], axis: [3, 0, 0], pivot: [100, 0, 0], angleDegrees: 45 }],
      }],
    });
    const scene = compileScene(spec);
    expect(scene.modules).toEqual([{ id: 'assembly', name: 'Сборка' }]);
    expect(scene.panels[0]).toMatchObject({ moduleId: 'assembly', groupId: 'movable',
      frame: { width: 400, height: 200, thickness: 18 }, milling: spec.panels[0].milling });
    expect(scene.panels[0].max[2]).toBeCloseTo(100 + 18 * Math.sqrt(3) / 2);
    expect(scene.solids?.[1]).toMatchObject({ min: [1070, -30, 0], max: [1130, 30, 60] });
    expect(scene.motions?.[0].tracks[0]).toMatchObject({ type: 'hinge', axis: [1, 0, 0] });
    spec.panels[0].milling![0].path = [line([29, 2], [370, 2])];
    expect(() => compileScene(spec)).toThrow(/выходит на торец/);
  });

  it('выявляет препятствие на ходе пользовательского механизма', () => {
    const scene = compileScene(webSpecSchema.parse({
      version: 1, name: 'Проверка хода',
      panels: [
        { id: 'moving', name: 'Подвижная панель', plane: 'xy', uSize: 40, vSize: 60, thickness: 16, materialId: 'board-oak' },
        { id: 'fixed', name: 'Ограничитель', x: 90, plane: 'xy', uSize: 15, vSize: 60, thickness: 16, materialId: 'board-oak' },
      ],
      motions: [{ id: 'slide', label: 'Ход', kind: 'drawer',
        tracks: [{ type: 'slide', partIds: ['moving/panel'], offset: [120, 0, 0] }] }],
    }));
    expect(scene.motionWarnings).toMatchObject([{ motionId: 'slide', partId: 'moving/panel', againstId: 'fixed/panel' }]);
    expect(scene.motionWarnings?.[0].at).toBeCloseTo(50.2 / 120);
  });

  it('восстанавливает поворот кухни и исходно выдвинутое положение библиотечной ревизии', () => {
    const kitchen = compileScene(demoWebSpec());
    const historical: Scene = { ...kitchen, motions: undefined };
    const side = deriveMotions(historical).find((motion) => motion.id === 'return-a/door-0')!;
    expect(side.tracks[0]).toMatchObject({
      type: 'hinge', angleDegrees: 90, pivot: [565, 102, -598], axis: [0, 1, 0],
    });
    const translated = compileScene(webSpecSchema.parse({
      version: 1, name: 'Прежняя модель',
      assemblies: [{ id: 'unit', name: 'Изделие', template: 'round-drawer-430', configuration: 'open', z: 1200 }],
    }));
    expect(translated.motions).toHaveLength(1);
    translated.motions = undefined;
    const [motion] = deriveMotions(translated);
    expect(motion).toMatchObject({ kind: 'drawer', base: 1,
      tracks: [{ offset: [0, 0, -80] }, { offset: [0, 0, -40] }],
    });
    expect(motion.tracks[0].partIds).toContain('unit~handle.grip');
    expect(motion.tracks[1].partIds).toContain('unit~rail_left_1.section0');
  });

  it('оставляет одинаковые позиции сэмплов для разных смещений профиля', () => {
    const path = [{ type: 'circle', center: [100, 100] as Vec2, radius: 60 } as const];
    expect(offsetPath(path, -4)).toHaveLength(offsetPath(path, 5).length);
    expect(offsetPath(path, 5)[0][0]).toBeCloseTo(155, 1);
  });
});
