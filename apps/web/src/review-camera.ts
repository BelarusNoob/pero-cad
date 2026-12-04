import type { Vec3 } from './types';

export const reviewPerspectiveFov = 45;
const perspectiveHeightPerDistance = 2 * Math.tan(reviewPerspectiveFov * Math.PI / 360);

export interface ReviewCamera {
  position: Vec3;
  target: Vec3;
  up: Vec3;
  projection?: 'perspective';
  /** Для перспективы zoom камеры, для ортографии масштаб относительно изометрической рамки. */
  zoom: number;
  openMotionIds?: string[];
}

export interface ProjectionFrame {
  halfWidth: number;
  halfHeight: number;
}

export function frameHalfHeight(frame: ProjectionFrame, aspect: number): number {
  return Math.max(frame.halfHeight, frame.halfWidth / aspect) * (aspect < .85 ? 1.36 : 1.29);
}

export function effectiveReviewZoom(zoom: number, current: ProjectionFrame, reference: ProjectionFrame, aspect: number): number {
  return zoom * frameHalfHeight(reference, aspect) / frameHalfHeight(current, aspect);
}

export function restoreReviewFraming(effectiveZoom: number, reference: ProjectionFrame, minZoom: number, maxZoom: number) {
  const zoom = Math.min(maxZoom, Math.max(minZoom, effectiveZoom));
  const factor = zoom / effectiveZoom;
  return { zoom, frame: { halfWidth: reference.halfWidth * factor, halfHeight: reference.halfHeight * factor } };
}

export function validReviewCamera(view: ReviewCamera): boolean {
  if (!view || (view.projection !== undefined && view.projection !== 'perspective') ||
      !Number.isFinite(view.zoom) || view.zoom < .0001 || view.zoom > 10_000 ||
      ![view.position, view.target, view.up].every(vector => Array.isArray(vector) && vector.length === 3 && vector.every(Number.isFinite))) return false;
  const [x, y, z] = view.position.map((value, i) => value - view.target[i]);
  const [u, v, w] = view.up;
  const magnitude = Math.hypot(x, y, z) * Math.hypot(u, v, w);
  const normal = Math.hypot(y * w - z * v, z * u - x * w, x * v - y * u);
  return Number.isFinite(magnitude) && magnitude > 1e-10 && normal / magnitude > 1e-10;
}

export function reviewCameraFitsModel(view: ReviewCamera, center: Readonly<Vec3>, diagonal: number, isoHalfHeight: number): boolean {
  if (!validReviewCamera(view)) return false;
  const maxDistance = Math.max(1, diagonal * 2) * 4;
  const distance = (point: Readonly<Vec3>, reference: Readonly<Vec3>) =>
    Math.hypot(point[0] - reference[0], point[1] - reference[1], point[2] - reference[2]);
  if (!(distance(view.target, center) <= maxDistance)) return false;

  let frameHeight = 2 * isoHalfHeight;
  if (view.projection === 'perspective') {
    const targetDistance = distance(view.position, view.target);
    if (targetDistance < .000001 || targetDistance > maxDistance) return false;
    frameHeight = targetDistance * perspectiveHeightPerDistance;
  } else if (!(distance(view.position, center) <= maxDistance)) {
    return false;
  }
  const visibleHeight = frameHeight / view.zoom;
  return visibleHeight >= diagonal / 512 && visibleHeight <= diagonal * 32;
}
