import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { importB3d } from '../src/b3d-import.js';
import { readNativePreviewModel } from '../src/native-artifact.js';
import type { AuthoredDimension, Frame, Vec2, Vec3 } from '../src/spec.js';

type NativeRecord = { name: string; tag: number; data: Buffer; children: NativeRecord[] };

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

const scalar = (name: string, tag: number, data = Buffer.alloc(0)): NativeRecord => ({ name, tag, data, children: [] });
const container = (name: string, ...children: NativeRecord[]): NativeRecord => ({ ...scalar(name, 0), children });
const byte = (name: string, value: number) => scalar(name, 3, Buffer.of(value));
const integer = (name: string, value: number) => scalar(name, 4, int32(value));
const double = (name: string, value: number) => scalar(name, 5, float64(value));

function text(name: string, value: string) {
  const bytes = Buffer.from(value, 'utf16le');
  return scalar(name, 6, Buffer.concat([int32(bytes.length / 2), bytes]));
}

function section(root: NativeRecord) {
  const names = new Map<string, number>();
  const contents: Buffer[] = [];
  function append(record: NativeRecord) {
    if (!names.has(record.name)) names.set(record.name, names.size);
    contents.push(int32(names.get(record.name)!), int32(record.children.length), Buffer.of(record.tag), record.data);
    record.children.forEach(append);
  }
  append(root);
  return Buffer.concat([int32(names.size), ...[...names.keys()].flatMap(name => {
    const bytes = Buffer.from(name, 'latin1');
    return [int32(bytes.length), bytes];
  }), ...contents]);
}

function fixture(major: 23 | 25, ...objects: NativeRecord[]) {
  const minor = major === 23 ? 15 : 17;
  return Buffer.concat([
    Buffer.of(0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0),
    section(container('Header', byte('Version', minor))),
    Buffer.of(1, 0, 0, 255, 1),
    deflateSync(section(container('Document', byte('VersionMajor', major), byte('VersionMinor', minor),
      container('Model', ...objects)))),
  ]);
}

function transform(origin: Vec3, rotation: Frame['rotation']) {
  const [x, y, z] = origin;
  const [rx, ry, rz, rw] = rotation;
  return container('Trans', double('X', x), double('Y', y), double('Z', z),
    double('Rx', rx), double('Ry', ry), double('Rz', rz), double('Rw', rw));
}

const corners: Vec2[] = [[0, 0], [100, 0], [100, 50], [0, 50]];
const contour = Buffer.concat([int32(corners.length), ...corners.flatMap((point, index) =>
  [Buffer.of(0x10), float64(...point, ...corners[(index + 1) % corners.length])])]);
const panel = () => container('Obj', integer('Type', 4002), integer('ID', 11), text('Name', 'Контрольная панель'),
  double('Thick', 16), scalar('Contour', 7, Buffer.concat([int32(contour.length), contour])));

function dimension(frame: NativeRecord, size: number, length: number, value: number, ...properties: NativeRecord[]) {
  return container('Obj', integer('Type', 9000), integer('ID', 12), text('Name', 'Размер1'), integer('Color', 8421376), frame,
    ...properties, double('Size', size), double('Length', length), double('Value', value),
    double('TextOffset', 0), double('SignOffset', 1));
}

function replaceField(record: NativeRecord, field: NativeRecord): NativeRecord {
  return { ...record, children: record.children.map(previous => previous.name === field.name ? field : previous) };
}

const rootFrame = () => transform([7, 11, 13], [0, 0, 0, 1]);

function expectDimension(dimension: AuthoredDimension | undefined, valueMm: number, points: [Vec3, Vec3, Vec3, Vec3]) {
  expect(dimension).toMatchObject({ source: 'b3d', kind: 'linear', valueMm });
  const { start, end, lineStart, lineEnd, label } = dimension!;
  expect(label).not.toBe('Размер1');
  [start, end, lineStart, lineEnd].forEach((actual, index) => {
    expect(actual).toHaveLength(3);
    actual.forEach((coordinate, axis) => expect(coordinate).toBeCloseTo(points[index][axis], 8));
  });
}

describe('Авторские размеры B3D', () => {
  it('переносит Type 9000 из группы 25.17 в мировые оси с учётом знака выноса и авторского значения', () => {
    const h = Math.SQRT1_2;
    const group = (...children: NativeRecord[]) => container('Obj', integer('Type', 1005), integer('ID', 10),
      text('Name', 'Контрольная группа'), byte('BazisFlags', 1), double('JointLength', 0),
      transform([100, 200, 30], [0, 0, h, h]), container('Objs', ...children));
    const baseline = importB3d(fixture(25, group(panel())), 'Контроль');
    expect(baseline.panels).toHaveLength(1);
    expect(baseline.authoredDimensions ?? []).toEqual([]);

    const annotation = dimension(transform([10, 20, 5], [h, 0, 0, h]), 123.25, -25, 120,
      container('Params', container('MaterialAttendance', container('List'))));
    const scene = importB3d(fixture(25, group(panel(), annotation)), 'Контроль');

    expect(scene.panels).toEqual(baseline.panels);
    expect(scene.bounds).toEqual(baseline.bounds);
    expect(scene.authoredDimensions).toHaveLength(1);
    expectDimension(scene.authoredDimensions?.[0], 120,
      [[80, 210, 35], [80, 333.25, 35], [80, 210, 10], [80, 333.25, 10]]);
  });

  it('читает минимальный документ 23.15 с корневым размером и положительным выносом', () => {
    const source = fixture(23, panel(), dimension(rootFrame(), 60.5, 18, 60, scalar('Vis', 1)));
    expect(readNativePreviewModel(source).profile).toBe('23.15');

    const scene = importB3d(source, 'Контроль');
    expect(scene.panels).toHaveLength(1);
    expect(scene.authoredDimensions).toHaveLength(1);
    expectDimension(scene.authoredDimensions?.[0], 60,
      [[7, 11, 13], [67.5, 11, 13], [7, 29, 13], [67.5, 29, 13]]);
  });

  it('скрывает размер с явно заданным Vis=false в синтетическом документе', () => {
    const source = fixture(25, panel(), dimension(rootFrame(), 60.5, 18, 60, scalar('Vis', 2)));
    const scene = importB3d(source, 'Контроль');
    expect(scene.panels).toHaveLength(1);
    expect(scene.authoredDimensions ?? []).toEqual([]);
  });

  it('сохраняет уникальные стабильные ID двух размеров с повторяющимся нативным ID', () => {
    const second = replaceField(dimension(rootFrame(), 80.5, 30, 80), byte('Color', 0));
    const source = fixture(25, panel(), dimension(rootFrame(), 60.5, 18, 60), second);
    const firstRead = importB3d(source, 'Контроль').authoredDimensions!;
    const secondRead = importB3d(source, 'Контроль').authoredDimensions!;
    expect(firstRead.map(item => item.valueMm)).toEqual([60, 80]);
    const ids = firstRead.map(item => item.id);
    expect(ids.every(id => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(2);
    expect(secondRead.map(item => item.id)).toEqual(ids);
  });

  it.each([
    ['Size как строка', (record: NativeRecord) => replaceField(record, text('Size', '60'))],
    ['бесконечный Size', (record: NativeRecord) => replaceField(record, double('Size', Infinity))],
    ['повтор Size', (record: NativeRecord) => ({ ...record, children: [...record.children, double('Size', 10)] })],
    ['неизвестный контейнер', (record: NativeRecord) => ({ ...record, children: [...record.children, container('Unknown')] })],
  ])('отклоняет повреждённый размер (%s)', (_label, damage) => {
    const valid = dimension(rootFrame(), 60, 18, 60);
    expect(importB3d(fixture(25, panel(), valid), 'Контроль').authoredDimensions).toHaveLength(1);
    expect(() => importB3d(fixture(25, panel(), damage(valid)), 'Контроль')).toThrow(/Проверка B3D/u);
  });
});
