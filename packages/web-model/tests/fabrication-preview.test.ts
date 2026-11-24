import { describe, expect, it } from 'vitest';
import { Ray, Vector3 } from 'three';
import { compileWebModel, webSpecSchema } from '../src/index.js';
import { rectangle } from '../src/contours.js';
import { makeGlb } from '../src/glb.js';
import type { Scene, Segment, Vec2 } from '../src/spec.js';

function mesh(glb: Buffer, id: string) {
  const end = 20 + glb.readUInt32LE(12),
    doc = JSON.parse(glb.toString('utf8', 20, end));
  const node = doc.nodes.find(
    (n: { extras?: { partId?: string } }) => n.extras?.partId === id,
  );
  const prim = doc.meshes[node.mesh].primitives[0],
    pos = doc.accessors[prim.attributes.POSITION];
  const start = end + 8 + doc.bufferViews[pos.bufferView].byteOffset;
  const vertices = Array.from(
    { length: pos.count },
    (_, i) =>
      new Vector3(
        ...([0, 1, 2].map(
          (j) => glb.readFloatLE(start + 12 * i + j * 4) * 1000,
        ) as [number, number, number]),
      ),
  );
  return { doc, prim, vertices };
}
function firstHit(v: Vector3[], from: Vector3, dir: Vector3) {
  const r = new Ray(from, dir),
    p = new Vector3();
  let distance = Infinity;
  for (let i = 0; i < v.length; i += 3)
    if (r.intersectTriangle(v[i], v[i + 1], v[i + 2], false, p))
      distance = Math.min(distance, p.distanceTo(from));
  return distance;
}
describe('Видимые рабочие поверхности', () => {
  it('покрывает все 220 градусов фасада и 138 градусов неподвижной стенки даже без явного поля contours', () => {
    for (const configuration of ['closed', 'open'] as const) {
      const { scene, glb } = compileWebModel(
        webSpecSchema.parse({
          version: 1,
          name: 'Тумба',
          assemblies: [
            {
              id: 'tok',
              template: 'round-drawer-430',
              name: 'Тумба',
              configuration,
            },
          ],
        }),
      );
      for (const id of ['fascia', 'fixed_wall']) {
        const panel = scene.panels.find((p) => p.id === 'tok~' + id)!,
          bend = panel.bend!;
        const { doc, prim, vertices } = mesh(glb, panel.id);
        expect(prim.attributes.TEXCOORD_0).toBeDefined();
        expect(
          doc.materials[prim.material].pbrMetallicRoughness.baseColorTexture
            .index,
        ).toBeGreaterThanOrEqual(0);
        for (
          let deg = bend.startDegrees + 1.3;
          deg < bend.startDegrees + bend.arcDegrees - 1;
          deg += 4
        ) {
          const angle = (deg * Math.PI) / 180,
            normal = new Vector3(Math.cos(angle), 0, Math.sin(angle));
          const origin = new Vector3(
            bend.center[0],
            (panel.min[1] + panel.max[1]) / 2 + 8,
            bend.center[1],
          ).addScaledVector(normal, bend.outerRadius + 10);
          const hit = firstHit(vertices, origin, normal.negate());
          expect(hit, id + ' угол ' + deg).toBeGreaterThanOrEqual(9.98);
          expect(hit, id + ' угол ' + deg).toBeLessThan(10.18);
        }
      }
    }
  });
  it('сохраняет несимметричный перепад высоты вдоль закрытого и открытого проходов с противоположных сторон', () => {
    const path: Segment[] = rectangle(240, 100).map((s) => ({
      ...s,
      start: [s.start[0] + 30, s.start[1] + 30],
      end: [s.end[0] + 30, s.end[1] + 30],
    }));
    const profile: Vec2[] = [
      [-6, 0],
      [-4, 1],
      [-2, 1],
      [0, 3],
      [3, 3],
      [6, 0],
    ];
    const scene: Scene = {
      units: 'mm',
      name: 'фасад',
      bounds: { min: [0, 0, 0], max: [300, 160, 22] },
      materials: [
        {
          id: 'mdf',
          name: 'МДФ',
          color: '#dbd6c9',
          kind: 'front',
          unit: 'м²',
          thickness: 22,
        },
      ],
      modules: [{ id: 'm', name: 'м' }],
      panels: [
        {
          id: 'p',
          moduleId: 'm',
          materialId: 'mdf',
          name: 'Фасад',
          plane: 'xy',
          role: 'front',
          min: [0, 0, 0],
          max: [300, 160, 22],
          edges: [],
          holes: [{ center: [150, 80], face: 'min', depth: 22, diameter: 4.5 }],
          milling: [
            { id: 'a', name: 'Ступенчатая рамка', face: 'min', path, profile },
            {
              id: 'b',
              name: 'Открытая выборка',
              face: 'max',
              path: [{ type: 'line', start: [65, 95], end: [235, 95] }],
              profile,
            },
          ],
        },
      ],
    };
    const { vertices } = mesh(makeGlb(scene), 'p');
    for (const [offset, depth] of [
      [-8, 0],
      [-5, 0.5],
      [-3, 1],
      [1, 3],
      [4.5, 1.5],
      [8, 0],
    ]) {
      expect(
        firstHit(
          vertices,
          new Vector3(110, 30 + offset, -12),
          new Vector3(0, 0, 1),
        ) - 12,
      ).toBeCloseTo(depth, 3);
      expect(
        firstHit(
          vertices,
          new Vector3(110, 95 + offset, 34),
          new Vector3(0, 0, -1),
        ) - 12,
      ).toBeCloseTo(depth, 3);
    }
    expect(
      firstHit(vertices, new Vector3(150, 80, -12), new Vector3(0, 0, 1)),
    ).toBe(Infinity);
    expect(
      firstHit(vertices, new Vector3(50, 96, 34), new Vector3(0, 0, -1)),
    ).toBeCloseTo(12, 3);
  });
});
