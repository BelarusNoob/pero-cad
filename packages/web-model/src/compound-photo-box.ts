import type { Vec2, Vec3 } from './spec.js';
import { solveProjectionLeastSquares, type CameraMatrix } from './verify-photo-projection.js';

type Corner = [0 | 1, 0 | 1, 0 | 1];
type Bound = { min: Vec3; max: Vec3 };
type FixedAxis = [number | undefined, number | undefined, number | undefined];
export type CabinetPhotoCorner = { corner: Corner; image: Vec2; weight?: number };
type Datums = { min?: FixedAxis; size?: FixedAxis };
const axes = [0, 1, 2] as const;

function projection(camera: CameraMatrix, point: Vec3): Vec2 | undefined {
  const [a, b, w] = camera.map(row => row[0] * point[0] + row[1] * point[1] + row[2] * point[2] + row[3]);
  return w > 1e-7 ? [a / w, b / w] : undefined;
}

function worldCorner(geometry: number[], corner: Corner): Vec3 {
  return axes.map(axis => geometry[axis] + corner[axis] * geometry[axis + 3]) as Vec3;
}

function errors(camera: CameraMatrix, points: readonly CabinetPhotoCorner[], geometry: number[]) {
  return points.map(({ corner, image }) => {
    const xy = projection(camera, worldCorner(geometry, corner));
    return xy ? Math.hypot(xy[0] - image[0], xy[1] - image[1]) : Infinity;
  });
}

const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const rms = (values: number[]) => Math.sqrt(average(values.map(value => value * value)));

/** Fit one physical cuboid in the source camera. Fixed datums remain exact
 * and hidden corners do not enter the equations. */
export function fitCabinetPhotoBox(camera: CameraMatrix, observed: readonly CabinetPhotoCorner[], initial: Bound, fixed: Datums = {}) {
  if (observed.length < 4) return;
  const start = [...initial.min, ...axes.map(axis => initial.max[axis] - initial.min[axis])];
  const datums = [...fixed.min ?? [undefined, undefined, undefined], ...fixed.size ?? [undefined, undefined, undefined]];
  const movable = start.flatMap((_, index) => datums[index] === undefined ? [index] : []);
  if (!movable.length) return;
  let fitted = start, residual = errors(camera, observed, start);
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows: number[][] = [], rhs: number[] = [];
    for (const [index, { corner, image, weight = 1 }] of observed.entries()) {
      const p = worldCorner(fitted, corner);
      const depth = camera[2][0] * p[0] + camera[2][1] * p[1] + camera[2][2] * p[2] + camera[2][3];
      if (!(depth > 0 && Number.isFinite(weight) && weight > 0)) return;
      // Scale homogeneous equations to image-space error. Reweight a few uncertain labels.
      const weightPerPixel = Math.sqrt(weight * (attempt ? Math.min(1, 3 / Math.max(3, residual[index])) : 1)) / depth;
      for (const axis of [0, 1] as const) {
        const projected = camera[axis].map((value, k) => value - image[axis] * camera[2][k]);
        const coefficients = [...projected.slice(0, 3), ...axes.map(k => projected[k] * corner[k])];
        const intercept = coefficients.reduce((sum, value, k) => sum + value * (datums[k] ?? 0), projected[3]);
        rows.push(movable.map(k => weightPerPixel * coefficients[k]));
        rhs.push(-weightPerPixel * intercept);
      }
    }
    const fittedValues = solveProjectionLeastSquares(rows, rhs);
    if (!fittedValues || fittedValues.some(value => !Number.isFinite(value))) return;
    fitted = datums.map((value, index) => value ?? fittedValues[movable.indexOf(index)]);
    if (fitted.slice(3).some((size, index) => size < (datums[index + 3] === undefined ? 20 : .1) || size > 12000)) return;
    residual = errors(camera, observed, fitted);
  }
  const initialRms = rms(errors(camera, observed, start)), fittedRms = rms(residual);
  if (!Number.isFinite(fittedRms) || fittedRms >= initialRms - .1 || residual.filter(value => value <= 6).length < observed.length * .75) return;
  const min = fitted.slice(0, 3) as Vec3;
  const max = axes.map(axis => min[axis] + fitted[axis + 3]) as Vec3;
  return { min, max, initialRms, fittedRms };
}
