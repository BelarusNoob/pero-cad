import assert from 'node:assert/strict';
import { it } from 'vitest';
import { checkAssemblyMotion } from '../../apps/api/src/web/approval3d-assembly-motion.js';
import type { Vec3 } from '../../packages/web-model/src/spec.js';

const part = { uid: 12, min: [90, 15, 0] as Vec3, max: [110, 22, 3] as Vec3 };
const obstacle = { uid: 20, min: [67, 16, -74] as Vec3, max: [72, 20, -68] as Vec3 };

it('блокирует промежуточный угол и допускает свободный ход вдали от дуги', () => {
  const door = { ...part, motion: { id: 'm', name: 'Створка', kind: 'hinge' as const,
    pivot: [0, 0, 0] as Vec3, angle: Math.PI / 2 } };
  assert.match(checkAssemblyMotion([door], [obstacle])[0], /20.*12/u);
  assert.deepEqual(checkAssemblyMotion([door], [{ ...obstacle, min: [24, 16, -23], max: [31, 20, -17] }]), []);
  assert.deepEqual(checkAssemblyMotion([{ ...door, motion: { ...door.motion, angle: -Math.PI / 2 } }], [obstacle]), []);
});

it('учитывает промежуточный ход при выдвижении и касание головки', () => {
  const drawer = { ...part, motion: { id: 'm', name: 'Ящик', kind: 'slide' as const, delta: [0, 0, -180] as Vec3 } };
  assert.match(checkAssemblyMotion([drawer], [{ ...obstacle, max: [90, 20, -68] }])[0], /20.*12/u);
  assert.deepEqual(checkAssemblyMotion([drawer], [obstacle]), []);
});
