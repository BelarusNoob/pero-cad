import { appearanceLimits } from '../../packages/web-model/src/verify-photo-projection.ts';

export function localProjectionChecks({ heldOut, drawingStrokes = [] }) {
  const partMarks = heldOut.filter(point => point.partRole !== undefined);
  const pass = [...partMarks, ...drawingStrokes].every(point =>
    point.boundaryFraction <= appearanceLimits.boundaryFraction);
  return { pass, partMarks, drawingStrokes };
}
