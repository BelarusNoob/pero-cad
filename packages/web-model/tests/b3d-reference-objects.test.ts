import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { importB3dWithNativeMeshes } from '../src/b3d-import.js';
import { readB3dReferenceCurves } from '../src/b3d-reference-objects.js';
import { framePoint } from '../src/frames.js';
import { glbParts, glbTriangles, readGlbArtifact, type WorldTriangle } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import type { NativeNode } from '../src/native-artifact.js';
import type { Frame, Vec2, Vec3 } from '../src/spec.js';

type TestNode = NativeNode & { children: TestNode[]; tag?: 3 | 4 };
const field = (name: string, value: TestNode['value'], tag?: 3 | 4): TestNode => ({ name, value, children: [], tag });
const node = (name: string, ...children: TestNode[]): TestNode => ({ name, value: undefined, children });

function int32(value: number) {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32LE(value);
  return buffer;
}

function doubles(values: number[]) {
  const buffer = Buffer.alloc(8 * values.length);
  values.forEach((value, index) => buffer.writeDoubleLE(value, 8 * index));
  return buffer;
}

function section(root: TestNode): Buffer {
  const names = new Map<string, number>();
  const gather = (entry: TestNode) => {
    if (!names.has(entry.name)) names.set(entry.name, names.size);
    entry.children.forEach(gather);
  };
  gather(root);
  function encode(entry: TestNode): Buffer {
    const { value, tag } = entry;
    let data: Buffer;
    if (Buffer.isBuffer(value)) {
      data = Buffer.concat([Buffer.of(7), int32(value.length), value]);
    } else if (typeof value === 'string') {
      data = Buffer.concat([Buffer.of(6), int32(value.length), Buffer.from(value, 'utf16le')]);
    } else if (typeof value === 'number') {
      data = tag === 3 ? Buffer.of(3, value) : tag === 4 ? Buffer.concat([Buffer.of(4), int32(value)]) :
        Buffer.concat([Buffer.of(5), doubles([value])]);
    } else {
      data = Buffer.of(value === undefined ? 0 : value ? 1 : 2);
    }
    return Buffer.concat([int32(names.get(entry.name)!), int32(entry.children.length), data, ...entry.children.map(encode)]);
  }
  const dictionary = [...names.keys()].map(name => Buffer.from(name, 'latin1'));
  return Buffer.concat([int32(dictionary.length), ...dictionary.flatMap(key => [int32(key.length), key]), encode(root)]);
}

function fixture(major: number, minor: number, members: TestNode[]) {
  return Buffer.concat([Buffer.from([0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0]),
    section(node('Header', field('Version', minor, 3))), Buffer.from([1, 0, 0, 255, 1]),
    deflateSync(section(node('Document', field('VersionMajor', major, 3), field('VersionMinor', minor, 3), node('Model', ...members))))]);
}

const source = (...nodes: TestNode[]) => importB3dWithNativeMeshes(fixture(23, 15, nodes), 'Контроль');
const line = (a: Vec2, b: Vec2) => Buffer.concat([Buffer.of(0x10), doubles([...a, ...b])]);
const circle = (tag: number, a: Vec2, radius: number) => Buffer.concat([Buffer.of(tag), doubles([...a, radius])]);
const arc = (start: Vec2, end: Vec2, center: Vec2, clockwise = false) =>
  Buffer.concat([Buffer.of(0x12), doubles([...center, ...start, ...end]), Buffer.of(Number(!clockwise))]);
const contour = (...curves: Buffer[]) => field('Contour', Buffer.concat([int32(curves.length), ...curves]));
const ring = (points: Vec2[]) => points.map((point, index) => line(point, points[(index + 1) % points.length]));
const rectangle = (width: number, height: number) => ring([[0, 0], [width, 0], [width, height], [0, height]]);
const panel = () => node('Obj', field('Type', 4002, 4), field('ID', 100, 4), field('Thick', 16),
  contour(...rectangle(100, 50)));
const family = (type: number, id: number, ...members: TestNode[]) => node('Obj', field('Type', type, 4), field('ID', id, 4),
  field('Name', 'Группа'), node('Params'), node('Objs', ...members));
const attendance = () => node('MaterialAttendance', node('List'));

function trans(origin: Vec3 = [0, 0, 0], rotation: Frame['rotation'] = [0, 0, 0, 1]) {
  return node('Trans', ...['X', 'Y', 'Z'].map((key, index) => field(key, origin[index])),
    ...['Rx', 'Ry', 'Rz', 'Rw'].map((key, index) => field(key, rotation[index])));
}

function groupWithPose(group: TestNode, pose: TestNode) {
  group.children.push(pose);
  return group;
}

function frame(color: number) {
  return node('Obj', field('Type', 1001, 4), field('ID', 30, 4), field('Name', 'Рамка'), field('Vis', true),
    field('Color', color, 4), field('Width', 100), field('Height', 150), field('Depth', 70), field('DatumMode', 6, 3),
    node('Params', attendance()), trans());
}

function emptyRoot(planeWeight = 1) {
  return node('Obj', field('Type', 1005, 4), field('ID', 31, 4), field('Name', 'Пустой блок'), field('ArtPos', ''),
    field('Des', ''), field('BazisFlags', 1, 3), field('JointLength', 0), field('Vis', true), trans([30, 10, 5]),
    node('Params', attendance(), node('ObjectNotes'),
      node('Elastic', node('AreaMin', field('x', 10), field('y', 20), field('z', 30)),
        node('Planes', node('Plane', field('Pos', 50), field('Weight', planeWeight)),
          node('Plane', field('Axis', 1, 3), field('Pos', 75), field('Weight', 1)),
          node('Plane', field('Axis', 2, 3), field('Pos', 10), field('Weight', 1))))),
    node('Objs'));
}

function datum(id: number, withParams = false) {
  return node('Obj', field('Type', 6000, 4), field('ID', id, 4), field('Name', 'Привязка'), field('Color', 65280, 4),
    trans([700, 400, 50], [0, Math.SQRT1_2, 0, Math.SQRT1_2]), ...(withParams ? [node('Params')] : []));
}

function reference8100(id: number, tag: number, ...curves: Buffer[]) {
  return node('Obj', field('Type', 8100, 4), field('ID', id, 4), field('Name', 'Контур'), field('Color', 8421376, 4),
    node('Params', attendance()), trans([7, 9, 10]),
    contour(...(curves.length ? curves : [...rectangle(20, 30), circle(tag, [0, 0], 1)])));
}

const polyline = ring([[0, 0], [10, 0], [20, 5], [25, 10], [25, 20], [20, 25], [10, 25], [0, 15]]);
function reference2002() {
  const order = [0, 5, 3, 2, 1, 7, 4, 6];
  return node('Obj', field('Type', 2002, 4), field('ID', 32, 4), field('Name', 'Профиль'), field('Mat', 'Контроль'),
    node('Params', attendance(), node('ObjectNotes')), trans([20, 100, 3]),
    contour(...order.map(index => polyline[index])));
}

function nearPoint(actual: Iterable<number>, expected: readonly number[]) {
  Array.from(actual).forEach((value, axis) => expect(value).toBeCloseTo(expected[axis], 7));
}

function extrusion(id: number, origin: Vec3, thickness: number, ...curves: Buffer[]) {
  return node('Obj', field('Type', 2004, 4), field('ID', id, 4), field('Name', 'Сечение'), field('Mat', 'Контроль'),
    node('Params'), trans(origin), field('Thickness', thickness), node('ClipPlanes'), contour(...curves));
}

function capContains(triangles: WorldTriangle[], [x, y, z]: Vec3) {
  return triangles.some(triangle => {
    if (triangle.some(point => Math.abs(point[2] - z) > .001)) return false;
    const signs = triangle.map(([u, v], i) => {
      const [a, b] = triangle[(i + 1) % 3];
      return (a - u) * (y - v) - (b - v) * (x - u);
    });
    return signs.every(sign => sign >= 0) || signs.every(sign => sign <= 0);
  });
}

function renderedExtrusion(body: TestNode, id: string) {
  const { scene, nativeMeshes } = source(panel(), body);
  const glb = readGlbArtifact(makeGlb(scene, undefined, nativeMeshes));
  const parts = [...glbParts(glb)].filter(part => part.id === id);
  expect(parts).toHaveLength(1);
  return { scene, triangles: [...glbTriangles(glb, parts[0])] };
}

describe('Сплошные сечения B3D 23.15', () => {
  it.each([0x11, 0x14])('заполняет внешнее кольцо и внутренний остров на обоих торцах, код окружности %i', tag => {
    const body = extrusion(34, [300, 200, 40], 1, ...[25, 24, 23].map(radius => circle(tag, [0, 0], radius)));
    const { scene, triangles } = renderedExtrusion(body, 'b3d-34');
    expect(scene.solids).toMatchObject([{ id: 'b3d-34', min: [275, 175, 40], max: [325, 225, 41],
      geometry: { kind: 'extrusion', height: 1, componentStarts: [0, 2] } }]);
    expect(scene.unresolvedB3dSectionFill).toBeUndefined();
    for (const z of [40, 41]) {
      expect(capContains(triangles, [324.5, 200, z])).toBe(true);
      expect(capContains(triangles, [323.5, 200, z])).toBe(false);
      expect(capContains(triangles, [300.2, 200.3, z])).toBe(true);
    }
  });

  it('строит две раздельные области одного тела при отрицательной глубине', () => {
    const curved = [
      line([20, 20], [0, 20]), arc([0, 20], [-5, 15], [0, 15]), line([-5, 15], [-5, -15]),
      arc([-5, -15], [0, -20], [0, -15]), line([0, -20], [20, -20]), line([20, -20], [20, -12]),
      line([20, -12], [3, -12]), arc([3, -12], [0, -9], [3, -9], true), line([0, -9], [0, 9]),
      arc([0, 9], [3, 12], [3, 9], true), line([3, 12], [20, 12]), line([20, 12], [20, 20]),
    ];
    const separate = ring([[9, -10], [24, -10], [24, 10], [9, 10]]);
    const body = extrusion(35, [100, 200, 300], -2, ...curved, ...separate);
    const { scene, triangles } = renderedExtrusion(body, 'b3d-35');
    expect(scene.solids).toMatchObject([{ id: 'b3d-35', min: [95, 180, 298], max: [124, 220, 300],
      geometry: { kind: 'extrusion', height: 2, componentStarts: [0, 1] } }]);
    expect(scene.unresolvedB3dSectionFill).toBeUndefined();
    for (const z of [298, 300]) {
      expect(capContains(triangles, [98, 200, z])).toBe(true);
      expect(capContains(triangles, [114, 200, z])).toBe(true);
      expect(capContains(triangles, [105, 200, z])).toBe(false);
    }
  });
});

describe('Служебные записи и опорные контуры B3D 23.15', () => {
  it('принимает знаковый цвет только у подтверждённой вложенной рамки', () => {
    const leaf = panel();
    const fixed = source(family(1005, 101, frame(-16_777_216), leaf));
    expect(fixed.scene.panels.map(part => part.id)).toEqual(['b3d-100']);
    expect(fixed.scene.bounds).toEqual({ min: [0, 0, 0], max: [100, 50, 16] });
    expect(fixed.nativeMeshes).toEqual([]);
    expect(() => source(frame(-16_777_216), leaf)).toThrow(/1001/u);
    expect(() => source(family(1005, 101, frame(-1), leaf))).toThrow(/1001/u);
  });

  it('сохраняет строго пустой корневой блок с корректными параметрами', () => {
    const result = source(emptyRoot(), panel());
    expect(result.scene.groups).toMatchObject([{ id: 'b3d-31', name: 'Пустой блок' }]);
    expect(result.nativeMeshes).toEqual([]);
    expect(result.scene.bounds).toEqual({ min: [0, 0, 0], max: [100, 50, 16] });
    expect(() => source(emptyRoot(Infinity), panel())).toThrow(/1005/u);
    expect(() => source(family(1005, 101, emptyRoot()), panel())).toThrow(/1005/u);
    expect(() => source(family(1005, 101), panel())).toThrow(/1005/u);
  });

  it('читает оба вида корневой привязки без видимой геометрии', () => {
    const leaf = panel();
    const baseline = source(leaf);
    expect(source(datum(40), leaf, datum(41, true))).toEqual(baseline);
    expect(() => source(datum(40))).toThrow(/нет деталей/u);
    expect(() => source(family(1005, 101, datum(40), leaf))).toThrow(/6000/u);
    const changed = datum(40);
    changed.children.push(contour(...rectangle(25, 15)));
    expect(() => source(changed, leaf)).toThrow(/6000/u);
  });

  it.each([0x11, 0x14])('сохраняет отрезки и окружность Type8100 с тегом %i в мировом положении', tag => {
    const parent = groupWithPose(family(1005, 101, reference8100(33, tag)),
      trans([500, 300, 100], [0, 0, Math.SQRT1_2, Math.SQRT1_2]));
    const { scene, nativeMeshes: [mesh] } = source(panel(), parent);
    expect(scene.bounds).toEqual({ min: [0, 0, 0], max: [100, 50, 16] });
    expect(scene.panels).toHaveLength(1);
    expect(scene.solids).toEqual([]);
    expect(scene.previewParts).toHaveLength(1);
    const [reference] = scene.previewParts!;
    expect(reference).toMatchObject({ id: 'b3d-33', groupId: 'b3d-101', primitive: 'lines', appearanceEditable: false });
    nearPoint(reference.min, [461, 306, 110]);
    nearPoint(reference.max, [492, 327, 110]);
    expect(mesh.primitives).toEqual([]);
    expect(mesh.lineMaterialId).toBe(reference.materialId);
    nearPoint(mesh.edges.subarray(0, 6), [0, 0, 0, .02, 0, 0]);
    nearPoint(framePoint(mesh.frame, [0, 0, 0]), [491, 307, 110]);
    const circle = mesh.edges.subarray(24);
    expect(circle.length % 6).toBe(0);
    expect(circle.length).toBeGreaterThan(24);
    for (let index = 0; index < circle.length; index += 3)
      expect(Math.hypot(circle[index], circle[index + 1])).toBeCloseTo(.001, 8);
  });

  it('использует границы сохранённых линий Type2002 для модели без тел', () => {
    const layout = family(1005, 101, family(4001, 102, reference2002()));
    const { scene, nativeMeshes: [mesh] } = source(layout);
    expect(scene.panels).toEqual([]);
    expect(scene.solids).toEqual([]);
    expect(scene.bounds).toEqual({ min: [20, 100, 3], max: [45, 125, 3] });
    expect(scene.previewParts?.[0]).toMatchObject({ id: 'b3d-32', primitive: 'lines' });
    expect(mesh.primitives).toEqual([]);
    expect(mesh.edges.length).toBe(8 * 6);
    nearPoint(mesh.edges.subarray(6, 12), [.02, .025, 0, .01, .025, 0]);
    const [exported] = [...glbParts(readGlbArtifact(makeGlb(scene, undefined, [mesh])))];
    expect(exported.primitives[0]).toMatchObject({ mode: 1 });
    expect(exported.primitives[0].attributes).not.toHaveProperty('NORMAL');
    expect(() => source(reference2002(), panel())).toThrow(/2002/u);
    expect(() => importB3dWithNativeMeshes(fixture(10, 13, [reference2002(), panel()]), 'Профиль')).toThrow(/2002/u);
  });

  it('показывает оба сечения Type2004 профиля 25.17 в габарите изделия', () => {
    const body = node('Obj', field('Type', 2004, 4), field('ID', 34, 4), field('Name', 'Сечение'), field('Mat', 'Контроль'),
      node('Params'), trans([300, 200, 40]), field('Thickness', -2), node('ClipPlanes'),
      contour(...[10, 8, 6].map(radius => circle(0x11, [0, 0], radius))));
    const { scene, nativeMeshes: [mesh] } = importB3dWithNativeMeshes(fixture(25, 17, [panel(), body]), 'Сечение');
    expect(scene.unresolvedB3dSectionFill).toBe(1);
    expect(scene.solids).toEqual([]);
    expect(scene.bounds).toEqual({ min: [0, 0, 0], max: [310, 210, 40] });
    expect(scene.previewParts).toMatchObject([{ id: 'b3d-34', primitive: 'lines', min: [290, 190, 38], max: [310, 210, 40] }]);
    expect(mesh.frame.origin).toEqual([300, 200, 40]);
    expect(mesh.primitives).toEqual([]);
    expect([...new Set(mesh.edges.filter((_, index) => index % 3 === 2))]).toEqual([0, Math.fround(-.002)]);
  });

  it('отклоняет чужую структуру, недопустимый радиус и неизвестный тип участка', () => {
    for (const reference of [
      reference8100(33, 0x11, ...rectangle(20, 30), circle(0x33, [0, 0], 1)),
      reference8100(33, 0x11, ...rectangle(20, 30), circle(0x11, [0, 0], 0)),
      reference8100(33, 0x11, ...rectangle(20, 30), circle(0x14, [0, 0], NaN)),
      reference8100(33, 0x11, ...rectangle(20, 30)),
    ]) expect(() => source(family(1005, 101, reference), panel())).toThrow(/Проверка B3D/u);
    expect(() => source(reference8100(33, 0x11), panel())).toThrow(/8100/u);
    const reference = reference2002();
    reference.children.push(field('Thickness', 2));
    expect(() => source(family(1005, 101, family(4001, 102, reference)), panel())).toThrow(/2002/u);
  });

  it('проверяет и списывает общий лимит сохранённых линий', () => {
    const origin: Frame = { origin: [0, 0, 0], rotation: [0, 0, 0, 1] };
    const reference = reference2002();
    const available = { edgeSegments: 8, bytes: 8 * 24 };
    const result = readB3dReferenceCurves(reference, origin, available);
    expect(result.edges.byteLength).toBe(8 * 24);
    expect(available).toEqual({ edgeSegments: 0, bytes: 0 });
    for (const limit of [{ edgeSegments: 7, bytes: 8 * 24 }, { edgeSegments: 8, bytes: 8 * 24 - 1 }]) {
      const current = { ...limit };
      expect(() => readB3dReferenceCurves(reference, origin, current)).toThrow(/лимит/u);
      expect(current).toEqual(limit);
    }
  });
});
