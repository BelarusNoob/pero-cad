import { describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../src/model-steps.js';
import type { WebTurnInput } from '../src/planner.js';
import type { SourceNote } from '../src/reference-context.js';
import { compileScene } from '../src/scene.js';
import { modelError } from '../src/spec.js';
import { buildStorageComposition } from '../src/storage-composition.js';
import { reviewStorageDimensions, storageWidthBudget, type StorageDimensionBinding } from '../src/storage-dimensions.js';
import { applyStorageOrder, storageOrder } from '../src/storage-order.js';

const board = 'board-white';
const input: WebTurnInput = { text: 'По этим чертежам.', images: [], history: [], current: null };
const note = (measured: SourceNote['measured'], layout: string[] = [], requirements: string[] = []): SourceNote =>
  ({ image: 1, role: 'layout', subject: 'Чертёж', layout, requirements, measured, uncertainty: [] });
function context(call = vi.fn<StepContext['call']>(async () => { throw Error('Неожиданный запрос привязки'); })) {
  return { session: 'fixture', deadline: Infinity, call };
}

function ordinary(thickness = 27, extraWallShelf = false) {
  return buildStorageComposition({
    name: 'Два корпуса',
    finishes: { boardMaterial: board },
    blocks: [
      {
        id: 'tower', name: 'Стеллаж', width: 550, height: 2400, depth: 400, plinth: 100,
        bays: [{
          id: 'main', name: 'Основное отделение', width: 550,
          zones: [{ id: 'full', name: 'Отделение', height: 1900, shelves: [300, 600, 900] }],
        }],
        topTier: { id: 'loft', name: 'Антресоль', height: 400 },
      },
      {
        id: 'bench', name: 'Банкетка', x: 650, width: 550, height: 450, depth: 400, plinth: 100,
        bays: [{ id: 'main', name: 'Отделение', width: 550, zones: [{ id: 'base', name: 'Корпус', height: 350 }] }],
      },
    ],
    wallPanels: [{
      id: 'wall', name: 'Панель', x: 1500, y: 450, z: 0, yaw: 90, width: 800, height: 1400, materialId: board,
      shelves: [
        { id: 'shelf', x: 40, y: 700, name: 'Полка над крючками', width: 650, depth: 230, thickness, materialId: board },
        ...(extraWallShelf ? [{ id: 'other', x: 40, y: 1000, name: 'Вторая полка', width: 650, depth: 230, thickness, materialId: board }] : []),
      ],
    }],
  }).spec;
}

function split(width = 1100, divided = true) {
  return buildStorageComposition({
    name: 'Проверка пролётов', finishes: { boardMaterial: board },
    blocks: [
      {
        id: 'tower', name: 'Стеллаж', width, height: 2000, depth: 480,
        bays: divided ? [
          { id: 'first', name: 'Первый', width: 600, zones: [{ id: 'zone', name: 'Отсек', height: 2000 }] },
          { id: 'second', name: 'Второй', width: width - 600, zones: [{ id: 'zone', name: 'Отсек', height: 2000 }] },
        ] : [{ id: 'full', name: 'Общий', width, zones: [{ id: 'zone', name: 'Отсек', height: 2000 }] }],
      },
      {
        id: 'other', name: 'Другой шкаф', x: 1600, width: 500, height: 2000, depth: 480,
        bays: [{ id: 'full', name: 'Шкаф', width: 500, zones: [{ id: 'zone', name: 'Отсек', height: 2000 }] }],
      },
    ],
  }).spec;
}

function cabinet(id: string, name: string, x: number, width: number, height: number, bayCount = 1, yaw = 0) {
  return {
    id, name, x, width, height, depth: 400, yaw,
    bays: Array.from({ length: bayCount }, (_, index) => ({ id: 'bay-' + index, name: 'Отсек ' + (index + 1),
      width: width / bayCount, zones: [{ id: 'body', name: 'Корпус', height }] })),
  };
}

function widthChain(sections: number, bays: number) {
  const width = 2160 / sections;
  return buildStorageComposition({ name: 'Два самостоятельных изделия', finishes: { boardMaterial: board },
    blocks: [cabinet('left', 'Самостоятельный стеллаж', 0, 520, 1900),
      ...Array.from({ length: sections }, (_, index) => cabinet(
        'section-' + index, 'Секция ' + (index + 1), 1020 + index * width, width, 1900, bays)),
    ],
  }).spec;
}

function plinthRow(rightHeight = 120, y = 0) {
  const raised = (id: string, name: string, x: number, plinth: number, shelf?: number) => {
    const base = cabinet(id, name, x, 550, 1800);
    const [bay] = base.bays;
    return { ...base, y, plinth, bays: [{ ...bay, zones: [{ id: 'body', name: 'Основной отсек',
      height: base.height - plinth, ...(shelf === undefined ? {} : { shelves: [shelf] }) }] }] };
  };
  return buildStorageComposition({
    name: 'Два изделия на цоколях', finishes: { boardMaterial: board },
    blocks: [raised('right', 'Правый шкаф', 1500, rightHeight),
      raised('left-next', 'Левый шкаф', 550, 100), raised('tower', 'Стеллаж', 0, 100, 350)],
    sharedPlinths: [{ id: 'plinth_left', name: 'Цоколь левой группы', blockIds: ['tower', 'left-next'] }],
  }).spec;
}

const leftPlinthFromFloor = {
  dimensionId: 'd1', axis: 'y', from: { kind: 'floor', face: 'min' },
  to: { kind: 'part', id: 'plinth_left/run', face: 'max' },
} satisfies StorageDimensionBinding;

type Method = Parameters<StepContext['call']>[0];
function reply(name: string, bindings: object[]) {
  return { role: 'assistant' as const, tool_calls: [
    { id: 'fixture', type: 'function', function: { name, arguments: JSON.stringify({ bindings }) } },
  ] };
}
function bind(request: Method, from: string, to: string) {
  const tool = request.tools[0] as { function: { name: string } };
  expect(tool.function.name).toBe('furniture_bind_storage_dimensions');
  const content = (request.messages[1] as { content: string }).content;
  const parsed = JSON.parse(content);
  expect(parsed.dimensions).toHaveLength(1);
  expect(parsed.dimensions[0]).not.toHaveProperty('mm');
  return reply(tool.function.name, [{
    dimensionId: parsed.dimensions[0].id, axis: 'x',
    from: { kind: 'part', id: from, face: 'max' }, to: { kind: 'part', id: to, face: 'min' },
  }]);
}

describe('Размеры по скомпилированным деталям', () => {
  it('измеряет чистую ширину, шаг, номинальную и чистую антресоль, цоколь и повёрнутую настенную полку', async () => {
    const ctx = context();
    const review = await reviewStorageDimensions(input, [note([
      { label: 'Стеллаж: чистая ширина проёма', mm: 518 },
      { label: 'Стеллаж: шаг полок ×2', mm: 300 },
      { label: 'Стеллаж: наружная высота антресоли', mm: 400 },
      { label: 'Стеллаж: чистая высота антресоли', mm: 368 },
      { label: 'Стеллаж: высота цоколя', mm: 100 },
      { label: 'Скамья: приращение от цоколя до верха', mm: 350 },
    ], ['Скамья: верх (сиденье) на 450 от пола.'], ['Полка над крючками — 650 × 230 × 27 мм.'])], ctx, ordinary());
    expect(review.issues).toEqual([]);
    expect(review.unresolvedRequired).toEqual([]);
    expect(review.unresolved).toEqual([]);
    expect(review.verified.map(check => check.actualMm)).toEqual([518, 300, 400, 368, 100, 350, 450, 650, 230, 27]);
    expect(review.verified[1].intervalsMm).toEqual([300, 300]);
    expect(review.verified[7].binding.axis).toBe('z');
    expect(review.verified[8].binding.axis).toBe('x');
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('сверяет фактическую толщину полки даже когда материал указан как плита 16 мм', async () => {
    const ctx = context();
    const review = await reviewStorageDimensions(input, [note([], [], ['Полка над крючками — 650 × 230 × 27 мм.'])],
      ctx, ordinary(32));
    expect(review.issues).toHaveLength(1);
    expect(review.issues[0]).toContain('на чертеже 27 мм, в CAD 32 мм по Y');
    expect(review.issues[0]).toContain('wall-wall-shelf-shelf/panel');
    expect(review.verified.map(check => check.actualMm)).toEqual([650, 230]);
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('привязывает наружный и чистый верхний короб и замыкает подписанную цепочку от цоколя', async () => {
    const drawing = note([
      { label: 'Группа 1: цоколь по высоте', mm: 100 },
      { label: 'Стеллаж: верхний короб наружный', mm: 400 },
      { label: 'Стеллаж: чистый проём верхнего короба', mm: 368 },
      { label: 'Стеллаж: размер модуля 400+5×300', mm: 1900 },
      { label: 'Скамья: наружная высота корпуса', mm: 350 },
    ], [
      'Группа 1, габарит 550: передняя проекция, корпус: стеллаж (проём 518).',
      'Стеллаж: верхний короб 400 наружный (чистый 368), ниже ряд полок. Размер модуля 1900 = 400+5×300.',
      'Скамья: верх (сиденье) на 450 от пола.',
    ]);
    const card = { ...note([], [], ['Левый блок — 550 × 2400 × 400 мм.']), role: 'specification' as const, image: 3 };
    const ctx = context();
    const result = await reviewStorageDimensions(input, [drawing, card], ctx, ordinary());
    expect(result.issues).toEqual([]);
    expect(result.unresolvedRequired).toEqual([]);
    expect(result.unresolved).toEqual([]);
    expect(result.verified.map(check => check.actualMm)).toEqual([100, 400, 368, 1900, 350, 450]);
    expect(result.verified[1].binding).toMatchObject({ axis: 'y', from: { face: 'min' }, to: { face: 'max' } });
    expect(result.verified[2].binding).toMatchObject({ axis: 'y', from: { face: 'max' }, to: { face: 'min' } });
    expect(result.verified[3].binding).toMatchObject({ from: { id: 'tower/plinth', face: 'max' },
      to: { id: 'tower-top-tier-divider/panel', face: 'min' } });
    expect(result.verified[4].binding).toMatchObject({ from: { id: 'bench/plinth', face: 'max' }, to: { id: 'bench/top', face: 'max' } });
    const incomplete = await reviewStorageDimensions(input, [drawing], ctx, ordinary());
    expect(incomplete.unresolved).toEqual(['Изображение №1: Стеллаж: размер модуля 400+5×300']);
    expect(incomplete.verified.some(check => check.expectedMm === 1900)).toBe(false);
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('не выводит вертикальный размер верхнего короба из пары, подписанной по ширине', async () => {
    const ctx = context();
    const drawing = note([
      { label: 'Стеллаж: верхний короб наружный', mm: 550 },
      { label: 'Стеллаж: чистая ширина верхнего короба', mm: 518 },
    ], ['Стеллаж: верхний короб 550 наружный (чистый 518) по ширине, ниже ряд полок.']);
    const result = await reviewStorageDimensions(input, [drawing], ctx, ordinary());
    expect(result.issues).toEqual([]);
    expect(result.verified.map(check => [check.actualMm, check.binding.axis])).toEqual([[518, 'x']]);
    expect(result.unresolved).toEqual(['Изображение №1: Стеллаж: верхний короб наружный']);
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('сверяет физический верх нижнего короба после исправления плоскости общей перегородки', async () => {
    const block = cabinet('low', 'Тумба с надстройкой', 0, 600, 700);
    const assembly = { name: 'Две зоны тумбы', finishes: { boardMaterial: board }, blocks: [{
      ...block, plinth: 100, bays: [{ ...block.bays[0], zones: [
        { id: 'bottom', name: 'Нижний короб', height: 350 },
        { id: 'top', name: 'Надстройка', height: 250 },
      ] }],
    }] };
    const ctx = context();
    const notes = [note([{ label: 'Тумба: нижний короб наружный', mm: 350 }],
      ['Тумба: нижний короб 350 наружный (чистый 334), надстройка 250, верх на 700 от пола.'])];
    const original = await reviewStorageDimensions(input, notes, ctx, buildStorageComposition(assembly).spec);
    expect(original.issues).toHaveLength(1);
    expect(original.issues[0]).toContain('350 мм, в CAD 358 мм');
    expect(original.issues[0]).toContain('upperDatum: top');
    const corrected = buildStorageComposition(applyStorageOrder(assembly, storageOrder(input.text, notes))).spec;
    const repaired = await reviewStorageDimensions(input, notes, ctx, corrected, original.bindings);
    expect(repaired.issues).toEqual([]);
    expect(repaired.verified.map(check => check.actualMm)).toEqual([350, 700]);
    expect(repaired.verified[0].binding).toMatchObject({ from: { id: 'low/bottom', face: 'min' }, to: { face: 'max' } });
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('привязывает объединённую строку карточки к одной наружной полке при независимом наблюдении', async () => {
    const card = note([], [], ['Реечная панель и полка 650 × 230 × 27 мм.']);
    const image = { ...note([], ['В открытой зоне светлая полка-антресоль во всю ширину реечной секции.']),
      image: 2, role: 'appearance' as const };
    const ctx = context();
    const exact = await reviewStorageDimensions(input, [card, image], ctx, ordinary());
    expect(exact.issues).toEqual([]);
    expect(exact.verified.map(check => [check.actualMm, check.binding.axis, check.binding.to.id])).toEqual([
      [650, 'z', 'wall-wall-shelf-shelf/panel'], [230, 'x', 'wall-wall-shelf-shelf/panel'], [27, 'y', 'wall-wall-shelf-shelf/panel'],
    ]);
    const wrong = await reviewStorageDimensions(input, [card, image], ctx, ordinary(32));
    expect(wrong.issues[0]).toContain('на чертеже 27 мм, в CAD 32 мм');
    const ambiguous = await reviewStorageDimensions(input, [card, image], ctx, ordinary(27, true));
    expect(ambiguous.verified).toEqual([]);
    expect(ambiguous.unresolvedRequired).toHaveLength(3);
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('определяет цоколь пронумерованной группы по положению ряда и видит общий цоколь конкретного шкафа', async () => {
    const ctx = context();
    const result = await reviewStorageDimensions(input, [note([
      { label: 'Группа 1: цоколь по высоте', mm: 100 },
      { label: 'Группа №2: цоколь по высоте', mm: 120 },
      { label: 'Стеллаж: высота цоколя', mm: 100 },
    ])], ctx, plinthRow());
    expect(result.issues).toEqual([]);
    expect(result.unresolvedRequired).toEqual([]);
    expect(result.verified.map(({ actualMm, binding }) => [actualMm, binding.to.id])).toEqual([
      [100, 'plinth_left/run'], [120, 'right/plinth'], [100, 'plinth_left/run'],
    ]);
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('принимает ответ floor→верх существующего цоколя на уровне пола', async () => {
    const ctx = context();
    const notes = [note([{ label: 'Группа 1: цоколь по высоте', mm: 100 }])];
    const result = await reviewStorageDimensions(input, notes, ctx, plinthRow(), [leftPlinthFromFloor]);
    expect(result.issues).toEqual([]);
    expect(result.unresolvedRequired).toEqual([]);
    expect(result.verified[0]).toMatchObject({ actualMm: 100, binding: leftPlinthFromFloor });
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('не принимает отметку пола для поднятого цоколя и чужой цоколь для пронумерованной группы', async () => {
    const ctx = context();
    const raised = await reviewStorageDimensions(input, [note([{ label: 'Группа 1: цоколь по высоте', mm: 100 }])],
      ctx, plinthRow(120, 35), [leftPlinthFromFloor]);
    expect(raised.verified).toEqual([]);
    expect(raised.issues[0]).toContain('потеряна исходная привязка');
    const other = await reviewStorageDimensions(input, [note([{ label: 'Группа 2: цоколь по высоте', mm: 100 }])],
      ctx, plinthRow(), [leftPlinthFromFloor]);
    expect(other.verified).toEqual([]);
    expect(other.issues[0]).toContain('потеряна исходная привязка');
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('перепроверяет высоту всех подходящих цоколей без привязки к случайному корпусу', async () => {
    const notes = [note([{ label: 'Высота цоколя', mm: 100 }])];
    const first = context();
    const matching = await reviewStorageDimensions(input, notes, first, plinthRow(100));
    expect(matching.verified[0].actualMm).toBe(100);
    expect(matching.bindings).toEqual([]);
    expect(first.call).not.toHaveBeenCalled();
    const ambiguous = context(vi.fn(async request => reply(request.forceTool!, [])));
    const changed = await reviewStorageDimensions(input, notes, ambiguous, plinthRow(120), matching.bindings);
    expect(changed.verified).toEqual([]);
    expect(changed.unresolvedRequired).toEqual(['Изображение №1: Высота цоколя']);
    expect(ambiguous.call).toHaveBeenCalledTimes(1);
  });

  it('измеряет высоту от общей опоры или совпадающей грани дна до нижней плоскости полки', async () => {
    const spec = plinthRow();
    const shelf = compileScene(spec).panels.find(part => part.moduleId === 'tower' && part.role === 'shelf')!;
    expect(shelf.min[1]).toBe(450);
    const notes = [note([{ label: 'Стеллаж: высота от верхней грани цоколя до нижней плоскости полки', mm: 350 }])];
    for (const from of [{ id: 'plinth_left/run', face: 'max' }, { id: 'tower/bottom', face: 'min' }] as const) {
      const ctx = context(vi.fn(async request => reply(request.forceTool!, [{
        dimensionId: 'd1', axis: 'y', from: { kind: 'part', ...from }, to: { kind: 'part', id: shelf.id, face: 'min' },
      }])));
      const result = await reviewStorageDimensions(input, notes, ctx, spec);
      expect(result.issues).toEqual([]);
      expect(result.unresolvedRequired).toEqual([]);
      expect(result.verified[0]).toMatchObject({ actualMm: 350, binding: { from, to: { id: shelf.id, face: 'min' } } });
      expect(ctx.call).toHaveBeenCalledTimes(1);
    }
  });

  it('замеряет каждый чистый интервал между соседними полками отдельно', async () => {
    const ctx = context();
    const review = await reviewStorageDimensions(input, [note([
      { label: 'Стеллаж: чистый размер между полками ×2', mm: 284 },
    ])], ctx, ordinary());
    expect(review.issues).toEqual([]);
    expect(review.unresolvedRequired).toEqual([]);
    expect(review.verified[0].intervalsMm).toEqual([284, 284]);
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('проверяет выбранный пролёт повторно по тем же адресам после исправления', async () => {
    const original = split();
    const scene = compileScene(original);
    const divider = scene.panels.find(panel => panel.id.includes('bay-divider-first'))!.id;
    const right = scene.panels.find(panel => panel.id === 'tower/side-r')!.id;
    const notes = [note([{ label: 'Стеллаж: чистая ширина второго проёма', mm: 480 }])];
    const first = context(vi.fn(async request => bind(request, divider, right)));
    const before = await reviewStorageDimensions(input, notes, first, original);
    expect(before.issues[0]).toContain('на чертеже 480 мм, в CAD 476 мм');
    expect(before.unresolved).toEqual([]);
    expect(before.bindings).toHaveLength(1);
    expect(first.call).toHaveBeenCalledTimes(1);
    const second = context();
    const after = await reviewStorageDimensions(input, notes, second, split(1104), before.bindings);
    expect(after.issues).toEqual([]);
    expect(after.verified[0].actualMm).toBe(480);
    expect(after.bindings).toEqual(before.bindings);
    expect(second.call).not.toHaveBeenCalled();

    const erased = await reviewStorageDimensions(input, notes, second, split(1104, false), before.bindings);
    expect(erased.issues[0]).toContain('потеряна исходная привязка');
    expect(erased.verified).toEqual([]);
    expect(second.call).not.toHaveBeenCalled();
  });

  it.each(['crosses-partition', 'different-cabinets'])('не подтверждает чужие плоскости (%s)', async (test) => {
    const ctx = context(vi.fn(async request => bind(request, 'tower/side-l',
      test === 'crosses-partition' ? 'tower/side-r' : 'other/side-r')));
    const review = await reviewStorageDimensions(input, [note([{ label: 'Стеллаж: чистая ширина второго проёма', mm: 480 }])],
      ctx, split());
    expect(review.verified).toEqual([]);
    expect(review.issues).toEqual([]);
    expect(review.unresolvedRequired).toEqual(['Изображение №1: Стеллаж: чистая ширина второго проёма']);
    expect(review.unresolved).toEqual([]);
  });

  it('оставляет неоднозначные подписи и объединённые размеры без подтверждения', async () => {
    const ctx = context();
    const review = await reviewStorageDimensions(input, [note([
      { label: 'Ширина секции', mm: 600 },
      { label: 'Стеллаж: расстояние между полками', mm: 300 },
      { label: 'Группа 1: общий габарит по ширине', mm: 1100 },
    ], [], ['Реечная панель и полка 650 × 230 × 27 мм.'])], ctx, ordinary());
    expect(review.issues).toEqual([]);
    expect(review.verified).toEqual([]);
    expect(review.unresolvedRequired).toEqual([]);
    expect(review.unresolved).toEqual(['Изображение №1: Ширина секции', 'Изображение №1: Стеллаж: расстояние между полками']);
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it.each(['PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT'] as const)('сохраняет ошибку провайдера %s', async (code) => {
    const failure = modelError(code, 'Подтверждённая ошибка провайдера');
    const ctx = context(vi.fn(async () => { throw failure; }));
    await expect(reviewStorageDimensions(input, [note([{ label: 'Стеллаж: чистая ширина второго проёма', mm: 480 }])],
      ctx, split())).rejects.toBe(failure);
    expect(ctx.call).toHaveBeenCalledTimes(1);
  });

  it('измеряет чистую ширину скамьи между настоящими боковинами соседей', async () => {
    const spec = buildStorageComposition({ name: 'Скамья на общих боковинах', finishes: { boardMaterial: board }, blocks: [
      cabinet('tower', 'Стеллаж', 0, 550, 2400),
      { ...cabinet('bench', 'Банкетка', 550, 500, 450), sharedSides: { left: true, right: true } },
      cabinet('pedestal', 'Тумба', 1050, 600, 700),
    ] }).spec;
    const panels = compileScene(spec).panels;
    expect(panels.filter(panel => panel.id.startsWith('bench/side-'))).toHaveLength(0);
    const expected = [518, 500, 568];
    const ctx = context();
    const result = await reviewStorageDimensions(input, [note(['Стеллаж', 'Скамья', 'Тумба'].map((name, index) =>
      ({ label: name + ': чистая ширина проёма', mm: expected[index] })))], ctx, spec);
    expect(result.issues).toEqual([]);
    expect(result.unresolved).toEqual([]);
    expect(result.verified.map(check => check.actualMm)).toEqual(expected);
    expect(result.verified[1].binding).toMatchObject({ from: { id: 'tower/side-r', face: 'max' },
      to: { id: 'pedestal/side-l', face: 'min' } });
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('не принимает наружный габарит вместо двух чистых корпусов и четырёх чистых отсеков', async () => {
    const notes = [note([], ['Правый блок: две чистые секции по 1048 мм, четыре чистых отсека по 516 мм.'])];
    const ctx = context();
    const wrong = await reviewStorageDimensions(input, notes, ctx, widthChain(4, 1));
    expect(wrong.issues).toHaveLength(2);
    expect(wrong.issues[0]).toContain('на чертеже 2 × 1048 мм, в CAD 4 (508, 508, 508, 508 мм)');
    expect(wrong.issues[1]).toContain('на чертеже 4 × 516 мм, в CAD 4 (508, 508, 508, 508 мм)');
    expect(wrong.verified).toEqual([]);
    expect(wrong.unresolved).toEqual([]);
    const wrongSingle = await reviewStorageDimensions(input, notes, ctx, widthChain(1, 4));
    expect(wrongSingle.issues[0]).toContain('в CAD 1 (2128 мм)');
    expect(wrongSingle.issues[1]).toContain('в CAD 4 (516, 524, 524, 516 мм)');

    const correct = await reviewStorageDimensions(input, notes, ctx, widthChain(2, 2), wrong.bindings);
    expect(correct.issues).toEqual([]);
    expect(correct.unresolved).toEqual([]);
    expect(correct.verified.map(check => check.intervalsMm)).toEqual([[1048, 1048], [516, 516, 516, 516]]);
    expect(correct.verified[1].binding.to.id).toMatch(/bay-divider/);
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('считает повторяемые чистые пролёты по мировой оси повёрнутого изделия', async () => {
    const spec = buildStorageComposition({ name: 'Один повёрнутый шкаф', finishes: { boardMaterial: board },
      blocks: [cabinet('wood', 'Шкаф', 0, 1080, 2000, 2, 90)],
    }).spec;
    const ctx = context();
    const check = await reviewStorageDimensions(input, [note([{ label: 'Шкаф: 2 чистых проёма', mm: 516 }])], ctx, spec);
    expect(check.issues).toEqual([]);
    expect(check.unresolved).toEqual([]);
    expect(check.verified[0]).toMatchObject({ intervalsMm: [516, 516], binding: { axis: 'z', from: { id: 'wood/side-r' } } });
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('выводит наружную разбивку только для согласованной полной цепочки', () => {
    const facts = { outerWidth: 2160, thickness: 16, sections: { count: 2, clearWidth: 1048 },
      compartments: { count: 4, clearWidth: 516 } };
    expect(storageWidthBudget(facts)).toEqual({ sectionCount: 2, sectionWidth: 1080, compartmentsPerSection: 2,
      outerBayWidth: 540, innerBayWidth: 532 });
    expect(storageWidthBudget({ ...facts, outerWidth: 2144 })).toBeUndefined();
    expect(storageWidthBudget({ ...facts, compartments: { count: 4, clearWidth: 508 } })).toBeUndefined();
    expect(storageWidthBudget({ ...facts, compartments: { count: 3, clearWidth: 516 } })).toBeUndefined();
    expect(storageWidthBudget({ outerWidth: 945, thickness: 15, sections: { count: 1, clearWidth: 915 },
      compartments: { count: 3, clearWidth: 295 } })).toMatchObject({ sectionWidth: 945,
      outerBayWidth: 317.5, innerBayWidth: 310 });
  });
});
