import { describe, expect, it } from 'vitest';
import { effectiveReviewZoom, frameHalfHeight, restoreReviewFraming, reviewCameraFitsModel, reviewPerspectiveFov,
  validReviewCamera } from '../../apps/web/src/review-camera.js';
import type { ReviewCamera } from '../../apps/web/src/review-camera.js';

const camera: ReviewCamera = { position: [1, 2, 3], target: [0.2, 0.1, 0.4], up: [0, 1, 0], zoom: 1.4 };

describe('Камера комментария к детали', () => {
  it('сохраняет видимый масштаб между ортографическими видами, даже если исходный zoom вне пределов общей рамки', () => {
    const iso = { halfWidth: 3, halfHeight: 2 };
    const front = { halfWidth: 1, halfHeight: .3 };
    const aspect = 1.4;
    const effective = effectiveReviewZoom(2.2, front, iso, aspect);
    expect(effective).toBeGreaterThan(4);
    const restored = restoreReviewFraming(effective, iso, .3, 4);
    expect(restored.zoom).toBe(4);
    expect(restored.zoom / frameHalfHeight(restored.frame, aspect)).toBeCloseTo(2.2 / frameHalfHeight(front, aspect), 12);
    expect(effectiveReviewZoom(restored.zoom, restored.frame, iso, aspect)).toBeCloseTo(effective, 12);
  });

  it('сохраняет масштаб текущего окна при широком и узком формате просмотра', () => {
    const iso = { halfWidth: 1.9, halfHeight: .9 };
    const side = { halfWidth: .7, halfHeight: .9 };
    for (const aspect of [.6, 1.7]) {
      const zoom = effectiveReviewZoom(.8, side, iso, aspect);
      const restored = restoreReviewFraming(zoom, iso, .3, 4);
      expect(restored.zoom / frameHalfHeight(restored.frame, aspect)).toBeCloseTo(.8 / frameHalfHeight(side, aspect), 12);
    }
  });

  it('принимает сохранённый ракурс и отклоняет вырожденные или нечисловые параметры до движения камеры', () => {
    expect(validReviewCamera(camera)).toBe(true);
    expect(validReviewCamera({ ...camera, position: camera.target })).toBe(false);
    expect(validReviewCamera({ ...camera, up: [0, 0, 0] })).toBe(false);
    expect(validReviewCamera({ ...camera, position: [0, 1, 0], target: [0, 0, 0] })).toBe(false);
    expect(validReviewCamera({ ...camera, position: [0, 1, .000001], target: [0, 0, 0] })).toBe(true);
    expect(validReviewCamera({ ...camera, zoom: Number.NaN })).toBe(false);
    expect(validReviewCamera({ ...camera, zoom: 0 })).toBe(false);
  });

  it('ограничивает удалённость и масштаб сохранённого ракурса по габариту редакции', () => {
    const center = [0, 0, 0] as const;
    expect(reviewCameraFitsModel(camera, center, 1, .55)).toBe(true);
    expect(reviewCameraFitsModel({ ...camera, position: [300, 400, 500] }, center, 1, .55)).toBe(false);
    expect(reviewCameraFitsModel({ ...camera, target: [300, 400, 500] }, center, 1, .55)).toBe(false);
    expect(reviewCameraFitsModel({ ...camera, zoom: 9000 }, center, 1, .55)).toBe(false);
    expect(reviewCameraFitsModel({ ...camera, zoom: .0001 }, center, 1, .55)).toBe(false);
    expect(reviewCameraFitsModel({ ...camera, zoom: 6 }, center, 1, .55)).toBe(true);
  });

  it('проверяет масштаб перспективы по расстоянию до цели и исходному zoom', () => {
    const center = [0, 0, 0] as const;
    const perspective: ReviewCamera = { ...camera, position: [0, 0, 1.6], target: [0, 0, 0],
      zoom: .2, projection: 'perspective' };
    expect(reviewCameraFitsModel(perspective, center, 1, 10)).toBe(true);
    expect(reviewPerspectiveFov).toBe(45);
    expect(reviewCameraFitsModel({ ...perspective, position: [0, 0, .001], zoom: 1 }, center, 1, .55)).toBe(false);
    expect(reviewCameraFitsModel({ ...perspective, zoom: .01 }, center, 1, .55)).toBe(false);
  });

  it('восстанавливает предел перспективного отдаления после смещения цели', () => {
    const center = [0, 0, 0] as const;
    const panned: ReviewCamera = { ...camera, position: [.1, 0, 8], target: [.1, 0, 0], zoom: 1 };
    expect(reviewCameraFitsModel(panned, center, 1, .55)).toBe(false);
    expect(reviewCameraFitsModel({ ...panned, projection: 'perspective' }, center, 1, .55)).toBe(true);
  });

  it('отклоняет неизвестную проекцию и перспективу за допустимыми границами модели', () => {
    const center = [0, 0, 0] as const;
    const perspective: ReviewCamera = { ...camera, projection: 'perspective' };
    expect(validReviewCamera({ ...perspective, projection: 'unknown' } as unknown as ReviewCamera)).toBe(false);
    expect(reviewCameraFitsModel({ ...perspective, position: [0, 0, 9] }, center, 1, .55)).toBe(false);
    expect(reviewCameraFitsModel({ ...perspective, position: [0, 0, -7], target: [0, 0, -9] }, center, 1, .55)).toBe(false);
    expect(reviewCameraFitsModel({ ...perspective, position: [0, 0, 5], target: [0, 0, -5] }, center, 1, .55)).toBe(false);
  });
});
