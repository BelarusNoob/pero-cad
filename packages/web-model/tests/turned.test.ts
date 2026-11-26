import { describe, expect, it } from 'vitest';
import { arc, line } from '../src/contours.js';
import { makeGlb } from '../src/glb.js';
import { readGlbTriangles } from '../src/glb-artifact.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema, type Frame, type Segment, type Vec2, type Vec3 } from '../src/spec.js';

function polygon(points: Vec2[]): Segment[] {
  return points.map((point, index) => line(point, points[(index + 1) % points.length]));
}

function turned(profile: Segment[], origin: Vec3 = [0, 0, 0], rotation?: Frame['rotation']) {
  const [x, y, z] = origin;
  return compileScene(webSpecSchema.parse({
    version: 1,
    name: 'Токарная геометрия',
    solids: [{
      id: 'part', name: 'Деталь', x, y, z, rotation, materialId: 'metal-brass',
      geometry: { kind: 'turned', profile },
    }],
  }));
}

describe('Свободный токарный профиль', () => {
  it('сохраняет меридиан и учитывает выпуклость дуги между вершинами', () => {
    const profile: Segment[] = [
      line([0, -20], [25, -20]),
      line([25, -20], [25, 0]),
      arc([25, 0], [25, 40], [25, 20]),
      line([25, 40], [18, 80]),
      line([18, 80], [0, 80]),
      line([0, 80], [0, -20]),
    ];
    const scene = turned(profile, [123, 40, -7]);
    expect(scene.solids?.[0].geometry).toEqual({ kind: 'turned', profile });
    expect(scene.bounds).toEqual({ min: [78, -5, -27], max: [168, 85, 73] });
  });

  const length = Math.sqrt(14);
  const [a, b, c] = [1 / length, 2 / length, 3 / length];
  const angle = Math.PI * 0.37;
  const rotation: Frame['rotation'] = [
    a * Math.sin(angle / 2), b * Math.sin(angle / 2), c * Math.sin(angle / 2), Math.cos(angle / 2),
  ];

  it('даёт точные мировые габариты тороида при косом повороте', () => {
    const origin: Vec3 = [41, -25, 16];
    const scene = turned([{ type: 'circle', center: [35, -10], radius: 4 }], origin, rotation);
    const cosine = Math.cos(angle), sine = Math.sin(angle);
    const normal = [
      a * c * (1 - cosine) + b * sine,
      b * c * (1 - cosine) - a * sine,
      cosine + c * c * (1 - cosine),
    ];
    for (let i = 0; i < 3; i++) {
      const center = origin[i] - normal[i] * 10;
      const radius = 35 * Math.sqrt(1 - normal[i] ** 2) + 4;
      expect(scene.bounds.min[i]).toBeCloseTo(center - radius, 9);
      expect(scene.bounds.max[i]).toBeCloseTo(center + radius, 9);
    }
  });

  it('не завышает габариты повёрнутой сферы из двух участков меридиана', () => {
    const r = 30, origin: Vec3 = [55, 80, -40];
    const scene = turned([arc([0, -r], [0, r], [0, 0]), line([0, r], [0, -r])], origin, rotation);
    for (let i = 0; i < 3; i++) {
      expect(scene.bounds.min[i]).toBeCloseTo(origin[i] - r, 9);
      expect(scene.bounds.max[i]).toBeCloseTo(origin[i] + r, 9);
    }
  });

  it('оставляет фактические координаты повёрнутого свободного профиля в пределах 0,1 мм от нативного тела',()=>{
    const profile=[arc([0,-33],[0,33],[0,0]),line([0,33],[0,-33])];
    const scene=turned(profile,[90,52,-71],rotation);
    const points=Array.from(readGlbTriangles(makeGlb(scene),scene)).flatMap(part=>part.triangle);
    for(const axis of [0,1,2]){
      const values=points.map(p=>p[axis]);
      expect(Math.abs(Math.min(...values)-scene.bounds.min[axis])).toBeLessThan(.1);
      expect(Math.abs(Math.max(...values)-scene.bounds.max[axis])).toBeLessThan(.1);
    }
  });

  it('отклоняет незамкнутый, вырожденный и самопересекающийся профиль', () => {
    expect(() => turned([line([0, 0], [20, 0]), line([20, 0], [20, 5])])).toThrow(/замкнут/);
    expect(() => turned(polygon([[0, 0], [2, 0], [5, 0]]))).toThrow(/площадь/);
    expect(() => turned(polygon([[3, 0], [9, 8], [3, 8], [8, 0]]))).toThrow(/пересекает сам себя/);
  });

  it('отклоняет отрицательный радиус и скрытое пересечение оси дугой или окружностью', () => {
    expect(() => turned(polygon([[-2, 0], [5, 0], [5, 4], [-2, 4]]))).toThrow(/радиус/);
    expect(() => turned([
      { type: 'arc', start: [3, -5], end: [3, 5], center: [3, 0], clockwise: true },
      line([3, 5], [3, -5]),
    ])).toThrow(/отрицательным, включая дуги/);
    expect(() => turned([{ type: 'circle', center: [2, 0], radius: 3 }])).toThrow(/отрицательным/);
  });
});
