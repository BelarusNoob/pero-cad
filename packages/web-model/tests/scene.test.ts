import { describe, expect, it } from 'vitest';
import {
  compileWebModel,
  demoWebSpec,
  webSpecSchema,
  changeWebMaterial,
} from '../src/index.js';
import { compileScene } from '../src/scene.js';
import { area } from '../src/contours.js';
import type { ScenePanel } from '../src/spec.js';

function meshPositions(file: Buffer, id: string) {
  const end = 20 + file.readUInt32LE(12),
    json = JSON.parse(file.toString('utf8', 20, end));
  const node = json.nodes.find(
    (n: { extras?: { partId?: string } }) => n.extras?.partId === id,
  );
  expect(node).toBeDefined();
  const accessor =
    json.accessors[json.meshes[node.mesh].primitives[0].attributes.POSITION];
  const offset = end + 8 + json.bufferViews[accessor.bufferView].byteOffset;
  return Array.from({ length: accessor.count }, (_, i) =>
    [0, 1, 2].map((j) => file.readFloatLE(offset + (i * 3 + j) * 4) * 1000),
  );
}
describe('Один набор деталей для B3D, GLB и ведомости', () => {
  it('объединяет обе линии кухни, оставляет вырезы и открывает левое плечо внутрь', () => {
    const model = compileWebModel(demoWebSpec()),
      tops = model.scene.panels.filter((p) => p.role === 'countertop');
    expect(tops).toHaveLength(2);
    const main = tops.find((p) => p.moduleId === 'worktop-main')!;
    expect(main.contours).toHaveLength(3);
    expect(
      model.scene.panels.find((p) => p.id === 'sink/top')?.contours,
    ).toHaveLength(2);
    expect(
      model.scene.panels.find((p) => p.id === 'base/top')?.contours,
    ).toHaveLength(2);
    expect(Math.abs(area(main.contours![0]))).toBe(2150 * 580);
    expect(main.contours!.slice(1).every((l) => area(l) < 0)).toBe(true);
    const door = model.scene.panels.find(
      (p) => p.moduleId === 'return-a' && p.role === 'front',
    )!;
    expect(door.plane).toBe('yz');
    expect(door.max[0]).toBe(565);
    expect(model.estimate.partCount).toBe(model.scene.panels.length);
    expect(model.scene.bounds).toEqual({
      min: [0, 0, -1150],
      max: [2750, 2350, 580],
    });
  });
  it('обнаруживает наложение модулей и разрыв общего цоколя до записи файлов', () => {
    const original = demoWebSpec();
    original.modules[1].x = 860;
    expect(() => compileScene(original)).toThrow(/Пересекаются корпуса/);
    original.modules[1].x = 910;
    original.modules[2].x = 1570;
    original.modules[3].x = 2170;
    expect(() => compileScene(original)).toThrow(/непрерывного прямого ряда/);
  });
  it('строит радиусную панель с отверстиями из развёртки без плоской хорды вместо фасада', () => {
    const spec = webSpecSchema.parse({
      version: 1,
      name: 'Радиусный фасад',
      panels: [
        {
          id: 'fascia',
          name: 'Дуга',
          plane: 'xy',
          uSize: 300,
          vSize: 140,
          thickness: 8,
          materialId: 'front-oak',
          bend: { outerRadius: 200, startDegrees: 0, arcDegrees: 90 },
          holes: [{ face: 'min', center: [90, 64], diameter: 8, depth: 5 }],
        },
      ],
    });
    const model = compileWebModel(spec),
      points = meshPositions(model.glb, 'fascia/panel');
    expect(points.length).toBeGreaterThan(300);
    expect(
      points.some(([x, , z]) => x > 130 && x < 155 && z > 130 && z < 155),
    ).toBe(true);
    expect(model.scene.bounds.max).toEqual([200, 140, 200]);
    for (const [x, , z] of points) {
      const r = Math.hypot(x, z);
      expect(r).toBeGreaterThan(191.98);
      expect(r).toBeLessThan(200.02);
    }
  });
  it('сохраняет все 32 обработки и реальные положения полного библиотечного изделия', () => {
    const spec = webSpecSchema.parse({
      version: 1,
      name: 'Тумба',
      assemblies: [{ id: 't', name: 'Ø430', template: 'round-drawer-430' }],
    });
    const initial = compileWebModel(spec);
    expect(initial.scene.panels).toHaveLength(42);
    expect(initial.scene.solids).toHaveLength(38);
    expect(initial.scene.groups).toHaveLength(25);
    expect(initial.scene.panels.reduce((n, p) => n + p.holes.length, 0)).toBe(
      32,
    );
    const positions = (p: ScenePanel) => meshPositions(initial.glb, p.id);
    const elements = initial.scene.panels.filter((p) => p.frame || p.bend);
    for (const panel of elements) {
      const points = positions(panel);
      expect(points.length).toBeGreaterThan(0);
      for (let axis = 0; axis < 3; axis++) {
        const a = points.map((p) => p[axis]);
        expect(Math.min(...a)).toBeGreaterThanOrEqual(panel.min[axis] - 0.17);
        expect(Math.max(...a)).toBeLessThanOrEqual(panel.max[axis] + 0.17);
      }
    }
    const toned = compileWebModel(
      changeWebMaterial(spec, 'reference-oak', 'tone-oak-smoked'),
    );
    expect(toned.scene.panels.map((p) => [p.min, p.max])).toEqual(
      initial.scene.panels.map((p) => [p.min, p.max]),
    );
    expect(
      toned.scene.panels.some((p) => p.materialId === 'tone-oak-smoked'),
    ).toBe(true);
    spec.assemblies![0].configuration = 'open';
    const moved = compileScene(spec);
    expect(moved.bounds.min[2]).toBeLessThan(initial.scene.bounds.min[2] - 79);
    expect(moved.panels.map((p) => p.id)).toEqual(
      initial.scene.panels.map((p) => p.id),
    );
  });
});
