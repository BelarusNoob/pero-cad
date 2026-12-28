import { minimumTravel, roundoff } from './approval-b3d-axes-clip.js';
import { validNativeMember } from './approval-b3d-axes-structure.js';
import { coordinate } from './approval-b3d-bounds.js';
import { readSolidGeometry, type GeometryBudget } from './b3d-import-geometry.js';
import { distance, endpoint } from './contours.js';
import { nativeChild, nativeContour, nativeValue, type NativeNode } from './native-artifact.js';
import type { Frame } from './spec.js';

// Принимаем замкнутые тела с одним профилем. Дискретизация сетки просмотра
// не заменяет аналитические экстремумы контура и траектории.
export function jointObstacle(uid: number, node: NativeNode, type: 2001 | 2004, world: Frame, budget: GeometryBudget) {
  const fail = (): never => { throw new Error('Не подтверждена форма препятствия ' + uid + '.'); };
  if (!validNativeMember(node, type) || nativeChild(node, 'ClipPlanes')?.children.length ||
      nativeChild(node, 'MatThick') || nativeChild(node, 'MtWidth')) return fail();
  if (type === 2001) {
    const [orbit] = nativeContour(node, 'Trajectory', 1);
    const trajectory = nativeValue(node, 'Trajectory');
    if (orbit.type !== 'circle' || Math.hypot(...orbit.center) > roundoff ||
        !Buffer.isBuffer(trajectory) || trajectory.length !== 4 + 25) return fail();
  }
  const { min, max, geometry } = readSolidGeometry(node, type, world, budget, '10.13');
  const path = geometry.kind === 'turned' ? geometry.profile :
    geometry.kind === 'extrusion' && geometry.contours.length === 1 ? geometry.contours[0] : undefined;
  if (!path || !path.length || min.some((lo, i) => max[i] - lo <= minimumTravel)) return fail();
  // Неизвестные данные после контура в этом профиле не допускаются.
  const contour = nativeValue(node, 'Contour');
  const bytes = path.reduce((total, s) => total + (s.type === 'arc' ? 50 : s.type === 'circle' ? 25 : 33), 4);
  if (!Buffer.isBuffer(contour) || contour.length !== bytes) return fail();
  // Считыватель просмотра допускает небольшой разрыв. Для препятствия
  // сверяем стыки, радиусы и ось вращения с точностью вычислений.
  for (const [i, s] of path.entries()) {
    if (distance(endpoint(s, true), endpoint(path[(i + 1) % path.length], false)) > roundoff) return fail();
    if (s.type === 'arc' && (Math.abs(distance(s.start, s.center) - distance(s.end, s.center)) > roundoff ||
        !s.center.every(coordinate))) return fail();
  }
  return { uid, min, max };
}
