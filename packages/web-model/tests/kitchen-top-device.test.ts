import { describe, expect, it } from 'vitest';
import { area, roundedRect } from '../src/contours.js';
import { compileWebModel } from '../src/index.js';
import { buildKitchenLayout } from '../src/kitchen-layout.js';
import type { Solid, Vec3 } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const opening = { x: 170, z: 120, width: 560, depth: 400, radius: 10 };

function fixture(yaw: 0 | 90, options: {
  kind?: 'sink' | 'cooktop'; width?: number; depth?: number; height?: number; radius?: number; shelves?: number; drawers?: number; faucet?:boolean;
} = {}) {
  const { kind = 'sink', width = 560, depth = 400, height = kind === 'sink' ? 220 : 55,
    radius = opening.radius, shelves, drawers } = options;
  return buildKitchenLayout({ name: 'Монтаж техники', plans: [
    { id: 'base', name: 'Нижний ряд', kind: 'lower', purpose: 'Монтаж техники', origin: [200, 0, 100], yaw,
      length: 900, depth: 620, height: 720 },
  ] }, [{ runId: 'base', plinth: 100, worktop: { materialId: 'worktop-quartz-light-20', thickness: 20 }, modules: [
    { id: 'device', name: 'Монтажная тумба', kind: kind === 'sink' ? 'sink' : 'doors', width: 900, shelves, drawers,
      equipment: { kind, width, depth, height, cutout: { ...opening, radius },...(options.faucet&&{faucet:'arched-dark'}) } },
  ] }]);
}

function extrusion(solid: Solid) {
  if (solid.geometry.kind !== 'extrusion') throw new Error(`Expected extrusion for ${solid.id}`);
  return solid.geometry;
}

function closeBounds(solid: Solid, min: Vec3, max: Vec3) {
  for (const [i, bound] of min.entries()) expect(solid.min[i]).toBeCloseTo(bound, 6);
  for (const [i, bound] of max.entries()) expect(solid.max[i]).toBeCloseTo(bound, 6);
}

function expectGltfMeshes(glb: Buffer, parts: Solid[]) {
  const doc = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12))) as {
    nodes: Array<{ extras?: { partId?: string }; mesh?: number }>;
    meshes: Array<{ primitives: Array<{ attributes: { POSITION: number } }> }>;
    accessors: Array<{ count: number }>;
  };
  for (const part of parts) {
    const node = doc.nodes.find(n => n.extras?.partId === part.id);
    expect(node?.mesh, part.id).toBeDefined();
    const [primitive] = doc.meshes[node!.mesh!].primitives;
    expect(doc.accessors[primitive.attributes.POSITION].count, part.id).toBeGreaterThanOrEqual(3);
  }
}

describe('Монтаж мойки и варочной панели', () => {
  it.each([0,90] as const)('ставит наблюдаемый смеситель на столешницу с изливом над той же чашей при yaw %d',yaw=>{
    const {spec}=fixture(yaw,{faucet:true});
    const {scene,glb}=compileWebModel(spec);
    const tap=scene.solids!.find(part=>part.role==='kitchen-faucet')!;
    const bowl=scene.solids!.find(part=>part.id.endsWith('-walls/solid'))!;
    expect(tap.groupId).toBe(bowl.groupId);
    expect(tap.min[1]).toBeCloseTo(720,5);
    expect(tap.max[1]-tap.min[1]).toBeCloseTo(278,5);
    expect(extrusion(tap).contours[0].filter(segment=>segment.type==='arc')).toHaveLength(2);
    for(const axis of [0,2])expect(Math.min(tap.max[axis],bowl.max[axis])-Math.max(tap.min[axis],bowl.min[axis])).toBeGreaterThan(9);
    expectGltfMeshes(glb,[tap]);
  });

  it.each([0, 90] as const)('сохраняет вырез, стенки и дно мойки заподлицо при yaw %d', yaw => {
    const { spec, text } = fixture(yaw, { shelves: 1 });
    const { scene, glb } = compileWebModel(spec);
    expect(spec.modules[0].worktopOpenings).toEqual([opening]);
    expect(text).toContain('монтаж заподлицо');
    expect(text).toContain('без выступающей отбортовки');

    const cutLayers = scene.panels.filter(p => p.role === 'top' || p.role === 'countertop');
    expect(cutLayers).toHaveLength(2);
    for (const panel of cutLayers) {
      expect(panel.contours).toHaveLength(2);
      expect(Math.abs(area(panel.contours![1]))).toBeCloseTo(area(roundedRect(560, 400, 10)), 6);
    }
    const parts = scene.solids!.filter(s => s.role === 'appliance-envelope');
    expect(parts.map(p => p.id)).toEqual(['base-device-device-walls/solid', 'base-device-device-floor/solid']);
    const [walls, floor] = parts;
    expect(extrusion(walls).contours.map(path => path.length)).toEqual([8, 8]);
    expect(extrusion(floor).contours).toHaveLength(1);
    const [x0, x1, z0, z1] = yaw === 0 ? [370, 930, 220, 620] : [320, 720, -630, -70];
    closeBounds(walls, [x0, 501.5, z0], [x1, 720, z1]);
    closeBounds(floor, [x0, 500, z0], [x1, 501.5, z1]);
    const shelf = scene.panels.find(p => p.role === 'shelf');
    expect(shelf?.max[1]).toBeLessThan(floor.min[1]);
    expectGltfMeshes(glb, parts);
  });

  it.each([{ width: 560.6, depth: 402.8, radius: 10 }, { width: 560.6, depth: 402.8, radius: 0 }])(
    'строит вложенный бортик при неравных припусках и радиусе $radius', options => {
      const { spec } = fixture(90, options);
      const { scene, glb } = compileWebModel(spec);
      expect(spec.modules[0].worktopOpenings).toEqual([{ ...opening, radius: options.radius }]);
      const rim = scene.solids!.find(s => s.id.endsWith('-rim/solid'))!;
      const { contours } = extrusion(rim);
      expect(contours.map(path => path.length)).toEqual(options.radius ? [8, 8] : [4, 4]);
      expect(area(contours[0]) - area(contours[1])).toBeCloseTo(options.width * options.depth - 560 * 400, 6);
      closeBounds(rim, [318.6, 720, -630.3], [721.4, 722, -69.7]);
      expectGltfMeshes(glb, [rim]);
    },
  );

  it.each([{ width: 560.8, depth: 400 }, { width: 560, depth: 400.8 }])(
    'разделяет бортик с совпадающими сторонами при внешнем размере $width × $depth', options => {
      const { spec, text } = fixture(0, options);
      const { scene, glb } = compileWebModel(spec);
      const strips = scene.solids!.filter(s => /-rim-[12]\/solid$/.test(s.id));
      expect(strips).toHaveLength(2);
      expect(text).toContain('две опорные полосы');
      for (const strip of strips) {
        expect(extrusion(strip).contours).toHaveLength(1);
        const [path] = extrusion(strip).contours;
        expect(path.filter(s => s.type === 'arc')).toHaveLength(4);
        expect(Math.abs(area(path))).toBeCloseTo((options.width * options.depth - 560 * 400) / 2, 6);
      }
      expectGltfMeshes(glb, strips);
    },
  );

  it('сохраняет плоскую варочную панель и её корпус в заданной высоте', () => {
    const { spec, text } = fixture(90, { kind: 'cooktop', radius: 0, shelves: 1 });
    const { scene, glb } = compileWebModel(spec);
    const parts = scene.solids!.filter(s => s.role === 'appliance-envelope');
    const [glass, housing, ...zones] = parts;
    expect(text).toContain('монтаж заподлицо');
    expect(spec.modules[0].worktopOpenings).toEqual([{ ...opening, radius: 0 }]);
    expect(extrusion(glass).contours[0].map(s => s.type)).toEqual(['line', 'line', 'line', 'line']);
    closeBounds(glass, [320, 716, -630], [720, 719.75, -70]);
    closeBounds(housing, [322, 665, -628], [718, 716, -72]);
    expect(zones).toHaveLength(4);
    for (const zone of zones) expect(zone.max[1]).toBeCloseTo(720, 6);
    expectGltfMeshes(glb, parts);
  });

  it('указывает тумбу при невозможном габарите, вырезе, пересечении с полкой и ящике', () => {
    const fail = (options: Parameters<typeof fixture>[1], message: string) => {
      expect(() => fixture(90, options)).toThrow(expect.objectContaining({
        code: 'MODEL_INVALID', runId: 'base', message: expect.stringContaining(`Монтажная тумба${message}`),
      }));
    };
    fail({ width: 559 }, ' · Мойка — наружный габарит');
    fail({ radius: 200.01 }, ' — монтажный вырез');
    fail({ shelves: 1, height: 380 }, ' · Мойка — чаша пересекает полку');
    fail({ drawers: 1 }, ' — вырез и пространство под техникой');
  });

  it.skipIf(!hasB3dExporter)('сохраняет соответствующие B3D-экструзии и вырезы при нативном экспорте', () => {
    for (const [yaw, options] of [
      [0, { shelves: 1 }], [90, { shelves: 1 }],
      [90, { width: 560.6, depth: 402.8, radius: 0 }], [0, { width: 560.6, depth: 402.8 }],
      [90, { width: 560.8 }], [90, { depth: 400.8 }], [90, { kind: 'cooktop', radius: 0 }],
    ] as const) {
      const { scene } = compileWebModel(fixture(yaw, options).spec);
      const objects = exportB3dForTest(scene);
      for (const panel of scene.panels.filter(p => p.role === 'top' || p.role === 'countertop')) {
        const native = objects.find(o => child(o, 'Name')?.value === panel.name);
        expect(native, panel.name).toBeDefined();
        expect((child(native!, 'Contour').value as Buffer).readUInt32LE(0))
          .toBe(4 + (panel.contours?.[1].length ?? 0));
      }
      for (const part of scene.solids!.filter(s => s.role === 'appliance-envelope')) {
        const native = objects.find(o => child(o, 'Name')?.value === part.name);
        expect(native, part.name).toBeDefined();
        expect(child(native!, 'Type').value).toBe(2004);
        const { height, contours } = extrusion(part);
        expect(child(native!, 'Thickness').value).toBeCloseTo(height, 6);
        expect((child(native!, 'Contour').value as Buffer).readUInt32LE(0))
          .toBe(contours.reduce((n, ring) => n + ring.length, 0));
      }
    }
  });
});
