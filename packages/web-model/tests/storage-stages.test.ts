import { describe, expect, it, vi } from 'vitest';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import { modelOutputLimit } from '../src/model-limit.js';
import type { StepContext } from '../src/model-steps.js';
import type { WebTurnInput } from '../src/planner.js';
import type { SourceNote } from '../src/reference-context.js';
import { modelError } from '../src/spec.js';
import { actualInventory } from '../src/storage-inventory.js';
import { buildStorageInStages, isStoragePlanningLimit } from '../src/storage-stages.js';
import { makeValidatedStepCache } from '../src/validated-step-cache.js';

const overview = 'furniture_layout_storage';
const cabinet = 'furniture_define_storage_block';
const splitBlock = 'furniture_split_storage_block';
const bayDetail = 'furniture_define_storage_bay';
const wall = 'furniture_define_storage_wall';
const repair = 'furniture_adjust_storage';
type Part = { type: string; text?: string; image_url?: { url: string } };
const palette = (request: ModelCall) => (request.tools[0] as { function: { name: string; parameters: unknown } }).function;
const content = (request: ModelCall) => (request.messages[1] as { content: Part[] }).content;
const photos = (request: ModelCall) => content(request).flatMap(part => part.image_url ? [part.image_url.url] : []);
const texts = (request: ModelCall) => content(request).flatMap(part => part.text ?? []).join('\n');
const component = (request: ModelCall) => JSON.parse(
  texts(request).split('\n').find(line => line.includes('(зафиксированная компоновка): '))!.split('): ')[1],
) as { id: string };
const response = (tool: string, value: unknown): ProviderMessage => ({
  role: 'assistant', tool_calls: [{ id: 'fixture', type: 'function', function: { name: tool, arguments: JSON.stringify(value) } }],
});
const source = (image: number, role: SourceNote['role'], requirements: string[] = []): SourceNote => ({
  image, role, subject: 'Участок мебели', layout: ['Низкий и высокий блоки раздельны'],
  requirements, measured: [], uncertainty: [],
});
const evidence = [
  source(1, 'layout'), source(2, 'appearance'), source(3, 'specification',
    ['Всего 2 внутренних полки, 1 штанга, 1 выдвижной ящик, 1 зеркальная дверь, 2 крючка.']),
];
const task = (sessionId: string, options: Partial<WebTurnInput> = {}): WebTurnInput => ({
  sessionId, text: 'Составная мебель по схеме. Сохрани промежуток между шкафом и банкеткой.', current: null, history: [],
  images: ['plan', 'style', 'card'].map((text, i) => ({
    mimeType: 'image/png', name: text + '.png', data: Buffer.from('synthetic-' + text).toString('base64'),
    sourceTurnId: sessionId, sourceImageNumber: i + 1,
  })),
  ...options,
});
const fixtureLayout = () => ({
  name: 'Раздельные блоки', finishes: { boardMaterial: 'board-egger-u702-st9-16' },
  blocks: [
    { id: 'left', name: 'Шкаф', purpose: 'Отделение с зеркальным фасадом', imageNumbers: [1, 2], x: -600, y: 0, z: 10,
      width: 540, height: 1400, depth: 540, inventory: { shelves: 2, rods: 1, drawers: 0, mirrors: 1 } },
    { id: 'seat', name: 'Банкетка', purpose: 'Низкий корпус с ящиком', imageNumbers: [1], x: 230, y: 0, z: 20,
      width: 680, height: 530, depth: 520, inventory: { shelves: 0, rods: 0, drawers: 1, mirrors: 0 } },
  ],
  wallPanels: [
    { id: 'mount', name: 'Настенная основа', purpose: 'Крючки над сиденьем', imageNumbers: [2, 3], x: 255, y: 650, z: 525,
      width: 490, height: 760, inventory: { hooks: 2 } },
  ],
});
const left = { bays: [{ id: 'one', name: 'Отсек', width: 540, zones: [{
  id: 'coat', name: 'Отсек одежды', height: 1400, shelves: [520, 1000], rods: [{ y: 1170 }],
  front: { kind: 'mirror', count: 1 },
}] }] };
const seat = { bays: [{ id: 'one', name: 'Отсек', width: 680, zones: [{
  id: 'drawer', name: 'Ящик', height: 530, front: { kind: 'drawers', travel: 220 },
}] }] };
const mount = { materialId: 'board-oak', hookRows: [{ count: 2, x: 30, y: 200, width: 300 }] };

function detailFor(request: ModelCall) { return component(request).id === 'left' ? left : seat; }
function url(input: WebTurnInput, index: number) {
  const image = input.images[index - 1];
  return 'data:' + image.mimeType + ';base64,' + image.data;
}
function context(call: StepContext['call'], cache?: StepContext['cache']) {
  return { session: 'storage-suite', deadline: Infinity, call: vi.fn(call), report: vi.fn(), cache };
}

describe('Короткие этапы составной компоновки', () => {
  it('сохраняет исходники, фактические суммарные количества, разрыв и небольшой параллелизм', async () => {
    const input = task('storage-staged-parallel');
    let release!: () => void, inFlight = 0, peak = 0;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const ctx = context(async request => {
      const { name, parameters } = palette(request);
      expect(request.forceTool).toBe(name);
      if (name === overview) {
        expect(JSON.stringify(parameters)).not.toContain('"bays"');
        expect(photos(request)).toEqual(input.images.map((_, index) => url(input, index + 1)));
        expect(texts(request)).toContain('"shelves":2');
        return response(name, fixtureLayout());
      }
      if (name === cabinet) {
        expect(JSON.stringify(parameters)).not.toContain('"x"');
        expect(texts(request)).toContain(input.text);
        expect(photos(request)).toEqual((component(request).id === 'left' ? [1, 2] : [1]).map(index => url(input, index)));
        peak = Math.max(peak, ++inFlight);
        if (inFlight === 2) release();
        await barrier;
        inFlight--;
        return response(name, detailFor(request));
      }
      expect(name).toBe(wall);
      expect(inFlight).toBe(0);
      expect(photos(request)).toEqual([2, 3].map(index => url(input, index)));
      return response(name, mount);
    });
    const built = await buildStorageInStages(input, evidence, ctx);
    expect(actualInventory(built.spec)).toMatchObject({ shelves: 2, rods: 1, drawers: 1, mirrors: 1, hooks: 2 });
    expect(built.spec.modules.map(m => [m.id, m.x, m.width, m.z])).toEqual([['left', -600, 540, 10], ['seat', 230, 680, 20]]);
    expect(built.spec.panels.find(panel => panel.id === 'mount')).toMatchObject({ y: 650, x: 255 });
    expect(peak).toBe(2);
    expect(ctx.call.mock.calls.map(([request]) => palette(request).name)).toEqual([overview, cabinet, cabinet, wall]);
  });

  it('при повторе использует проверенные компоновку и блок, строит только прерванные этапы', async () => {
    const input = task('storage-staged-cache');
    const previous = context(async request => {
      const name = palette(request).name;
      if (name === overview) return response(name, fixtureLayout());
      if (name === wall) return response(name, mount);
      if (name === splitBlock) throw modelError('PROVIDER_TIMEOUT', 'Истекло время разбиения оставшегося блока.');
      expect(name).toBe(cabinet);
      if (component(request).id === 'seat') throw modelError('PROVIDER_TIMEOUT', 'Истёк ответ по одному блоку.');
      return response(name, left);
    }, makeValidatedStepCache(input, false));
    await expect(buildStorageInStages(input, evidence, previous)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    const resumed = context(async request => {
      const name = palette(request).name;
      if (name === wall) return response(name, mount);
      expect(name).toBe(cabinet);
      expect(component(request).id).toBe('seat');
      return response(name, seat);
    }, makeValidatedStepCache(input, true));
    const built = await buildStorageInStages(input, evidence, resumed);
    expect(actualInventory(built.spec).hooks).toBe(2);
    expect(previous.call.mock.calls.some(([request])=>palette(request).name===wall)).toBe(true);
    expect(resumed.call.mock.calls.map(([request]) => palette(request).name)).toEqual([cabinet]);
    expect(resumed.report).toHaveBeenCalledWith(expect.objectContaining({ title: 'Использую проверенный этап', detail: 'Шкаф' }));
  });

  it('после превышения входного бюджета отправляет проверенные карточки, детали всё ещё получают свои исходники', async () => {
    const input = task('storage-staged-limit');
    let attempts = 0;
    const ctx = context(async request => {
      const name = palette(request).name;
      if (name === overview) {
        if (++attempts === 1) {
          expect(photos(request)).toHaveLength(3);
          throw modelError('PROVIDER_CONTEXT_LIMIT', 'Запрос слишком велик.');
        }
        expect(photos(request)).toEqual([]);
        expect(texts(request)).toContain('Изображение №3 (техническая карточка).');
        expect(texts(request)).toContain('2 крючка');
        return response(name, fixtureLayout());
      }
      expect(photos(request).length).toBeGreaterThan(0);
      return response(name, name === cabinet ? detailFor(request) : mount);
    });
    expect((await buildStorageInStages(input, evidence, ctx)).spec.modules).toHaveLength(2);
    expect(attempts).toBe(2);
  });

  it.each(['PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE', 'PROVIDER_OUTPUT_LIMIT'])
  ('после %s повторяет только свой vision-этап компактно и переиспользует его результат', async code => {
    const input = task('storage-staged-transient-' + code);
    const retried: string[] = [];
    const ctx = context(async (request, _, policy) => {
      const name = palette(request).name;
      const split = photos(request).length > 0 || name === cabinet;
      expect(request.retryConnection).toBe(split ? false : undefined);
      expect(policy).toBe(split ? 'split' : 'retry');
      if (name === overview) return response(name, fixtureLayout());
      if (name === wall) return response(name, mount);
      if (component(request).id === 'seat') return response(name, seat);
      if (photos(request).length) {
        retried.push('vision');
        throw code === 'PROVIDER_OUTPUT_LIMIT' ? modelOutputLimit({ stage: 'planning' }) : modelError(code, 'Ответ прерван.');
      }
      retried.push('compact');
      expect(texts(request)).toContain('Изображение №1');
      expect(texts(request)).toContain('Изображение №2');
      expect(texts(request)).toContain('Изображение №3');
      return response(name, left);
    }, makeValidatedStepCache(input, false));
    const first = await buildStorageInStages(input, evidence, ctx);
    expect(retried).toEqual(['vision', 'compact']);
    expect(ctx.call.mock.calls.filter(([request]) => palette(request).name === cabinet)).toHaveLength(3);
    const resumed = context(async () => { throw new Error('Проверенный этап не должен выполняться повторно.'); },
      makeValidatedStepCache(input, true));
    expect((await buildStorageInStages(input, evidence, resumed)).spec).toEqual(first.spec);
    expect(resumed.call).not.toHaveBeenCalled();
  });

  it.each([false, true])('применяет ремонт комплектации с неизменным расположением (смещение %s)', async move => {
    const input = task('storage-staged-repair', { text: 'Два блока. Всего 2 внутренних полки.', images: [] });
    const layout = fixtureLayout();
    layout.wallPanels = [];
    const blocks = layout.blocks.map(({ inventory: _, imageNumbers: __, ...item }, index) =>
      ({ ...item, inventory: { shelves: index ? 0 : 2 } }));
    const ctx = context(async request => {
      const name = palette(request).name;
      if (name === overview) return response(name, { ...layout, blocks });
      if (name === cabinet) {
        const first = component(request).id === 'left';
        return response(name, { bays: [{ id: 'bay', name: 'Отсек', width: first ? 540 : 680, zones: [{
          id: 'zone', name: 'Зона', height: first ? 1400 : 530, shelves: first ? 1 : 2,
        }] }] });
      }
      expect(name).toBe(repair);
      const changes: { action: 'set'; path: (number | string)[]; value: number }[] = [
        { action: 'set', path: ['blocks', 1, 'bays', 0, 'zones', 0, 'shelves'], value: 1 },
      ];
      if (move) changes.push({ action: 'set', path: ['blocks', 1, 'x'], value: 280 });
      return response(name, { changes });
    });
    if (move) {
      await expect(buildStorageInStages(input, [], ctx)).rejects.toMatchObject({ code: 'MODEL_INVALID',
        message: expect.stringContaining('размещение корпуса') });
    } else {
      const built = await buildStorageInStages(input, [], ctx);
      expect(actualInventory(built.spec).shelves).toBe(2);
      expect(built.spec.modules.map(module => module.x)).toEqual([-600, 230]);
    }
    expect(ctx.call.mock.calls.map(([request]) => palette(request).name)).toEqual(
      move ? [overview,cabinet,cabinet,repair,repair] : [overview,cabinet,cabinet,repair]);
  });

  it.each(['PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT'])('не маскирует %s дополнительными попытками', async code => {
    const input = task('storage-staged-refused-' + code);
    const ctx = context(async () => { throw modelError(code, 'Доступ отклонён.'); });
    await expect(buildStorageInStages(input, evidence, ctx)).rejects.toMatchObject({ code });
    expect(ctx.call).toHaveBeenCalledTimes(1);
    expect(isStoragePlanningLimit(modelError(code, 'Доступ отклонён.'))).toBe(false);
    expect(isStoragePlanningLimit(modelError('PROVIDER_UNAVAILABLE', 'Недоступно.'))).toBe(true);
    expect(isStoragePlanningLimit(modelOutputLimit({ stage: 'planning' }))).toBe(true);
  });

  it('снимает повторные поля размещения и эквивалентную копию общей антресоли', async () => {
    const input = task('storage-detail-normalization', { text: 'Шкаф и настенная основа.', images: [] });
    const planned = { id: 'tall', name: 'Шкаф', purpose: 'С антресолью', x: 125, y: 0, z: 30,
      width: 760, height: 2150, depth: 510, plinth: 70, inventory: {} };
    const plannedWall = { id: 'mount', name: 'Панель', purpose: 'Крючки', x: 980, y: 540, z: 500,
      width: 490, height: 760, inventory: {} };
    const loft = { id: 'upper', name: 'Антресоль', height: 350, front: { kind: 'doors', count: 2 } };
    const ctx = context(async request => {
      const name = palette(request).name;
      if (name === overview) return response(name, { name: 'Составное изделие', blocks: [planned], wallPanels: [plannedWall] });
      if (name === wall) return response(name, { ...mount, x: '999', width: 1, height: 1, public_note: 'Привязка уже задана' });
      expect(name).toBe(cabinet);
      return response(name, { x: 999, width: 12, plinth: '70', public_note: 'Собираю отделения',
        bays: [{ id: 'bay', name: 'Широкий отсек', width: 760, finishes: { boardMaterial: 'wrong' }, zones: [
          { id: 'body', name: 'Нижний отсек', height: 1730, shelves: 2, sourceImage: 0 },
          { ...loft, id: 'repeated-upper' },
        ] }], topTier: loft,
      });
    });
    const built = await buildStorageInStages(input, [], ctx);
    expect(ctx.call.mock.calls.map(([request]) => palette(request).name)).toEqual([overview, cabinet, wall]);
    expect(built.spec.modules[0]).toMatchObject({ x: 125, width: 760, height: 2150, plinth: 70 });
    expect(built.spec.panels.find(panel => panel.id === 'mount')).toMatchObject({ x: 980, uSize: 490, vSize: 760 });
    expect(built.spec.panels.filter(panel => panel.role === 'partition')).toHaveLength(1);
    expect(built.spec.motions).toHaveLength(2);
    expect(actualInventory(built.spec)).toMatchObject({ shelves: 2, hooks: 2 });
  });

  it.each([false, true])('досчитывает однозначную остаточную зону при общей антресоли (несколько зон: %s)', async multiple => {
    const input = task('storage-residual-height', { text: 'Высокий шкаф с антресолью.', images: [] });
    const planned = { id: 'tall', name: 'Шкаф', purpose: 'С антресолью', x: 0, y: 0, z: 0,
      width: 760, height: 2150, depth: 510, plinth: 70, inventory: {} };
    const lower = { id: 'bottom', name: 'Нижний отсек', height: 670 };
    const remaining = { id: 'main', name: 'Основной отсек', shelves: 1 };
    const ctx = context(async request => {
      const name = palette(request).name;
      if (name === overview) return response(name, { name: 'Шкаф', blocks: [planned] });
      expect(name).toBe(cabinet);
      return response(name, {
        bays: [{ id: 'bay', name: 'Широкий отсек', width: 760,
          zones: multiple ? [lower, remaining] : [{ ...remaining, height: 2080 }] }],
        topTier: { id: 'loft', name: 'Антресоль', height: 350 },
      });
    });
    const built = await buildStorageInStages(input, [], ctx);
    expect(ctx.call).toHaveBeenCalledTimes(2);
    expect(built.spec.panels.filter(panel => panel.role === 'partition')).toHaveLength(multiple ? 2 : 1);
    expect(actualInventory(built.spec).shelves).toBe(1);
    const separator = built.spec.panels.find(panel => panel.id === 'tall-top-tier-divider');
    expect(separator?.y).toBe(2150 - 350);
  });

  it('показывает прежний вариант и размерную цепочку вместо удаления неоднозначной верхней секции', async () => {
    const input = task('storage-conflicting-tier', { text: 'Шкаф с антресолью.', images: [] });
    const planned = { id: 'tall', name: 'Шкаф', purpose: 'С антресолью', x: 0, y: 0, z: 0,
      width: 760, height: 2150, depth: 510, plinth: 70, inventory: {} };
    const namedTier = { id: 'loft', name: 'Антресоль', height: 350 };
    const other = { id: 'special', name: 'Отдельная секция для оборудования', height: 350, shelves: 1 };
    const main = { id: 'body', name: 'Отсек', height: 1730 };
    const args = { bays: [{ id: 'bay', name: 'Широкий отсек', width: 760, zones: [main, other] }], topTier: namedTier };
    let attempts = 0;
    const ctx = context(async request => {
      const name = palette(request).name;
      if (name === overview) return response(name, { name: 'Шкаф', blocks: [planned] });
      if (++attempts === 1) return response(name, args);
      expect(texts(request)).toContain('Предыдущий вариант этапа.');
      expect(texts(request)).toContain('Отдельная секция для оборудования');
      expect(texts(request)).toContain('сумма высот зон 2080 мм, требуется 1730 мм');
      return response(name, { ...args, bays: [{ ...args.bays[0], zones: [{ ...main, height: 1380 }, other] }] });
    });
    const built = await buildStorageInStages(input, [], ctx);
    expect(attempts).toBe(2);
    expect(actualInventory(built.spec).shelves).toBe(1);
    expect(built.spec.panels.filter(panel => panel.role === 'partition')).toHaveLength(2);
  });

  it('перед детализацией применяет измеренный наружный габарит и сохраняет зазор между блоками', async () => {
    const input = task('storage-confirmed-envelope', {
      text: 'Левый шкаф — 680 × 1420 × 560 мм. Сохрани зазор между независимыми шкафами.', images: [],
    });
    const layout = { name: 'Два шкафа', blocks: [
      { id: 'left', name: 'Левый шкаф', purpose: 'Высокий блок', x: 0, y: 0, z: 0,
        width: 620, height: 1350, depth: 500, inventory: {} },
      { id: 'right', name: 'Правый шкаф', purpose: 'Отдельный блок', x: 800, y: 0, z: 0,
        width: 420, height: 1250, depth: 500, inventory: {} },
    ] };
    const ctx = context(async request => {
      const name = palette(request).name;
      if (name === overview) return response(name, layout);
      expect(name).toBe(cabinet);
      const first = component(request).id === 'left';
      expect(texts(request)).toContain(first ? '"width":680' : '"x":860');
      return response(name, { bays: [{ id: 'bay', name: 'Отсек', width: first ? 680 : 420,
        zones: [{ id: 'inside', name: 'Внутренний отсек', height: first ? 1420 : 1250 }] }] });
    });
    const built = await buildStorageInStages(input, [], ctx);
    expect(built.spec.modules.map(({ x, width, height, depth }) => [x, width, height, depth]))
      .toEqual([[0, 680, 1420, 560], [860, 420, 1250, 500]]);
  });

  it('сразу разделяет неоднородные четыре проёма, сохраняя общую антресоль и наружную ширину', async () => {
    const input = task('storage-four-bays', {
      text: 'Шкаф с антресолью. Всего 3 внутренних полки, 2 штанги и 1 зеркальная дверь.', images: [],
    });
    const planned = { id: 'big', name: 'Шкаф', purpose: 'Четыре высоких проёма, зеркальная дверь и открытая секция.',
      x: 35, y: 0, z: 0, width: 1832, height: 1720, depth: 510, plinth: 80,
      inventory: { shelves: 3, rods: 2, mirrors: 1 } };
    const bays = Array.from({ length: 4 }, (_, i) => ({ id: 'slot' + i, name: 'Отсек ' + (i + 1), width: '434', purpose: 'Хранение' }));
    const ctx = context(async request => {
      const name = palette(request).name;
      if (name === overview)
        return response(name, { name: 'Шкаф с антресолью', finishes: { boardMaterial: 'board-egger-u702-st9-16' }, blocks: [planned] });
      if (name === splitBlock) {
        return response(name, { bays: JSON.stringify(bays),
          topTier: JSON.stringify({ id: 'high', name: 'Антресоль', height: '300', front: { kind: 'doors', count: '2' } }) });
      }
      expect(name).toBe(bayDetail);
      const prompt = texts(request);
      const selected = /Отсек \(зафиксированная компоновка\): (\{[^\n]+?\})\. Наружная/u.exec(prompt)?.[1];
      const item = JSON.parse(selected!);
      const index = bays.findIndex(bay => bay.id === item.id);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(item.width).toBe(458);
      expect(prompt).toContain('доступная высота нижней части — 1340 мм');
      return response(name, {
        zones: JSON.stringify([{ id: 'inside', name: 'Зона', height: '1340', shelves: index === 2 ? '0' : '1',
          ...(index === 0 ? { front: { kind: 'mirror', count: '1' } } : {}),
          ...(index < 2 ? { rods: [{ y: '920' }] } : {}) }]),
      });
    });
    const built = await buildStorageInStages(input, [], ctx);
    expect(ctx.call.mock.calls.map(([request]) => palette(request).name)).toEqual([
      overview, splitBlock, bayDetail, bayDetail, bayDetail, bayDetail,
    ]);
    expect(built.spec.modules[0]).toMatchObject({ x: 35, width: 1832, height: 1720, plinth: 80 });
    expect(built.spec.panels.filter(panel => panel.id.includes('bay-divider')).map(panel => panel.x))
      .toEqual([485, 943, 1401]);
    expect(built.spec.panels.find(panel => panel.id === 'big-top-tier-divider')?.vSize).toBeDefined();
    expect(actualInventory(built.spec)).toMatchObject({ mirrors: 1, shelves: 3, rods: 2 });
  });

  it('после сбоя compact-блока использует короткую ведомость и отсеки, не перезапуская другой блок', async () => {
    const input = task('storage-compact-fallback');
    const history = fixtureLayout();
    const attempts: string[] = [];
    const ctx = context(async (request, _, policy) => {
      const name = palette(request).name;
      if (name === overview) return response(name, history);
      if (name === wall) return response(name, mount);
      if (name === cabinet) {
        if (component(request).id === 'seat') return response(name, seat);
        expect(policy).toBe('split');
        expect(request.retryConnection).toBe(false);
        attempts.push(photos(request).length ? 'vision' : 'compact');
        throw photos(request).length ? modelError('PROVIDER_TIMEOUT', 'Истёк ответ.') : modelOutputLimit({ stage: 'planning' });
      }
      expect(photos(request)).toHaveLength(0);
      if (name === splitBlock) return response(name, { bays: [{ id: 'left-bay', name: 'Отсек', width: 540,
        purpose: 'Одежда и зеркало', inventory: { shelves: 2, rods: 1, mirrors: 1 } }] });
      expect(name).toBe(bayDetail);
      return response(name, { zones: left.bays[0].zones });
    });
    const built = await buildStorageInStages(input, evidence, ctx);
    expect(attempts).toEqual(['vision', 'compact']);
    expect(ctx.call.mock.calls.filter(([request]) => palette(request).name === cabinet && component(request).id === 'seat'))
      .toHaveLength(1);
    expect(actualInventory(built.spec)).toMatchObject({ shelves: 2, rods: 1, drawers: 1, mirrors: 1, hooks: 2 });
  });

  it.each([false, true])('передаёт независимую высоту полотна через этапы (раздельные отсеки %s)', async split => {
    const input = task('storage-tier-front-' + split, { text: 'Шкаф с отдельной антресолью и двумя закрытыми отсеками.', images: [] });
    const planned = { id: 'tall', name: 'Шкаф', purpose: 'Отсеки и антресоль', x: 0, y: 0, z: 0,
      width: 900, height: 1620, depth: 480, plinth: 60, inventory: { shelves: 2, flaps: 2 }, ...(split ? { bayCount: 2 } : {}) };
    const topTier = { id: 'upper', name: 'Антресоль', height: 260, frontHeight: 330, front: { kind: 'flap', count: 2 } };
    const bays = [460, 440].map((width, i) => ({ id: 'bay' + i, name: 'Отсек ' + (i + 1), width }));
    const zones = [{ id: 'inside', name: 'Нижний отсек', height: 1300, shelves: 1, front: { kind: 'doors' } }];
    const ctx = context(async request => {
      const { name, parameters } = palette(request);
      if (name === overview) return response(name, { name: 'Шкаф', blocks: [planned] });
      if (name === (split ? splitBlock : cabinet)) {
        expect(JSON.stringify(parameters)).toContain('"frontHeight"');
        return response(name, { topTier, bays: split ? bays.map(bay => ({ ...bay, purpose: 'За створкой' }))
          : bays.map(bay => ({ ...bay, zones })) });
      }
      expect(name).toBe(bayDetail);
      expect(texts(request)).toContain('доступная высота нижней части — 1300 мм');
      return response(name, { zones });
    });
    const { spec } = await buildStorageInStages(input, [], ctx);
    expect(ctx.call.mock.calls.map(([request]) => palette(request).name))
      .toEqual(split ? [overview, splitBlock, bayDetail, bayDetail] : [overview, cabinet]);
    expect(spec.panels.find(panel => panel.id === 'tall-top-tier-divider')?.y).toBe(1360);
    expect(spec.panels.filter(panel => panel.role === 'front' && panel.id.startsWith('tall-top-tier-upper-')).map(panel => panel.vSize))
      .toEqual([330, 330]);
  });

  it('в compact-детали читает сериализованные поля и восстанавливает две независимые стенки каждого пролёта', async () => {
    const input = task('storage-clear-spans', { text: 'Шкаф с двумя одинаковыми секциями.', images: [] });
    const planned = { id: 'plain', name: 'Корпус', purpose: 'Две одинаковые внутренние секции', x: 100, y: 0, z: 0,
      width: 892, height: 1120, depth: 440, inventory: {} };
    const ctx = context(async request => {
      const name = palette(request).name;
      if (name === overview)
        return response(name, { name: 'Равные секции', finishes: { boardMaterial: 'board-egger-u702-st9-16' }, blocks: [planned] });
      expect(name).toBe(cabinet);
      return response(name, { bays: JSON.stringify([0, 1].map(index => ({ id: 'slot' + index, name: 'Отсек',
        width: '414', zones: JSON.stringify([{ id: 'base', name: 'Зона', height: '1120', shelves: '1' }]) }))) });
    });
    const built = await buildStorageInStages(input, [], ctx);
    expect(ctx.call).toHaveBeenCalledTimes(2);
    expect(built.spec.modules[0]).toMatchObject({ width: 892, x: 100 });
    expect(built.spec.panels.find(panel => panel.role === 'partition')).toMatchObject({ x: 538, thickness: 16 });
    expect(actualInventory(built.spec).shelves).toBe(2);
  });

  it('не растягивает произвольный разрыв ширин при отсутствии совпадающей размерной цепочки', async () => {
    const input = task('storage-arbitrary-span', { text: 'Корпус с двумя отсеками.', images: [] });
    const planned = { id: 'plain', name: 'Корпус', purpose: 'Два отсека', x: 0, y: 0, z: 0,
      width: 892, height: 1120, depth: 440, inventory: {} };
    const calls: string[] = [];
    const ctx = context(async request => {
      const name = palette(request).name;
      if (name === overview) return response(name, { name: 'Корпус', blocks: [planned], finishes: {
        boardMaterial: 'board-egger-u702-st9-16',
      } });
      if (name===repair) return response(name,{changes:[{action:'set',path:['blocks',0,'bays',0,'width'],value:400}]});
      calls.push(texts(request));
      return response(name, { bays: [400, 420].map((width, i) => ({ id: 'zone' + i, name: 'Отсек', width,
        zones: [{ id: 'lower', name: 'Зона', height: 1120 }] })) });
    });
    await expect(buildStorageInStages(input, [], ctx)).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('Сумма ширин bays 820 мм, требуется 892 мм');
  });
});
