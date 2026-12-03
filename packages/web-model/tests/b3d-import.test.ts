import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { makeWorkshopB3dFixture, type WorkshopFixtureFault } from '../../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { importB3d } from '../src/b3d-import.js';
import { projectedRange } from '../src/contours.js';
import { glbParts, readGlbArtifact, readGlbTriangles } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { nativeChild, nativeContour, nativeValue, readNativeArtifact, readNativePreviewModel } from '../src/native-artifact.js';
import type { Vec2 } from '../src/spec.js';
import { verifyGlbParts } from '../src/verify-glb.js';

type Value = boolean | number | string | Buffer;
type Native = { name: string; value?: Value; children: Native[] };
const field = (name: string, value: Value): Native => ({ name, value, children: [] });
const node = (name: string, ...children: Native[]): Native => ({ name, children });

function integer(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return bytes;
}

function doubles(values: readonly number[]) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeDoubleLE(value, i * 8));
  return bytes;
}

function section(root: Native): Buffer {
  const dictionary = new Map<string, number>();
  const gather = (entry: Native) => {
    if (!dictionary.has(entry.name)) dictionary.set(entry.name, dictionary.size);
    entry.children.forEach(gather);
  };
  gather(root);
  const names = [...dictionary.keys()].map(name => Buffer.from(name, 'latin1'));
  function encode(entry: Native): Buffer {
    const value = entry.value;
    let data: Buffer;
    if (Buffer.isBuffer(value)) {
      data = Buffer.concat([Buffer.of(7), integer(value.length), value]);
    } else if (typeof value === 'string') {
      const bytes = Buffer.from(value, 'utf16le');
      data = Buffer.concat([Buffer.of(6), integer(bytes.length / 2), bytes]);
    } else if (typeof value === 'number') {
      data = Buffer.concat([Buffer.of(5), doubles([value])]);
    } else {
      data = Buffer.of(value === undefined ? 0 : value ? 1 : 2);
    }
    return Buffer.concat([
      integer(dictionary.get(entry.name)!), integer(entry.children.length), data,
      ...entry.children.map(encode),
    ]);
  }
  return Buffer.concat([
    integer(names.length), ...names.flatMap(name => [integer(name.length), name]), encode(root),
  ]);
}

function fixture(objects: Native[], minor = 13, extraHeader: Native[] = [],
  { header = 13, major = 10 } = {}): Buffer {
  return Buffer.concat([
    Buffer.from([0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0]),
    section(node('Header', field('Version', header), ...extraHeader)),
    Buffer.from([1, 0, 0, 255, 1]),
    deflateSync(section(node('Document', field('VersionMajor', major), field('VersionMinor', minor),
      node('Model', ...objects)))),
  ]);
}

const line = (a: Vec2, b: Vec2) => Buffer.concat([Buffer.of(16), doubles([...a, ...b])]);
const circle = (center: Vec2, radius: number) => Buffer.concat([Buffer.of(17), doubles([...center, radius])]);
const arc = (center: Vec2, from: Vec2, to: Vec2) =>
  Buffer.concat([Buffer.of(18), doubles([...center, ...from, ...to]), Buffer.of(1)]);
const contour = (name: string, ...segments: Buffer[]) =>
  field(name, Buffer.concat([integer(segments.length), ...segments]));
function rectangle(x: number, y: number, width: number, height: number) {
  const a: Vec2 = [x, y], b: Vec2 = [x + width, y], c: Vec2 = [x + width, y + height], d: Vec2 = [x, y + height];
  return [line(a, b), line(b, c), line(c, d), line(d, a)];
}

function panel(id: number | undefined, ...fields: Native[]) {
  return node('Obj', field('Type', 4002), field('Name', 'Панель'), field('Thick', 16),
    ...(id === undefined ? [] : [field('ID', id)]),
    ...(fields.some(item => item.name === 'Contour')
      ? [] : [contour('Contour', ...rectangle(0, 0, 100, 50))]), ...fields);
}

function circularCut(center: Vec2, radius: number, low = -0.1, high = 5) {
  return node('Cut', field('Elem', -1), field('Thickness', 0),
    contour('Contour', ...rectangle(0, low, radius, high - low)),
    contour('Trajectory', circle(center, radius)));
}

const profileCut = (path: Buffer[], profile: Buffer[], elem: Value = -1) => node('Cut',
  field('Elem', elem), field('Thickness', 0), contour('Contour', ...profile), contour('Trajectory', ...path));

const preview23 = (objects: Native[]) => fixture(objects, 15, [], { header: 15, major: 23 });
const preview25 = (objects: Native[]) => fixture(objects, 17, [], { header: 17, major: 25 });
const frame25 = (...extra: Native[]) => node('Obj', field('Type', 1001), field('ID', 100),
  field('Name', 'Габаритная рамка'), field('Vis', true), field('Color', 10789024),
  field('Width', 2000), field('Height', 3000), field('Depth', 700), field('GridSize', 0), field('LDistance', 200), ...extra);
const group25 = (children: Native[], ...extra: Native[]) => node('Obj', field('Type', 1005), field('ID', 200),
  field('Name', 'Полка'), field('BazisFlags', 1), field('JointLength', 0), node('Objs', ...children), ...extra);
function edge25(index: number, allowance: Value = 0, ...overrides: Native[]) {
  const fields = [field('Elem', index), field('Mat', 'Кромка'), field('Thick', 1), field('Allowance', allowance),
    field('Overhung', 0), field('Clip', false)];
  return node('Butt', ...fields.filter(base => overrides.every(override => override.name !== base.name)), ...overrides);
}

function polygon(points: Vec2[]) {
  return points.map((point, index) => line(point, points[(index + 1) % points.length]));
}

const stepProfile: Vec2[] = [[5, 0], [3, 1], [2, 4], [-2, 4], [-2.5, 1.5], [-4, 1.5], [-5, 0]];
const toolProfile: Vec2[] = [[-5, -0.1], [5, -0.1], ...stepProfile];

function properties(values: Record<string, string>) {
  return node('Params', node('User', ...Object.entries(values)
    .map(([name, value]) => node('Item', field('Name', name), field('Value', value)))));
}

function objectGroup(id: number, name: string, values: Record<string, string>, children: Native[], trans?: Native) {
  return node('Obj', field('Type', 4001), field('ID', id), field('Name', name), properties(values),
    ...(trans ? [trans] : []), node('Objs', ...children));
}

function drawerModel(number: number, transform?: Native, frontZ = 0, railZ = 16, drawerExtras: Native[] = []) {
  const moduleAlias = 'casework', drawerAlias = 'casework/drawer-0', railAlias = drawerAlias + '-runners';
  const yaw = (x: number, z: number) => node('Trans', field('X', x), field('Z', z),
    ...['Rx', 'Ry', 'Rz', 'Rw'].map(key => field(key, .5)));
  const plane = (offset: number, alias: string, width: number, height: number, trans: Native) => panel(number + offset,
    properties({ PERO_PANEL_ID: alias }), contour('Contour', ...rectangle(0, 0, width, height)), trans);
  const runnerParts = ['fixed', 'intermediate', 'moving'].flatMap((kind, index) => [0, 1].map(side => node('Obj',
    field('Type', 2004), field('ID', number + 10 + index * 2 + side),
    node('Trans', field('X', side ? 164 : 24), field('Z', railZ)), field('Thickness', kind === 'intermediate' ? 296 : 300),
    properties({ PERO_SOLID_ID: `${railAlias}/${kind}-${side}` }), contour('Contour', ...rectangle(0, 0, 4, 8)))));
  return objectGroup(number, 'Корпус', { PERO_MODULE_ID: moduleAlias }, [
    plane(1, moduleAlias + '/back', 220, 160, node('Trans', field('Z', 340))),
    plane(2, moduleAlias + '/side-l', 160, 324, yaw(0, 16)),
    plane(3, moduleAlias + '/side-r', 160, 324, yaw(204, 16)),
    objectGroup(number + 4, 'Ящик', { PERO_GROUP_ID: drawerAlias, BAZIS_AUTO_ROLE: 'drawer' }, [
      plane(5, drawerAlias + '-front', 180, 110, node('Trans', field('X', 20), field('Z', frontZ))),
      plane(6, drawerAlias + '-left', 90, 300, yaw(28, frontZ + 16)),
      plane(7, drawerAlias + '-right', 90, 300, yaw(172, frontZ + 16)),
      ...drawerExtras,
    ]),
    objectGroup(number + 8, 'Направляющие', { PERO_GROUP_ID: railAlias, BAZIS_AUTO_REPRESENTATION: 'parametric_proxy' }, runnerParts),
  ], transform);
}

describe('Импорт нативного B3D', () => {
  it('восстанавливает независимый ход ящиков по локальным меткам сборки и двигает только их подвижные профили', () => {
    const turn = node('Trans', field('X', 600), field('Ry', Math.SQRT1_2), field('Rw', Math.SQRT1_2));
    const scene = importB3d(fixture([drawerModel(100), drawerModel(200, turn)]), 'Пара корпусов');
    const id = 'import-motion-b3d-104', other = 'import-motion-b3d-204';
    expect(scene.estimatedMotionIds).toEqual([id, other]);
    expect(scene.motions).toMatchObject([
      { id, kind: 'drawer', base: 0, tracks: [
        { type: 'slide', offset: [0, 0, -300], partIds: ['b3d-105', 'b3d-106', 'b3d-107', 'b3d-114', 'b3d-115'] },
        { type: 'slide', offset: [0, 0, -150], partIds: ['b3d-112', 'b3d-113'] },
      ] },
      { id: other, kind: 'drawer', base: 0, tracks: [{ offset: [-300, 0, 0] }, { offset: [-150, 0, 0] }] },
    ]);
    const glb = makeGlb(scene);
    const parts = new Set(['b3d-105', 'b3d-110', 'b3d-112', 'b3d-114', 'b3d-205']);
    const depths = (fractions = new Map<string, number>()) => {
      const points = new Map<string, number>();
      for (const { partId, triangle } of readGlbTriangles(glb, scene, fractions, parts))
        if (partId) points.set(partId, Math.min(points.get(partId) ?? Infinity, ...triangle.map(point => point[2])));
      return points;
    };
    const before = depths(), after = depths(new Map([[id, 1]]));
    for (const [part, offset] of [['b3d-105', -300], ['b3d-110', 0], ['b3d-112', -150], ['b3d-114', -300], ['b3d-205', 0]] as const)
      expect(after.get(part)! - before.get(part)!).toBeCloseTo(offset, 5);
    verifyGlbParts(glb, scene);
  });

  it('оставляет сохранённый открытый ящик и несовпадающие направляющие без догадки о ходе', () => {
    const scene = importB3d(fixture([drawerModel(100, undefined, -200), drawerModel(200, undefined, 0, -180)]), 'Корпуса');
    expect(scene.motions).toBeUndefined();
    expect(scene.estimatedMotionIds).toBeUndefined();
    expect(scene.panels).toHaveLength(12);
  });

  it('сохраняет перемещённую в группу ящика крышку корпуса без автоматического хода', () => {
    const regrouped = panel(116, properties({ PERO_PANEL_ID: 'casework/top' }));
    const scene = importB3d(fixture([drawerModel(100, undefined, 0, 16, [regrouped])]), 'Корпус');
    expect(scene.panels.find(part => part.id === 'b3d-116')?.groupId).toBe('b3d-104');
    expect(scene.motions).toBeUndefined();
    expect(scene.estimatedMotionIds).toBeUndefined();
  });
  it.each(['min', 'max'] as const)('строит ступенчатый пояс по четырём прямым на стороне %s', face => {
    const closedPath = rectangle(-30, -20, 60, 40);
    const profile = polygon(toolProfile.map(([x, depth]) => [x, face === 'min' ? depth : 16 - depth]));
    const bytes = fixture([panel(42, contour('Contour', ...rectangle(-50, -40, 100, 80)),
      node('Trans', field('X', 110), field('Y', 90), field('Z', -5)),
      node('Cuts', profileCut(closedPath, profile), circularCut([0, 0], 2, -0.1, 16.1)))]);
    const scene = importB3d(bytes, 'Панель');
    const [part] = scene.panels;
    const [cut] = part.milling ?? [];
    expect(part).toMatchObject({ id: 'b3d-42', min: [60, 50, -5], max: [160, 130, 11],
      holes: [{ face: 'min', center: [50, 40], diameter: 4, depth: 16 }],
    });
    expect(cut).toMatchObject({ face, path: [
      { type: 'line', start: [20, 20], end: [80, 20] }, { type: 'line', start: [80, 20], end: [80, 60] },
      { type: 'line', start: [80, 60], end: [20, 60] }, { type: 'line', start: [20, 60], end: [20, 20] },
    ] });
    expect(cut.profile).toHaveLength(stepProfile.length);
    expect(cut.profile).toEqual(expect.arrayContaining(stepProfile));
    expect(scene.importWarnings).toBeUndefined();
    verifyGlbParts(makeGlb(scene), scene);
  });

  it('сохраняет заготовку и точные обработки с предупреждением о корректных неподдерживаемых сечениях', () => {
    const curved = profileCut([line([15, 25], [85, 25])], [circle([0, 2], 4)]);
    const scene = importB3d(fixture([panel(73, node('Cuts', curved, circularCut([10, 10], 2), curved)),
      panel(74)]), 'Панели');
    expect(scene.importWarnings).toEqual([{ partId: 'b3d-73', code: 'UNSUPPORTED_B3D_MACHINING', count: 2 }]);
    expect(scene.panels[0]).toMatchObject({ id: 'b3d-73', min: [0, 0, 0], max: [100, 50, 16],
      contours: scene.panels[1].contours,
      holes: [{ face: 'min', center: [10, 10], depth: 5, diameter: 4 }],
    });
    expect(scene.panels[0].milling).toBeUndefined();
    expect([...glbParts(readGlbArtifact(makeGlb(scene)))].map(part => part.id).sort()).toEqual(['b3d-73', 'b3d-74']);
  });

  it('сохраняет панель с предупреждением о профильной фрезеровке по дуге', () => {
    const curved = profileCut([arc([50, 50], [75, 50], [50, 75])], polygon(toolProfile));
    const scene = importB3d(fixture([panel(71, contour('Contour', ...rectangle(0, 0, 100, 100)),
      node('Cuts', curved))]), 'Панель');
    expect(scene.importWarnings).toEqual([{ partId: 'b3d-71', code: 'UNSUPPORTED_B3D_MACHINING', count: 1 }]);
    expect(scene.panels[0].milling).toBeUndefined();
    verifyGlbParts(makeGlb(scene), scene);
  });

  it('точно строит открытый прямой паз на отдельной панели', () => {
    const cut = profileCut([line([15, 25], [85, 25])], polygon(toolProfile));
    const scene = importB3d(fixture([panel(72, node('Cuts', cut))]), 'Панель');
    expect(scene.panels[0].milling).toHaveLength(1);
    expect(scene.importWarnings).toBeUndefined();
    verifyGlbParts(makeGlb(scene), scene);
  });

  it('показывает панель с предупреждением, если широкая фреза не проходит поворот исправной траектории', () => {
    const inwardCorner = polygon([[20, 20], [80, 20], [80, 80], [55, 80], [55, 35], [45, 35], [45, 80], [20, 80]]);
    const cut = profileCut(inwardCorner, rectangle(-7, -0.1, 14, 3.1));
    const scene = importB3d(fixture([panel(75, contour('Contour', ...rectangle(0, 0, 100, 100)),
      node('Cuts', cut))]), 'Панель');
    expect(scene.importWarnings).toEqual([{ partId: 'b3d-75', code: 'UNSUPPORTED_B3D_MACHINING', count: 1 }]);
    expect(scene.panels[0].milling).toBeUndefined();
    verifyGlbParts(makeGlb(scene), scene);
  });

  it('показывает панель с предупреждением, если край заготовки разделяет сечение инструмента', () => {
    const splitSection = polygon([[-5, -2], [5, -2], [5, 4], [2, 4], [2, -1], [-2, -1], [-2, 4], [-5, 4]]);
    const cut = profileCut(rectangle(20, 20, 60, 60), splitSection);
    const scene = importB3d(fixture([panel(76, contour('Contour', ...rectangle(0, 0, 100, 100)),
      node('Cuts', cut))]), 'Панель');
    expect(scene.importWarnings).toEqual([{ partId: 'b3d-76', code: 'UNSUPPORTED_B3D_MACHINING', count: 1 }]);
    expect(scene.panels[0].milling).toBeUndefined();
    verifyGlbParts(makeGlb(scene), scene);
  });

  it('отмечает почти замкнутую траекторию, если концы нельзя передать сетке без потери стороны', () => {
    const nearlyClosed = [line([20, 20], [80, 20]), line([80, 20], [80, 80]),
      line([80, 80], [20, 80]), line([20, 80], [20, 20.005])];
    const cut = profileCut(nearlyClosed, rectangle(-3, -0.1, 6, 3.1));
    const scene = importB3d(fixture([panel(77, contour('Contour', ...rectangle(0, 0, 100, 100)),
      node('Cuts', cut))]), 'Панель');
    expect(scene.importWarnings).toEqual([{ partId: 'b3d-77', code: 'UNSUPPORTED_B3D_MACHINING', count: 1 }]);
    expect(scene.panels[0].milling).toBeUndefined();
    verifyGlbParts(makeGlb(scene), scene);
  });

  it('отклоняет повреждённую траекторию и небезопасную геометрию даже при внешне корректном сечении', () => {
    const section = polygon(toolProfile);
    const invalidPath = profileCut([line([20, 20], [80, 20]), line([81, 20], [80, 35])], section);
    const bow = profileCut(polygon([[15, 10], [50, 40], [10, 40], [40, 10]]), section);
    const outside = profileCut(rectangle(2, 10, 70, 30), section);
    const falseIndex = profileCut([line([15, 25], [85, 25])], [circle([0, 2], 4)], '0');
    for (const [cut, error] of [[invalidPath, /траектории/u], [bow, /пересекает сам себя/u],
      [outside, /выходит на торец/u], [falseIndex, /поле «Elem»/u]] as const) {
      expect(() => importB3d(fixture([panel(88, node('Cuts', cut))]), 'Панель')).toThrow(error);
    }
  });

  it('ограничивает число профильных обработок перед построением сетки', () => {
    const cut = profileCut(rectangle(15, 10, 70, 30), polygon(toolProfile));
    const bytes = fixture([panel(89, node('Cuts', ...Array.from({ length: 25 }, () => cut)))]);
    expect(() => importB3d(bytes, 'Панель')).toThrow(/слишком много профильных фрезеровок/u);
  });

  it('собирает контур по концам, переносит кромку и выборку при смене локального начала', () => {
    const geometry = panel(44, field('Mat', 'ЛДСП Белая'),
      node('Trans', field('X', 1), field('Y', 2), field('Z', 3)),
      contour('Contour', circle([0, 0], 2), line([80, 40], [80, -10]), line([-20, -10], [80, -10]),
        line([-20, 40], [80, 40]), line([-20, 40], [-20, -10])),
      node('Butts', node('Butt', field('Elem', 2), field('Mat', 'ПВХ белая'),
        field('Thick', 1), field('Width', 16))),
      node('Cuts', circularCut([55, 20], 2, 11, 16.1)));
    const bytes = fixture([node('Obj', field('Type', 4001), field('ID', 11), field('Name', 'Корпус'),
      node('Trans', field('X', 500), field('Y', 100), field('Z', -10)),
      node('Objs', node('Obj', field('Type', 4001), field('ID', 22), field('Name', 'Секция'),
        node('Trans', field('Y', 5)), node('Objs', geometry))))]);
    const scene = importB3d(bytes, 'Шкаф');
    expect(scene).toMatchObject({ name: 'Шкаф', units: 'mm', bounds: { min: [481, 97, -7], max: [581, 147, 9] } });
    expect(scene.groups).toMatchObject([
      { id: 'b3d-11', name: 'Корпус' }, { id: 'b3d-22', parentId: 'b3d-11', name: 'Секция' },
    ]);
    const [part] = scene.panels;
    expect(part).toMatchObject({
      id: 'b3d-44', groupId: 'b3d-22', min: [481, 97, -7], max: [581, 147, 9],
      frame: { origin: [481, 97, -7], width: 100, height: 50, thickness: 16 },
      holes: [{ face: 'max', center: [75, 30], depth: 5, diameter: 4 }],
    });
    expect(part.contours?.[1]).toEqual([{ type: 'circle', center: [20, 10], radius: 2 }]);
    const [edge] = part.edges;
    expect(part.contours?.[edge.contourIndex][edge.segmentIndex]).toEqual({
      type: 'line', start: [100, 0], end: [0, 0],
    });
    expect(scene.materials.map(material => material.name)).toEqual(expect.arrayContaining(['ЛДСП Белая', 'ПВХ белая']));
    expect([...glbParts(readGlbArtifact(makeGlb(scene)))].map(part => part.id)).toEqual(['b3d-44']);
    expect(() => readNativeArtifact(bytes)).toThrow(/отсутствует идентификатор/);
  });

  it('воспроизводит круговой гиб, тело вращения и экструзию по исходным контурам', () => {
    const bent = node('Obj', field('Type', 4002), field('ID', 61), field('Thick', 4), field('Bent', false),
      node('Trans', field('Y', 130)),
      contour('BentContour', arc([0, 0], [100, 0], [0, 100])),
      contour('Contour', ...rectangle(0, 0, Math.PI * 50, 40)));
    const turned = node('Obj', field('Type', 2001), field('ID', 62),
      contour('Trajectory', circle([0, 0], 10)), contour('Contour', ...rectangle(0, 0, 10, 20)));
    const extruded = node('Obj', field('Type', 2004), field('ID', 63), field('Thickness', 8),
      node('ClipPlanes'), contour('Contour', circle([5, 6], 10), circle([5, 6], 3)));
    const scene = importB3d(fixture([bent, turned, extruded]), 'Тумба');
    expect(scene.panels[0]).toMatchObject({
      id: 'b3d-61', bend: { center: [0, 0], startDegrees: 0, arcDegrees: 90, outerRadius: 100, thickness: 4 },
    });
    expect(scene.panels[0].min[0]).toBeCloseTo(0);
    expect(scene.panels[0].min[1]).toBe(130);
    expect(scene.panels[0].max[1]).toBe(170);
    expect(scene.solids).toMatchObject([
      { id: 'b3d-62', geometry: { kind: 'turned' }, min: [-10, -10, 0], max: [10, 10, 20] },
      { id: 'b3d-63', geometry: { kind: 'extrusion', height: 8 }, min: [-5, -4, 0], max: [15, 16, 8] },
    ]);
    expect([...glbParts(readGlbArtifact(makeGlb(scene)))].map(part => part.id).sort())
      .toEqual(['b3d-61', 'b3d-62', 'b3d-63']);
  });

  it('выдаёт повторяемые разные ID отсутствующим и повторяющимся номерам объектов', () => {
    const bytes = fixture([panel(60), panel(60), panel(undefined), panel(42)]);
    const ids = (name: string) => importB3d(bytes, name).panels.map(part => part.id);
    expect(ids('Один')).toEqual(ids('Другой'));
    expect(new Set(ids('Один')).size).toBe(4);
    expect(ids('Один')[3]).toBe('b3d-42');
  });

  it('сохраняет ArtPos панели и тела, включая ведущие нули и повторы, без смены ID или GLB', () => {
    const body = node('Obj', field('Type', 2004), field('ID', 77), field('Thickness', 8),
      contour('Contour', ...rectangle(0, 0, 10, 10)));
    const authored = [panel(60), panel(60), body, panel(42)];
    const group = (...parts: Native[]) => node('Obj', field('Type', 4001), field('ID', 11), field('ArtPos', 'позиция группы'),
      node('Objs', ...parts));
    const positioned = authored.map((part, index) => index === 3 ? part :
      { ...part, children: [...part.children, field('ArtPos', index < 2 ? ' 001 ' : 'А-002')] });
    const scene = importB3d(fixture([group(...positioned)]), 'Панели и тело');
    const base = importB3d(fixture([group(...authored)]), 'Панели и тело');
    expect(scene.panels.map(part => part.sourcePartNumber)).toEqual(['001', '001', undefined]);
    expect(scene.solids?.map(part => part.sourcePartNumber)).toEqual(['А-002']);
    expect(scene.groups).toEqual(base.groups);
    expect(scene.groups?.[0]).not.toHaveProperty('sourcePartNumber');
    expect({ ...scene, panels: scene.panels.map(({ sourcePartNumber, ...part }) => part),
      solids: scene.solids?.map(({ sourcePartNumber, ...part }) => part) }).toEqual(base);
    expect(makeGlb(scene).equals(makeGlb(base))).toBe(true);
  });

  it('оставляет поле исходного номера отсутствующим у сомнительного ArtPos', () => {
    const bad = ['', '   ', 42, '01\u0000', '01\u202e', '\u200b', '1'.repeat(121)];
    const scene = importB3d(fixture([
      ...bad.map((value, index) => panel(index + 1, field('ArtPos', value))),
      panel(50, node('ArtPos', field('Inner', '10'))),
      panel(51, field('ArtPos', '1'), field('ArtPos', '2')),
    ]), 'Панели');
    for (const part of scene.panels) expect(part).not.toHaveProperty('sourcePartNumber');
  });

  it('учитывает поворот родительской группы в мировых габаритах', () => {
    const bytes = fixture([node('Obj', field('Type', 4001), field('ID', 11),
      node('Trans', field('X', 120), field('Ry', Math.SQRT1_2), field('Rw', Math.SQRT1_2)),
      node('Objs', panel(42, node('Trans', field('X', 20), field('Y', 10), field('Z', 5)))))]);
    const [part] = importB3d(bytes, 'Шкаф').panels;
    for (const [axis, value] of [125, 10, -120].entries()) expect(part.min[axis]).toBeCloseTo(value);
    for (const [axis, value] of [141, 60, -20].entries()) expect(part.max[axis]).toBeCloseTo(value);
  });

  it('помечает цвет знакомого материала, если в B3D записано только его имя', () => {
    const bytes = fixture([panel(42, field('Mat', 'BAZIS_AUTO_DRAWER_OAK'))]);
    expect(importB3d(bytes, 'Шкаф').materials[0]).toMatchObject({
      kind: 'front', color: '#92704a', appearanceEstimate: true,
    });
  });

  it('сохраняет цвет материала при недоступной текстуре из исходного файла', () => {
    const user = (name: string, value: string) => node('', field('Name', name), field('Value', value));
    const bytes = fixture([panel(42, field('Mat', 'ЛДСП зелёная'), node('Params', node('User',
      user('PERO_MATERIAL_COLOR', '#217338'), user('PERO_TEXTURE_IMAGE', 'unknown-source-texture'))))]);
    const scene = importB3d(bytes, 'Шкаф');
    expect(scene.materials[0]).toMatchObject({ name: 'ЛДСП зелёная', color: '#217338', appearanceEstimate: true });
    expect(scene.materials[0].texture).toBeUndefined();
    expect([...glbParts(readGlbArtifact(makeGlb(scene)))][0].id).toBe('b3d-42');
  });

  it.each([
    ['вне заготовки', [-4, 10]],
    ['на наружном торце', [1, 10]],
    ['в существующем вырезе', [20, 20]],
  ] as const)('отказывает на круглой выборке %s', (_place, center) => {
    const bytes = fixture([panel(42,
      contour('Contour', ...rectangle(0, 0, 100, 50), circle([20, 20], 5)),
      node('Cuts', circularCut([...center], 2)))]);
    expect(() => importB3d(bytes, 'Шкаф')).toThrow(/отверстие.+выходит.+пересекает/i);
  });

  it('отказывает на пересечении круглых выборок в материале', () => {
    const bytes = fixture([panel(42, node('Cuts', circularCut([25, 20], 2), circularCut([26, 20], 2)))]);
    expect(() => importB3d(bytes, 'Шкаф')).toThrow(/отверстия.+пересекаются/i);
  });

  it('сохраняет две выборки на разных сторонах при положительной толщине перемычки', () => {
    const bytes = fixture([panel(42, node('Cuts', circularCut([25, 20], 2), circularCut([25, 20], 2, 12, 16.1)))]);
    expect(importB3d(bytes, 'Шкаф').panels[0].holes).toMatchObject([
      { face: 'min', depth: 5 }, { face: 'max', depth: 4 },
    ]);
  });

  it('отказывает на самопересечении контура с ненулевой площадью', () => {
    const points: Vec2[] = [[0, 0], [100, 80], [0, 50], [80, 0]];
    const bytes = fixture([panel(42,
      contour('Contour', ...points.map((point, index) => line(point, points[(index + 1) % points.length]))))]);
    expect(() => importB3d(bytes, 'Шкаф')).toThrow(/контур.+пересекает сам себя/i);
  });

  it('отказывает на вырезе, пересекающем внешний контур', () => {
    const bytes = fixture([panel(42,
      contour('Contour', ...rectangle(0, 0, 100, 50), ...rectangle(75, 15, 50, 20)))]);
    expect(() => importB3d(bytes, 'Шкаф')).toThrow(/контуры.+пересекаются/i);
  });

  it('отказывает на двух пересекающихся вырезах', () => {
    const bytes = fixture([panel(42,
      contour('Contour', ...rectangle(0, 0, 100, 50), circle([20, 20], 8), circle([29, 20], 8)))]);
    expect(() => importB3d(bytes, 'Шкаф')).toThrow(/контуры.+пересекаются/i);
  });

  it('отказывает на незамкнутом контуре, чужой версии, повреждённых данных и неподдерживаемой геометрии', () => {
    expect(() => importB3d(fixture([panel(1, contour('Contour', line([0, 0], [1, 1])))]), 'Панель'))
      .toThrow(/контур.+замкнут/i);
    expect(() => importB3d(fixture([panel(1)], 14), 'Панель')).toThrow(/верси/);
    expect(() => importB3d(fixture([panel(1)]).subarray(0, 100), 'Панель')).toThrow(/B3D/);
    expect(() => importB3d(fixture([node('Obj', field('Type', 8001))]), 'Панель'))
      .toThrow(/тип.*8001/i);
    expect(() => importB3d(fixture([node('Obj', field('Type', 2004), field('Thickness', 2),
      contour('Contour', ...rectangle(0, 0, 8, 8)), node('ClipPlanes', node('Plane')))]), 'Тело'))
      .toThrow(/секущ.+плоскост/i);
    expect(() => importB3d(Buffer.alloc(250 * 1024 * 1024 + 1), 'Модель')).toThrow(/размер.*250 МиБ/i);
  });

  it('читает нативную панель из файла с дополнительными данными свыше прежних 32 МиБ', () => {
    const bytes = fixture([panel(1)], 13, [field('Extra', Buffer.alloc(32 * 1024 * 1024 + 1))]);
    const scene = importB3d(bytes, 'Панель');
    expect(scene.panels).toHaveLength(1);
  });

  it('показывает панель профиля 25.17 с преобразованием контейнера и предупреждениями об обработках', () => {
    const cut = profileCut([line([15, 20], [70, 20])], rectangle(-2, 0, 4, 5));
    cut.children.push(field('Front', true));
    const body = panel(300, field('ArtPos', '0001-А'), contour('Contour', line([0, 0], [100, 0]), arc([50, 0], [100, 0], [0, 0])),
      node('Butts', edge25(0, 1), edge25(0, 1), edge25(1)), node('Cuts', cut));
    const bytes = preview25([frame25(), group25([body], node('Trans', field('X', 300), field('Y', 40),
      field('Rz', Math.SQRT1_2), field('Rw', Math.SQRT1_2)))]);
    const scene = importB3d(bytes, 'Полка');
    expect(scene.groups).toMatchObject([{ id: 'b3d-200', name: 'Полка' }]);
    expect(scene.panels).toHaveLength(1);
    expect(scene.panels[0]).toMatchObject({ id: 'b3d-300', groupId: 'b3d-200', sourcePartNumber: '0001-А', frame: { origin: [300, 40, 0] } });
    expect(scene.bounds.min[0]).toBeCloseTo(250);
    expect(scene.bounds.max[1]).toBeCloseTo(140);
    expect(scene.panels[0].contours?.[0].some(segment => segment.type === 'arc')).toBe(true);
    expect(scene.panels[0].edges).toHaveLength(1);
    expect(scene.importWarnings).toEqual(expect.arrayContaining([
      { partId: 'b3d-300', code: 'UNSUPPORTED_B3D_MACHINING', count: 1 },
      { partId: 'b3d-300', code: 'UNSUPPORTED_B3D_EDGE_TREATMENTS', count: 2 },
    ]));
    expect(makeGlb(scene).subarray(0, 4).toString('ascii')).toBe('glTF');
    expect(() => readNativeArtifact(bytes)).toThrow(/структура/iu);
  });

  it('ограничивает чтение точной парой заголовка и версии документа', () => {
    for (const [header, major, minor] of [[13, 25, 17], [17, 10, 13], [17, 25, 18], [15, 23, 17], [15, 25, 15], [17, 23, 15]]) {
      expect(() => importB3d(fixture([panel(1)], minor, [], { header, major }), 'Панель')).toThrow(/структура|верси/iu);
    }
    expect(() => importB3d(fixture([frame25(), panel(1)]), 'Панель')).toThrow(/1001/u);
    expect(() => importB3d(fixture([group25([panel(1)])]), 'Панель')).toThrow(/1005/u);
    expect(() => readNativeArtifact(fixture([panel(1)], 15, [], { header: 15, major: 23 }))).toThrow(/структура/iu);
  });

  it('принимает пустое ObjectNotes панели 25.17 и сохраняет неподтверждённую обработку', () => {
    const scene = importB3d(makeWorkshopB3dFixture({ references: 0 }), 'Контрольная панель');
    expect(scene.panels[0]).toMatchObject({
      id: 'b3d-400', groupId: 'b3d-200', frame: { origin: [5, 12, 30], width: 140, height: 80, thickness: 18 },
      holes: [], edges: [],
    });
    expect(scene.panels[0].contours?.[0].some(segment => segment.type === 'arc')).toBe(true);
    expect(scene.importWarnings).toEqual([{ partId: 'b3d-400', code: 'UNSUPPORTED_B3D_MACHINING', count: 1 }]);
    expect(scene).not.toHaveProperty('unresolvedB3dFasteners');
  });

  it('сохраняет шесть панелей и сообщает о десяти ссылках на фурнитуру без геометрии', () => {
    const bytes = makeWorkshopB3dFixture({ panels: 6, references: 10, omittedCuts: 5 });
    const scene = importB3d(bytes, 'Контрольное изделие');
    expect(scene.panels).toHaveLength(6);
    expect(scene.groups).toMatchObject([{ id: 'b3d-200' }]);
    expect(scene.materials.map(({ name, thickness }) => [name, thickness])).toEqual([['Контрольная плита', 18]]);
    expect(scene.unresolvedB3dFasteners).toBe(10);
    expect(scene.importWarnings).toEqual([{ partId: 'b3d-400', code: 'UNSUPPORTED_B3D_MACHINING', count: 5 }]);
    expect(scene.panels.every(panel => !panel.holes.length && !panel.milling?.length)).toBe(true);
    expect(scene.solids).toEqual([]);
    const glb = makeGlb(scene);
    expect([...glbParts(readGlbArtifact(glb))].map(({ id }) => id).sort()).toEqual(scene.panels.map(({ id }) => id).sort());
    verifyGlbParts(glb, scene);
    expect(() => readNativeArtifact(bytes)).toThrow(/структура/iu);
  });

  it.each([
    ['object-notes-geometry', /4002/u],
    ['missing-catalog', /FurnList/u],
    ['duplicate-catalog-entry', /FurnList/u],
    ['duplicate-catalog-list', /FurnList/u],
    ['unmatched-reference', /FastID/u],
    ['catalog-mesh', /геометри.*FurnList/iu],
    ['catalog-edges', /геометри.*FurnList/iu],
    ['instance-mesh', /3001/u],
    ['missing-transform', /3001/u],
    ['unexpected-flags', /3001/u],
    ['fastener-params', /3001/u],
    ['nested-reference', /3001/u],
    ['invalid-hole-direction', /FurnList/u],
  ] satisfies [WorkshopFixtureFault, RegExp][])('отказывает на структуре фурнитуры %s', (fault, error) => {
    expect(() => importB3d(makeWorkshopB3dFixture({ fault }), 'Контрольное изделие')).toThrow(error);
  });

  it('применяет прежний предел объектов к ссылкам и сохраняет строгий профиль 10.13', () => {
    const bytes = makeWorkshopB3dFixture({ references: 5001, omittedCuts: 0 });
    expect(() => importB3d(bytes, 'Контрольное изделие')).toThrow(/слишком много объектов/u);
    expect(() => importB3d(fixture([panel(1), node('Obj', field('Type', 3001))]), 'Модель')).toThrow(/3001/u);
  });

  it('отклоняет неизвестную геометрию в современных записях 1001 и 1005', () => {
    const extra = contour('Contour', ...rectangle(0, 0, 5, 5));
    for (const invalid of [frame25(extra), frame25(node('Objs', panel(8))), frame25(field('Width', 5)),
      group25([panel(8)], extra), group25([]), group25([node('Obj', field('Type', 8001))])]) {
      expect(() => importB3d(preview25([invalid, panel(1)]), 'Панель')).toThrow(/1001|1005|8001/u);
    }
  });

  it('считает дубли кромки предупреждением только в 25.17, сохраняя проверку ссылок и других флагов', () => {
    const repeated = node('Butts', edge25(0), edge25(0));
    expect(() => importB3d(fixture([panel(1, repeated)]), 'Панель')).toThrow(/неверный участок/u);
    const scene = importB3d(preview25([panel(1, repeated)]), 'Панель');
    expect(scene.panels[0].edges).toHaveLength(0);
    expect(scene.importWarnings).toEqual([{ partId: 'b3d-1', code: 'UNSUPPORTED_B3D_EDGE_TREATMENTS', count: 2 }]);
    expect(() => importB3d(preview25([panel(1, node('Butts', edge25(10, 1)))]), 'Панель')).toThrow(/неверный участок/u);
    for (const edge of [edge25(0, '1'), edge25(0, 1, field('Cut', -2)), edge25(0, 1, field('Unknown', true))]) {
      expect(() => importB3d(preview25([panel(1, node('Butts', edge))]), 'Панель')).toThrow(/кромк/iu);
    }
  });

  it.each([['23.15', preview23], ['25.17', preview25]] as const)('проверяет поля панели и пустую секцию CutSections в %s', (_profile, preview) => {
    const meta = [field('TexDir', 1), field('TexAngle', 1.5707963705062866), field('MtWidth', 4000), field('Vis', true),
      node('Params', node('CutSections'), node('MaterialAttendance', node('List')), node('ObjectNotes'),
        node('User', node('Var', field('Name', 'Признак'), field('Value', 'Контроль'))))];
    const base = importB3d(preview([panel(1)]), 'Панель');
    const scene = importB3d(preview([panel(1, ...meta)]), 'Панель');
    expect(scene.bounds).toEqual(base.bounds);
    expect(scene.panels[0].contours).toEqual(base.panels[0].contours);
    expect(scene.importWarnings).toBeUndefined();
    for (const invalid of [field('TexAngle', Infinity), field('TexAngle', '90'), field('MtWidth', -1), field('Vis', 1), field('Vis', false),
      node('TexAngle', field('Value', 90)), node('Params', field('CutSections', false)),
      node('Params', node('CutSections', field('Unknown', true))), contour('BentContour', ...rectangle(0, 0, 50, 50)),
      contour('Plastics', ...rectangle(0, 0, 50, 50))]) {
      expect(() => importB3d(preview([panel(1, invalid)]), 'Панель')).toThrow(/4002/u);
    }
  });

  it('сохраняет припуск и свес одиночной кромки 23.15 и заменяет нулевую ширину толщиной панели для просмотра', () => {
    const source = (edge: Native) => preview23([panel(1, node('Butts', edge))]);
    const scene = importB3d(source(edge25(0, 1, field('Overhung', 2), field('Width', 0), field('Cut', -1))), 'Панель');
    expect(scene.panels[0].edges).toMatchObject([
      { contourIndex: 0, segmentIndex: 0, thickness: 1, width: 16, allowanceMm: 1, overhangMm: 2 },
    ]);
    expect(scene.panels[0].edges[0]).not.toHaveProperty('cutIndex');
    expect(scene.importWarnings).toBeUndefined();
    expect(() => importB3d(fixture([panel(1, node('Butts', edge25(0, 1)))]), 'Панель')).toThrow(/кромк/iu);
    for (const edge of [edge25(0, 0, field('Clip', true)), edge25(0, 0, field('Overhung', -1)),
      edge25(0, 0, field('Overhung', Infinity)), edge25(0, 0, field('Width', -1)), edge25(0, -1),
      edge25(0, 0, field('Cut', 0.5)), edge25(0, 0, field('Unknown', true)),
      edge25(0, 0, field('Width', 0), field('Width', 16))]) {
      expect(() => importB3d(source(edge), 'Панель')).toThrow(/кромк/iu);
    }
  });

  it('требует явного отсутствия подрезания для записи с припуском или номером отреза', () => {
    const simple = node('Butt', field('Elem', 0), field('Mat', 'Кромка'), field('Thick', 1));
    const importEdge = (edge: Native) => importB3d(preview25([panel(1, node('Butts', edge))]), 'Панель');
    expect(importEdge(simple).panels[0].edges).toHaveLength(1);
    for (const treatment of [field('Allowance', 1), field('Overhung', 1), field('Cut', 0)]) {
      expect(() => importEdge(node('Butt', ...simple.children, treatment))).toThrow(/кромк/iu);
    }
  });

  it('сохраняет индекс 0 одного отреза по соседним участкам начала и конца контура', () => {
    const [a, b, c, d] = rectangle(0, 0, 100, 50);
    const bytes = preview25([panel(1, contour('Contour', b, d, a, c),
      node('Butts', edge25(2, 1, field('Cut', 0)), edge25(0, 1, field('Cut', 0))))]);
    const scene = importB3d(bytes, 'Панель');
    expect(scene.panels[0].edges).toMatchObject([
      { contourIndex: 0, segmentIndex: 3, allowanceMm: 1, cutIndex: 0 },
      { contourIndex: 0, segmentIndex: 0, allowanceMm: 1, cutIndex: 0 },
    ]);
    expect(scene.importWarnings).toBeUndefined();
  });

  it('отклоняет отрезы с пропуском, перескоком между контурами и несовместимыми кромками', () => {
    const shape = contour('Contour', ...rectangle(0, 0, 100, 50), circle([25, 25], 5));
    const first = edge25(0, 1, field('Cut', 0), field('Sign', 'Обозначение'));
    for (const next of [edge25(2, 1, field('Cut', 0), field('Sign', 'Обозначение')),
      edge25(4, 1, field('Cut', 0), field('Sign', 'Обозначение')),
      edge25(1, 1, field('Cut', 0), field('Sign', 'Другое обозначение')),
      edge25(1, 2, field('Cut', 0), field('Sign', 'Обозначение')),
      edge25(1, 1, field('Cut', 0), field('Thick', 2), field('Sign', 'Обозначение')),
      edge25(1, 1, field('Cut', 0), field('Width', 16), field('Sign', 'Обозначение')),
      edge25(1, 1, field('Cut', 0), field('Overhung', 1), field('Sign', 'Обозначение')),
      edge25(1, 1, field('Cut', 0), field('Mat', 'Иная кромка'), field('Sign', 'Обозначение')),
      edge25(0, 1)]) {
      const bytes = preview25([panel(1, shape, node('Butts', first, next))]);
      expect(() => importB3d(bytes, 'Панель')).toThrow(/отрез кромки/iu);
    }
  });

  const nativeShelf = process.env.BAZIS_B3D_25_17_TEST_FILE;
  it.skipIf(!nativeShelf)('импортирует контрольную полку PERO 25.17 с ожидаемыми габаритами и предупреждениями', async () => {
    const bytes = await readFile(nativeShelf!);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('6f96310b8347d8e1372bb55190a87aa141584f5bbe26454acc398c34b20a7ebd');
    const scene = importB3d(bytes, 'Полка Облачко');
    expect(scene.panels).toHaveLength(1);
    expect(scene.groups).toHaveLength(1);
    const dimensions = scene.bounds.max.map((limit, index) => limit - scene.bounds.min[index]);
    [799.871, 380.282, 19].forEach((size, index) => expect(dimensions[index]).toBeCloseTo(size, 3));
    const [shelf] = scene.panels;
    expect(shelf.edges).toHaveLength(12);
    expect(new Set(shelf.edges.map(edge => edge.segmentIndex)).size).toBe(12);
    for (const edge of shelf.edges) {
      expect(edge).toMatchObject({ cutIndex: 0, allowanceMm: 1, thickness: 1, width: 19 });
      expect(shelf.contours?.[edge.contourIndex][edge.segmentIndex].type).toBe('arc');
    }
    expect(scene.importWarnings?.map(({ code, count }) => ({ code, count }))).toEqual([
      { code: 'UNSUPPORTED_B3D_MACHINING', count: 2 }, { code: 'UNSUPPORTED_B3D_EDGE_TREATMENTS', count: 4 },
    ]);
    verifyGlbParts(makeGlb(scene), scene);
  });

  const nativeWorkshop = process.env.BAZIS_WORKSHOP_B3D_TEST_FILE;
  it.skipIf(!nativeWorkshop)('сверяет рабочую модель 25.17 с шестью панелями по исходным контурам и материалам', async () => {
    const bytes = await readFile(nativeWorkshop!);
    const { model, profile } = readNativePreviewModel(bytes);
    const source = nativeChild(model.children.find(node => nativeValue(node, 'Type') === 1005), 'Objs')!.children;
    expect(profile).toBe('25.17');
    expect(source.map(panel => nativeValue(panel, 'Type'))).toEqual(Array(6).fill(4002));
    const scene = importB3d(bytes, 'Локальная рабочая модель');
    expect(scene.unresolvedB3dFasteners).toBe(10);
    expect(scene.panels).toHaveLength(6);
    expect(scene.groups).toHaveLength(1);
    expect(scene.solids).toHaveLength(0);
    const segments = scene.panels.flatMap(panel => panel.contours?.flat() ?? []);
    expect(segments).toHaveLength(134);
    expect(segments.filter(segment => segment.type === 'arc')).toHaveLength(60);
    expect(scene.importWarnings?.map(({ code, count }) => ({ code, count })))
      .toEqual([{ code: 'UNSUPPORTED_B3D_MACHINING', count: 5 }]);
    expect(scene.panels.every(panel => !panel.holes.length && !panel.milling?.length)).toBe(true);
    for (const [index, panel] of scene.panels.entries()) {
      const native = source[index];
      const sourceContour = nativeContour(native, 'Contour');
      const [u0, u1] = projectedRange(sourceContour, [1, 0]);
      const [v0, v1] = projectedRange(sourceContour, [0, 1]);
      expect(panel.frame?.width).toBeCloseTo(u1 - u0, 6);
      expect(panel.frame?.height).toBeCloseTo(v1 - v0, 6);
      expect(panel.frame?.thickness).toBe(nativeValue(native, 'Thick'));
      const material = scene.materials.find(item => item.id === panel.materialId);
      expect(material?.name === String(nativeValue(native, 'Mat')).trim()).toBe(true);
    }
    verifyGlbParts(makeGlb(scene), scene);
  });
});
