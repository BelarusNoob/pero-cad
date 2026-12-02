import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

it('включает измерение отдельно от габаритов и передаёт точки просмотра', async () => {
  const [view, tools] = await Promise.all(['ModelView', 'ViewerTools'].map(name =>
    readFile(new URL(`../../apps/web/src/${name}.tsx`, import.meta.url), 'utf8')));
  expect(view.includes('setMeasurementOptions')).toBe(true);
  expect(view).toContain('data-measurement-active');
  expect(tools).toContain('Авторские размеры');
  expect(view).toMatch(/resetExplosion\(controller\.current\);[\s\S]{0,180}setRulerEnabled\(true\)/u);
});

it('доступ к линейке требует полной модели даже при наличии упрощённой геометрии', async () => {
  const view = await readFile(new URL('../../apps/web/src/ModelView.tsx', import.meta.url), 'utf8');
  const availability = /const rulerAvailable = ([^;]+);/u.exec(view)?.[1];
  expect(availability).toContain("viewer.phase === 'ready'");
  expect(availability?.includes("'limited'")).toBe(false);
  expect(view).toContain('Точный замер доступен после загрузки полной 3D-модели.');
});

it('сохраняет первые две точки и не принимает неполную геометрию', async () => {
  const { appendRulerPoint } = await import('../../apps/web/src/viewer-ruler.js');
  const a = { partId: 'side', point: [0, 0, 0] as [number, number, number], snap: 'vertex' as const };
  const b = { partId: 'front', point: [30, 40, 0] as [number, number, number], snap: 'edge' as const };
  const invalid = { ...a, point: [Number.NaN, 0, 0] as [number, number, number] };
  expect(appendRulerPoint([], invalid)).toHaveLength(0);
  const pair = appendRulerPoint(appendRulerPoint([], a), b);
  expect(pair).toEqual([a, b]);
  expect(appendRulerPoint(pair, a)).toBe(pair);
});

it('показывает доступные подсказки, привязки и точное значение в мм', async () => {
  const source = await readFile(new URL('../../apps/web/src/ViewerMeasurement.tsx', import.meta.url), 'utf8').catch(() => '');
  expect(source.includes('Выберите первую точку')).toBe(true);
  for (const text of ['Выберите вторую точку', 'Очистить измерение', 'Закрыть линейку', 'data-measurement-mm',
    'data-snap-first', 'data-snap-second', 'Вершина', 'Ребро', 'Поверхность']) expect(source).toContain(text);
});

it('резервирует обе строки линейки и сохраняет полные доступные имена компактных кнопок', async () => {
  const [view, style] = await Promise.all(['ViewerMeasurement.tsx', 'viewer-measurement.css'].map(name =>
    readFile(new URL(`../../apps/web/src/${name}`, import.meta.url), 'utf8')));
  expect([...view.matchAll(/<Text [^>]*className="viewer-measurement-line[^"]*"/gu)]).toHaveLength(2);
  expect(style).toMatch(/\.viewer-measurement-line \{[^}]*block-size: 1\.4em/u);
  expect(view).toMatch(/aria-label="Очистить измерение"[^>]*>Очистить<\/Button>/u);
  expect(view).toMatch(/aria-label="Закрыть линейку"[^>]*>Закрыть<\/Button>/u);
});
