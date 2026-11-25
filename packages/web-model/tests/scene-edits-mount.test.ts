import { describe, expect, it } from 'vitest';
import { Box3, Matrix4, Quaternion, Vector3 } from 'three';
import { framePoint } from '../src/frames.js';
import { compileWebModel, webSpecSchema } from '../src/index.js';
import { setLibraryHandlePlacement } from '../src/library.js';
import { applySceneEdits } from '../src/scene-edits.js';
import type { SceneEdit } from '../src/scene-edits-schema.js';
import { compileScene } from '../src/scene.js';
import type { Scene, Vec3 } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const group = (id: string) => ({ kind: 'group' as const, id });
const part = (id: string) => ({ kind: 'part' as const, id });
const panel = (scene: Scene, id: string) => scene.panels.find((p) => p.id === id)!;
const solid = (scene: Scene, id: string) => scene.solids!.find((s) => s.id === id)!;

function near(actual: Vec3, expected: Vec3) {
  for (let axis = 0; axis < 3; axis++) expect(actual[axis]).toBeCloseTo(expected[axis], 7);
}

function worldVertices(glb: Buffer, partId: string) {
  const jsonEnd = 20 + glb.readUInt32LE(12);
  const doc = JSON.parse(glb.toString('utf8', 20, jsonEnd));
  let index = doc.nodes.findIndex((node: { extras?: { partId?: string } }) => node.extras?.partId === partId);
  const mesh = doc.meshes[doc.nodes[index].mesh];
  const world = new Matrix4();
  while (index >= 0) {
    const node = doc.nodes[index];
    const local = node.matrix ? new Matrix4().fromArray(node.matrix) : new Matrix4().compose(
      new Vector3(...(node.translation ?? [0, 0, 0])), new Quaternion(...(node.rotation ?? [0, 0, 0, 1])),
      new Vector3(...(node.scale ?? [1, 1, 1])),
    );
    world.premultiply(local);
    index = doc.nodes.findIndex((parent: { children?: number[] }) => parent.children?.includes(index));
  }
  return mesh.primitives.flatMap((primitive: { attributes: { POSITION: number } }) => {
    const accessor = doc.accessors[primitive.attributes.POSITION];
    const start = jsonEnd + 8 + doc.bufferViews[accessor.bufferView].byteOffset;
    return Array.from({ length: accessor.count }, (_, vertex) => {
      const offset = start + vertex * 12;
      return new Vector3(glb.readFloatLE(offset), glb.readFloatLE(offset + 4), glb.readFloatLE(offset + 8))
        .applyMatrix4(world).multiplyScalar(1000);
    });
  }) as Vector3[];
}

const fixture = webSpecSchema.parse({
  version: 1,
  name: 'Крепление к повёрнутой панели',
  groups: [{ id: 'door', name: 'Створка' }, { id: 'pull', name: 'Ручка', parentId: 'door' }],
  panels: [{
    id: 'host', name: 'Основание', groupId: 'door', x: 300, y: 100, z: 0,
    plane: 'xy', rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], uSize: 240, vSize: 150,
    thickness: 18, materialId: 'board-oak',
    holes: [50, 130, 160].map((u) => ({ center: [u, u === 160 ? 85 : 70], diameter: 5, depth: 18, face: 'max' })),
  }],
  solids: [
    ...[50, 130].map((v, i) => ({
      id: `mount-${i}`, name: `Опора ${i}`, groupId: 'pull', x: 230, y: 100 + v, z: 18,
      materialId: 'metal-brass', geometry: { kind: 'revolution', bottomRadius: 3, topRadius: 3, height: 12 },
    })),
    { id: 'bolt', name: 'Винт', groupId: 'door', x: 230, y: 150, z: -1, materialId: 'metal-brass',
      geometry: { kind: 'revolution', bottomRadius: 2, topRadius: 2, height: 21 } },
    { id: 'overhang', name: 'Треугольная накладка', groupId: 'door', x: 210, y: 130, z: 18, materialId: 'metal-brass',
      geometry: { kind: 'extrusion', height: 4, contours: [[
        { type: 'line', start: [0, 0], end: [25, 0] },
        { type: 'line', start: [25, 0], end: [0, 25] },
        { type: 'line', start: [0, 25], end: [0, 0] },
      ]] } },
  ],
  motions: [{ id: 'swing', label: 'Дверь', kind: 'door', tracks: [{
    type: 'hinge', partIds: ['host/panel', 'mount-0/solid', 'mount-1/solid', 'bolt/solid', 'overhang/solid'],
    axis: [0, 1, 0], pivot: [300, 100, 0], angleDegrees: 90,
  }] }],
});

const operation: Extract<SceneEdit, { action: 'relocateMount' }> = {
  action: 'relocateMount', target: group('pull'), host: 'host/panel',
  holeIndices: [0, 1], deltaUV: [20, 15], fasteners: [part('bolt/solid')],
};

const savedEdit = webSpecSchema.parse({ ...fixture, objectEdits: [operation] });

describe('Перенос крепления с присадкой', () => {
  it('сдвигает тела и отверстия в локальных UV, сохраняя петлю и форму GLB', () => {
    const { scene: before, glb: previousGlb } = compileWebModel(fixture);
    const { scene, glb } = compileWebModel(savedEdit);
    const host = panel(scene, 'host/panel');
    expect(host.frame).toEqual(panel(before, host.id).frame);
    expect(host.holes.map((h) => h.center)).toEqual([[70, 85], [150, 85], [160, 85]]);
    expect(host.holes[2]).toEqual(panel(before, host.id).holes[2]);
    const first = solid(scene, 'mount-0/solid');
    near(first.frame.origin, [215, 170, 18]);
    near(first.frame.origin, framePoint(host.frame!, [...host.holes[0].center, 18]));
    near(solid(scene, 'mount-1/solid').frame.origin, [215, 250, 18]);
    near(solid(scene, 'bolt/solid').frame.origin, [215, 170, -1]);
    near(scene.groups!.find((g) => g.id === 'pull')!.translation!, [-15, 20, 0]);
    expect(solid(scene, 'overhang/solid')).toEqual(solid(before, 'overhang/solid'));
    expect(scene.motions).toEqual(before.motions);
    expect(compileScene(webSpecSchema.parse(JSON.parse(JSON.stringify(savedEdit))))).toEqual(scene);

    const toleranceMm = .00005;
    for (const [index, id] of ['mount-0/solid', 'mount-1/solid', 'bolt/solid'].entries()) {
      const actual = worldVertices(glb, id);
      const delta = new Vector3(-15, 20, 0);
      const previous = worldVertices(previousGlb, id);
      expect(actual).toHaveLength(previous.length);
      expect(actual.every((point, i) => point.distanceTo(previous[i].add(delta)) < toleranceMm)).toBe(true);
      if (index < 2) {
        const bounds = new Box3().setFromPoints(actual);
        expect(bounds.min.distanceTo(new Vector3(212, 167 + index * 80, 18))).toBeLessThan(toleranceMm);
        expect(bounds.max.distanceTo(new Vector3(218, 173 + index * 80, 30))).toBeLessThan(toleranceMm);
      }
    }
    const board = worldVertices(glb, host.id);
    for (const { center, diameter } of host.holes) {
      const lip = new Vector3(...framePoint(host.frame!, [center[0] + diameter / 2, center[1], 18]));
      expect(board.some(point => point.distanceTo(lip) < toleranceMm)).toBe(true);
    }
  });

  it('отклоняет недостающую, несовместимую и повреждающую присадку целиком', () => {
    const scene = compileScene(fixture);
    const before = JSON.stringify(scene);
    const standalone = { ...scene, motions: undefined };
    const split = compileScene(webSpecSchema.parse({ ...fixture, motions: [{
      ...fixture.motions![0], tracks: [{ ...fixture.motions![0].tracks[0], partIds: ['host/panel', 'mount-0/solid', 'mount-1/solid'] }],
    }] }));
    expect(() => applySceneEdits(scene, [{ ...operation, holeIndices: [0, 0] }])).toThrow(/неповторяющиеся индексы/);
    expect(() => applySceneEdits(scene, [{ ...operation, target: part('overhang/solid'), fasteners: [], holeIndices: [0] }])).toThrow(/не подтверждается/);
    expect(() => applySceneEdits(split, [operation])).toThrow(/одной траектории/);
    expect(() => applySceneEdits(standalone, [{ ...operation, deltaUV: [30, 15] }])).toThrow(/пересекает другое отверстие/);
    expect(() => applySceneEdits(standalone, [{ ...operation, deltaUV: [0, 100] }])).toThrow(/выходит на торец/);
    expect(JSON.stringify(scene)).toBe(before);
  });

  it.each(['closed', 'open'] as const)('даёт одинаковую геометрию круглой ручки в позе %s', (configuration) => {
    const original = webSpecSchema.parse({ version: 1, name: 'Круглая тумба', assemblies: [{
      id: 'round', name: 'Тумба', template: 'round-drawer-430', configuration, x: 42, y: 30, z: -135,
    }] });
    const centered = compileScene(setLibraryHandlePlacement(original, 'round', 'centered'));
    const old = compileScene(original);
    const moved = compileScene(webSpecSchema.parse({ ...original, objectEdits: [{
      action: 'relocateMount', target: group('round~handle'), host: 'round~fascia',
      fasteners: [group('round~handle_bolt_8'), group('round~handle_bolt_20')],
      holeIndices: [0, 1], deltaUV: [214 * 13.2 * Math.PI / 180, 0],
    }] }));
    const host = panel(moved, 'round~fascia'), reference = panel(centered, host.id);
    expect(host.holes.slice(2)).toEqual(reference.holes.slice(2));
    expect(host.holes[0].center[0]).toBeCloseTo(reference.holes[0].center[0], 8);
    expect(host.holes[1].center[0]).toBeCloseTo(reference.holes[1].center[0], 8);
    expect(moved.motions).toEqual(old.motions);
    expect(moved.groups!.find((g) => g.id === 'round~intermediate_group')).toEqual(old.groups!.find((g) => g.id === 'round~intermediate_group'));
    expect(moved.panels.map((p) => p.id)).toEqual(old.panels.map((p) => p.id));
    expect(moved.solids!.map((p) => p.id)).toEqual(old.solids!.map((p) => p.id));
    for (const id of ['handle_bolt_8.shaft', 'handle_bolt_20.shaft', 'handle.transition', 'handle.grip']) {
      const a = solid(moved, `round~${id}`), b = solid(centered, a.id);
      near(a.frame.origin, b.frame.origin);
      near(framePoint(a.frame, [0, 0, 12]), framePoint(b.frame, [0, 0, 12]));
    }
    const foot = panel(moved, 'round~handle.foot');
    near(foot.frame!.origin, panel(centered, foot.id).frame!.origin);
    expect(foot.holes).toEqual(panel(old, foot.id).holes);
  });

  it.skipIf(!hasB3dExporter)('записывает новые цилиндрические выборки и положение опоры в B3D', () => {
    const objects = exportB3dForTest(compileScene(savedEdit));
    const find = (name: string) => objects.find((object) => child(object, 'Name').value === name)!;
    const cuts = child(find('Основание'), 'Cuts').children;
    expect(cuts).toHaveLength(3);
    for (const [i, [u, v]] of [[70, 85], [150, 85], [160, 85]].entries()) {
      const circle = child(cuts[i], 'Trajectory').value as Buffer;
      expect(circle.readUInt8(4)).toBe(0x11);
      expect(circle.readDoubleLE(5)).toBeCloseTo(u, 8);
      expect(circle.readDoubleLE(13)).toBeCloseTo(v, 8);
      expect(circle.readDoubleLE(21)).toBe(2.5);
    }
    const first = find('Опора 0');
    expect(child(first, 'Type').value).toBe(2001);
    const location = (name: string) => ['X', 'Y', 'Z'].map((axis) => child(child(find(name), 'Trans'), axis).value) as Vec3;
    const local = location('Опора 0'), parent = location('Ручка');
    near(local.map((value, i) => value + parent[i]) as Vec3, [215, 170, 18]);
  });
});
