import { expect, it } from 'vitest';
import { refinePhotographicHookRows } from '../src/fast-appearance-hooks.js';
import type { FastPerception } from '../src/fast-perception.js';

function observedHooks(count?: number): FastPerception {
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [{ id: 'frame', kind: 'cabinet', bbox: [50, 50, 950, 950], faces: [] }],
    accessories: [{ id: 'hooks', parentId: 'frame', kind: 'hooks', bbox: [111, 185, 882, 816], ...(count !== undefined && { count }) }] };
}

function picture(hooks: readonly (readonly [number, number])[]) {
  const width = 240, height = 250, data = Buffer.alloc(width * height * 3, 73);
  for (const [x, y] of hooks) for (let row = y - 10; row <= y + 10; row++) for (let column = x - 2; column <= x + 2; column++) {
    const at = (row * width + column) * 3;
    data[at] = 232; data[at + 1] = 205; data[at + 2] = 169;
  }
  return { width, height, data };
}

it('уточняет положения уже посчитанных крючков по двум подтверждённым рядам', () => {
  const layout = observedHooks(5);
  refinePhotographicHookRows(layout, picture([[47, 68], [112, 70], [182, 71], [81, 180], [153, 180]]));
  expect(layout.accessories.map(item => item.count)).toEqual([3, 2]);
  expect(layout.accessories.map(item => item.bbox.slice(1, 4))).toEqual([
    [expect.any(Number), expect.any(Number), expect.any(Number)], [expect.any(Number), expect.any(Number), expect.any(Number)],
  ]);
  expect(layout.accessories[0].bbox[3]).toBeLessThan(layout.accessories[1].bbox[1]);
});

it('сохраняет исходную разметку при слабых, противоречивых или неподтверждённых положениях', () => {
  for (const [count, marks] of [[5, []], [3, [[47, 68], [112, 70], [182, 71], [81, 180], [153, 180]]],
    [undefined, [[47, 68], [112, 70], [182, 71], [81, 180], [153, 180]]]] as const) {
    const layout = observedHooks(count);
    refinePhotographicHookRows(layout, picture(marks));
    expect(layout).toEqual(observedHooks(count));
  }
});
