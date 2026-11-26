import { describe, expect, it } from 'vitest';
import { Ray, Triangle, Vector3 } from 'three';
import { cutDrawerEdgeNotch } from '../src/drawer-edge-notch.js';
import { makeGlb } from '../src/glb.js';
import { readGlbTriangles } from '../src/glb-artifact.js';
import { addPhotoCasters } from '../src/photo-casters.js';
import { compileScene } from '../src/scene.js';
import { freePanelSchema, webSpecSchema } from '../src/spec.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

describe('Геометрия выемки и роликовых опор', () => {
  it('делает сквозную выемку с заданным расположением и оставляет исходные детали панели', () => {
    const panel = freePanelSchema.parse({ id: 'drawer', name: 'Фасад', plane: 'xy',
      materialId: 'front-sage', uSize: 320, vSize: 144, thickness: 18, role: 'drawer-front' });
    const notch = cutDrawerEdgeNotch(panel, { widthMm: 100, dropMm: 17, centerMm: 158 });
    expect(notch.contours?.[0].filter(segment => segment.type === 'arc')).toHaveLength(4);
    const spec = webSpecSchema.parse({ version: 1, name: 'Проверка выемки', modules: [], panels: [notch] });
    const scene = compileScene(spec), glb = makeGlb(scene);
    const hits = (x: number, y: number) => {
      const ray = new Ray(new Vector3(x, y, -20), new Vector3(0, 0, 1));
      for (const { triangle } of readGlbTriangles(glb)) {
        const face = new Triangle(...triangle.map(point => new Vector3(...point)) as [Vector3, Vector3, Vector3]);
        if (ray.intersectTriangle(face.a, face.b, face.c, false, new Vector3())) return true;
      }
      return false;
    };
    expect(hits(158, 127.2)).toBe(false);
    expect(hits(158, 126.8)).toBe(true);
    expect(hits(106, 143.8)).toBe(true);
    expect(hits(210, 143.8)).toBe(true);
    expect(hits(110, 143.8)).toBe(false);
    expect(hits(206, 143.8)).toBe(false);
    if (hasB3dExporter) expect(() => verifyB3dParts(exportB3dBytesForTest(scene), scene)).not.toThrow();
    expect(() => cutDrawerEdgeNotch(panel, { widthMm: 40, dropMm: 136 })).toThrow(/не оставляет опору/u);
  });

  it.each([0, 90] as const)('ставит четыре физические опоры в уровень пола при повороте %s°', yaw => {
    const spec = webSpecSchema.parse({ version: 1, name: 'Тумба на роликах',
      modules: [{ id: 'body', name: 'Корпус', width: 360, height: 700, depth: 580, y: 60, yaw, drawers: 5 }] });
    const before = compileScene(spec);
    const mounted = addPhotoCasters(spec, before, [{ moduleId: 'body', height: 60 }]);
    const scene = compileScene(mounted);
    const rollers = scene.solids?.filter(part => part.materialId === 'component-caster-tread') ?? [];
    expect(rollers).toHaveLength(8);
    expect(rollers.every(wheel => Math.abs(wheel.min[1]) < 1e-6)).toBe(true);
    const plates = scene.solids!.filter(part => part.name === 'Монтажная пластина роликовой опоры');
    expect(plates.map(plate => Math.round(plate.max[1]))).toEqual([60, 60, 60, 60]);
    expect(scene.bounds.min[1]).toBeCloseTo(0);
    expect(scene.bounds.max[1]).toBeCloseTo(760);
    expect(scene.panels).toEqual(before.panels);
    expect(scene.motions).toEqual(before.motions);
    expect(() => verifyGlbParts(makeGlb(scene), scene)).not.toThrow();
    if (hasB3dExporter) expect(() => verifyB3dParts(exportB3dBytesForTest(scene), scene)).not.toThrow();
  });
});
