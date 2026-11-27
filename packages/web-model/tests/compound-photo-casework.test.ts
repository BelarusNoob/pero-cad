import { describe, expect, it } from 'vitest';
import { compoundCameraMatrix, type CompoundCamera } from '../src/compound-photo-camera.js';
import { lowerPhotoCasework } from '../src/compound-photo-casework.js';
import type { CompoundPhotoNode, CompoundPhotoPlane } from '../src/compound-photo-perception.js';
import type { Vec2, Vec3 } from '../src/spec.js';

const camera: CompoundCamera = {
  axes: [[.8, 0, .6], [0, -1, 0], [.6, 0, -.8]],
  origin: [600, 750, 3600], center: [660, 130], focal: 950,
};
const matrix = compoundCameraMatrix(camera);
const project = ([x, y, z]: Vec3): Vec2 => {
  const [u, v, w] = matrix.map(row => row[0] * x + row[1] * y + row[2] * z + row[3]);
  return [u / w, v / w];
};
const quad = (points: [Vec3, Vec3, Vec3, Vec3]) => points.map(project) as CompoundPhotoPlane['quad'];
const front: CompoundPhotoPlane = { face: 'front', quad: quad([[0,550,-350],[650,550,-350],[650,0,-350],[0,0,-350]]) };
const side: CompoundPhotoPlane = { face: 'right', quad: quad([[650,550,-350],[650,550,110],[650,0,110],[650,0,-350]]) };
const cabinet = (...planes: CompoundPhotoPlane[]): CompoundPhotoNode => ({
  id: 'cabinet', name: 'Тумба', kind: 'casework', finish: { kind: 'board' }, planes: [front, ...planes],
  facades: [{ id: 'door', kind: 'door', quad: front.quad }],
});

describe('calibrated cabinet depth', () => {
  it('uses the matching visible side even when the top hint extends into the background', () => {
    const outlyingTop: CompoundPhotoPlane = { face: 'top', quad: quad([[0,550,-350],[650,550,-350],[650,550,1100],[0,550,1100]]) };
    const result = lowerPhotoCasework(cabinet(side, outlyingTop), camera, [], 0, true, []);
    expect(result?.block.depth).toBeCloseTo(460);
  });

  it('requires a visible joint before using a top-only depth reading', () => {
    const otherTop: CompoundPhotoPlane = { face: 'top', quad: quad([[170,550,-80],[820,550,-80],[820,550,380],[170,550,380]]) };
    expect(lowerPhotoCasework(cabinet(otherTop), camera, [], 0, true, [])).toBeUndefined();
  });
});
