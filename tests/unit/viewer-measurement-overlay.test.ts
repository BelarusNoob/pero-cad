import { expect, it, vi } from 'vitest';
import { drawViewerMeasurements } from '../../apps/web/src/viewer-measurement-overlay.js';
import type { ScreenRect } from '../../apps/web/src/viewer-measurement-overlay.js';
import type { ViewerMeasurementPoint } from '../../apps/web/src/viewer-measurements.js';
import type { AuthoredDimension, Vec3 } from '../../apps/web/src/types.js';

function dimension(id: string, y: number, anchor: Vec3): AuthoredDimension {
  const start: Vec3 = [110, y, 0], end: Vec3 = [220, y, 0];
  return { id, source: 'skp', kind: 'linear', start, end, lineStart: start, lineEnd: end,
    valueMm: 110, label: id, labelPosition: anchor };
}

function paint(authored: readonly AuthoredDimension[], points: readonly ViewerMeasurementPoint[] = [],
  obstacles: readonly ScreenRect[] = [], labelObstacles?: ScreenRect[]) {
  const captions = new Map<string, ScreenRect>();
  const leaders: [number, number][] = [];
  const measureText = vi.fn((text: string) => ({ width: text.length * 5 }));
  let lines = 0;
  let box: ScreenRect;
  let dashed = false;
  const context = {
    save() {}, restore() {}, beginPath() {}, lineTo() { lines++; }, stroke() {}, fill() {}, arc() {},
    setLineDash(value: number[]) { dashed = value.length > 0; },
    moveTo(x: number, y: number) { if (dashed) leaders.push([x, y]); },
    measureText,
    roundRect(left: number, top: number, width: number, height: number) {
      box = { left, top, right: left + width, bottom: top + height };
    },
    fillText(text: string) { captions.set(text, box); },
  };
  const project = vi.fn(([x, y]: Vec3) => [x, y] as const);
  drawViewerMeasurements(context as unknown as CanvasRenderingContext2D,
    { authored, points, project, width: 320, height: 390, dark: false, obstacles, labelObstacles });
  return { captions, leaders, project, measureText, lines };
}

function overlap(a: ScreenRect, b: ScreenRect) {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

it('разводит обе близкие авторские подписи в одном кадре', () => {
  const { captions } = paint([dimension('Первый размер', 156, [160, 113, 0]),
    dimension('Второй размер', 176, [165, 114, 0])]);
  expect(captions.size).toBe(2);
  expect(overlap(captions.get('Первый размер')!, captions.get('Второй размер')!)).toBe(false);
});

it('отводит подпись от чужой линии и соединяет её с собственной цепочкой', () => {
  const { captions, leaders } = paint([dimension('Размер детали', 156, [165, 120, 0]),
    dimension('Чужая линия', 120, [230, 82, 0])]);
  const caption = captions.get('Размер детали')!;
  expect(caption).toBeDefined();
  expect(overlap(caption, { left: 110, top: 119, right: 220, bottom: 121 })).toBe(false);
  expect(leaders).toContainEqual([165, 156]);
});

it('даёт активной линейке приоритет при совпадении предпочтительных позиций', () => {
  const points: ViewerMeasurementPoint[] = [
    { partId: 'p', snap: 'surface', point: [115, 160, 0] },
    { partId: 'p', snap: 'surface', point: [175, 160, 0] },
  ];
  const { captions } = paint([dimension('Размер автора', 110, [145, 148, 0])], points);
  expect(captions.get('60 мм')).toMatchObject({ top: 139, bottom: 157 });
  expect(overlap(captions.get('60 мм')!, captions.get('Размер автора')!)).toBe(false);
});

it('передаёт занятые области нарисованных размеров для номеров деталей', () => {
  const labelObstacles: ScreenRect[] = [];
  const points: ViewerMeasurementPoint[] = [{ partId: 'p', snap: 'surface', point: [115, 160, 0] },
    { partId: 'p', snap: 'surface', point: [175, 160, 0] }];
  const { captions } = paint([dimension('Размер автора', 110, [145, 148, 0])], points, [], labelObstacles);
  expect(captions.size).toBe(2);
  expect(labelObstacles).toEqual([...captions.values()]);
});

it('ограничивает подбор подписей насыщенного SKP, сохраняя все линии', () => {
  const authored = Array.from({ length: 3_000 }, (_, i) => dimension(`Размер ${i}`, 160, [160, 110, 0]));
  const first = paint(authored);
  expect(first.measureText.mock.calls.length).toBeLessThan(80);
  expect(first.project).toHaveBeenCalledTimes(12_000 + first.measureText.mock.calls.length);
  expect(first.lines).toBeGreaterThanOrEqual(15_000);
  expect(first.captions.size).toBeGreaterThan(0);
  expect(first.captions.size).toBeLessThan(30);
  expect(paint(authored).captions).toEqual(first.captions);
});

it('ограничивает попытки даже при полностью занятом месте для подписей', () => {
  const authored = Array.from({ length: 3_000 }, (_, i) => dimension(`Размер ${i}`, 160, [160, 110, 0]));
  const blocked = paint(authored, [], [{ left: 0, top: 0, right: 320, bottom: 390 }]);
  expect(blocked.measureText).toHaveBeenCalledTimes(2048);
  expect(blocked.project).toHaveBeenCalledTimes(12_000 + 2048);
  expect(blocked.captions.size).toBe(0);
  expect(blocked.lines).toBe(15_000);
});
