import { expect, it } from 'vitest';
import { cameraDirection, views } from '../../apps/web/src/geometry.js';
import type { Scene, Vec3 } from '../../apps/web/src/types.js';

const original: Scene = {
  name: 'Пробный модуль', units: 'mm', materials: [], panels: [],
  bounds: { min: [0, 0, 0], max: [800, 900, 600] },
};

it('применяет сохранённый ракурс БАЗИС к перспективе и сохраняет остальные команды', () => {
  const direction: Vec3 = [-.25, .33, .91];
  const scene = { ...original, referenceView: { direction, flipDepth: true, perspectiveOnly: true as const } };

  expect(cameraDirection(scene, 'perspective')).toEqual([-.25, .33, -.91]);
  for (const { id } of views.filter(view => view.id !== 'perspective')) {
    expect(cameraDirection(scene, id)).toEqual(cameraDirection(original, id));
  }
});

it('сохраняет существующий referenceView в перспективе и изометрии', () => {
  const direction: Vec3 = [.2, .5, -.8];
  const scene = { ...original, referenceView: { direction, flipDepth: false } };

  expect(cameraDirection(scene, 'perspective')).toEqual(direction);
  expect(cameraDirection(scene, 'iso')).toEqual(direction);
});
