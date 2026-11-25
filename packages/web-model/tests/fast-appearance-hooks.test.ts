import { expect, it } from 'vitest';
import sharp from 'sharp';
import { hasSpecifiedHookCount, refinePhotographicHookRows, refinePhotographicShortHookRows } from '../src/fast-appearance-hooks.js';
import { refineConstructionDetails, refineFacadeLayout } from '../src/fast-appearance.js';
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

it('различает два шахматных ряда, если общий маркер обрезал крайние крючки', () => {
  const marks = [[47,68], [112,70], [182,71], [80,180], [147,180]] as const;
  const observed = observedHooks(6);
  observed.accessories[0].bbox = [214,185,743,816];
  const measured = structuredClone(observed);
  refinePhotographicHookRows(measured,picture(marks));
  expect(measured.accessories.map(item=>item.count)).toEqual([3,2]);
  refinePhotographicHookRows(observed,picture(marks),{brief:'Требуется 6 крючков.'});
  expect(observed.accessories.map(item=>item.count)).toEqual([6]);
  const unmatched=observedHooks(6);
  refinePhotographicHookRows(unmatched,picture([[47,68],[112,70],[182,71],[47,180],[182,180]]));
  expect(unmatched.accessories.map(item=>item.count)).toEqual([6]);
});

function shortRow(count: 2 | 3 = 3) {
  const layout = observedHooks(count);
  layout.accessories[0].bbox = [250, 680, 733, 780];
  return layout;
}

it('внутри размеченной короткой полосы уточняет число, сохраняя ID и остальные детали', async () => {
  const input = shortRow();
  input.accessories.push({ ...input.accessories[0], id: 'decor', kind: 'panel', bbox: [120, 520, 900, 900] });
  const raster = picture([[70, 180], [163, 181]]);
  const bytes = await sharp(raster.data, { raw: { width: raster.width, height: raster.height, channels: 3 } }).png().toBuffer();
  for (const result of [await refineConstructionDetails(input, bytes, { hooks: true }), await refineFacadeLayout(input, bytes, [], [])]) {
    expect(result.accessories[0]).toMatchObject({ id: 'hooks', count: 2, parentId: 'frame' });
    expect(result.accessories[1]).toEqual(input.accessories[1]);
    expect(result.accessories[0].bbox[0]).toBeGreaterThanOrEqual(input.accessories[0].bbox[0]);
    expect(result.accessories[0].bbox[2]).toBeLessThanOrEqual(input.accessories[0].bbox[2]);
  }
  expect(input.accessories[0].count).toBe(3);
  const three = shortRow(2);
  refinePhotographicShortHookRows(three, picture([[70, 180], [115, 179], [163, 181]]));
  expect(three.accessories[0].count).toBe(3);
});

it('сохраняет заданные числа и пропускает слабые, закрытые или неразмеченные участки', () => {
  const clear = picture([[70, 180], [163, 181]]);
  for (const brief of ['Три крючка.', 'Крючки: верхний ряд — 3, нижний — 2.', 'Для правой секции 3 крючка.']) {
    expect(hasSpecifiedHookCount(brief)).toBe(true);
    const layout = shortRow();
    refinePhotographicShortHookRows(layout, clear, { brief });
    expect(layout).toEqual(shortRow());
  }
  expect(hasSpecifiedHookCount('Оставь один ящик и крючки.')).toBe(false);
  const obstructed = picture([[70, 180], [163, 181]]);
  for (let y = 164; y < 202; y++) obstructed.data.fill(17, (y * obstructed.width + 105) * 3, (y * obstructed.width + 151) * 3);
  const weak = picture([[70, 180], [163, 181]]);
  weak.data = Buffer.from(weak.data.map(value => value > 100 ? 81 : 73));
  const grain = picture([]);
  for (let y = 138; y < 221; y++) for (const x of [70, 163])
    grain.data.fill(203, (y * grain.width + x - 3) * 3, (y * grain.width + x + 4) * 3);
  for (const image of [obstructed, weak, grain]) {
    const layout = shortRow();
    refinePhotographicShortHookRows(layout, image);
    expect(layout).toEqual(shortRow());
  }
  const noLabel = shortRow();
  noLabel.accessories[0].kind = 'panel';
  delete noLabel.accessories[0].count;
  refinePhotographicShortHookRows(noLabel, clear);
  expect(noLabel.accessories.map(item => item.kind)).toEqual(['panel']);
});
