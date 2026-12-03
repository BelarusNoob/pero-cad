import { describe, expect, it } from 'vitest';
import { readSolidGeometry } from '../src/b3d-import-geometry.js';
import { glbParts, glbTriangles, readGlbArtifact } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import type { NativeNode } from '../src/native-artifact.js';
import type { Frame, Scene, Solid, Vec2 } from '../src/spec.js';

const frame: Frame = { origin: [100, 200, 300], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] };
const normal = Math.SQRT1_2;
const budget = () => ({ segments: 500, triangles: 500, holeChecks: 500, contourChecks: 500 });
const node = (name: string, value?: NativeNode['value'], children: NativeNode[] = []): NativeNode => ({ name, value, children });

function rectangle() {
  const points: Vec2[] = [[0, 0], [30, 0], [30, 20], [0, 20]];
  const data = Buffer.alloc(4 + 33 * points.length);
  data.writeUInt32LE(points.length);
  for (const [index, point] of points.entries()) {
    const offset = 4 + 33 * index;
    data[offset] = 0x10;
    [...point, ...points[(index + 1) % points.length]].forEach((value, axis) => data.writeDoubleLE(value, offset + 1 + axis * 8));
  }
  return data;
}

function body(thickness: number, planes: NativeNode[] = []) {
  return node('Obj', undefined, [
    node('Type', 2004), node('Thickness', thickness), node('Contour', rectangle()), node('ClipPlanes', undefined, planes),
  ]);
}

function plane(x: number, y: number, z: number, d: number) {
  return node('', undefined, [node('x', x), node('y', y), node('z', z), node('d', d)]);
}

function caps(lower: number, upper: number) {
  return [plane(-normal, 0, normal, -lower * normal), plane(-normal, 0, -normal, upper * normal)];
}

function solid(id: string, shape: ReturnType<typeof readSolidGeometry>): Solid {
  return { ...shape, id, moduleId: 'm', name: id, materialId: 'metal' };
}

function view(solids: Solid[], doubleSided = false): Scene {
  return {
    name: 'Профили БАЗИС', units: 'mm', modules: [{ id: 'm', name: 'Изделие' }], panels: [], solids,
    materials: [{ id: 'metal', name: 'Профиль', color: '#b59a79', kind: 'component', thickness: 0, unit: 'шт',
      ...(doubleSided && { doubleSided: true as const }) }],
    bounds: { min: [0, 0, 0], max: [500, 500, 500] },
  };
}

function nearBounds(actual: Pick<Solid, 'min' | 'max'>, min: number[], max: number[]) {
  actual.min.forEach((value, axis) => expect(value).toBeCloseTo(min[axis], 4));
  actual.max.forEach((value, axis) => expect(value).toBeCloseTo(max[axis], 4));
}

function meshBounds(asset: ReturnType<typeof readGlbArtifact>, id: string): Pick<Solid, 'min' | 'max'> {
  const part = [...glbParts(asset)].find(mesh => mesh.id === id)!;
  const points = [...glbTriangles(asset, part)].flat();
  return {
    min: [0, 1, 2].map(axis => Math.min(...points.map(point => point[axis]))) as Solid['min'],
    max: [0, 1, 2].map(axis => Math.max(...points.map(point => point[axis]))) as Solid['max'],
  };
}

describe('профили выдавливания в расширенном B3D', () => {
  it('сохраняет старое положительное выдавливание и направление отрицательной глубины в локальной оси Z', () => {
    const positive = readSolidGeometry(body(40), 2004, frame, budget());
    nearBounds(positive, [100, 200, 270], [140, 220, 300]);
    expect(() => readSolidGeometry(body(-40), 2004, frame, budget())).toThrow(/высота экструзии/u);
    const negative = readSolidGeometry(body(-40), 2004, frame, budget(), '23.15');
    expect(negative.geometry).toMatchObject({ kind: 'extrusion', height: 40 });
    expect(negative.frame.rotation).toEqual(frame.rotation);
    negative.frame.origin.forEach((value, axis) => expect(value).toBeCloseTo([60, 200, 300][axis], 7));
    nearBounds(negative, [60, 200, 270], [100, 220, 300]);
    const glb = readGlbArtifact(makeGlb(view([solid('negative', negative)])));
    nearBounds(meshBounds(glb, 'negative'), [60, 200, 270], [100, 220, 300]);
  });

  it('сохраняет два наклонных торца в локальных координатах и отдельную сетку обрезанного профиля', () => {
    const cut = readSolidGeometry(body(80, caps(5, 75)), 2004, frame, budget(), '23.15');
    expect(cut).toMatchObject({ b3dExtrusionCaps: {
      lower: { slope: [1, 0], offset: 5 }, upper: { slope: [-1, 0], offset: 75 },
    } });
    nearBounds(cut, [105, 200, 270], [175, 220, 300]);
    const uncut = readSolidGeometry(body(80), 2004, frame, budget(), '23.15');
    expect(cut.geometry).toEqual(uncut.geometry);
    const glb = readGlbArtifact(makeGlb(view([solid('cut', cut), solid('uncut', uncut)])));
    nearBounds(meshBounds(glb, 'cut'), [105, 200, 270], [175, 220, 300]);
    nearBounds(meshBounds(glb, 'uncut'), [100, 200, 270], [180, 220, 300]);
    const cutPart = [...glbParts(glb)].find(part => part.id === 'cut')!;
    const triangles = [...glbTriangles(glb, cutPart)];
    expect(triangles).toHaveLength(12);
    expect(triangles.flat().some(([x, y, z]) => Math.abs(x - 135) < .001 && Math.abs(y - 220) < .001 && Math.abs(z - 270) < .001))
      .toBe(true);
  });

  it('ограничивает погрешность на торцах и отклоняет неоднозначные плоскости или выступающие пределы', () => {
    const rounded = readSolidGeometry(body(80, caps(-0.000015, 80.000015)), 2004, frame, budget(), '23.15');
    const glb = readGlbArtifact(makeGlb(view([solid('rounded', rounded)])));
    nearBounds(meshBounds(glb, 'rounded'), [100, 200, 270], [180, 220, 300]);
    expect(() => readSolidGeometry(body(80, caps(5, 75)), 2004, frame, budget())).toThrow(/плоскост/u);
    for (const invalid of [caps(-1, 80), caps(30, 40), [plane(-normal, 0.1, normal, 0), caps(5, 75)[1]], [caps(5, 75)[0]]]) {
      expect(() => readSolidGeometry(body(80, invalid), 2004, frame, budget(), '23.15')).toThrow(/плоскост/u);
    }
  });

  it('включает двусторонний материал по явному признаку поверхности', () => {
    const item = solid('reference', readSolidGeometry(body(18), 2004, frame, budget()));
    expect(readGlbArtifact(makeGlb(view([item]))).doc.materials[0]).not.toHaveProperty('doubleSided');
    expect(readGlbArtifact(makeGlb(view([item], true))).doc.materials[0]).toHaveProperty('doubleSided', true);
  });
});
