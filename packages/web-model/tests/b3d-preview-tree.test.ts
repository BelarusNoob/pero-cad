import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { importB3d } from '../src/b3d-import.js';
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

function fixture(major: 10 | 23 | 25, ...objects: NativeRecord[]) {
  const minor = major === 23 ? 15 : major === 25 ? 17 : 13;
  const document = node('Document', field('VersionMajor', major), field('VersionMinor', minor), node('Model', ...objects));
  return Buffer.concat([Buffer.of(0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0), section(node('Header', field('Version', minor))),
    Buffer.of(1, 0, 0, 255, 1), deflateSync(section(document))]);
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

function expectPoint(actual: Vec3, expected: Vec3) {
  actual.forEach((coordinate, axis) => expect(coordinate).toBeCloseTo(expected[axis], 8));
}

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
