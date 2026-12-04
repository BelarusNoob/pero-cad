import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { PeroAppearanceProvider } from '../../apps/web/src/appearance.js';

afterEach(() => vi.unstubAllGlobals());

it.each(['light', 'dark'])('передаёт в Mantine палитру и гарнитуры PERO для схемы %s', scheme => {
  vi.stubGlobal('window', {
    localStorage: { getItem: () => scheme },
    matchMedia: () => ({ matches: scheme === 'dark' }),
  });
  const styles = renderToStaticMarkup(createElement(PeroAppearanceProvider, { children: null })).toLowerCase();
  expect(styles).toMatch(/--mantine-color-pero-9:\s*#0b1012\b/u);
  expect(styles).toMatch(/--mantine-color-pero-1:\s*#f3f0ec\b/u);
  expect(styles).not.toContain('#3b5848');
  expect(styles).toMatch(/--mantine-font-family:\s*'aeonik pro',\s*arial,\s*sans-serif;/u);
  expect(styles).toMatch(/--mantine-font-family-monospace:\s*'aeonik mono',/u);
});
