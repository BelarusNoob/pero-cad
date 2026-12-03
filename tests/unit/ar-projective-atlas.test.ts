import { SRGBColorSpace } from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { createProjectiveAtlas } from '../../apps/web/src/ar-projective-atlas';
import type { ProjectiveAtlasPage } from '../../apps/web/src/ar-projective-atlas';

function installCanvas() {
  const putImageData = vi.fn((image: ImageData, x: number, y: number, left: number, top: number, width: number, height: number) => {
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) {
      const start = ((top + row) * image.width + left) * 4;
      pixels.set(image.data.subarray(start, start + width * 4), row * width * 4);
    }
    return pixels;
  });
  const canvas = {
    width: 0, height: 0, getContext: vi.fn(() => ({ putImageData })),
  };
  const createElement = vi.fn(() => canvas);
  vi.stubGlobal('document', { createElement });
  vi.stubGlobal('ImageData', class {
    constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {}
  });
  return { canvas, putImageData, createElement };
}

afterEach(() => vi.unstubAllGlobals());

it('складывает развёртки в одну текстуру, меняя лишь порядок строк WebGL', () => {
  const { canvas, putImageData, createElement } = installCanvas();
  const atlas = createProjectiveAtlas(8, vi.fn());
  const first = atlas.write(1, 2, Uint8Array.of(100, 40, 60, 61, 15, 60, 25, 90));
  const second = atlas.write(2, 1, Uint8Array.of(32, 7, 81, 13, 49, 255, 1, 0));

  expect(createElement).not.toHaveBeenCalled();
  expect(second).toEqual({ page: first.page, x: 1, y: 0 });
  expect([first.page.width, first.page.height]).toEqual([3, 2]);
  const texture = first.page.finish();
  expect(texture.image).toBe(canvas);
  expect(texture.colorSpace).toBe(SRGBColorSpace);
  expect(first.page.finish()).toBe(texture);
  expect(putImageData).toHaveBeenCalledTimes(1);
  expect(putImageData.mock.calls[0].slice(1)).toEqual([0, 0, 0, 0, 3, 2]);
  expect(canvas.width).toBe(3);
  expect([...putImageData.mock.results[0].value]).toEqual([
    15, 60, 25, 90, 32, 7, 81, 13, 49, 255, 1, 0,
    100, 40, 60, 61, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  atlas.release();
  expect(first.page.finish()).toBe(texture);
});

it('упаковывает 250 тысяч маленьких развёрток в две страницы без создания canvas до выгрузки', () => {
  const { createElement } = installCanvas();
  let reserved = 0;
  const atlas = createProjectiveAtlas(2048, delta => { reserved += delta; });
  const pixels = new Uint8Array(5 * 5 * 4);
  const pages = new Set<ProjectiveAtlasPage>();
  for (let chart = 0; chart < 250_000; chart++) pages.add(atlas.write(5, 5, pixels).page);

  expect(pages.size).toBe(2);
  expect(reserved).toBeLessThanOrEqual(7 * 1024 * 1024);
  expect(createElement).not.toHaveBeenCalled();
  atlas.release();
  expect(() => [...pages][0].finish()).toThrow(/атлас/u);
});

it('резервирует память до роста и сохраняет текущую раскладку при отказе', () => {
  const { putImageData } = installCanvas();
  let reserved = 0;
  let budget = 4;
  const atlas = createProjectiveAtlas(8, delta => {
    if (reserved + delta > budget) throw new Error('Предел памяти');
    reserved += delta;
  });
  const first = atlas.write(2, 2, new Uint8Array(16).fill(25));
  expect(() => atlas.write(3, 2, new Uint8Array(24))).toThrow('Предел памяти');
  expect([first.page.width, first.page.height, reserved]).toEqual([2, 2, 4]);
  expect(() => atlas.write(2, 2, new Uint8Array(15))).toThrow(/атлас/u);

  budget = 8;
  const second = atlas.write(2, 2, new Uint8Array(16).fill(90));
  expect(second).toEqual({ page: first.page, x: 2, y: 0 });
  first.page.finish();
  expect([...putImageData.mock.results[0].value.subarray(0, 16)]).toEqual([
    25, 25, 25, 25, 25, 25, 25, 25, 90, 90, 90, 90, 90, 90, 90, 90,
  ]);
  atlas.release();
  expect(() => atlas.write(1, 1, new Uint8Array(4))).toThrow(/атлас/u);
});
