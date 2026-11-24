import { describe, expect, it } from 'vitest';
import type { SourceNote } from '../src/reference-context.js';
import { applyStorageEnvelopes, type StorageEnvelopeLayout } from '../src/storage-envelope.js';

const block = (id: string, name: string, x: number, width: number, height = 2100) =>
  ({ id, name, x, y: 0, z: 0, width, height, depth: 400, yaw: 0, plinth: 95 });

const card = (requirements: string[], extra: Partial<SourceNote> = {}): SourceNote => ({
  image: 1, role: 'specification', subject: 'Техническая карточка', requirements,
  layout: [], measured: [], uncertainty: [], ...extra,
});

describe('Наружные габариты шкафной компоновки', () => {
  it('делит общие боковины между подписанными проёмами и сохраняет явно отмеченный зазор', () => {
    const layout: StorageEnvelopeLayout = {
      blocks: [
        block('left', 'Высокая секция', 0, 400),
        block('seat', 'Банкетка', 400, 600, 360),
        block('cabinet', 'Тумба', 1000, 500, 430),
        block('right', 'Шкаф', 2264, 1800),
      ],
      assumptions: ['Зазор между двумя изделиями ~700 мм оценён по виду.'],
      finishes: { boardMaterial: 'board-white' },
    };
    const source = card([
      'Левый блок — 1564 × 2100 × 400 мм. Правый блок — 1800 × 2100 × 400 мм.',
      'Внутренний проём левого шкафа — 400 × 550 × 290 мм.',
      'Реечная панель и полка — 750 × 230 × 30 мм.',
    ], { measured: [
      { label: 'Высокая секция: чистая ширина проёма', mm: 400 },
      { label: 'Скамья: чистая ширина проёма', mm: 600 },
      { label: 'Тумба: чистая ширина проёма', mm: 500 },
    ] });
    const snapshot = JSON.stringify(layout);
    const result = applyStorageEnvelopes(layout, '', [source]);
    expect(result.layout.blocks.map(({ x, width, height }) => [x, width, height])).toEqual([
      [0, 432, 2100], [432, 600, 360], [1032, 532, 430], [2264, 1800, 2100],
    ]);
    expect(result.layout.blocks[1].sharedSides).toEqual({ left: true, right: true });
    expect(result.adjustments).toEqual([{
      label: 'Левый блок', blockIds: ['left', 'seat', 'cabinet'],
      before: { width: 1500, height: 2100, depth: 400 }, after: { width: 1564, height: 2100, depth: 400 },
      sharedSides: [{ blockId: 'seat', sides: { left: true, right: true } }],
    }]);
    expect(applyStorageEnvelopes(result.layout, '', [source]).layout).toBe(result.layout);
    expect(JSON.stringify(layout)).toBe(snapshot);
  });

  it('связывает полную цепочку из подписанных строк, исключая размер самого ящика', () => {
    const layout: StorageEnvelopeLayout = {
      blocks: [block('first', 'Высокая секция', 0, 400), block('second', 'Тумба', 400, 500, 700)],
      finishes: { boardMaterial: 'board-white' },
    };
    const drawing = card([], { role: 'layout', layout: [
      'Высокая секция: чистая ширина проёма 40 см; Тумба: чистая ширина проёма 500 мм.',
    ], measured: [{ label: 'Тумба: чистая ширина ящика', mm: 444 }] });
    const result = applyStorageEnvelopes(layout, 'Левый блок — 948 × 2100 × 400 мм.', [drawing]);
    expect(result.layout.blocks.map(({ x, width }) => [x, width])).toEqual([[0, 432], [432, 516]]);
    expect(result.layout.blocks[1].sharedSides).toEqual({ left: true });
  });

  it('не назначает общую боковину по арифметике без полной цепочки чистых размеров', () => {
    const layout: StorageEnvelopeLayout = {
      blocks: [block('first', 'Высокая секция', 0, 400), block('second', 'Тумба', 400, 500)],
      finishes: { boardMaterial: 'board-white' },
    };
    const result = applyStorageEnvelopes(layout, '', [card(['Левый блок — 948 × 2100 × 400 мм.'], {
      measured: [{ label: 'Высокая секция: чистая ширина проёма', mm: 400 }],
    })]);
    expect(result.layout.blocks.reduce((sum, item) => sum + item.width, 0)).toBeCloseTo(948);
    expect(result.layout.blocks.some(item => item.sharedSides)).toBe(false);
  });

  it('не назначает боковину соседу, если один выше, а другой глубже', () => {
    const layout: StorageEnvelopeLayout = {
      blocks: [block('first', 'Высокая секция', 0, 400), { ...block('second', 'Тумба', 400, 500, 700), depth: 500 }],
      finishes: { boardMaterial: 'board-white' },
    };
    const result = applyStorageEnvelopes(layout, '', [card(['Левый блок — 948 × 2100 × 500 мм.'], {
      measured: [{ label: 'Высокая секция: чистая ширина проёма', mm: 400 }, { label: 'Тумба: чистая ширина проёма', mm: 500 }],
    })]);
    expect(result.layout.blocks.some(item => item.sharedSides)).toBe(false);
  });

  it('держит промежутки между тремя независимо подписанными изделиями', () => {
    const layout = { blocks: [
      block('left', 'Первый шкаф', 0, 500),
      block('mid', 'Второй шкаф', 750, 600),
      block('right', 'Третий шкаф', 1600, 700),
    ] };
    const result = applyStorageEnvelopes(layout,
      'Левый блок: 550х2100х400 мм; Средний блок: 650х2100х400 мм; Правый блок: 750х2100х400 мм.', []);
    expect(result.layout.blocks.map(({ x, width }) => [x, width])).toEqual([[0, 550], [800, 650], [1700, 750]]);
  });

  it('применяет отдельно подписанный шкаф и учитывает другой порядок осей и единицы', () => {
    const layout = { blocks: [block('cabinet', 'Пенал А', 150, 600)] };
    const result = applyStorageEnvelopes(layout, 'Пенал А (Ш × Г × В) — 85 × 48 × 210 см.', []);
    expect(result.layout.blocks[0]).toMatchObject({ x: 150, width: 850, height: 2100, depth: 480 });
  });

  it('сохраняет неизвестную левую ширину при конфликте и применяет надёжную правую', () => {
    const layout = { blocks: [block('left', 'Шкаф А', 0, 500), block('right', 'Шкаф Б', 800, 650)] };
    const result = applyStorageEnvelopes(layout, '', [card([
      'Левый блок: 600 × 2100 × 400 мм; Левый блок: 650 × 2100 × 400 мм.',
      'Правый блок: 700 × 2100 × 400 мм.',
    ])]);
    expect(result.layout.blocks.map(({ x, width }) => [x, width])).toEqual([[0, 500], [800, 700]]);
    expect(result.adjustments.map(item => item.label)).toEqual(['Правый блок']);
  });

  it('сохраняет компоновку, когда слева и справа невозможно разделить по X', () => {
    const layout = { blocks: [block('one', 'Левый шкаф', 0, 500), block('two', 'Правый шкаф', 500, 550)] };
    const result = applyStorageEnvelopes(layout, 'Левый блок: 550х2100х400 мм; Правый блок: 600х2100х400 мм.', []);
    expect(result.layout).toBe(layout);
    expect(result.adjustments).toEqual([]);
  });

  const stepped = {
    aspect: .5,
    steps: [{ from: 0, to: .25, height: 1 }, { from: .25, to: .625, height: .225 },
      { from: .625, to: 1, height: .35 }],
  };
  const elevationLayout: StorageEnvelopeLayout = {
    blocks: [
      block('tall', 'Высокий пенал', 0, 250, 2000),
      block('seat', 'Банкетка с ящиком', 250, 375, 355),
      block('low', 'Тумба', 625, 375, 340),
      block('other', 'Другой шкаф', 1500, 1200, 2000),
    ],
    assumptions: ['Высоты низких блоков: банкетка 355, тумба 340 мм.', 'Фасады матовые.'],
  };
  const enclosures = card(['Левый блок — 1000 × 2000 × 400 мм. Правый блок — 1200 × 2000 × 400 мм.']);

  it('берёт подписанный верх именованных секций на согласованном фасаде', () => {
    const drawing = card([], {
      role: 'layout', image: 2, elevations: [stepped],
      layout: ['Скамья: корпус 355 наружный, верх (сиденье) на 450 от пола; правая тумба: две части, верх на 700 мм от пола.'],
    });
    const result = applyStorageEnvelopes(elevationLayout, '', [enclosures, drawing]);
    expect(result.layout.blocks.map(({ height }) => height)).toEqual([2000, 450, 700, 2000]);
    expect(result.adjustments[0].profileHeights).toEqual([
      { blockId: 'seat', before: 355, after: 450, estimated: false },
      { blockId: 'low', before: 340, after: 700, estimated: false },
    ]);
    expect(result.layout.assumptions).toEqual(['Фасады матовые.']);
  });

  it('суммирует ясно выделенное приращение над цоколем и помечает неподписанный низ как оценку', () => {
    const drawing = card([], {
      role: 'layout', image: 2, elevations: [stepped],
      measured: [{ label: 'Высота цоколя', mm: 95 }, { label: 'Высота банкетки над цоколем', mm: 355 }],
    });
    const result = applyStorageEnvelopes(elevationLayout, '', [enclosures, drawing]);
    expect(result.layout.blocks.map(({ height }) => height)).toEqual([2000, 450, 700, 2000]);
    expect(result.adjustments[0].profileHeights?.map(change => change.estimated)).toEqual([false, true]);
    expect(result.layout.assumptions).toContain('Высота «Тумба» ≈700 мм по наружному контуру чертежа.');
  });

  it('не переносит высоты с вида, у которого не совпадает положение ступеней', () => {
    const drawing = card([], {
      role: 'layout', image: 2, elevations: [{ ...stepped, steps: [
        { from: 0, to: .4, height: 1 }, { from: .4, to: .625, height: .225 }, { from: .625, to: 1, height: .35 },
      ] }],
    });
    const result = applyStorageEnvelopes(elevationLayout, '', [enclosures, drawing]);
    expect(result.layout).toBe(elevationLayout);
    expect(result.adjustments).toEqual([]);
  });
});
