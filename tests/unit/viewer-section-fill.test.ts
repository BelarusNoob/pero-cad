import { Matrix4, Triangle, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { buildSectionFill } from '../../apps/web/src/viewer-section-fill';
import type { SectionSlice } from '../../apps/web/src/viewer-section-fill';

type Point = [number, number];
const plane = { normal: [0, 1, 0] as const, constant: -.5 };

function loop(points: readonly Point[], side = 3, offset = 0): SectionSlice {
  return {
    positions: new Float32Array(points.flatMap(([x, z], i) => [x, .5, z, points[(i + 1) % points.length][0], .5, points[(i + 1) % points.length][1]])),
    sides: new Uint8Array(points.length).fill(side),
    matrix: new Matrix4().makeTranslation(offset, 0, 0).toArray(),
  };
}

const square: Point[] = [[0, 0], [1, 0], [1, 1], [0, 1]];

function triangles(fill: NonNullable<ReturnType<typeof buildSectionFill>>) {
  const result: Triangle[] = [];
  const point = (index: number) => new Vector3().fromArray(fill.positions, fill.indices[index] * 3);
  for (let i = 0; i < fill.indices.length; i += 3) result.push(new Triangle(point(i), point(i + 1), point(i + 2)));
  return result;
}

it('строит заливку на секущей плоскости с точной площадью и мировым смещением', () => {
  const fill = buildSectionFill(plane, [loop(square, 3, 5)]);
  expect(fill).toBeDefined();
  const faces = triangles(fill!);
  expect(faces.reduce((sum, triangle) => sum + triangle.getArea(), 0)).toBeCloseTo(1);
  expect(faces.every(({ a, b, c }) => [a, b, c].every(point => point.y === .5 && point.x >= 5 && point.x <= 6))).toBe(true);
});

it('сохраняет отверстие и отдельный закрытый остров того же сечения', () => {
  const hole = loop([[.25, .25], [.75, .25], [.75, .75], [.25, .75]]);
  const fill = buildSectionFill(plane, [loop(square, 3, 2), hole, loop(square)]);
  expect(fill).toBeDefined();
  const faces = triangles(fill!);
  expect(faces.reduce((sum, triangle) => sum + triangle.getArea(), 0)).toBeCloseTo(1.75);
  expect(faces.some(triangle => triangle.containsPoint(new Vector3(.5, .5, .5)))).toBe(false);
  expect(faces.some(triangle => triangle.containsPoint(new Vector3(.1, .5, .1)))).toBe(true);
});

it('соединяет раздельные материалы детали и не удваивает границу обратной стороны', () => {
  const a: SectionSlice = { ...loop(square), positions: new Float32Array([0, .5, 0, 1, .5, 0, 1, .5, 0, 1, .5, 1]), sides: new Uint8Array([3, 3]) };
  const b: SectionSlice = { ...loop(square), positions: new Float32Array([1, .5, 1, 0, .5, 1, 0, .5, 1, 0, .5, 0]), sides: new Uint8Array([3, 3]) };
  const back: SectionSlice = { ...a, positions: new Float32Array([1, .5, 0, 0, .5, 0, 1, .5, 1, 1, .5, 0]) };
  const fill = buildSectionFill(plane, [a, b, back]);
  expect(fill).toBeDefined();
  expect(triangles(fill!).reduce((sum, triangle) => sum + triangle.getArea(), 0)).toBeCloseTo(1);
  expect(buildSectionFill(plane, [a, back])).toBeUndefined();
  expect(buildSectionFill(plane, [b])).toBeUndefined();
});

it('не закрашивает касательную грань и принимает совместный разрез вдоль ребра', () => {
  expect(buildSectionFill(plane, [loop(square, 1), loop(square, 1)])).toBeUndefined();
  const fill = buildSectionFill(plane, [loop(square, 1), loop(square, 2)]);
  expect(fill).toBeDefined();
  expect(triangles(fill!).reduce((sum, triangle) => sum + triangle.getArea(), 0)).toBeCloseTo(1);
});

it('не достраивает незамкнутые, ветвящиеся и самопересекающиеся границы', () => {
  const open = loop(square);
  expect(buildSectionFill(plane, [{ ...open, positions: open.positions.slice(6), sides: open.sides.slice(1) }])).toBeUndefined();
  const branch = { ...open, positions: new Float32Array([0, .5, 0, -1, .5, -1]), sides: new Uint8Array([3]) };
  expect(buildSectionFill(plane, [open, branch])).toBeUndefined();
  expect(buildSectionFill(plane, [loop([[0, 0], [3, 2], [3, 0], [0, 3]])])).toBeUndefined();
});
