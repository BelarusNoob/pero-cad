import { area, distance, endpoint, projectedRange, sample, transformPath } from './contours.js';
import { modelError, type Segment, type Vec2 } from './spec.js';

const EPS = 1e-6;
const MAX_MM = 1_000_000;

function cross(a: Vec2, b: Vec2, c: Vec2) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function contourCrosses(points: Vec2[]): boolean {
  const edges = points.map((a, index) => {
    const b = points[(index + 1) % points.length];
    return {
      a, b, index, left: Math.min(a[0], b[0]), right: Math.max(a[0], b[0]),
      minZ: Math.min(a[1], b[1]), maxZ: Math.max(a[1], b[1]),
    };
  }).sort((a, b) => a.left - b.left);
  for (let i = 0; i < edges.length; i++) {
    const a = edges[i];
    for (let j = i + 1; j < edges.length && edges[j].left <= a.right; j++) {
      const b = edges[j];
      const separation = Math.abs(a.index - b.index);
      if (separation === 1 || separation === edges.length - 1 || b.minZ > a.maxZ || a.minZ > b.maxZ) continue;
      if (cross(a.a, a.b, b.a) * cross(a.a, a.b, b.b) < 0 &&
          cross(b.a, b.b, a.a) * cross(b.a, b.b, a.b) < 0) return true;
    }
  }
  return false;
}

export function validateMeridian(profile: Segment[], name: string): void {
  const invalid = (reason: string): never => {
    throw modelError('MODEL_INVALID', name + ' — ' + reason);
  };
  if (!profile.length) invalid('укажите замкнутый меридиан.');
  if (profile.length > 1 && profile.some((segment) => segment.type === 'circle'))
    invalid('окружность должна задавать весь меридиан.');
  for (let i = 0; i < profile.length; i++) {
    const segment = profile[i];
    const start = endpoint(segment, false);
    const end = endpoint(segment, true);
    const coordinates = segment.type === 'line' ? [start, end] : [start, end, segment.center];
    if (coordinates.some((point) => point.some((value) => Math.abs(value) > MAX_MM)))
      invalid('координаты меридиана выходят за пределы формата B3D.');
    if (segment.type !== 'circle' && (start[0] < 0 || end[0] < 0))
      invalid('радиус меридиана не может быть отрицательным.');
    if (
      (segment.type !== 'circle' && distance(start, end) <= EPS) ||
      (segment.type === 'arc' &&
        Math.abs(distance(start, segment.center) - distance(end, segment.center)) > EPS)
    )
      invalid('меридиан содержит вырожденный участок или некорректную дугу.');
    const next = profile[(i + 1) % profile.length];
    if (distance(end, endpoint(next, false)) > EPS)
      invalid('меридиан должен быть замкнут, концы соседних участков должны совпадать.');
  }
  const [inner, outer] = projectedRange(profile, [1, 0]);
  const [bottom, top] = projectedRange(profile, [0, 1]);
  if (inner < -EPS) invalid('радиус меридиана не может быть отрицательным, включая дуги.');
  if (outer <= EPS) invalid('меридиан должен иметь положительный наружный радиус.');
  if (Math.max(outer, Math.abs(bottom), Math.abs(top)) > MAX_MM)
    invalid('координаты меридиана выходят за пределы формата B3D.');
  const origin = endpoint(profile[0], false);
  const translated = transformPath(profile, ([radius, z]) => [radius - origin[0], z - origin[1]]);
  if (Math.abs(area(translated)) <= EPS) invalid('меридиан должен иметь ненулевую площадь.');
  if (profile[0].type !== 'circle' && contourCrosses(sample(translated)))
    invalid('меридиан пересекает сам себя.');
}
