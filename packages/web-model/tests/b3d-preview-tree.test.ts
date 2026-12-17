import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { importB3d, importB3dFileWithNativeMeshes, importB3dWithNativeMeshes } from '../src/b3d-import.js';
import { readNativeB3dMotions } from '../src/b3d-native-motion.js';
import { makeGlb } from '../src/glb.js';
import { applyImportedMotion } from '../src/imported-motion.js';
import { nativeChild, readNativePreviewModel } from '../src/native-artifact.js';
import type { Frame, Vec2, Vec3 } from '../src/spec.js';

type Leaf = Buffer | boolean | number | string;
type NativeRecord = { name: string; value?: Leaf; children: NativeRecord[] };

const field = (name: string, value: Leaf): NativeRecord => ({ name, value, children: [] });
const node = (name: string, ...children: NativeRecord[]): NativeRecord => ({ name, children });

function int32(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return bytes;
}

function float64(...values: number[]) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => bytes.writeDoubleLE(value, index * 8));
  return bytes;
}

function payload(value?: Leaf) {
  if (value === undefined || typeof value === 'boolean') return Buffer.of(value === undefined ? 0 : value ? 1 : 2);
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.of(7), int32(value.length), value]);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf16le');
    return Buffer.concat([Buffer.of(6), int32(value.length), bytes]);
  }
  return Buffer.concat([Buffer.of(5), float64(value)]);
}

function section(root: NativeRecord) {
  const names = new Map<string, number>();
  const contents: Buffer[] = [];
  function append(record: NativeRecord) {
    if (!names.has(record.name)) names.set(record.name, names.size);
    contents.push(int32(names.get(record.name)!), int32(record.children.length), payload(record.value));
    record.children.forEach(append);
  }
  append(root);
  return Buffer.concat([int32(names.size), ...[...names.keys()].flatMap(name => {
    const bytes = Buffer.from(name, 'latin1');
    return [int32(bytes.length), bytes];
  }), ...contents]);
}

function documentFixture(major: 10 | 23 | 25, objects: NativeRecord[], ...settings: NativeRecord[]) {
  const minor = major === 23 ? 15 : major === 25 ? 17 : 13;
  const document = node('Document', field('VersionMajor', major), field('VersionMinor', minor), node('Model', ...objects), ...settings);
  return Buffer.concat([Buffer.of(0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0), section(node('Header', field('Version', minor))),
    Buffer.of(1, 0, 0, 255, 1), deflateSync(section(document))]);
}

function fixture(major: 10 | 23 | 25, ...objects: NativeRecord[]) {
  return documentFixture(major, objects);
}

function object(type: number, id: number, ...fields: NativeRecord[]) {
  return node('Obj', field('Type', type), field('ID', id), ...fields);
}

function transform(origin: Vec3, rotation: Frame['rotation'] = [0, 0, 0, 1]) {
  const values = [...origin, ...rotation];
  return node('Trans', ...['X', 'Y', 'Z', 'Rx', 'Ry', 'Rz', 'Rw'].map((key, index) => field(key, values[index])));
}

const materialAttendance = () => node('MaterialAttendance', node('List'));
const corners: Vec2[] = [[0, 0], [100, 0], [100, 50], [0, 50]];
const outline = Buffer.concat([int32(corners.length), ...corners.flatMap((point, index) =>
  [Buffer.of(0x10), float64(...point, ...corners[(index + 1) % corners.length])])]);
const panel = (id = 10) => object(4002, id, field('Name', 'Контрольная панель'), field('Thick', 16), field('Contour', outline));

describe('Локальное извлечение конструкций из B3D', () => {
  it('изолирует дубли толщины, положения и координаты, возвращает часть при достижении бюджета', async () => {
    const bad = panel(14);
    bad.children.push(field('Thick', 12));
    const doc = readNativePreviewModel(fixture(23, bad, group(4001, 1, [panel(15)], transform([0,0,0]),transform([5,0,0])),
      group(4001,2,[panel(16)],node('Trans',field('X',1),field('X',2))),panel(17),panel(18)));
    const { extractConstruction } = await import('../src/construction-reader.js');
    const result = extractConstruction(doc,4);
    expect(result.panels.map(p => p.nativeId)).toEqual([17]);
    expect(result.skipped).toHaveLength(3);
    expect(result).toMatchObject({truncated:true,coverage:'partial'});
  });

  it('хранит присадку каталога отдельно от подтверждённых отверстий панели', async () => {
    const hole = node('Hole', ...['X','Y','Z','DirX','DirY','DirZ','Radius','Depth'].map(
      (key, i) => field(key, [2,0,0,1,0,0,4,28][i])));
    const bytes = documentFixture(23, [panel(), object(3001, 14, field('FastID', 5))],
      node('FurnList',node('F5',field('FastID',5),field('Name','Крепёж'),node('Holes',hole,node('Hole',field('Depth',0))))));
    const { extractConstruction } = await import('../src/construction-reader.js');
    const result = extractConstruction(readNativePreviewModel(bytes));
    expect(result.catalog[0].holes[0]).toMatchObject({diameter:8,depth:28,origin:[2,0,0],direction:[1,0,0]});
    expect(result.catalog[0]).toMatchObject({totalHoles:2,readHoles:1,skippedHoles:1});
    expect(result.panels[0].shape.holes).toEqual([]);
  });

  it('сохраняет профиль торцевой выборки без траектории', async () => {
    const part = panel();
    part.children.push(node('Cuts',node('Cut',field('Contour',outline),field('Trajectory',int32(0)),
      field('Thickness',0),field('Elem',-1))));
    const { extractConstruction } = await import('../src/construction-reader.js');
    const data = extractConstruction(readNativePreviewModel(fixture(23,part)));
    const cut = data.panels[0].sourceCuts[0];
    expect(cut).toMatchObject({trajectory:{status:'empty'},contour:{status:'read'}});
    expect(cut.contour?.segments).toHaveLength(4);
  });

  it('сохраняет исправные панели, иерархию и положение при неизвестной сетке и фурнитуре', async () => {
    const bytes = documentFixture(23, [
      group(4001, 41, [group(1005, 42, [panel(), object(10000, 13), object(3001, 14, field('FastID', 5)),
        object(4002, 15, field('Thick', -10))], transform([12, 0, 0]))], transform([0, 200, 0])),
    ], node('FurnList', node('F5', field('Name', 'Петля'), field('FastID', 5))));
    expect(() => importB3d(bytes, 'Проверка')).toThrow();
    const { extractConstruction } = await import('../src/construction-reader.js');
    const result = extractConstruction(readNativePreviewModel(bytes));
    expect(result.panels).toHaveLength(1);
    expect(result.panels[0]).toMatchObject({ group:'0.0', shape:{frame:{origin:[12,200,0],width:100,height:50,thickness:16}} });
    expect(result.groups).toHaveLength(2);
    expect(result.objects.find(o => o.code === 3001)).toMatchObject({fastId:5, catalogName:'Петля'});
    expect(result.skipped).toHaveLength(1);
    expect(result.coverage).toBe('partial');
  });

  it('отделяет неизвестную кромку от формы и не изменяет дерево документа', async () => {
    const good = panel();
    good.children.push(node('Butts', node('Butt', field('Elem',0),field('Thick',-1))));
    const document = readNativePreviewModel(fixture(23, good));
    const { extractConstruction } = await import('../src/construction-reader.js');
    const result = extractConstruction(document);
    expect(result.panels[0].unsupportedEdges).toBeGreaterThan(0);
    expect(result.panels[0].shape.frame?.width).toBe(100);
    expect(result.coverage).toBe('partial');
    expect(nativeChild(document.model.children[0], 'Butts')?.children).toHaveLength(1);
  });

  it('отдельный файловый разбор пропускает крупный бинарный блок без изменения лимитов веб-просмотра', async () => {
    const bytes = fixture(25, panel(), object(10000, 13, field('TriData', Buffer.alloc(4 * 1024 * 1024 + 1))));
    expect(() => readNativePreviewModel(bytes)).toThrow(/4 МиБ/u);
    const { readConstructionFile } = await import('../src/construction-reader.js');
    const folder = await mkdtemp(join(tmpdir(), 'pero-reader-'));
    const path = join(folder, 'original.b3d');
    try {
      await writeFile(path, bytes);
      const read = await readConstructionFile(path, join(folder, 'scratch'));
      expect(read.panels).toHaveLength(1);
      expect(read.oversized).toBe(1);
      expect(read.coverage).toBe('partial');
    } finally { await rm(path, {force:true}); await rmdir(folder); }
  });
});

function group(type: 1004 | 1005 | 4001 | 4004, id: number, children: NativeRecord[], ...extra: NativeRecord[]) {
  const jointLength = type === 1005 && !extra.some(item => item.name === 'JointLength') ? [field('JointLength', 0)] : [];
  return object(type, id, field('Name', 'Контрольная группа'), ...jointLength,
    node('Params', materialAttendance()), node('Objs', ...children), ...extra);
}

function workFrame(id: number, ...extra: NativeRecord[]) {
  return object(1001, id, field('Name', 'Контрольная рамка'), field('Width', 1000), field('Height', 300), field('Depth', 0),
    field('DatumMode', 6), field('GridSize', 0), field('LDistance', 200), field('Color', 0), field('Vis', true),
    node('Params', materialAttendance(), node('ObjectNotes')), transform([800, 900, 0]), ...extra);
}

function meshGroup(children: NativeRecord[]) {
  return object(10001, 82, node('Params', materialAttendance(), node('User')), transform([10, 0, 0]), node('Objs', ...children));
}

const mesh = () => object(10000, 83, field('Mat', 'Контрольный материал'), node('Params'), transform([0, 0, 0]),
  field('TriData', Buffer.of(1)));
const fastener = (id: number) => object(3001, id, field('Name', 'Контрольная ссылка'), field('FastID', 11),
  field('SalonType', 0), node('Params', materialAttendance()), transform([0, 0, 0]));
const animationAxis = (name: string, z: number) => node(name, field('x', 0), field('y', 0), field('z', z));
const animationPoint = (name: string, [x, y, z]: Vec3) => node(name, field('x', x), field('y', y), field('z', z));
const animation = (type: 1 | 2, start: Vec3, end: Vec3, ...properties: NativeRecord[]) => node('Anim',
  field('AnimType', type), animationPoint('AxisStart', start), animationPoint('AxisEnd', end), ...properties);

function expectPoint(actual: Vec3, expected: Vec3) {
  actual.forEach((coordinate, axis) => expect(coordinate).toBeCloseTo(expected[axis], 8));
}

describe('Сохранённый ракурс B3D', () => {
  const rotation: Frame['rotation'] = [0.2241438680420134, 0.4829629131445341, 0.12940952255126037, 0.8365163037378079];
  const valid = node('Camera', field('AngleX', 30), field('AngleY', 60), field('Perspective', true),
    node('NavRot', ...['x', 'y', 'z', 'q'].map((name, axis) => field(name, rotation[axis]))));

  it('сохраняет направление перспективы файла без переноса сдвига, масштаба, геометрии и движений', () => {
    const objects = [group(1005, 104, [panel()], animation(1, [0, 0, 0], [0, 50, 0], field('Limit', -75)))];
    const base = importB3dWithNativeMeshes(documentFixture(23, objects), 'Контроль');
    expect(base.scene.motions).toHaveLength(1);
    const camera = node('Camera', ...valid.children, field('MoveX', -120), field('MoveY', 90), field('Scale', 0.01),
      animationPoint('FixedPos', [1000, 125, -710]), animationPoint('NavPos', [5250, -1800, 2100]), field('NavAngleOfView', 42));
    const imported = importB3dWithNativeMeshes(documentFixture(23, objects, camera), 'Контроль');
    const { referenceView, ...other } = imported.scene;
    expect(referenceView).toMatchObject({ flipDepth: true, perspectiveOnly: true });
    expectPoint(referenceView!.direction, [-0.75, 0.5, Math.sqrt(3) / 4]);
    expect(other).toEqual(base.scene);
    expect(makeGlb(imported.scene, undefined, imported.nativeMeshes)).toEqual(makeGlb(base.scene, undefined, base.nativeMeshes));
  });

  it('даёт одинаковое направление из буфера и при файловом импорте', async () => {
    const withNegativeRotation = node('Camera', field('AngleX', 30), field('AngleY', 60),
      node('NavRot', ...['x', 'y', 'z', 'q'].map((name, axis) => field(name, -rotation[axis]))));
    const bytes = documentFixture(25, [panel()], withNegativeRotation);
    const buffer = importB3dWithNativeMeshes(bytes, 'Контроль');
    const folder = await mkdtemp(join(tmpdir(), 'pero-b3d-camera-'));
    const source = join(folder, 'source.b3d');
    const scratch = join(folder, 'document.bin');
    try {
      await writeFile(source, bytes);
      const file = await importB3dFileWithNativeMeshes(source, scratch, 'Контроль');
      expect(file).toEqual(buffer);
      expect(file.scene.referenceView).toMatchObject({ flipDepth: true, perspectiveOnly: true });
      expectPoint(file.scene.referenceView!.direction, [-0.75, 0.5, Math.sqrt(3) / 4]);
    } finally {
      await rm(source, { force: true });
      await rmdir(folder);
    }
  });

  it('сохраняет полюсное направление при согласованных углах и кватернионе', () => {
    const camera = node('Camera', field('AngleX', 90), field('AngleY', 0), field('Perspective', false),
      node('NavRot', field('x', Math.SQRT1_2), field('y', 0), field('z', 0), field('q', Math.SQRT1_2)));
    const scene = importB3d(documentFixture(23, [panel()], camera), 'Контроль');
    expect(scene.referenceView).toMatchObject({ flipDepth: true, perspectiveOnly: true });
    expectPoint(scene.referenceView!.direction, [0, 1, 0]);
  });

  it('импортирует модель со штатным ракурсом при отсутствующих или противоречивых данных камеры', () => {
    const objects = [panel()];
    const baseline = importB3d(documentFixture(23, objects), 'Контроль');
    expect(baseline.referenceView).toBeUndefined();
    const withField = (record: NativeRecord) => node('Camera', ...valid.children.map(child => child.name === record.name ? record : child));
    const variants = [
      [node('Camera')], [valid, valid], [node('Camera', ...valid.children, field('AngleX', 30))],
      [node('Camera', ...valid.children, field('Perspective', false))],
      [withField(field('Perspective', 1))], [withField(field('AngleY', NaN))], [withField(field('AngleY', -60))],
      [withField(node('NavRot', field('x', 0), field('y', 0), field('z', 0), field('q', 2)))],
      [withField(node('NavRot', field('x', 0), field('x', 0), field('z', 0), field('q', 1)))],
    ];
    for (const fields of variants) {
      expect(importB3d(documentFixture(23, objects, ...fields), 'Контроль')).toEqual(baseline);
    }
  });
});

describe('Нативные движения групп B3D 23.15', () => {
  it('преобразует ось вложенной петли и сохраняет знаковый угол, исходные ID и GLB', () => {
    const h = Math.SQRT1_2;
    const source = (...properties: NativeRecord[]) => fixture(23, group(1005, 100, [group(4001, 101, [
      group(1005, 104, [panel()], transform([0, 10, 5]), ...properties),
    ], transform([10, 20, 5], [h, 0, 0, h]))], transform([100, 200, 30], [0, 0, h, h])));
    const original = importB3dWithNativeMeshes(source(), 'Контроль');
    const imported = importB3dWithNativeMeshes(source(animation(1, [0, 0, 0], [0, 50, 0], field('Limit', -75))), 'Контроль');
    const { motions, ...geometry } = imported.scene;
    expect(geometry).toEqual(original.scene);
    expect(makeGlb(imported.scene, undefined, imported.nativeMeshes)).toEqual(makeGlb(original.scene, undefined, original.nativeMeshes));
    expect(motions).toEqual([{ id: 'import-motion-b3d-104', label: 'Контрольная группа', kind: 'door', base: 0,
      tracks: [{ type: 'hinge', partIds: ['b3d-10'], pivot: expect.any(Array), axis: expect.any(Array), angleDegrees: -75 }],
    }]);
    const track = motions?.[0]?.tracks[0];
    if (track?.type !== 'hinge') throw new Error('В импортированной сцене нет оси петли.');
    expectPoint(track.pivot, [85, 210, 45]);
    expectPoint(track.axis, [0, 0, 1]);
  });

  it('показывает ход между точками и учитывает компенсацию дочернего блока в мировой системе', () => {
    const h = Math.SQRT1_2;
    const slide = animation(2, [30, 12, -100], [30, 12, 390]);
    const scene = importB3d(fixture(23, group(1005, 200, [group(1005, 201, [
      panel(10), group(1005, 202, [panel(11)], transform([20, 2, 0], [0, 1, 0, 0]), slide),
    ], slide)], transform([100, 200, 300], [0, h, 0, h])),
    group(1005, 205, [panel(12)], animation(2, [25, 16, -100], [25, 16, 200]))), 'Контроль');
    expect(scene.motions).toEqual([
      { id: 'import-motion-b3d-201', label: 'Контрольная группа', kind: 'drawer', base: 0, tracks: [
        { type: 'slide', partIds: ['b3d-10'], offset: expect.any(Array) },
        { type: 'slide', partIds: ['b3d-11'], offset: [0, 0, 0] },
      ] },
      { id: 'import-motion-b3d-205', label: 'Контрольная группа', kind: 'drawer', base: 0, tracks: [
        { type: 'slide', partIds: ['b3d-12'], offset: [0, 0, 300] },
      ] },
    ]);
    const track = scene.motions?.[0]?.tracks[0];
    if (track?.type !== 'slide') throw new Error('В импортированной сцене нет хода ящика.');
    expectPoint(track.offset, [490, 0, 0]);
    expect(scene.estimatedMotionIds).toBeUndefined();
  });

  it('двигает дочернюю деталь с родителем при нулевом собственном ходе и положительной длительности', () => {
    const samePoint: Vec3 = [25, 30, 40];
    const parent = animation(2, [0, 0, 0], [0, 0, 300]);
    const scene = importB3d(fixture(23,
      group(1005, 210, [panel(10), group(1005, 211, [panel(11)], animation(2, samePoint, samePoint, field('Duration', 1)))], parent),
      group(1005, 220, [panel(12), group(1005, 221, [panel(13)], animation(2, samePoint, samePoint, field('Duration', -1)))], parent),
      group(1005, 230, [panel(14), group(1005, 231, [panel(15)], animation(2, samePoint, samePoint, field('Shift', 10)))], parent),
    ), 'Контроль');
    expect(scene.panels).toHaveLength(6);
    expect(scene.motions).toEqual([{ id: 'import-motion-b3d-210', label: 'Контрольная группа', kind: 'drawer', base: 0,
      tracks: [{ type: 'slide', partIds: ['b3d-10', 'b3d-11'], offset: [0, 0, 300] }],
    }]);
  });

  it('разбивает 201 движущуюся деталь на дорожки и сохраняет неподвижную направляющую после правки хода', () => {
    const ids = Array.from({ length: 201 }, (_, index) => 600 + index);
    const scene = importB3d(fixture(23, group(1005, 240, [
      ...ids.map(panel),
      group(1005, 241, [panel(810)], animation(2, [0, 0, 0], [0, 0, -300])),
    ], animation(2, [0, 0, 0], [0, 0, 300]))), 'Контроль');
    const partIds = ids.map(id => `b3d-${id}`);
    const tracks = (depth: number) => [
      { type: 'slide', partIds: partIds.slice(0, 200), offset: [0, 0, depth] },
      { type: 'slide', partIds: partIds.slice(200), offset: [0, 0, depth] },
      { type: 'slide', partIds: ['b3d-810'], offset: [0, 0, 0] },
    ];
    expect(scene.motions?.[0]?.tracks).toEqual(tracks(300));
    const revised = applyImportedMotion(scene, { targetId: 'b3d-240', motion: { kind: 'drawer', offset: [0, 0, 220] } });
    expect(revised.motions?.[0]?.tracks).toEqual(tracks(220));
    expect(revised.panels).toBe(scene.panels);
  });

  it('использует тот же поворот для всех дорожек 201 детали после ручной правки', () => {
    const ids = Array.from({ length: 201 }, (_, index) => 600 + index);
    const scene = importB3d(fixture(23, group(1005, 250, ids.map(panel),
      animation(1, [0, 0, 0], [0, 50, 0], field('Limit', -75)))), 'Контроль');
    const partIds = ids.map(id => `b3d-${id}`);
    const expected = (angleDegrees: number) => [partIds.slice(0, 200), partIds.slice(200)].map(parts =>
      ({ type: 'hinge', partIds: parts, pivot: [0, 0, 0], axis: [0, 1, 0], angleDegrees }));
    expect(scene.motions?.[0]?.tracks).toEqual(expected(-75));
    const revised = applyImportedMotion(scene, { targetId: 'b3d-250', motion: {
      kind: 'door', pivot: [0, 0, 0], axis: [0, 1, 0], angleDegrees: -65,
    } });
    expect(revised.motions?.[0]?.tracks).toEqual(expected(-65));
  });

  it('отклоняет компенсацию с неконечной координатой мирового преобразования', () => {
    const source = fixture(23, group(1005, 260, [panel(10),
      group(1005, 261, [panel(11)], animation(2, [0, 0, 0], [0, 0, -300])),
    ], animation(2, [0, 0, 0], [0, 0, 300])));
    const scene = importB3d(source, 'Контроль');
    const [root] = readNativePreviewModel(source).model.children;
    const child = nativeChild(root, 'Objs')!.children[1];
    const rotation: Frame['rotation'] = [0, 0, 0, 1];
    expect(readNativeB3dMotions({ ...scene, motions: undefined }, [
      { id: 'b3d-260', node: root, frame: { origin: [0, 0, 0], rotation } },
      { id: 'b3d-261', parentId: 'b3d-260', node: child, frame: { origin: [NaN, 0, 0], rotation } },
    ])).toEqual([]);
  });

  it('пропускает обе стороны вложенного поворота и блоки с некомпенсированным вложенным ходом', () => {
    const hinge = animation(1, [0, 0, 0], [0, 50, 0], field('Limit', 75));
    const scene = importB3d(fixture(23,
      group(1005, 300, [panel(10), group(1005, 301, [panel(11)], hinge)], hinge),
      group(1005, 310, [panel(12), group(1005, 311, [panel(13)], animation(2, [0, 0, 0], [0, 0, -490]))],
        animation(2, [0, 0, 0], [0, 0, 250])),
      group(1005, 320, [panel(14), group(1005, 321, [panel(15)], animation(2, [0, 0, 0], [0, 0, 490]))],
        animation(2, [0, 0, 0], [0, 0, 500])),
      group(1005, 330, [panel(16)], hinge)), 'Контроль');
    expect(scene.panels).toHaveLength(7);
    expect(scene.motions?.map(motion => motion.id)).toEqual(['import-motion-b3d-330']);
  });

  it('сохраняет геометрию даже при неподдержанном профиле, параметрах или повторе ID', () => {
    const hinge = animation(1, [0, 0, 0], [0, 50, 0], field('Limit', 75));
    const newer = importB3d(fixture(25, group(1005, 400, [panel(10)], hinge)), 'Контроль');
    expect(newer.panels).toHaveLength(1);
    expect(newer.motions).toBeUndefined();
    const source = fixture(23,
      group(1005, 400, [panel(10)], hinge), group(1005, 400, [panel(11)], hinge),
      group(1005, 410, [panel(12)], animation(1, [0, 0, 0], [0, 0, 0], field('Limit', 75))),
      group(1005, 420, [panel(13)], animation(1, [0, 0, 0], [0, 50, 0], field('Limit', 75), field('Shift', 5))),
      group(1005, 430, [panel(14)], animation(1, [0, 0, 0], [0, 50, 0])),
      group(1005, 440, [panel(15)], animation(2, [0, 0, 0], [0, 0, 300], field('Shift', 10))),
      group(1005, 450, [panel(16)], animation(1, [0, 0, 0], [0, 50, 0], field('Limit', 0))),
    );
    const scene = importB3d(source, 'Контроль');
    expect(scene.panels).toHaveLength(7);
    expect(scene.motions).toBeUndefined();
  });
});

describe.each([23, 25] as const)('Расширенное дерево B3D %i', major => {
  it('сохраняет преобразования вложенных 1005, 4001 и 1004, пропуская рамку как метаданные', () => {
    const h = Math.SQRT1_2;
    const annotation = object(9000, 11, field('Name', 'Размер1'), field('Color', 0), transform([0, 0, 0]),
      field('Size', 90), field('Length', -25), field('Value', 88), field('TextOffset', 0), field('SignOffset', 1));
    const leafGroup = group(1005, 104, [panel(), annotation], field('JointLength', -50), field('BazisFlags', 96),
      node('Anim', animationAxis('AxisStart', 0), animationAxis('AxisEnd', 100), field('Duration', 0.4)));
    const source = fixture(major, group(1005, 100, [workFrame(102), group(4001, 101, [group(1004, 103,
      [leafGroup], transform([0, 10, 5]))], transform([10, 20, 5], [h, 0, 0, h]))],
    transform([100, 200, 30], [0, 0, h, h])));
    const scene = importB3d(source, 'Контроль');

    expect(scene.panels.map(item => [item.id, item.groupId])).toEqual([['b3d-10', 'b3d-104']]);
    expect(scene.solids).toEqual([]);
    expect(scene.groups?.map(item => [item.id, item.parentId])).toEqual([
      ['b3d-100', undefined], ['b3d-101', 'b3d-100'], ['b3d-103', 'b3d-101'], ['b3d-104', 'b3d-103'],
    ]);
    expectPoint(scene.bounds.min, [85, 210, 45]);
    expectPoint(scene.bounds.max, [101, 310, 95]);
    expect(scene.authoredDimensions?.map(item => item.valueMm)).toEqual([88]);
    expectPoint(scene.authoredDimensions![0].lineStart, [85, 210, 20]);
  });

  it('проходит контейнер 4004 до диагностики неподдержанной вложенной ссылки 3001', () => {
    const source = fixture(major, group(1005, 70, [panel(), group(4004, 71, [fastener(72), fastener(73)])]));
    expect(() => importB3d(source, 'Контроль')).toThrow(/фурнитур.*3001|3001.*фурнитур/iu);
  });

  it('проходит корневой контейнер 10001 до диагностики неподдержанной сетки 10000', () => {
    const source = fixture(major, panel(), meshGroup([mesh()]));
    expect(() => importB3d(source, 'Контроль')).toThrow(/сетк.*10000|10000.*сетк/iu);
  });

  it('точно сообщает тип неизвестного объекта внутри разрешённого контейнера', () => {
    const source = fixture(major, group(1005, 90, [panel(), object(65531, 91)]));
    expect(() => importB3d(source, 'Контроль')).toThrow(/^Проверка B3D — неподдерживаемый тип объекта 65531\.$/u);
  });

  it('отклоняет вложенные объекты рамки и лишний дочерний тип контейнера', () => {
    const metadataWithChild = fixture(major, group(1005, 94, [panel(), workFrame(95, node('Objs', panel(96)))]));
    expect(() => importB3d(metadataWithChild, 'Контроль')).toThrow(/1001/u);
    expect(() => importB3d(fixture(major, panel(), meshGroup([panel(98)])), 'Контроль')).toThrow(/10001/u);
  });
});

describe('Число объектов в модели B3D', () => {
  it.each([23, 25] as const)('включает рамки в современный предел 5 000 объектов профиля %i', major => {
    const document = (count: number) => fixture(major, panel(), ...Array.from({ length: count }, (_, index) =>
      object(1001, 1000 + index, field('Width', 100), field('Height', 100), field('Depth', 100))));
    expect(importB3d(document(4999), 'Контроль').panels).toHaveLength(1);
    expect(() => importB3d(document(5000), 'Контроль')).toThrow(/слишком много объектов/u);
  });

  it('сохраняет предел 3 000 объектов для 10.13', () => {
    const document = (count: number) => fixture(10, panel(),
      ...Array.from({ length: count }, (_, index) => object(4001, 1000 + index, node('Objs'))));
    expect(importB3d(document(2999), 'Контроль').groups).toHaveLength(2999);
    expect(() => importB3d(document(3000), 'Контроль')).toThrow(/слишком много объектов/u);
  });
});
