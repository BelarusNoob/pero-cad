import { expect, it, vi } from 'vitest';
import { drawViewerPartNumbers } from '../../apps/web/src/viewer-part-numbers.js';
import type { ViewerPartNumberCandidate } from '../../apps/web/src/viewer-part-numbers.js';
import type { ScreenRect } from '../../apps/web/src/viewer-measurement-overlay.js';

function candidate(number: string, x: number, y: number, depth: number, selected = false): ViewerPartNumberCandidate {
  return { id: number, number, x, y, depth, selected };
}

function overlay(width = 390, height = 844) {
  const captions: { text: string; box: ScreenRect }[] = [];
  let box: ScreenRect;
  const measureText = vi.fn((text: string) => ({ width: text.length * 6 }));
  const context = {
    save() {}, restore() {}, beginPath() {}, fill() {}, measureText,
    roundRect(left: number, top: number, sizeX: number, sizeY: number) {
      box = { left, top, right: left + sizeX, bottom: top + sizeY };
    },
    fillText(text: string) { captions.push({ text, box }); },
  } as unknown as CanvasRenderingContext2D;
  function draw(candidates: readonly ViewerPartNumberCandidate[], obstacles: readonly ScreenRect[] = []) {
    captions.length = 0;
    drawViewerPartNumbers(context, { candidates, width, height, obstacles, dark: false });
    return [...captions];
  }
  return { draw, measureText };
}

function overlap(a: ScreenRect, b: ScreenRect) {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

it('показывает выбранную деталь и ближайшую из перекрывающихся деталей', () => {
  const { draw } = overlay();
  const captions = draw([
    candidate('задняя', 140, 45, .8),
    candidate('0017', 140, 45, -.3),
    candidate('ближняя', 210, 100, -.8),
    candidate('выбранная', 210, 100, .9, true),
  ]);
  expect(captions.map(item => item.text)).toEqual(['выбранная', '0017']);
});

it('учитывает прямоугольники кнопок, подписей размеров, границы холста и повторные узлы той же детали', () => {
  const { draw } = overlay();
  const obstacles = [{ left: 16, top: 20, right: 90, bottom: 60 },
    { left: 155, top: 133, right: 190, bottom: 151 }];
  const captions = draw([
    candidate('под кнопкой', 80, 36, -.5),
    candidate('рядом с размером', 204, 140, -.4),
    candidate('край', 4, 190, -.3),
    candidate('вне камеры', 430, 200, 0),
    candidate('нечисловая', 220, 180, Number.NaN),
    candidate('028', 280, 100, .1),
    candidate('028', 285, 200, .2),
    { ...candidate('028', 285, 250, .4), id: 'другая деталь' },
  ], obstacles);
  expect(captions.map(item => item.text)).toEqual(['028', '028']);
  expect(captions.every(({ box }) => obstacles.every(obstacle => !overlap(box, obstacle)))).toBe(true);
});

it('ограничивает число подписей на 1 110 деталях и переиспользует измеренные ширины', () => {
  const { draw, measureText } = overlay(1440, 900);
  const candidates = Array.from({ length: 1_110 }, (_, index) =>
    candidate(String(index + 1), 23 + index % 30 * 45, 12 + Math.floor(index / 30) * 24, index));
  const first = draw(candidates);
  expect(first).toHaveLength(128);
  expect(measureText).toHaveBeenCalledTimes(first.length);
  for (const [index, { box }] of first.entries()) {
    expect(first.slice(index + 1).some(item => overlap(box, item.box))).toBe(false);
  }
  expect(draw(candidates)).toEqual(first);
  expect(measureText).toHaveBeenCalledTimes(first.length);

  measureText.mockClear();
  expect(draw(candidates, [{ left: 0, top: 0, right: 1440, bottom: 900 }])).toEqual([]);
  expect(measureText).not.toHaveBeenCalled();
});
