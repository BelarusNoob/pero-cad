import { Ray, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { makeGlb } from '../src/glb.js';
import { glbParts, glbTriangles, readGlbArtifact } from '../src/glb-artifact.js';
import { buildRoomScene, plannerRoomSchema, roomContextId } from '../src/planner-room.js';
import type { PlannerRoom } from '../src/planner-room.js';
import type { Vec3 } from '../src/spec.js';
import { verifyGlbParts } from '../src/verify-glb.js';

const empty: PlannerRoom = { widthMm: 4000, depthMm: 3000, heightMm: 2800, wallThicknessMm: 100, openings: [] };
const room: PlannerRoom = {
  ...empty,
  openings: [
    { id: 'back-door', kind: 'door', wall: 'back', offsetMm: 410, widthMm: 730, bottomMm: 0, heightMm: 2100 },
    { id: 'left-window', kind: 'window', wall: 'left', offsetMm: 520, widthMm: 480, bottomMm: 700, heightMm: 750 },
    { id: 'right-window', kind: 'window', wall: 'right', offsetMm: 330, widthMm: 650, bottomMm: 1000, heightMm: 850 },
    { id: 'front-door', kind: 'door', wall: 'front', offsetMm: 200, widthMm: 800, bottomMm: 0, heightMm: 2000 },
  ],
};

describe('Прямоугольное помещение конструктора', () => {
  it('сохраняет пустой граф стен как сцену с сеткой и без выдуманных деталей', () => {
    const graph = { ...empty, wallGraph: { vertices: [], walls: [] } };
    expect(plannerRoomSchema.safeParse(graph).success).toBe(true);
    const scene = buildRoomScene('Новый план', graph);
    expect(scene.bounds).toEqual({ min: [0, 0, 0], max: [4000, 0, 3000] });
    expect(scene.panels).toEqual([]);
    expect(scene.solids ?? []).toEqual([]);
    expect([...glbParts(readGlbArtifact(makeGlb(scene)))]).toEqual([]);
  });

  it('вырезает четыре проёма строго по направлениям стен и собирает подлинный GLB', () => {
    const scene = buildRoomScene('Кухня', room);
    expect(scene.referenceView?.flipDepth).toBe(false);
    expect(scene.modules.map(item => item.id)).toEqual([roomContextId]);
    expect(scene.bounds.min[0]).toBe(-100);
    expect(Math.min(...scene.panels.map(part => part.min[2]))).toBe(-100);
    expect(Math.max(...scene.panels.map(part => part.max[2]))).toBe(3100);
    expect(scene.bounds.min[2]).toBeLessThan(-100);
    expect(scene.bounds.max[2]).toBeGreaterThan(3100);
    expect(scene.materials.filter(material => !material.id.includes('/fixtures/'))
      .every(material => material.kind === 'component' && material.unit === 'шт')).toBe(true);

    const buffer = makeGlb(scene);
    verifyGlbParts(buffer, scene);
    const glb = readGlbArtifact(buffer);
    const wallAndFloor = new Set(scene.panels.map(part => part.id));
    const triangles = [...glbParts(glb)].filter(part => part.id && wallAndFloor.has(part.id))
      .flatMap(part => [...glbTriangles(glb, part)]);
    function hits(origin: Vec3, direction: Vec3) {
      const ray = new Ray(new Vector3(...origin), new Vector3(...direction));
      return triangles.some(triangle => ray.intersectTriangle(
        new Vector3(...triangle[0]), new Vector3(...triangle[1]), new Vector3(...triangle[2]), false, new Vector3(),
      ));
    }

    expect(hits([775, 1050, 1500], [0, 0, 1])).toBe(false);
    expect(hits([775, 2600, 1500], [0, 0, 1])).toBe(true);
    expect(hits([2000, 1075, 760], [-1, 0, 0])).toBe(false);
    expect(hits([2000, 1075, 2240], [-1, 0, 0])).toBe(true);
    expect(hits([2000, 1425, 2345], [1, 0, 0])).toBe(false);
    expect(hits([2000, 1425, 655], [1, 0, 0])).toBe(true);
    expect(hits([3400, 1000, 1500], [0, 0, -1])).toBe(false);
    expect(hits([600, 1000, 1500], [0, 0, -1])).toBe(true);
    expect(hits([2000, 1000, 1500], [0, -1, 0])).toBe(true);
  });

  it('соединяет стены без наложений и сохраняет модель при перестановке проёмов', () => {
    const scene = buildRoomScene('Кухня', room);
    expect(buildRoomScene('Кухня', { ...room, openings: [...room.openings].reverse() })).toEqual(scene);
    const panels = scene.panels.filter(item => item.min[1] >= 0);
    const volume = panels.reduce((sum, item) =>
      sum + item.max.reduce((value, max, axis) => value * (max - item.min[axis]), 1), 0);
    const cutArea = room.openings.reduce((sum, item) => sum + item.widthMm * item.heightMm, 0);
    expect(volume).toBe((2 * (4000 + 3000 + 200) * 2800 - cutArea) * 100);
    for (const [index, panel] of panels.entries()) {
      for (const other of panels.slice(index + 1)) {
        expect(panel.max.every((end, axis) =>
          Math.min(end, other.max[axis]) > Math.max(panel.min[axis], other.min[axis]))).toBe(false);
      }
    }
    const floor = scene.panels.find(item => item.min[1] < 0);
    expect(floor?.max).toEqual([4000, 0, 3000]);
  });

  it('отклоняет повторы, выход за стену, неверные отметки и пересечения', () => {
    const door = room.openings[0], window = room.openings[1];
    expect(plannerRoomSchema.safeParse(room).success).toBe(true);
    for (const candidate of [
      { ...empty, widthMm: Number.POSITIVE_INFINITY },
      { ...empty, openings: [door, { ...window, id: door.id }] },
      { ...empty, openings: [{ ...door, offsetMm: 3800 }] },
      { ...empty, openings: [{ ...door, bottomMm: 1 }] },
      { ...empty, openings: [{ ...window, bottomMm: 0 }] },
      { ...empty, openings: [{ ...window, bottomMm: 2300 }] },
      { ...empty, openings: [door, { ...window, wall: 'back', offsetMm: 1000 }] },
    ]) {
      expect(plannerRoomSchema.safeParse(candidate).success).toBe(false);
    }
  });

  it('принимает касание границ по горизонтали или по высоте', () => {
    const door = { ...room.openings[0], offsetMm: 100.1, widthMm: 200.2 };
    const adjacent = { ...room.openings[1], wall: 'back', offsetMm: 300.3 };
    const above = { ...room.openings[1], wall: 'back', offsetMm: 100.1, widthMm: 100, bottomMm: door.heightMm, heightMm: 500 };
    expect(plannerRoomSchema.safeParse({ ...empty, openings: [door, adjacent] }).success).toBe(true);
    expect(plannerRoomSchema.safeParse({ ...empty, openings: [door, above] }).success).toBe(true);
  });
});
