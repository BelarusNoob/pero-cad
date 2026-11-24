import { Ray, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { framePoint } from '../src/frames.js';
import { compileWebModel, webSpecSchema } from '../src/index.js';
import { setLibraryHandlePlacement } from '../src/library.js';
import { compileScene } from '../src/scene.js';
import type { Scene, Vec3 } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const id = 'round';
const placement: Vec3 = [125, 40, -215];
const scoped = (part: string) => id + '~' + part;
const movement = (configuration: 'closed' | 'open') => configuration === 'open' ? -80 : 0;
const part = (scene: Scene, name: string) => scene.panels.find((p) => p.id === scoped(name))!;
const assembly = (configuration: 'closed' | 'open') => webSpecSchema.parse({
  version: 1,
  name: 'Тумба',
  assemblies: [{
    id, name: 'Круглая тумба', template: 'round-drawer-430', configuration,
    x: placement[0], y: placement[1], z: placement[2],
  }],
});
const changed = ['fascia', 'handle.foot', 'handle.transition', 'handle.grip',
  'handle_bolt_8.shaft', 'handle_bolt_8.head', 'handle_bolt_20.shaft', 'handle_bolt_20.head'].map(scoped);

function near(actual: Vec3, expected: Vec3) {
  for (let i = 0; i < 3; i++) expect(actual[i]).toBeCloseTo(expected[i], 8);
}

function meshPoints(glb: Buffer, partId: string) {
  const end = 20 + glb.readUInt32LE(12);
  const doc = JSON.parse(glb.toString('utf8', 20, end));
  const node = doc.nodes.find((n: { extras?: { partId?: string } }) => n.extras?.partId === partId);
  expect(node).toBeDefined();
  const shape = doc.meshes[node.mesh].primitives[0];
  const accessor = doc.accessors[shape.attributes.POSITION];
  const start = end + 8 + doc.bufferViews[accessor.bufferView].byteOffset + (accessor.byteOffset ?? 0);
  return Array.from({ length: accessor.count }, (_, i) => new Vector3(
    glb.readFloatLE(start + 12 * i) * 1000,
    glb.readFloatLE(start + 12 * i + 4) * 1000,
    glb.readFloatLE(start + 12 * i + 8) * 1000,
  ));
}

function fasciaHit(points: Vector3[], y: number, z: number, angle: number) {
  const radial = new Vector3(Math.cos(angle), 0, Math.sin(angle));
  const from = new Vector3(placement[0], y, z).addScaledVector(radial, 217);
  const ray = new Ray(from, radial.negate());
  const hit = new Vector3();
  let distance = Infinity;
  for (let i = 0; i < points.length; i += 3) {
    if (ray.intersectTriangle(points[i], points[i + 1], points[i + 2], false, hit))
      distance = Math.min(distance, hit.distanceTo(from));
  }
  return distance;
}

describe('Центрирование ручки библиотечной тумбы', () => {
  it('сохраняет JSON архива, выбор экземпляра, отделку и повторное применение', () => {
    const archived = assembly('closed');
    const original = JSON.stringify(archived);
    expect(archived.assemblies?.[0]).not.toHaveProperty('handlePlacement');
    expect(() => setLibraryHandlePlacement(archived, 'other', 'centered')).toThrow(/экземпляр круглой тумбы/);
    const edited = webSpecSchema.parse(setLibraryHandlePlacement(archived, id, 'centered'));
    expect(edited.assemblies?.[0]).toMatchObject({ id, configuration: 'closed', handlePlacement: 'centered' });
    expect(JSON.stringify(archived)).toBe(original);
    expect(setLibraryHandlePlacement(edited, id, 'centered')).toBe(edited);
    expect(compileScene(setLibraryHandlePlacement(edited, id, 'original'))).toEqual(compileScene(archived));
  });

  for (const configuration of ['closed', 'open'] as const) {
    it(`переносит узел, присадку и реальные треугольники GLB в позе ${configuration}`, () => {
      const originalSpec = assembly(configuration);
      const original = compileScene(originalSpec);
      const { scene, glb } = compileWebModel(setLibraryHandlePlacement(originalSpec, id, 'centered'));
      expect(scene.panels).toHaveLength(42);
      expect(scene.solids).toHaveLength(38);
      expect(scene.groups).toEqual(original.groups);
      expect(scene.motions).toEqual(original.motions);
      expect(scene.motionWarnings ?? []).toEqual([]);
      const oldParts = [...original.panels, ...original.solids!], newParts = [...scene.panels, ...scene.solids!];
      expect(newParts.map((p) => p.id)).toEqual(oldParts.map((p) => p.id));
      expect(newParts.filter((p) => !changed.includes(p.id))).toEqual(oldParts.filter((p) => !changed.includes(p.id)));

      const z = placement[2] + movement(configuration);
      const fascia = part(scene, 'fascia');
      const foot = part(scene, 'handle.foot');
      expect(fascia.holes.slice(2)).toEqual(part(original, 'fascia').holes.slice(2));
      expect(foot.holes).toEqual(part(original, 'handle.foot').holes);
      for (const [i, height] of [279, 291].entries()) {
        const hole = fascia.holes[i];
        expect(hole.center[0]).toBeCloseTo(214 * 110 * Math.PI / 180, 8);
        expect(hole.center[1]).toBe(height - 190);
        near(framePoint(foot.frame!, [9, height - 271, 0]), [placement[0], placement[1] + height, z - 214]);
        const bolt = scene.solids!.find((s) => s.id === scoped(`handle_bolt_${i === 0 ? 8 : 20}.shaft`))!;
        near(bolt.frame.origin, [placement[0], placement[1] + height, z - 202]);
        near(framePoint(bolt.frame, [0, 0, 24]), [placement[0], placement[1] + height, z - 226]);
      }
      const grip = meshPoints(glb, scoped('handle.grip'));
      expect(Math.min(...grip.map((p) => p.x))).toBeCloseTo(placement[0] - 9, 3);
      expect(Math.max(...grip.map((p) => p.x))).toBeCloseTo(placement[0] + 9, 3);
      const mesh = meshPoints(glb, fascia.id);
      const at = placement[1] + 279;
      expect(fasciaHit(mesh, at, z, -Math.PI / 2)).toBeGreaterThan(15);
      expect(fasciaHit(mesh, at, z, 256.8 * Math.PI / 180)).toBeLessThan(3.2);
    });
  }

  it.skipIf(!hasB3dExporter)(
    'передаёт центрированный узел и присадку в редактируемый B3D для обеих поз',
    () => {
      for (const configuration of ['closed', 'open'] as const) {
          const original = assembly(configuration);
          const spec = setLibraryHandlePlacement(original, id, 'centered');
          const before = exportB3dForTest(compileScene(original));
          const objects = exportB3dForTest(compileScene(spec));
          const labels = (native: typeof objects) => native.map((object) =>
            ['Type', 'Name', 'ID'].map((key) => child(object, key).value));
          expect(labels(objects)).toEqual(labels(before));
          expect(objects.filter((o) => child(o, 'Type').value === 4002)).toHaveLength(42);
          expect(objects.filter((o) => [2001, 2004].includes(child(o, 'Type').value as number))).toHaveLength(38);
          const find = (name: string) => objects.find((o) => child(o, 'Name').value === name)!;
          const z = placement[2] + movement(configuration);
          const location = child(find('handle.foot'), 'Trans');
          // Parent groups hold the instance placement and separate drawer translation.
          near(['X', 'Y', 'Z'].map((key) => child(location, key).value) as Vec3, [9, 271, -214]);
          const drawer = child(find('drawer_group'), 'Trans');
          near(['X', 'Y', 'Z'].map((key) => child(drawer, key).value) as Vec3, [placement[0], placement[1], z]);
          const cuts = child(find('fascia'), 'Cuts').children;
          const nativeBore = cuts.find((cut) => child(cut, 'Name').value === 'handle_wood_8')!;
          const circle = child(nativeBore, 'Trajectory').value as Buffer;
          expect(circle.readUInt8(4)).toBe(0x11);
          expect(circle.readDoubleLE(5)).toBeCloseTo(214 * 110 * Math.PI / 180, 8);
          expect(circle.readDoubleLE(13)).toBe(89);
          expect(circle.readDoubleLE(21)).toBe(2.25);
          expect(objects.flatMap((o) => child(o, 'Cuts')?.children ?? [])).toHaveLength(32);
      }
    },
  );
});
