import { expect, it, vi } from 'vitest';
import { drawViewerPartNumbers, numberFitsViewport } from '../../apps/web/src/viewer-part-numbers.js';
import type { ViewerPartNumberCandidate } from '../../apps/web/src/viewer-part-numbers.js';
import type { ScreenRect } from '../../apps/web/src/viewer-measurement-overlay.js';

function candidate(number: string, x: number, y: number, depth: number, selected = false): ViewerPartNumberCandidate {
  return { id: number, number, x, y, depth, selected };
}

function overlay(width = 390, height = 844) {
  const captions: { text: string; box: ScreenRect }[] = [];
  let box: ScreenRect;
  const measureText = vi.fn((text: string) => ({ width: text.length * 6 }));
  const fill = vi.fn();
  const context = {
    save() {}, restore() {}, beginPath() {}, fill, measureText,
    roundRect(left: number, top: number, sizeX: number, sizeY: number) {
      box = { left, top, right: left + sizeX, bottom: top + sizeY };
    },
    fillText(text: string) { captions.push({ text, box }); },
  } as unknown as CanvasRenderingContext2D;
  function draw(candidates: readonly ViewerPartNumberCandidate[], obstacles: readonly ScreenRect[] = [],
    occluded?: ReadonlySet<string>, visitLayout?: (candidate: ViewerPartNumberCandidate) => void | 'occluded' | 'pause') {
    captions.length = 0;
    drawViewerPartNumbers(context, { candidates, width, height, obstacles, dark: false, occluded, visitLayout });
    return [...captions];
  }
  return { context, draw, measureText, fill };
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

it('освобождает место перекрытой детали и сохраняет такой же номер другой детали', () => {
  const { draw, measureText } = overlay();
  const candidates = [
    { ...candidate('028', 140, 45, .8, true), id: 'hidden' },
    { ...candidate('028', 210, 100, -.1), id: 'other' },
    { ...candidate('017', 140, 45, -.3), id: 'front' },
  ];
  const captions = draw(candidates, [], new Set(['hidden']));
  expect(captions.map(item => [item.text, item.box.top])).toEqual([['017', 37], ['028', 92]]);
  expect(measureText).toHaveBeenCalledTimes(2);
  expect(draw(candidates).map(item => [item.text, item.box.top])).toEqual([['028', 37], ['028', 92]]);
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

it.each([270, 276])('проверяет рамку запасной пробы рядом с препятствием на x=%i', left => {
  const { context, draw } = overlay();
  const obstacles = [{ left, top: 125, right: 284, bottom: 153 }];
  for (const [x, fits] of [[259.5, false], [241.06, true]] as const) {
    expect(numberFitsViewport(context, 'П-02', x, 140, 390, 844, obstacles)).toBe(fits);
    expect(draw([candidate('П-02', x, 140, 0)], obstacles)).toHaveLength(Number(fits));
  }
});

it('возвращает только фактически размещённые подписи в сухом проходе без отрисовки', () => {
  const { draw, fill } = overlay(1440, 900);
  const candidates = Array.from({ length: 1_110 }, (_, index) =>
    candidate(String(index + 1), 23 + index % 30 * 45, 12 + Math.floor(index / 30) * 24, index, index === 80));
  const obstacles = [{ left: 0, top: 0, right: 180, bottom: 40 }];
  const occluded = new Set(['9', '17', '81']);
  const visited: string[] = [];
  expect(draw(candidates, obstacles, occluded, item => { visited.push(item.id); })).toEqual([]);
  expect(fill).not.toHaveBeenCalled();
  expect(visited).toHaveLength(128);
  const captions = draw(candidates, obstacles, occluded);
  expect(visited).toEqual(captions.map(item => item.text));
  expect(fill).toHaveBeenCalledTimes(128);
});

it('пропускает стек перекрытых подписей до резерва ячеек и лимита', () => {
  const { draw, fill } = overlay(1440, 900);
  const covered = Array.from({ length: 300 }, (_, index) => candidate('c' + index, 30, 20, index));
  const exposed = Array.from({ length: 129 }, (_, index) =>
    candidate('p' + index, 30 + index % 20 * 60, 20 + Math.floor(index / 20) * 30, 300 + index));
  const visited: string[] = [];
  expect(draw([...covered, ...exposed], [], undefined, item => {
    visited.push(item.id);
    if (item.depth < 300) return 'occluded';
  })).toEqual([]);
  expect(visited).toHaveLength(428);
  expect(visited).toEqual([...covered, ...exposed.slice(0, 128)].map(item => item.id));
  expect(fill).not.toHaveBeenCalled();
});

it('останавливает сухой проход по сигналу до следующей подписи', () => {
  const { draw, fill } = overlay();
  const candidates = [candidate('01', 80, 40, 0), candidate('02', 80, 90, 1), candidate('03', 80, 140, 2)];
  const visited: string[] = [];
  expect(draw(candidates, [], undefined, item => {
    visited.push(item.id);
    if (item.id === '02') return 'pause';
  })).toEqual([]);
  expect(visited).toEqual(['01', '02']);
  expect(fill).not.toHaveBeenCalled();
  expect(draw(candidates).map(item => item.text)).toEqual(['01', '02', '03']);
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
