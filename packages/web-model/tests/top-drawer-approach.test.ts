import { rotateY, yawMatrix } from '@bazis/geometry';
import { Matrix4, Quaternion, Ray, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { compileWebModel } from '../src/index.js';
import type { Vec3 } from '../src/spec.js';
import { buildStorageComposition } from '../src/storage-composition.js';

type Yaw = 0 | 90 | 180 | 270;
type Slide = { partIds: string[]; offset: Vec3 };
type Triangle = [Vector3, Vector3, Vector3];

function triangles(bytes: Buffer, slide?: Slide) {
  const end = 20 + bytes.readUInt32LE(12), model = JSON.parse(bytes.toString('utf8', 20, end));
  const result: Triangle[] = [];
  function visit(index: number, parent: Matrix4) {
    const node = model.nodes[index];
    const pose = node.matrix ? new Matrix4().fromArray(node.matrix) : new Matrix4().compose(
      new Vector3(...node.translation ?? [0, 0, 0]), new Quaternion(...node.rotation ?? [0, 0, 0, 1]),
      new Vector3(...node.scale ?? [1, 1, 1]));
    const world = pose.premultiply(parent);
    if (node.mesh !== undefined) for (const primitive of model.meshes[node.mesh].primitives) {
      const p = model.accessors[primitive.attributes.POSITION], view = model.bufferViews[p.bufferView];
      const start = end + 8 + (view.byteOffset ?? 0) + (p.byteOffset ?? 0);
      const motion = slide?.partIds.includes(node.extras?.partId) ? new Vector3(...slide.offset) : undefined;
      const vertex = (i: number) => {
        const at = start + i * (view.byteStride ?? 12);
        const point = new Vector3(bytes.readFloatLE(at), bytes.readFloatLE(at + 4), bytes.readFloatLE(at + 8)).applyMatrix4(world).multiplyScalar(1000);
        return motion ? point.add(motion) : point;
      };
      const accessor = model.accessors[primitive.indices];
      const idxOffset = accessor ? end + 8 + (model.bufferViews[accessor.bufferView].byteOffset ?? 0) + (accessor.byteOffset ?? 0) : undefined;
      const entry = (i: number) => !accessor || idxOffset === undefined ? i :
        accessor.componentType === 5125 ? bytes.readUInt32LE(idxOffset + 4 * i) :
        accessor.componentType === 5123 ? bytes.readUInt16LE(idxOffset + 2 * i) : bytes.readUInt8(idxOffset + i);
      for (let i = 0; i < (accessor?.count ?? p.count); i += 3)
        result.push([vertex(entry(i)), vertex(entry(i + 1)), vertex(entry(i + 2))]);
    }
    for (const child of node.children ?? []) visit(child, world);
  }
  for (const root of model.scenes[model.scene ?? 0].nodes) visit(root, new Matrix4());
  return result;
}

function hit(mesh: Triangle[], from: Vec3, to: Vec3) {
  const ray = new Ray(new Vector3(...from), new Vector3(...to)), point = new Vector3();
  let closest = Infinity;
  for (const [a, b, c] of mesh) if (ray.intersectTriangle(a, b, c, false, point))
    closest = Math.min(closest, point.distanceTo(ray.origin));
  return closest;
}

function composition(yaw: Yaw, profile?: 'top-j', heights = [286, 244, 202, 148]) {
  const length = heights.reduce((a, b) => a + b, 0);
  return { name: 'Комод', blocks: [{ id: 'dresser', name: 'Корпус', width: 920, height: length, depth: 420, yaw,
    finishes: { frontMaterial: 'front-oak-veneer-19' }, bays: [{ id: 'main', name: 'Ящики', width: 920, zones: [{
      id: 'bank', name: 'Ряд', height: length, front: { kind: 'drawers', count: heights.length, drawerHeights: heights,
        drawerFrame: { left: 57, right: 57, top: 26, bottom: 8 },
        pull: { kind: 'recessed', openEdge: 'top', length: 650, ...(profile ? { profile } : { width: 18, projection: 8 }) },
      },
    }] }],
  }] };
}

it.each([0, 90, 180, 270] as const)('оставляет физический проход у четырёх разных ящиков и под неподвижной царгой при %s°', yaw => {
  const { spec } = buildStorageComposition(composition(yaw, 'top-j'));
  const { scene, glb } = compileWebModel(spec);
  const fronts = scene.panels.filter(part => part.role === 'drawer-front').sort((a, b) => a.min[1] - b.min[1]);
  const frame = scene.panels.find(part => part.id.endsWith('frame-top/panel'))!;
  const mesh = triangles(glb), vector = (p: Vec3) => rotateY(p, yawMatrix(yaw));
  const { x: ox, y: oy, z: oz } = spec.modules[0];
  const world = (p: Vec3): Vec3 => {
    const [x, y, z] = vector(p);
    return [ox + x, oy + y, oz + z];
  };
  expect(scene.bounds.max[1] - scene.bounds.min[1]).toBe(880);
  expect(fronts).toHaveLength(4);
  expect(new Set(fronts.map(part => part.max[1] - part.min[1])).size).toBe(4);
  for (const [i, part] of fronts.entries()) {
    const top = part.max[1], next = fronts[i + 1] ?? frame;
    const motion = scene.motions!.find(motion => motion.tracks.some(track => track.partIds.includes(part.id)))!;
    const track = motion.tracks[0];
    if (track.type !== 'slide') throw Error('Ожидается выдвижение ящика.');
    const inner = scene.panels.find(p => p.id === part.id.replace('face/panel', 'inner-front/panel'))!;
    expect(top - inner.max[1]).toBeCloseTo(27, 3);
    expect(next.min[1] - top).toBe(i === 3 ? 22 : 24);
    const opened = triangles(glb, track);
    const slide = Math.hypot(...track.offset);
    for (const x of [260, 460, 660]) {
      expect(hit(mesh, world([x, top + 1, 2]), vector([0, 1, 0]))).toBeCloseTo((i === 3 ? 22 : 24) - 1, 3);
      expect(hit(mesh, world([x, top + 11, -9]), vector([0, 0, 1]))).toBeGreaterThan(42);
      expect(hit(mesh, world([x, top - 9, 33]), vector([0, 0, -1]))).toBeCloseTo(27, 3);
      expect(hit(opened, world([x, top - 9, 33 - slide]), vector([0, 0, -1]))).toBeCloseTo(27, 3);
    }
  }
  expect(scene.motionWarnings ?? []).toEqual([]);
});

it('сохраняет прежний верхний паз, если обратный захват не задан', () => {
  const { scene } = compileWebModel(buildStorageComposition(composition(0)).spec);
  const fronts = scene.panels.filter(part => part.role === 'drawer-front');
  expect(fronts[1].min[1] - fronts[0].max[1]).toBe(4);
  expect(fronts.every(front => front.milling?.[0].face === 'min')).toBe(true);
});

it('учитывает нижнюю пласть крышки при отсутствии передней царги', () => {
  const source = composition(0, 'top-j'), row = source.blocks[0].bays[0].zones[0];
  const { drawerFrame: _frame, ...withoutFrame } = row.front;
  const block = { ...source.blocks[0], bays: [{ ...source.blocks[0].bays[0], zones: [{ ...row, front: withoutFrame }] }] };
  const { scene, glb } = compileWebModel(buildStorageComposition({ ...source, blocks: [block] }).spec);
  const top = Math.max(...scene.panels.filter(part => part.role === 'drawer-front').map(part => part.max[1]));
  const mesh = triangles(glb);
  expect(hit(mesh, [460, top + 1, 22], [0, 1, 0])).toBeCloseTo(21, 3);
  expect(hit(mesh, [460, top - 9, 33], [0, 0, -1])).toBeCloseTo(27, 3);
});

it('не выпускает обратный захват без высоты на подход пальца и коробку', () => {
  expect(() => buildStorageComposition(composition(0, 'top-j', [61, 110])))
    .toThrow(/не помещаются просвет для пальцев, обратный захват/u);
});
