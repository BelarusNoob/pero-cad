import { describe, expect, it } from 'vitest';
import { fitCabinetPhotoBox, type CabinetPhotoCorner } from '../src/compound-photo-box.js';
import type { CameraMatrix } from '../src/verify-photo-projection.js';

const camera: CameraMatrix = [
  [980, 0, 355, 510_000],
  [25, -910, 240, 470_000],
  [.15, 0, 1, 1200],
];
const initial = { min: [102, 0, 232] as [number, number, number], max: [702, 424, 626] as [number, number, number] };
const corners = ([0, 1] as const).flatMap(x => ([0, 1] as const).flatMap(y => ([0, 1] as const).map(z => [x, y, z] as const)));
const controls = corners.map(([x, y, z]): CabinetPhotoCorner => {
  const xyz = [110 + 600 * x, 450 * y, 240 + 420 * z, 1];
  const projected = camera.map(row => row.reduce((sum, value, i) => sum + value * xyz[i], 0));
  return { corner: [x, y, z], image: [projected[0] / projected[2], projected[1] / projected[2]] };
});

describe('Fitting one physical cabinet to the visible source corners', () => {
  it('recovers the footprint and preserves the signed width and the floor', () => {
    const fit = fitCabinetPhotoBox(camera, controls, initial, { min: [undefined, 0, undefined], size: [600, undefined, undefined] });
    expect(fit?.min[0]).toBeCloseTo(110, 2);
    expect(fit?.min[1]).toBe(0);
    expect(fit?.max[1]).toBeCloseTo(450, 2);
    expect(fit?.max[2]).toBeCloseTo(660, 2);
    expect(fit?.max[0]! - fit?.min[0]!).toBe(600);
    expect(fit?.fittedRms).toBeLessThan(.01);
  });

  it('keeps an unknown depth unresolved for a single frontal plane', () => {
    expect(fitCabinetPhotoBox(camera, controls.filter(point => point.corner[2] === 0), initial,
      { min: [undefined, 0, undefined], size: [600, undefined, undefined] })).toBeUndefined();
  });
});
