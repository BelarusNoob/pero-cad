import { Euler, Quaternion, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { verifyB3dParts } from '../../packages/web-model/src/verify-b3d.js';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { sketchGeometry } from '../../apps/api/src/web/approval3d-sketch-geometry.js';
import { WebError } from '../../apps/api/src/web/types.js';

const box = { id: 'base', name: 'Планка', material: 'oak', size: [80, 20, 6], center: [40, 10, 3] };
const base = { name: 'Скрытый текст', size: [500, 300, 150], parts: [box] };
const single = (props = {}) => sketchGeometry(compile({ ...base, parts: [{ ...box, ...props }] }));

describe('Детали согласовательного эскиза', () => {
  it('сохраняет индивидуальные изменения, маркировку, принадлежность к движению и явные дуги', () => {
    const motion = { id: 'fixed', kind: 'hinge', pivot: [0, 0, 6], angle: -1.2 };
    const source = compile({ ...base, questions: ['Скрытый текст'], assumptions: ['Скрытый текст'],
      parts: [box, { ...box, id: 'door.face', motion: motion.id, center: [40, 60, 3] }],
      motions: [{ ...motion, name: 'Створка' }],
      materials: { stain: { color: '#Abcdef', texture: 'wood', roughness: 0, name: 'Скрытый текст' } },
      overrides: { 'door.face': { grain: 'y', material: 'stain', radius: 2 } } });
    const before = structuredClone(source);
    const { scene, details } = sketchGeometry(source);
    expect(source).toEqual(before);
    expect(JSON.stringify(scene)).not.toContain('Скрытый текст');
    expect(scene.name).toMatch(/ЭСКИЗ.+Без крепежа и присадки/);
    expect(scene.modules).toEqual([{ id: 'sketch', name: scene.name }]);
    expect(scene.explicitGroupFrames).toBe(true);
    expect(scene.materials.map(m => m.id)).toEqual(['oak', 'stain']);
    expect(scene.materials[1]).toMatchObject({ color: '#Abcdef', roughness: 0 });
    expect(scene.groups?.map(g => g.id)).toEqual(['fixed', 'motion.fixed']);
    expect(scene.groups?.[1].properties).toMatchObject({
      PERO_SKETCH_ONLY: '1', PHOTO_MOTION_JSON: JSON.stringify(motion),
      'PHOTO_PART_door.face': JSON.stringify({ grain: 'y', radius: 2, texture: 'wood', roughness: 0 }),
    });
    const panel = scene.panels[1];
    expect(panel).toMatchObject({ name: box.name, id: 'door.face', sourcePartId: 'door.face', groupId: 'motion.fixed',
      materialId: 'stain', edges: [], holes: [], frame: { width: 20, height: 80, thickness: 6 } });
    expect(panel.contours?.[0].filter(s => s.type === 'arc')).toHaveLength(4);
    expect(panel.contours?.[0]).toHaveLength(8);
    expect(details).toEqual({ panels: 2, solids: 0, groups: 2, roundedContours: 1, visualOnlyRadii: 1,
      maxRadiusMm: 2, turnedProfiles: 0, profileErrorMm: 0, extrudedBoxes: 0 });
  });

  it('переносит центр и ось волокон вместе с тремя поворотами XYZ', () => {
    const turn = new Euler(.21, -.56, .38, 'XYZ');
    const { scene } = single({ rotation: [.21, -.56, .38], grain: 'y', radius: 0 });
    const frame = scene.panels[0].frame!;
    const q = new Quaternion(...frame.rotation);
    expect(q.length()).toBeCloseTo(1, 12);
    expect(new Vector3(1, 0, 0).applyQuaternion(q).distanceTo(new Vector3(0, 1, 0).applyEuler(turn))).toBeLessThan(1e-10);
    const center = new Vector3(frame.width, frame.height, frame.thickness).multiplyScalar(.5)
      .applyQuaternion(q).add(new Vector3(...frame.origin));
    expect(center.distanceTo(new Vector3(...box.center))).toBeLessThan(1e-10);
  });

  it('не создаёт пустую неподвижную группу и не сглаживает нулевой радиус', () => {
    const motion = { id: 'pull', kind: 'slide', delta: [0, 0, 24] };
    const { scene, details } = sketchGeometry(compile({ ...base, parts: [{ ...box, motion: 'pull', radius: 0 }],
      motions: [{ ...motion, name: 'Ящик' }] }));
    expect(scene.groups).toHaveLength(1);
    expect(scene.groups?.[0].properties?.PHOTO_MOTION_JSON).toBe(JSON.stringify(motion));
    expect(details).toMatchObject({ visualOnlyRadii: 0, roundedContours: 0 });
  });

  it.each([{ role: 'handle' }, { grain: 'z' }])('выдавливает коробку с предельным радиусом %o', props => {
    const { details, scene } = single({ ...props, size: [30, 6, 6], radius: 3, rotation: [0, 0, Math.PI / 4],
      ...(props.grain ? { size: [30, 8, 6] } : {}) });
    expect(details).toMatchObject({ panels: 0, solids: 1, roundedContours: 1, extrudedBoxes: props.grain ? 1 : 0 });
    const geometry = scene.solids![0].geometry;
    if (geometry.kind !== 'extrusion') throw new Error('Ожидалось выдавливание');
    expect(geometry.contours[0].filter(s => s.type === 'arc')).toHaveLength(4);
    expect(geometry.contours[0].filter(s => s.type === 'line')).toHaveLength(props.grain ? 4 : 2);
    expect(scene.bounds.max[0]).toBeCloseTo(40 + (12 + (props.grain ? 1 : 0)) * Math.SQRT1_2 + 3, 10);
  });

  it('не включает пустые углы повернутой призмы в габариты', () => {
    const { scene } = single({ shape: 'prism', size: [20, 4, 20], rotation: [0, Math.PI / 4, 0],
      outline: [[-10, -10], [10, -10], [-10, 10]] });
    expect(scene.bounds.max[0]).toBeCloseTo(40);
    expect(scene.bounds.min[0]).toBeCloseTo(40 - Math.sqrt(200));
    expect(scene.solids![0].geometry).toMatchObject({ kind: 'extrusion', height: 4 });
  });

  it('использует экстремумы наклонного цилиндра', () => {
    const { scene } = single({ shape: 'cylinder', size: [20, 40, 20], rotation: [0, Math.PI / 4, Math.PI / 4] });
    expect(scene.bounds.max[0]).toBeCloseTo(40 + 10 + 5 * Math.sqrt(3));
    expect(scene.solids![0].geometry).toMatchObject({ kind: 'revolution', bottomRadius: 10, topRadius: 10, height: 40 });
  });

  it('ограничивает погрешность профиля эллипсоида и точно сохраняет экватор и полюса', () => {
    const { scene, details } = single({ shape: 'sphere', size: [80, 80, 60], rotation: [0, Math.PI / 4, 0] });
    const shape = scene.solids![0].geometry;
    if (shape.kind !== 'turned') throw new Error('Ожидалось тело вращения');
    const points = shape.profile.map(segment => segment.type === 'line' && segment.start);
    expect(points[0]).toEqual([0, 0]);
    expect(points[(points.length - 1) / 2]).toEqual([40, 30]);
    expect(points.at(-1)).toEqual([0, 60]);
    expect(details.turnedProfiles).toBe(1);
    expect(details.profileErrorMm).toBeGreaterThanOrEqual(40 * (1 - Math.cos(Math.PI / (2 * (points.length - 1)))));
    expect(details.profileErrorMm).toBeLessThanOrEqual(.001);
    expect(Math.abs(scene.bounds.max[0] - 40 - Math.sqrt(1250))).toBeLessThanOrEqual(.001);
  });

  it.each([{ shape: 'sphere' }, { shape: 'cylinder' }, { id: '../private' }, { name: 'секрет\nфайл' },
    { shape: 'prism', outline: [[0, 0], [1, 1], [1, 0]] }, { radius: 8 }, { motion: 'bad' },
    { size: [1, 2, 0] }, { shape: 'sphere', size: [50000, 50000, 1000] }, { shape: 'mesh' }])
  ('отклоняет недостоверное преобразование %o', props => {
    const source = compile(base);
    Object.assign(source.parts[0], props);
    expect(() => sketchGeometry(source)).toThrow(WebError);
  });
});

it.skipIf(!hasB3dExporter)('сверяет по B3D наклонные формы с предельными радиусами и ключами на кириллице', () => {
  const parts = [
    { size: [6, 6, 6], grain: 'y', radius: 3 },
    { size: [30, 6, 6], role: 'handle', radius: 3 },
    { size: [40, 30, 6], grain: 'z', radius: 3 },
    { size: [20, 4, 20], shape: 'prism', outline: [[-10, -10], [10, -10], [-10, 10]] },
    { size: [80, 80, 60], shape: 'sphere' },
    { size: [10, 24, 10], shape: 'cylinder' },
  ].map((props, i) => ({ ...box, ...props, id: 'деталь.' + i, center: [45 + 80 * i, 90, 60], rotation: [.55, .18, .45] }));
  const { scene, details } = sketchGeometry(compile({ ...base, parts }));
  expect(details).toMatchObject({ panels: 1, solids: 5, roundedContours: 3, turnedProfiles: 1, extrudedBoxes: 1 });
  expect(scene.panels[0].id).toBe('деталь.0');
  expect(scene.panels[0].sourcePartId).toBeUndefined();
  verifyB3dParts(exportB3dBytesForTest(scene), scene);
});

it('сохраняет роль у всех деталей составной ручки и только у них', () => {
  const source = compile({ name: 'Шкаф', size: [400, 600, 400],
    cabinets: [{ id: 'case', handle: 'bar', sections: [{ rows: [{ kind: 'door' }] }] }] });
  const { scene } = sketchGeometry(source);
  const props = scene.groups!.find(g => g.id === 'motion.' + source.motions[0].id)!.properties!;
  const moving = source.parts.filter(p => p.motion);
  expect(moving.filter(p => p.role === 'handle')).toHaveLength(3);
  for (const p of moving) {
    const saved = JSON.parse(props['PHOTO_PART_' + p.id]);
    if (p.role === 'handle') expect(saved.role).toBe('handle');
    else expect(saved).not.toHaveProperty('role');
  }
});
