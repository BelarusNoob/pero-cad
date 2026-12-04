import { describe, expect, it } from 'vitest';
import { readB3dComplexExtrusion } from '../src/b3d-extrusion-reference.js';
import type { NativeNode } from '../src/native-artifact.js';
import type { Frame, Segment, Vec2 } from '../src/spec.js';

const budget = () => ({ segments: 1000, triangles: 1000, contourChecks: 3000, holeChecks: 1000, edgeSegments: 1000, bytes: 100_000 });
const node = (name: string, value?: NativeNode['value'], children: NativeNode[] = []): NativeNode => ({ name, value, children });
const edge = (start: Vec2, end: Vec2): Segment => ({ type: 'line', start, end });
const arc = (start: Vec2, end: Vec2, center: Vec2, clockwise = false): Segment => ({ type: 'arc', start, end, center, clockwise });
const origin: Frame = { origin: [100, 200, 300], rotation: [0, 0, 0, 1] };

function contour(segments: Segment[], circleType = 0x11) {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(segments.length);
  return Buffer.concat([count, ...segments.map(segment => {
    const data = Buffer.alloc(segment.type === 'circle' ? 25 : segment.type === 'line' ? 33 : 50);
    data[0] = segment.type === 'circle' ? circleType : segment.type === 'line' ? 0x10 : 0x12;
    const values = segment.type === 'circle' ? [...segment.center, segment.radius]
      : segment.type === 'line' ? [...segment.start, ...segment.end] : [...segment.center, ...segment.start, ...segment.end];
    values.forEach((value, i) => data.writeDoubleLE(value, 1 + i * 8));
    if (segment.type === 'arc') data[49] = Number(!segment.clockwise);
    return data;
  })]);
}

function body(segments: Segment[], height = 2, circleType = 0x11) {
  return node('Obj', undefined, [
    node('Type', 2004), node('Thickness', height), node('Contour', contour(segments, circleType)), node('ClipPlanes'),
  ]);
}

const circles = (): Segment[] => [25, 24, 23].map(radius => ({ type: 'circle', center: [16, 8], radius }));
const concave: Segment[] = [
  edge([20, 20], [0, 20]), arc([0, 20], [-5, 15], [0, 15]), edge([-5, 15], [-5, -15]),
  arc([-5, -15], [0, -20], [0, -15]), edge([0, -20], [20, -20]), edge([20, -20], [20, -12]),
  edge([20, -12], [3, -12]), arc([3, -12], [0, -9], [3, -9], true), edge([0, -9], [0, 9]),
  arc([0, 9], [3, 12], [3, 9], true), edge([3, 12], [20, 12]), edge([20, 12], [20, 20]),
];
function rectangle(x0: number, x1: number, y0: number, y1: number) {
  return [edge([x0, y0], [x1, y0]), edge([x1, y0], [x1, y1]), edge([x1, y1], [x0, y1]), edge([x0, y1], [x0, y0])];
}

describe('исходные линии сложных профилей БАЗИС', () => {
  it.each([0x11, 0x14])('сохраняет торцевые линии кругов %s при исчерпанном бюджете треугольников', code => {
    const frame: Frame = { origin: [1200, 300, 50], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] };
    const available = { ...budget(), triangles: 0 };
    const result = readB3dComplexExtrusion(body(circles(), 2, code), frame, available, '23.15');
    expect(result?.kind).toBe('lines');
    if (result?.kind !== 'lines') throw Error('Нет исходных линий.');
    expect(result.edges).toBeInstanceOf(Float32Array);
    expect(result.edges.length % 6).toBe(0);
    expect(result.edges.length).toBeGreaterThan(100);
    expect(result.edges[2]).toBe(0);
    expect(Math.max(...Array.from(result.edges).filter((_, i) => i % 3 === 2))).toBeCloseTo(.002, 7);
    [1200, 283, 9].forEach((value, axis) => expect(result.boundsMm.min[axis]).toBeCloseTo(value, 9));
    [1202, 333, 59].forEach((value, axis) => expect(result.boundsMm.max[axis]).toBeCloseTo(value, 9));
    expect(available.segments).toBe(997);
    expect(available.edgeSegments).toBe(1000 - result.edges.length / 6);
    expect(available.bytes).toBe(100_000 - result.edges.byteLength);
    expect(available.triangles).toBe(0);
  });

  it('сохраняет линии двух отдельных областей профиля 25.17 при отрицательной глубине', () => {
    const result = readB3dComplexExtrusion(body([...concave, ...rectangle(9, 20, -10, 10)], -2), origin, budget(), '25.17');
    expect(result?.kind).toBe('lines');
    if (result?.kind !== 'lines') throw Error('Нет исходных линий.');
    expect(result.boundsMm).toEqual({ min: [95, 180, 298], max: [120, 220, 300] });
    expect(result.edges.length).toBeGreaterThan(100);
    const depth = Array.from(result.edges).filter((_, i) => i % 3 === 2);
    expect(Math.min(...depth)).toBeCloseTo(-.002, 7);
    expect(Math.max(...depth)).toBe(0);
  });

  it('не принимает касание, простое отверстие, несовпадающие центры и неподдержанные записи', () => {
    const shifted = circles();
    shifted[1] = { type: 'circle', center: [17, 8], radius: 24 };
    const open = rectangle(9, 20, -10, 10);
    open[3] = edge([9, 10], [9, -9.9999]);
    const withPlane = body(circles());
    withPlane.children.find(item => item.name === 'ClipPlanes')!.children.push(node(''));
    for (const candidate of [
      body([...concave, ...rectangle(9, 20, -10, 12)]), body([...concave, ...rectangle(-4, -2, -10, 10)]),
      body(shifted), body([...concave, ...open]), withPlane, body(circles(), 0),
    ]) {
      const available = budget();
      expect(readB3dComplexExtrusion(candidate, origin, available, '23.15')).toBeUndefined();
      expect(available).toEqual(budget());
    }
    expect(readB3dComplexExtrusion(body(circles()), origin, budget(), '10.13')).toBeUndefined();
  });

  it('остаётся в пределах выделенного бюджета рёбер и байтов', () => {
    for (const available of [{ ...budget(), bytes: 200 }, { ...budget(), edgeSegments: 20 }]) {
      const original = { ...available };
      expect(readB3dComplexExtrusion(body(circles()), origin, available, '25.17')).toBeUndefined();
      expect(available).toEqual(original);
    }
  });
});
