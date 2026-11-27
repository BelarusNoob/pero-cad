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

const marks = [[48, 67], [111, 68], [178, 68], [80, 163], [145, 163]] as const;
const box = (left: number, top: number, right: number, bottom: number): [number, number, number, number] =>
  [left * 1000 / 240, top * 4, right * 1000 / 240, bottom * 4].map(Math.round) as [number, number, number, number];

it('перепроверяет две соседние размеченные строки на одной облицовке, сохраняя их идентификаторы',()=>{
  const setup=()=>{
    const layout=observedHooks(3);
    layout.blocks[0].faces=[{kind:'open',bbox:box(40,42,195,220)}];
    layout.accessories[0].bbox=box(47,60,182,88);
    layout.accessories.push({id:'low',kind:'hooks',parentId:'frame',bbox:box(45,154,184,179),count:3});
    return layout;
  };
  const observed=setup(),raster=picture(marks);
  for(let y=145;y<191;y++)raster.data.fill(21,3*(y*raster.width+158),3*(y*raster.width+176));
  refinePhotographicShortHookRows(observed,raster);
  expect(observed.accessories.map(item=>[item.id,item.count])).toEqual([['hooks',3],['low',2]]);
  const realSixth=setup();
  refinePhotographicShortHookRows(realSixth,picture([...marks,[178,163]]));
  expect(realSixth.accessories.map(item=>item.count)).toEqual([3,3]);
});

it('восстанавливает один крайний крючок по двум смещённым рядам в пределах общей подложки', () => {
  const setup = () => {
    const layout = observedHooks(2);
    layout.blocks[0].faces = [{ kind: 'open', bbox: box(39, 42, 186, 219) }, { kind: 'door', bbox: box(186, 42, 225, 219) }];
    layout.accessories[0].bbox = box(45, 59, 125, 84);
    layout.accessories.push({ id: 'low', kind: 'hooks', parentId: 'frame', bbox: box(72, 152, 155, 176), count: 2 });
    return layout;
  };
  const visible = setup();
  refinePhotographicShortHookRows(visible, picture(marks));
  expect(visible.accessories.map(item => [item.id, item.count])).toEqual([['hooks', 3], ['low', 2]]);
  expect(visible.accessories[0].bbox[2]).toBeGreaterThan(box(0, 0, 175, 0)[2]);
  const authored = setup();
  refinePhotographicShortHookRows(authored, picture(marks), { brief: 'Всего 4 крючка.' });
  expect(authored.accessories).toEqual(setup().accessories);
  const otherDoor = setup();
  refinePhotographicShortHookRows(otherDoor, picture([...marks.filter(([x]) => x !== 178), [193, 68]]));
  expect(otherDoor.accessories.map(item => item.count)).toEqual([2, 2]);
});

function nestedFrame() {
  const layout = observedHooks(5);
  layout.blocks[0].faces = [{ kind: 'open', bbox: box(39, 42, 188, 219) },
    { kind: 'door', bbox: box(188, 42, 222, 219) }];
  layout.accessories[0].bbox = box(62, 79, 166, 195);
  layout.accessories.push({ id: 'individual', parentId: 'frame', kind: 'hooks', bbox: box(133, 105, 158, 135), count: 1 });
  return layout;
}

it('дочитывает обрезанные ряды только в своём пролёте и не считает кромку заграждения креплением', () => {
  const input = nestedFrame();
  input.accessories.push({ id: 'repeat-mark', parentId: 'frame', kind: 'hooks', bbox: box(135, 154, 156, 174), count: 1 });
  input.accessories.push({ id: 'independent', parentId: 'frame', kind: 'hooks', bbox: box(192, 109, 211, 138), count: 1 });
  const raster = picture([...marks, [199, 121]]);
  for (let y = 104; y < 167; y++) {
    raster.data.fill(19, 3 * (y * raster.width + 151), 3 * (y * raster.width + 172));
    raster.data.fill(79, 3 * (y * raster.width + 151), 3 * (y * raster.width + 155));
  }
  refinePhotographicHookRows(input, raster);
  expect(input.accessories.map(item => [item.id, item.count])).toEqual([['hooks-row-1', 3], ['hooks-row-2', 2], ['independent', 1]]);
  expect(input.accessories[0].bbox[0]).toBeLessThan(56 * 1000 / raster.width);
  expect(input.accessories[0].bbox[1]).toBeLessThan(79 * 4);
});

it('сохраняет шестой отдельно читаемый крючок и число сотрудника под заграждением', () => {
  const input = nestedFrame();
  const raster = picture(marks);
  // A real, weaker fitting has contrast against the support on both sides.
  for (let y = 110; y <= 130; y++) for (let x = 145; x <= 149; x++)
    raster.data.set([113, 108, 98], 3 * (y * raster.width + x));
  refinePhotographicHookRows(input, raster);
  expect(input.accessories.map(item => [item.id, item.count])).toEqual([['hooks-row-1', 3], ['hooks-row-2', 2], ['individual', 1]]);
  const confirmed = nestedFrame();
  refinePhotographicHookRows(confirmed, picture(marks), { brief: 'Итого 6 крючков.' });
  expect(confirmed.accessories.reduce((total, item) => total + (item.count ?? 0), 0)).toBe(6);
  expect(confirmed.accessories.some(item => item.id === 'individual')).toBe(true);
});
