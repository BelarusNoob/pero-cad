import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

it('показывает габариты в миллиметрах без изменения исходного масштаба', async () => {
  const { arSizeMillimetres, ArDimensions } = await import('../../apps/web/src/ArPlacementDialog.js');
  const size = arSizeMillimetres([1.123456, 0.81, 0.56]);
  expect(arSizeMillimetres([1, 0, 1])).toEqual([1000, 0, 1000]);
  expect(arSizeMillimetres([0, 0, 0])).toBeUndefined();
  expect(size).toEqual([1123.456, 810, 560]);
  expect(arSizeMillimetres([-1, 0.8, 0.6])).toBeUndefined();
  expect(arSizeMillimetres([1, 0.8, Infinity])).toBeUndefined();

  const html = renderToStaticMarkup(createElement(ArDimensions, { sizeMm: size! }));
  expect(html).toContain('data-ar-size-mm="[1123.456,810,560]"');
  expect(html).toContain('Высота');
  expect(html).toContain('810 мм');
  expect(html).toContain('Глубина');
  expect(html).toContain('560 мм');
});

it('готовит нативную ссылку Quick Look с единственным img и запрещает изменение масштаба', async () => {
  const { ArQuickLookLink } = await import('../../apps/web/src/ArPlacementDialog.js');
  const opened = vi.fn();
  const html = renderToStaticMarkup(createElement(ArQuickLookLink, { url: 'blob:https://cad.example.test/model', opened }));
  expect(html).toMatch(/<a[^>]*rel="ar"[^>]*>\s*<img[^>]*\/>\s*<\/a>/u);
  expect(html).toContain('href="blob:https://cad.example.test/model#allowsContentScaling=0"');
  expect(html).toContain('aria-label="Открыть AR на iPhone или iPad"');
  expect(opened).not.toHaveBeenCalled();
});
