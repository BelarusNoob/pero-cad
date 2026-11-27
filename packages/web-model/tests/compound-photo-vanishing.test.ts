import { describe, expect, it } from 'vitest';
import { fitLevelVanishing, type PhotoVanishingEdge } from '../src/compound-photo-vanishing.js';
import type { Vec2 } from '../src/spec.js';

const size = { width: 1600, height: 1000 };
const convergence = ([x, y]: readonly [number, number], [u, v]: readonly [number, number], t: number): Vec2 =>
  [x + (u - x) * t, y + (v - y) * t];
const edge = (point: Vec2, vanishing: Vec2, fraction: number, endError = 0): PhotoVanishingEdge => {
  const [x, y] = convergence(point, vanishing, fraction);
  return [point, [x, y + endError]];
};

const xVanishing: Vec2 = [2530, 174], zVanishing: Vec2 = [-820, 174];
const xLines = [edge([128, 409], xVanishing, .29, .23), edge([352, 782], xVanishing, .22, -.32),
  edge([312, 551], xVanishing, .39, .13), edge([538, 315], xVanishing, .20, -.14)];
const zLines = [edge([1510, 432], zVanishing, .28, -.21), edge([1378, 812], zVanishing, .35, .30),
  edge([1025, 523], zVanishing, .30, -.12), edge([1204, 301], zVanishing, .22, .14)];

describe('level perspective from source lines', () => {
  it('reduces endpoint errors and rejects a nearby-line outlier', () => {
    const seed: [Vec2, Vec2] = [[2480, 148], [-798, 222]];
    const outlier = edge([182, 337], xVanishing, .38, 24);
    const diagonal: PhotoVanishingEdge = [[590, 200], [630, 700]];
    const fit = fitLevelVanishing(seed, [...xLines, ...zLines, outlier, diagonal], size);
    expect(fit).toBeDefined();
    expect(fit!.inliers).toEqual([4, 4]);
    expect(fit!.x[1]).toBe(fit!.z[1]);
    expect(Math.abs(fit!.x[0] - xVanishing[0])).toBeLessThan(5);
    expect(Math.abs(fit!.z[0] - zVanishing[0])).toBeLessThan(5);
    expect(Math.abs(fit!.x[1] - xVanishing[1])).toBeLessThan(1);
    expect(fit!.beforeRmsPx).toBeGreaterThan(.85);
    expect(fit!.afterRmsPx).toBeLessThan(.3);
  });

  it('preserves the caller’s axis ordering and rejects duplicate source edges as extra evidence', () => {
    const fit = fitLevelVanishing([[-798, 222], [2480, 148]], [...xLines, ...zLines, xLines[0], [zLines[1][1], zLines[1][0]]], size);
    expect(fit?.inliers).toEqual([4, 4]);
    expect(fit?.x[0]).toBeLessThan(0);
    expect(fit?.z[0]).toBeGreaterThan(size.width);
  });

  it('falls back when parallel/repeated edges leave the shared horizon indeterminate', () => {
    const xLine = edge([112, 409], xVanishing, .28), zLine = edge([1417, 362], zVanishing, .23);
    const [a, b] = xLine, [c, d] = zLine;
    const sameX = [convergence(a, b, .12), convergence(a, b, .80)] as [Vec2, Vec2];
    const sameZ = [convergence(c, d, .10), convergence(c, d, .85)] as [Vec2, Vec2];
    expect(fitLevelVanishing([xVanishing, zVanishing], [xLine, sameX, zLine, sameZ], size)).toBeUndefined();
    expect(fitLevelVanishing([xVanishing, zVanishing], xLines, size)).toBeUndefined();
  });
});
