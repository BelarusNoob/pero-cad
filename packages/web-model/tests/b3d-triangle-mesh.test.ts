import { describe, expect, it } from 'vitest';
import { readB3dCatalogMeshGeometry, readB3dMeshGeometry, type B3dMeshBudget } from '../src/b3d-triangle-mesh.js';
import type { NativeNode } from '../src/native-artifact.js';
import type { Frame, Vec3 } from '../src/spec.js';

function uint32(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

function float64(...values: number[]) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => bytes.writeDoubleLE(value, index * 8));
  return bytes;
}

function float32(...values: number[]) {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  return bytes;
}

const a: Vec3 = [0, 0, 0], b: Vec3 = [100, 0, 0], c: Vec3 = [0, 50, 0];
const unitFrame: Frame = { origin: [0, 0, 0], rotation: [0, 0, 0, 1] };
const uv = [0.125, -0.5, 1.25, 30, -0.25, 0.75];

function triangle({ points = [a, b, c], normal = [0, 0, 2], texture = uv, flags = 3 }: {
  points?: Vec3[]; normal?: Vec3; texture?: number[]; flags?: number;
} = {}) {
  return Buffer.concat([float32(...points.flat(), ...normal, ...normal, ...normal, 0, 0, 1, ...texture), uint32(flags)]);
}

function surface(name: string, triangles: Buffer[], flag = 0) {
  const text = Buffer.from(name, 'utf16le');
  const textureMatrix = float64(0.001, 0, 0, 0, 0, -0.001, 0, 0, 0, 0, 1, 0, 40, -60, 0, 1);
  return Buffer.concat([uint32(text.length / 2), text, textureMatrix, Buffer.of(flag), uint32(triangles.length), ...triangles]);
}

function triData(...surfaces: Buffer[]) {
  return Buffer.concat([uint32(surfaces.length), ...surfaces]);
}

function edge(kind: number, points: Vec3[]) {
  const curve = kind === 2 || kind === 3 ? float64(20, 20, 0, 0, 0, 1) : Buffer.alloc(0);
  return Buffer.concat([uint32(kind), curve, uint32(points.length), float64(...points.flat())]);
}

function mesh(triangles: Buffer, edges?: Buffer): NativeNode {
  return { name: 'Obj', value: undefined, children: [
    { name: 'Type', value: 10000, children: [] },
    { name: 'TriData', value: triangles, children: [] },
    ...(edges ? [{ name: 'Edges', value: edges, children: [] }] : []),
  ] };
}

function catalogMesh(triangles: Buffer, edges?: Buffer): NativeNode {
  return { name: 'F10', value: undefined, children: mesh(triangles, edges).children.slice(1) };
}

function budget(): B3dMeshBudget {
  return { triangles: 10, edgeSegments: 10, bytes: 384 };
}

function expectPoint(actual: Vec3, expected: Vec3) {
  actual.forEach((coordinate, axis) => expect(coordinate).toBeCloseTo(expected[axis], 8));
}

describe('Сетки и рёбра B3D Type 10000', () => {
  it('читает две поверхности и четыре вида записанных рёбер с точным мировым габаритом', () => {
    const triangles = triData(surface('Контроль A', [triangle()]), surface('Контроль Б', [triangle({
      points: [[0, 0, 12], [0, 30, 12], [40, 0, 12]], normal: [0, 1.5, -2],
    })]));
    const edges = Buffer.concat([uint32(4), edge(1, [a, b]), edge(2, [a, b, c]), edge(3, [a, b, c, a]), edge(4, [b, a, c])]);
    const angle = Math.PI / 8;
    const frame: Frame = { origin: [100, 200, 30], rotation: [0, 0, Math.sin(angle), Math.cos(angle)] };
    const remaining = budget();
    const result = readB3dMeshGeometry(mesh(triangles, edges), frame, remaining);

    expect(result.primitives.map(primitive => primitive.name)).toEqual(['Контроль A', 'Контроль Б']);
    expect(result.primitives[0].positions).toEqual(Float32Array.from([0, 0, 0, 0.1, 0, 0, 0, 0.05, 0]));
    expect(result.primitives[1].positions).toEqual(Float32Array.from([0, 0, 0.012, 0, 0.03, 0.012, 0.04, 0, 0.012]));
    expect(result.primitives[0].normals).toEqual(Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1]));
    expect(result.primitives[1].normals).toEqual(Float32Array.from([0, 0.6, -0.8, 0, 0.6, -0.8, 0, 0.6, -0.8]));
    expect(result.primitives.every(primitive => primitive.uv.every((value, index) => value === uv[index]))).toBe(true);
    expect(result.edges).toEqual(Float32Array.from([
      a, b, a, b, b, c, a, b, b, c, c, a, b, a, a, c,
    ].flat().map(mm => mm / 1000)));
    expectPoint(result.boundsMm.min, [100 - 50 * Math.SQRT1_2, 200, 30]);
    expectPoint(result.boundsMm.max, [100 + 100 * Math.SQRT1_2, 200 + 100 * Math.SQRT1_2, 42]);
    expect(remaining).toEqual({ triangles: 8, edgeSegments: 2, bytes: 0 });
  });

  it('тратит счётчик исходных граней без учёта точно вырожденной геометрии в массивах и габарите', () => {
    const zeroArea = triangle({ points: [[400, 0, 0], [500, 0, 0], [600, 0, 0]] });
    const source = mesh(triData(surface('Контроль', [triangle(), zeroArea])));
    const remaining = { triangles: 2, edgeSegments: 0, bytes: 96 };
    const result = readB3dMeshGeometry(source, unitFrame, remaining);
    expect(result.primitives[0].positions).toHaveLength(9);
    expect(result.edges).toEqual(new Float32Array());
    expect(result.boundsMm).toEqual({ min: [0, 0, 0], max: [100, 50, 0] });
    expect(remaining).toEqual({ triangles: 0, edgeSegments: 0, bytes: 0 });
    expect(() => readB3dMeshGeometry(mesh(triData(surface('Контроль', [zeroArea]))), unitFrame, budget())).toThrow();
  });

  it.each([
    ['неизвестный флаг поверхности', () => triData(surface('Контроль', [triangle()], 1))],
    ['неизвестный флаг грани', () => triData(surface('Контроль', [triangle({ flags: 8 })]))],
    ['усечённая грань', () => triData(surface('Контроль', [triangle().subarray(0, -1)]))],
    ['лишний хвост', () => Buffer.concat([triData(surface('Контроль', [triangle()])), Buffer.of(0)])],
    ['нечисловая вершина', () => triData(surface('Контроль', [triangle({ points: [[NaN, 0, 0], b, c] })]))],
    ['нулевая нормаль', () => triData(surface('Контроль', [triangle({ normal: [0, 0, 0] })]))],
    ['бесконечная текстурная координата', () => triData(surface('Контроль', [triangle({ texture: [0, 0, Infinity, 0, 0, 0] })]))],
  ] as const)('отклоняет TriData с ошибкой «%s»', (_label, damage) => {
    expect(() => readB3dMeshGeometry(mesh(damage()), unitFrame, budget())).toThrow(/Проверка B3D/u);
  });

  it.each([
    ['неизвестный тип', () => edge(99, [a, b])],
    ['некорректное число точек отрезка', () => edge(1, [a, b, c])],
    ['усечённая полилиния', () => edge(4, [a, b, c]).subarray(0, -1)],
    ['нечисловая точка', () => edge(1, [a, [NaN, 0, 0]])],
  ] as const)('отклоняет Edges с ошибкой «%s»', (_label, damage) => {
    const source = mesh(triData(surface('Контроль', [triangle()])), Buffer.concat([uint32(1), damage()]));
    expect(() => readB3dMeshGeometry(source, unitFrame, budget())).toThrow(/Проверка B3D/u);
  });

  it.each([
    { triangles: 0, edgeSegments: 1, bytes: 120 },
    { triangles: 1, edgeSegments: 0, bytes: 120 },
    { triangles: 1, edgeSegments: 1, bytes: 119 },
  ])('останавливается на исчерпанном общем бюджете до выделения массивов', limits => {
    const source = mesh(triData(surface('Контроль', [triangle()])), Buffer.concat([uint32(1), edge(1, [a, b])]));
    const remaining = { ...limits };
    expect(() => readB3dMeshGeometry(source, unitFrame, remaining)).toThrow(/лимит|предел/u);
    expect(remaining).toEqual(limits);
  });
});

describe('Сетки из каталога фурнитуры B3D', () => {
  it('читает поверхность с флагом 1, пустые поверхности и опорную точку типа 0', () => {
    const triangles = triData(surface('Пустая поверхность', [], 1), surface('Контроль', [triangle()], 1), surface('', []));
    const edges = Buffer.concat([uint32(2), edge(0, [[500, 300, 200]]), edge(1, [a, b])]);
    const remaining = { triangles: 1, edgeSegments: 1, bytes: 120 };
    const result = readB3dCatalogMeshGeometry(catalogMesh(triangles, edges), remaining);

    expect(result.primitives.map(primitive => primitive.name)).toEqual(['Контроль']);
    expect(result.primitives[0].positions).toEqual(Float32Array.from([0, 0, 0, 0.1, 0, 0, 0, 0.05, 0]));
    expect(result.edges).toEqual(Float32Array.from([0, 0, 0, 0.1, 0, 0]));
    expect(result.boundsMm).toEqual({ min: [0, 0, 0], max: [100, 50, 0] });
    expect(result.edgesUnconfirmed).toBeUndefined();
    expect(remaining).toEqual({ triangles: 0, edgeSegments: 0, bytes: 0 });
  });

  it.each([
    ['незамкнутое кольцевое ребро', edge(3, [a, b, c])],
    ['неизвестный тип ребра', edge(99, [a, b])],
  ] as const)('сохраняет только сетку при неподтверждённом Edges (%s)', (_label, unconfirmed) => {
    const triangles = triData(surface('Контроль', [triangle()]));
    const edges = Buffer.concat([uint32(2), edge(1, [a, b]), unconfirmed]);
    const remaining = { triangles: 1, edgeSegments: 5, bytes: 96 };
    const result = readB3dCatalogMeshGeometry(catalogMesh(triangles, edges), remaining);

    expect(result.primitives).toHaveLength(1);
    expect(result.edges).toEqual(new Float32Array());
    expect(result.edgesUnconfirmed).toBe(true);
    expect(remaining).toEqual({ triangles: 0, edgeSegments: 5, bytes: 0 });
  });

  it('принимает сохранённое почти замкнутое кольцо каталога с исходной последней точкой', () => {
    const nearStart: Vec3 = [0, 0, 1e-15];
    const edges = Buffer.concat([uint32(1), edge(3, [a, b, c, nearStart])]);
    const triangles = triData(surface('Контроль', [triangle()]));
    const result = readB3dCatalogMeshGeometry(catalogMesh(triangles, edges), budget());

    expect(result.edgesUnconfirmed).toBeUndefined();
    expect(result.edges).toEqual(Float32Array.from([a, b, b, c, c, nearStart].flat().map(mm => mm / 1000)));
    expect(() => readB3dMeshGeometry(mesh(triangles, edges), unitFrame, budget())).toThrow(/незамкнутое кольцевое ребро/u);
  });

  it('отклоняет повреждённую запись Edges после неподтверждённого ребра', () => {
    const edges = Buffer.concat([uint32(2), edge(3, [a, b, c]), edge(1, [a, b]).subarray(0, -1)]);
    const source = catalogMesh(triData(surface('Контроль', [triangle()])), edges);
    const remaining = budget();
    expect(() => readB3dCatalogMeshGeometry(source, remaining)).toThrow(/усечённая запись Edges/u);
    expect(remaining).toEqual(budget());
  });

  it('отклоняет опорную запись с двумя точками и учитывает лимит известных сегментов', () => {
    const triangles = triData(surface('Контроль', [triangle()]));
    const marker = Buffer.concat([uint32(1), edge(0, [a, b])]);
    const line = Buffer.concat([uint32(1), edge(1, [a, b])]);
    expect(() => readB3dCatalogMeshGeometry(catalogMesh(triangles, marker), budget())).toThrow(/число точек/u);
    expect(() => readB3dCatalogMeshGeometry(catalogMesh(triangles, line), { ...budget(), edgeSegments: 0 })).toThrow(/лимит сегментов/u);
  });

  it('продолжает строго отклонять эти варианты в записях Type 10000', () => {
    const simple = triData(surface('Контроль', [triangle()]));
    const flag = triData(surface('Контроль', [triangle()], 1));
    expect(() => readB3dMeshGeometry(mesh(flag), unitFrame, budget())).toThrow(/флаг поверхности/u);
    expect(() => readB3dMeshGeometry(mesh(simple, Buffer.concat([uint32(1), edge(0, [a])])), unitFrame, budget()))
      .toThrow(/неизвестный тип ребра/u);
    expect(() => readB3dMeshGeometry(mesh(simple, Buffer.concat([uint32(1), edge(3, [a, b, c])])), unitFrame, budget()))
      .toThrow(/незамкнутое кольцевое ребро/u);
  });
});
