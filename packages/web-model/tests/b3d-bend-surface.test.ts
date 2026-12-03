import { describe, expect, it } from 'vitest';
import { readB3dBendSurface } from '../src/b3d-bend-surface.js';
import type { B3dMeshBudget } from '../src/b3d-triangle-mesh.js';
import { framePoint, identity } from '../src/frames.js';
import type { NativeNode } from '../src/native-artifact.js';
import type { Frame, Vec2, Vec3 } from '../src/spec.js';

const field = (name: string, value?: NativeNode['value'], children: NativeNode[] = []): NativeNode => ({ name, value, children });
const line = (start: Vec2, end: Vec2) => segment(0x10, [...start, ...end]);
const arc = (center: Vec2, start: Vec2, end: Vec2, clockwise: boolean) =>
  segment(0x12, [...center, ...start, ...end], clockwise ? 0 : 1);
function segment(tag: number, values: number[], direction?: number) {
  const data = Buffer.alloc(1 + 8 * values.length + Number(direction !== undefined));
  data[0] = tag;
  for (const [index, value] of values.entries()) data.writeDoubleLE(value, 1 + 8 * index);
  if (direction !== undefined) data[data.length - 1] = direction;
  return data;
}

function contour(...segments: Buffer[]) {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(segments.length);
  return Buffer.concat([count, ...segments]);
}

function outline(length: number, u = -11, v = -9, height = 12) {
  const a: Vec2 = [u, v], b: Vec2 = [u + length, v], c: Vec2 = [u + length, v + height], d: Vec2 = [u, v + height];
  return [line(a, b), line(c, d), line(c, b), line(d, a)];
}

function panel(path: Buffer[], length: number, ...overrides: NativeNode[]) {
  const fields = [field('Type', 4002), field('Bent', false), field('Thick', 4),
    field('InterlayerThickness', 0), field('BentContour', contour(...path)), field('Contour', contour(...outline(length)))];
  return field('Obj', undefined, [...fields.filter(base => overrides.every(override => override.name !== base.name)), ...overrides]);
}

const path = [line([0, 0], [40, 0]), arc([40, -20], [40, 0], [60, -20], true)];
const length = 40 + 10 * Math.PI;
const unitFrame: Frame = { origin: [0, 0, 0], rotation: identity };
const budgets = (): B3dMeshBudget => ({ triangles: 4096, edgeSegments: 4096, bytes: 1024 * 1024 });

function nearPoint(actual: readonly number[], expected: readonly number[], digits = 7) {
  actual.forEach((value, axis) => expect(value).toBeCloseTo(expected[axis], digits));
}

describe('Опорная поверхность гиба B3D', () => {
  it('строит линию и дугу по часовой стрелке, сохраняет смещение и выводит только границу поверхности', () => {
    const world: Frame = { origin: [5, 12, 30], rotation: [1, 0, 0, 0] };
    const remaining = budgets();
    const source = panel(path, length, field('BentDirection', 1));
    const { primitives: [surface], edges, boundsMm } = readB3dBendSurface(source, world, remaining);
    nearPoint(boundsMm.min, [5, 9, 30]);
    nearPoint(boundsMm.max, [65, 21, 50]);

    const triangles = surface.positions.length / 9;
    expect(triangles % 2).toBe(0);
    expect(triangles).toBeGreaterThan(4);
    expect(surface.normals).toHaveLength(surface.positions.length);
    expect(surface.uv).toHaveLength(6 * triangles);
    const railSegments = edges.length / 6;
    expect(railSegments).toBe(triangles + 2);
    expect(remaining).toEqual({ triangles: 4096 - triangles, edgeSegments: 4096 - railSegments,
      bytes: 1024 * 1024 - (96 * triangles + 24 * railSegments) });

    for (let at = 0; at < surface.positions.length; at += 3) {
      const [x, y, z] = surface.positions.subarray(at, at + 3);
      const [nx, ny, nz] = surface.normals.subarray(at, at + 3);
      expect([-0.009, 0.003].some(v => Math.abs(v - y) < 1e-8)).toBe(true);
      if (x <= 0.04000001) {
        expect(z).toBeCloseTo(0, 8);
        nearPoint([nx, ny, nz], [0, 0, 1]);
      } else {
        const radial = [x - 0.04, z + 0.02] as const;
        const radius = Math.hypot(...radial);
        expect(radius).toBeCloseTo(0.02, 7);
        nearPoint([nx, ny, nz], [radial[0] / radius, 0, radial[1] / radius], 5);
      }
    }

    const endEdges = [];
    for (let at = 0; at < edges.length; at += 6) {
      const [ax, ay, az, bx, by, bz] = edges.subarray(at, at + 6);
      if (ay !== by) {
        nearPoint([ax, az], [bx, bz]);
        endEdges.push([ax, az]);
      }
    }
    expect(endEdges).toHaveLength(2);
    expect(endEdges.some(([x, z]) => Math.abs(x) < 1e-8 && Math.abs(z) < 1e-8)).toBe(true);
    expect(endEdges.some(([x, z]) => Math.abs(x - .06) < 1e-8 && Math.abs(z + .02) < 1e-8)).toBe(true);
  });

  it('учитывает внутренний экстремум дуги при наклоненной оси и ограничивает ошибку сетки', () => {
    const quarter = arc([0, 0], [20, 0], [0, 20], false);
    const halfAngle = Math.PI / 8;
    const world: Frame = { origin: [100, 200, 300], rotation: [0, 0, Math.sin(halfAngle), Math.cos(halfAngle)] };
    const source = panel([quarter], Math.PI * 10);
    const { boundsMm, primitives: [surface] } = readB3dBendSurface(source, world, budgets());
    nearPoint(boundsMm.min, [100 - 3 * Math.SQRT1_2, 200 - 9 * Math.SQRT1_2, 300]);
    nearPoint(boundsMm.max, [100 + 29 * Math.SQRT1_2, 200 + 23 * Math.SQRT1_2, 320]);

    const twist: Frame = { origin: [100, 200, 300], rotation: [0, Math.sin(halfAngle), 0, Math.cos(halfAngle)] };
    const oblique = readB3dBendSurface(source, twist, budgets());
    nearPoint(oblique.boundsMm.min, [100 + 20 * Math.SQRT1_2, 191, 300 - 20 * Math.SQRT1_2]);
    nearPoint(oblique.boundsMm.max, [120, 203, 300 + 20 * Math.SQRT1_2]);
    const positions = oblique.primitives[0].positions;
    let maxX = -Infinity;
    for (let at = 0; at < positions.length; at += 3) {
      const point = [positions[at], positions[at + 1], positions[at + 2]].map(m => m * 1000) as Vec3;
      maxX = Math.max(maxX, framePoint(twist, point)[0]);
    }
    expect(maxX).toBeGreaterThanOrEqual(119.96);
    expect([...surface.normals, ...surface.uv].every(Number.isFinite)).toBe(true);
  });

  it('сверяет ширину развёртки и четыре разные стороны прямоугольника без привязки к их порядку', () => {
    const width = length + 0.000025;
    expect(readB3dBendSurface(panel(path, width), unitFrame, budgets()).primitives).toHaveLength(1);
    expect(() => readB3dBendSurface(panel(path, length + 1), unitFrame, budgets())).toThrow(/развёртк/iu);
    const [a, b, c] = outline(length);
    const broken = panel(path, length, field('Contour', contour(a, b, c, a)));
    expect(() => readB3dBendSurface(broken, unitFrame, budgets())).toThrow(/развёртк/iu);
  });

  it.each([
    ['разрыв', [line([-1, 0], [39, 0]), path[1]], length],
    ['скачок касательной', [line([40, 40], [40, 0]), path[1]], length],
    ['повтор конца', [arc([0, 0], [20, 0], [20, 0], false)], 40 * Math.PI],
    ['неизвестный тип', [segment(0x55, [0, 0, 5, 5])], 5],
    ['бесконечная координата', [line([0, 0], [Infinity, 0])], length],
  ] as const)('отклоняет повреждённую траекторию «%s»', (_label, route, width) => {
    const remaining = budgets();
    expect(() => readB3dBendSurface(panel([...route], width), unitFrame, remaining)).toThrow(/Проверка B3D/u);
    expect(remaining).toEqual(budgets());
  });

  it('отклоняет самопересечение гладкой траектории', () => {
    const loop = [
      line([0, 0], [40, 0]), arc([40, 20], [40, 0], [60, 20], false),
      line([60, 20], [60, 40]), arc([40, 40], [60, 40], [40, 60], false),
      line([40, 60], [10, 60]), arc([10, 40], [10, 60], [-10, 40], false),
      line([-10, 40], [-10, -20]), arc([0, -20], [-10, -20], [0, -30], false),
      line([0, -30], [10, -30]), arc([10, -15], [10, -30], [25, -15], false),
      line([25, -15], [25, 10]),
    ];
    const remaining = budgets();
    expect(() => readB3dBendSurface(panel(loop, 185 + 42.5 * Math.PI), unitFrame, remaining)).toThrow(/пересекает/iu);
    expect(remaining).toEqual(budgets());
  });

  it('отклоняет дополнительные данные в записи траектории', () => {
    const bytes = Buffer.concat([contour(...path), Buffer.alloc(8)]);
    const source = panel(path, length, field('BentContour', bytes));
    expect(() => readB3dBendSurface(source, unitFrame, budgets())).toThrow(/лишние данные BentContour/u);
  });

  it('проверяет флаги, толщину и отсутствие обработок', () => {
    const broken = [field('Bent', true), field('BentDirection', 9), field('InterlayerThickness', 1), field('Thick', 0),
      field('Cuts', undefined, [field('Cut')]), field('Butts', undefined, [field('Butt')]),
      field('Holes', undefined, [field('Hole')]), field('Type', 3001)];
    for (const override of broken) {
      expect(() => readB3dBendSurface(panel(path, length, override), unitFrame, budgets())).toThrow(/Проверка B3D/u);
    }
    expect(() => readB3dBendSurface(panel(path, length), { ...unitFrame, origin: [Infinity, 0, 0] }, budgets()))
      .toThrow(/Проверка B3D/u);
  });

  it('проверяет все счётчики до расхода лимита', () => {
    for (const key of ['triangles', 'edgeSegments', 'bytes'] as const) {
      const remaining = { ...budgets(), [key]: 1 };
      expect(() => readB3dBendSurface(panel(path, length), unitFrame, remaining)).toThrow(/лимит/iu);
      expect(remaining).toEqual({ ...budgets(), [key]: 1 });
    }
  });
});
