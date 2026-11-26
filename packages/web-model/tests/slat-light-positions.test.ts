import { expect, it } from 'vitest';
import { anchoredLightPositions } from '../src/slat-light-positions.js';

it('сохраняет измеренные центры световых вставок между соседними шарами', () => {
  const height = 2600, diameter = 55;
  const levels = [.149, .547, .838];
  const { positions, illuminated } = anchoredLightPositions(levels, 38, height, diameter);
  expect([...illuminated].sort((a, b) => a - b).map(i => positions[i])).toEqual(levels.map(level => level * height));
  expect(positions.length).toBe(38);
  expect(positions[0]).toBeGreaterThanOrEqual(diameter / 2);
  expect(positions.at(-1)).toBeLessThanOrEqual(height - diameter / 2);
  for (let i = 1; i < positions.length; i++) expect(positions[i] - positions[i - 1]).toBeGreaterThanOrEqual(diameter - .0001);
});

it('отклоняет измерения, которые нельзя реализовать с заданным диаметром и количеством', () => {
  expect(() => anchoredLightPositions([.24, .47], 3, 100, 32)).toThrow(/несовместимы/u);
  expect(() => anchoredLightPositions([.02], 3, 100, 32)).toThrow(/несовместимы/u);
});
