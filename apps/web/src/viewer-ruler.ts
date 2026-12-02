import type { ViewerMeasurementPoint } from './viewer-measurements';

export function appendRulerPoint(points: readonly ViewerMeasurementPoint[], next: ViewerMeasurementPoint) {
  if (points.length >= 2 || !next.partId || next.point.length !== 3 || !next.point.every(Number.isFinite)) return points;
  return [...points, next];
}
