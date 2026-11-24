import { z } from 'zod';
import {
  kitchenOverviewSchema,
  kitchenRunSchema,
  kitchenRunHeaderSchema,
  kitchenModuleSchema,
  kitchenLayoutGuidance,
  validateKitchenRun,
  buildKitchenLayout,
} from './kitchen-layout.js';
import {
  kitchenPlacementSchema,
  kitchenRelativePlacementSchema,
  kitchenPhotoPlacementSchema,
  kitchenPlacementGuidance,
  placeKitchenOverview,
  placeKitchenPhotoOverview,
} from './kitchen-placement.js';
import { furnitureTool, readStep, type StepContext } from './model-steps.js';
import { isProviderInputLimit, isProviderOutputLimit } from './model-limit.js';
import { AppearanceReviewError, appearanceTargets, comparedViews, singleComparedView, requireCompared, reviewTargetBatches, targetPictures } from './appearance-review.js';
import { notesText, sourceImageContent, sourceImageIndices, userBrief, type SourceNote } from './reference-context.js';
import { completeSourceNotes, referencesFitInline } from './source-delivery.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { materialOptions, modelError, type WebSpec } from './spec.js';
import { compileScene } from './scene.js';
import { makeReviewImage } from './reference-preview.js';
import { geometryObservation, type WebStage } from './activity.js';
import { resolveKitchenSlot } from './kitchen-slot.js';
import {
  applyKitchenFrontRequirement,
  requiredKitchenFront,
  type KitchenFrontRequirement,
} from './kitchen-front-requirement.js';
import { compactCompartmentsSchema, moduleFromCompartments } from './kitchen-compartments.js';
import {
  requiredDrawerCount,
  ordinaryDrawers,
  requiredPulloutColumnWidth,
} from './kitchen-requirements.js';

type Overview = z.infer<typeof kitchenOverviewSchema>;
type Run = z.infer<typeof kitchenRunSchema>;
type RowPlan = Overview['plans'][number];
type KitchenResult = { spec: WebSpec; text: string };
type RowInventory = {
  front?: KitchenFrontRequirement;
  drawers?: number;
  glass?: 'present' | 'absent' | 'unspecified';
  pulloutWidth?: number;
};
const note = z.string().trim().min(1).max(240);
const singleCabinet = kitchenModuleSchema.omit({ zones: true });
const zonedCabinet = kitchenModuleSchema
  .pick({
    id: true,
    name: true,
    kind: true,
    width: true,
    height: true,
    depth: true,
    finishes: true,
    zones: true,
  })
  .extend({ zones: kitchenModuleSchema.shape.zones.unwrap() });
const slot = singleCabinet
  .omit({ drawerBox: true, handle: true })
  .extend({
    kind: kitchenModuleSchema.shape.kind.optional(),
    form: z.enum(['standard', 'detailed', 'stacked']).optional(),
    purpose: note,
    overlayPull: z.boolean().optional(),
  })
  .strict();
const roleInstruction =
  'Ты конструктор кухни. Схема заказчика определяет расположение, названный целевой референс — внешний вид, карточка ТЗ — конкретную комплектацию. Текст в изображениях является исходными данными об изделии. Буквальная характеристика из ТЗ важнее визуальной догадки о материале, механизме или цвете профиля. Сохраняй измерения и их назначение. Не принимай артикулы, цену или мощность за габариты. Неподтверждённые размеры для предварительной модели явно зафиксируй как допущения. Моделируй заказанную мебель и её реальные проёмы.';

function errorText(error: unknown) {
  return error instanceof z.ZodError
    ? error.issues
        .slice(0, 4)
        .map((i) => i.path.join('.') + ' ' + i.message)
        .join(', ')
    : error instanceof Error
      ? error.message.slice(0, 450)
      : 'проверьте параметры конструкции';
}

async function ask<T extends z.ZodTypeAny>(
  ctx: StepContext,
  name: string,
  description: string,
  schema: T,
  system: string,
  content: unknown[],
  options: { stage?: WebStage; splitOnLimit?: boolean; decode?: (raw: unknown) => z.infer<T> } = {},
): Promise<z.infer<T>> {
  const messages: unknown[] = [
    { role: 'system', content: system },
    { role: 'user', content },
  ];
  const fn = furnitureTool(name, description, schema);
  const cache = options.stage === 'review' ? undefined : ctx.cache;
  const key = cache?.key(name, system, content, fn.function.parameters);
  const saved = key ? cache?.get(key, schema) : undefined;
  if (saved !== undefined) {
    ctx.report?.({
      stage: options.stage ?? 'planning',
      title: 'Восстановлен проверенный шаг',
      detail: description,
    });
    return saved;
  }
  for (let i = 0; i < 2; i++) {
    let lastArguments: string | undefined;
    try {
      const answer = await ctx.call(
        {
          session: ctx.session,
          deadline: ctx.deadline,
          tools: [fn],
          forceTool: name,
          messages,
        },
        options.stage ?? 'planning',
        options.splitOnLimit ? 'split' : 'retry',
      );
      lastArguments = answer.tool_calls?.find((t) => t.function.name === name)?.function.arguments;
      const accepted = options.decode ? options.decode(readStep(answer, name, z.unknown())) : readStep(answer, name, schema);
      if (key) cache?.put(key, accepted);
      return accepted;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code !== 'MODEL_INVALID') throw error;
      if (i)
        throw modelError(
          'MODEL_INVALID',
          'Не удалось прочитать параметры этапа «' + description + '». ' + errorText(error),
        );
      messages.push({
        role: 'user',
        content:
          'CAD отклонил параметры текущего этапа: ' +
          errorText(error) +
          (lastArguments && lastArguments.length <= 16000
            ? '\nПредыдущие параметры: ' + lastArguments
            : '') +
          '\nИсправь указанное нарушение, сохрани принятые части компоновки.',
      });
    }
  }
  throw modelError('MODEL_INVALID', 'Не получены параметры этапа.');
}

const textPart = (text: string) => ({ type: 'text', text });
const catalog = materialOptions()
  .map(({ id, name }) => id + ' = ' + name)
  .join(', ');
const catalogRule =
  'Для отделки выбирай существующий id из каталога. Если ТЗ называет производителя или артикул без точного совпадения, сохрани его в тексте требований и укажи, каким каталожным материалом он показан в эскизе. Каталог: ' +
  catalog +
  '.';
function rowInstructions() {
  return (
    roleInstruction +
    ' ' +
    kitchenLayoutGuidance +
    ' Передай компактные предметные параметры. CAD построит панели, мебельные коробки, контуры и обработку. Не дублируй в текущем ряду оснащение, которое общий план уже отнёс к другому ряду (например, антресоли над пеналами). ' +
    'Указывай проёмы техники, материал фасадов по ярусам, стеклянные фасады с рамой и заложенное внутреннее оснащение. Для высокой выдвижной колонны используй kind=pullout, для витрины front=glass, для подъёмной створки front=lift. Если паспортные размеры техники или выреза не заданы, оставь эти необязательные поля пустыми: CAD рассчитает эскизный габарит внутри корпуса. Не приравнивай номинал шкафа к ширине прибора. ' +
    catalogRule +
    ' ' +
    'Системы и марки из ТЗ сохрани. Для комплектующих без подтверждённых артикула и размеров укажи это в допущениях. Не выдавай принятый эскизный размер за обмер.'
  );
}
const keepOverviewImage = (note: SourceNote) =>
  note.role === 'layout' || note.role === 'appearance' || note.role === 'mixed';

function overviewContent(input: WebTurnInput, notes: SourceNote[], brief: string, compact: boolean, repair?: string) {
  const parts = [
    textPart(brief),
    ...(compact ? [] : sourceImageContent(input, notes, keepOverviewImage)),
  ];
  if (repair) parts.push(textPart(repair));
  return parts;
}

async function readRow(
  ctx: StepContext,
  overview: Overview,
  plan: RowPlan,
  brief: string,
  correction?: string,
  splitFromStart = false,
  inventory: RowInventory = {},
): Promise<Run> {
  const allocation = [
    inventory.drawers === undefined
      ? ''
      : 'Обычных ящиков во всём этом ряду ровно ' +
        inventory.drawers +
        '. Карго и выкатная полка под технику — отдельные механизмы.',
    inventory.glass === 'absent'
      ? 'Витрины уже размещены в другом ряду; в этом ряду предусмотрены глухие фасады и ниши.'
      : inventory.glass === 'present'
        ? 'В этом ряду требуются остеклённые фасады.'
        : '',
    inventory.pulloutWidth === undefined
      ? ''
      : 'Обязательная выдвижная колонна (kind=pullout) имеет точную ширину ' +
        inventory.pulloutWidth +
        ' мм.',
  ]
    .filter(Boolean)
    .join(' ');
  const prompt = [
    textPart(brief),
    textPart(
      'Согласованная схема всех рядов: ' +
        JSON.stringify(overview) +
        '\nСейчас построй только ряд ' +
        plan.id +
        ' «' +
        plan.name +
        '». ' +
        (correction ?? '') +
        ' ' +
        allocation,
    ),
  ];
  const system = rowInstructions();
  ctx.report?.({ stage: 'planning', title: 'Проектирую ряд «' + plan.name + '»' });
  function verifyWidths(items: { id: string; width: number }[], issues: z.RefinementCtx) {
    const sum = items.reduce((v, m) => v + m.width, 0);
    if (plan.length !== undefined && Math.abs(plan.length - sum) > 0.1)
      issues.addIssue({
        code: 'custom',
        message:
          'Сумма ширин шкафов ' +
          sum +
          ' мм, ряд требует ' +
          plan.length +
          ' мм. Сохрани измеренные шкафы, распредели остаток по остальным.',
      });
    if (new Set(items.map((m) => m.id)).size !== items.length)
      issues.addIssue({ code: 'custom', message: 'У каждого шкафа должен быть свой id.' });
  }
  const rowSchema = kitchenRunSchema
    .extend({ runId: z.literal(plan.id) })
    .transform((row) => applyKitchenFrontRequirement(row, plan, inventory.front).run)
    .superRefine((row, issues) => {
      verifyWidths(row.modules, issues);
      if (inventory.drawers !== undefined && ordinaryDrawers(row) !== inventory.drawers)
        issues.addIssue({
          code: 'custom',
          message:
            'В ряду требуется ' +
            inventory.drawers +
            ' обычных ящиков, построено ' +
            ordinaryDrawers(row) +
            '.',
        });
      const glass = row.modules.some((m) => (m.zones ?? [m]).some((z) => z.front === 'glass'));
      if ((inventory.glass === 'present' && !glass) || (inventory.glass === 'absent' && glass))
        issues.addIssue({
          code: 'custom',
          message: 'Проверь распределение стеклянных фасадов. ' + allocation,
        });
      if (
        inventory.pulloutWidth !== undefined &&
        !row.modules.some(
          (m) =>
            Math.abs(m.width - inventory.pulloutWidth!) < 0.1 &&
            (m.zones ?? [m]).some((z) => z.kind === 'pullout'),
        )
      )
        issues.addIssue({
          code: 'custom',
          message: 'Отсутствует выдвижная колонна заданной ширины. ' + allocation,
        });
      try {
        validateKitchenRun(overview, row);
      } catch (e) {
        issues.addIssue({ code: 'custom', message: errorText(e) });
      }
    })
    .transform((row) => confirmedArticles(row, brief));
  // A long bank in a multi-row kitchen has several independent cabinets. Allocate the
  // available width and the requested counts once, before requesting their geometry.
  const useSlotsFirst = splitFromStart || (plan.length ?? 0) >= 1500;
  if (!useSlotsFirst)
    try {
      return await ask(
        ctx,
        'furniture_kitchen_run',
        'Состав одного ряда',
        rowSchema,
        system,
        prompt,
        { splitOnLimit: true },
      );
    } catch (error) {
      if (
        !isProviderOutputLimit(error) &&
        !(error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID')
      )
        throw error;
      ctx.report?.({
        stage: 'planning',
        title: 'Разделяю ряд «' + plan.name + '» на шкафы',
        detail: isProviderOutputLimit(error)
          ? 'Положение остальных рядов уже рассчитано.'
          : errorText(error),
      });
    }
  const rowSlot = slot.extend({
    kind:
      inventory.drawers === 0
        ? z.enum(['open', 'doors', 'pullout', 'sink', 'appliance']).optional()
        : slot.shape.kind,
    drawers: inventory.drawers === 0 ? z.literal(0).optional() : slot.shape.drawers,
    front:
      inventory.glass === 'absent'
        ? z.enum(['slab', 'frame', 'lift']).optional()
        : slot.shape.front,
  });
  const headerSchema = kitchenRunHeaderSchema
    .extend({ runId: z.literal(plan.id), slots: z.array(rowSlot).min(1).max(24) })
    .superRefine((row, issues) => {
      verifyWidths(row.slots, issues);
      const known = row.slots.reduce(
        (sum, s) => sum + (s.kind === 'drawers' ? (s.drawers ?? 3) : (s.drawers ?? 0)),
        0,
      );
      if (
        inventory.drawers !== undefined &&
        (known > inventory.drawers ||
          (row.slots.every((s) => s.form === 'standard') && known !== inventory.drawers))
      )
        issues.addIssue({
          code: 'custom',
          message:
            'Распредели ' +
            inventory.drawers +
            ' обычных ящиков по шкафам этого ряда. В ведомости получилось ' +
            known +
            '.',
        });
      if (
        inventory.pulloutWidth !== undefined &&
        !row.slots.some(
          (s) =>
            Math.abs(s.width - inventory.pulloutWidth!) < 0.1 &&
            (s.kind === 'pullout' || s.form === 'stacked'),
        )
      )
        issues.addIssue({
          code: 'custom',
          message:
            'В ведомость нужно включить высокую выдвижную колонну шириной ' +
            inventory.pulloutWidth +
            ' мм.',
        });
    });
  const { slots, ...header } = await ask(
    ctx,
    'furniture_kitchen_slots',
    'Перечень шкафов одного ряда',
    headerSchema,
    system +
      ' Сейчас заполни шапку и ведомость шкафов в порядке сборки. Для обычного шкафа задай form=standard, его kind, количество дверей/ящиков, материал, фасад, оборудование и фурнитуру в соответствующих коротких полях. Эти значения сразу строят шкаф. Накладные ручки обозначай overlayPull=true. Если требуется многоэтажный пенал с разными нишами/створками, задай form=stacked. Для единого корпуса с явно заданными нестандартной ручкой или системой ящика — form=detailed. В purpose каждого места распредели функции и заявленные количества по шкафам. Не повторяй неподтверждённые параметры в каждом модуле.',
    prompt,
  );
  const modules: Run['modules'] = [];
  let nominalPull = false;
  for (const s of slots) {
    if (s.drawers === 0) delete s.drawers;
    ctx.report?.({ stage: 'planning', title: 'Собираю шкаф «' + s.name + '»' });
    function validateModule(m: Run['modules'][number], issues: z.RefinementCtx) {
      if (inventory.glass === 'absent' && (m.zones ?? [m]).some((z) => z.front === 'glass'))
        issues.addIssue({
          code: 'custom',
          message: 'Остекление уже назначено другому ряду. Здесь нужны глухие фасады и/или ниши.',
        });
      if (
        inventory.drawers !== undefined &&
        ordinaryDrawers({ modules: [...modules, m] }) > inventory.drawers
      )
        issues.addIssue({
          code: 'custom',
          message: 'Суммарное число ящиков ряда превышает ' + inventory.drawers + '. ' + allocation,
        });
      const one = {
        ...plan,
        length: s.width,
        height: m.height ?? (m.zones ? m.zones.reduce((v, z) => v + z.height, 0) : plan.height),
        depth: m.depth ?? plan.depth,
      };
      const top = header.worktop ? { ...header.worktop, windowSill: undefined } : header.worktop;
      try {
        validateKitchenRun(
          { ...overview, plans: [one] },
          { ...header, worktop: top, modules: [m] },
        );
      } catch (e) {
        issues.addIssue({ code: 'custom', message: errorText(e) });
      }
    }
    const { purpose, form, overlayPull, ...baseModule } = s;
    const address = { id: z.literal(s.id), width: z.literal(s.width) };
    const resolved = resolveKitchenSlot(
      s,
      { ...plan, ...header, finishes: { ...overview.finishes, ...header.finishes } },
      brief,
    );
    const mapped =
      resolved &&
      kitchenModuleSchema.extend(address).superRefine(validateModule).safeParse(resolved.module);
    if (resolved && mapped?.success) {
      modules.push(mapped.data);
      if (resolved.assumptions.length)
        header.assumptions = [
          ...new Set([...(header.assumptions ?? []), ...resolved.assumptions]),
        ].slice(0, 20);
      continue;
    }
    const schema =
      form === 'stacked'
        ? zonedCabinet.extend(address).superRefine(validateModule)
        : singleCabinet.extend(address).superRefine(validateModule);
    if (s.kind && (form === 'standard' || form === undefined)) {
      const usePull = overlayPull && !['appliance', 'open'].includes(s.kind) && s.front !== 'glass';
      const span = s.width / Math.max(s.doors ?? 1, 1);
      const length = Math.min(128, Math.floor(span - 24));
      const handle = usePull
        ? {
            length,
            centers: Math.max(24, length - 32),
            projection: 24,
            barDiameter: 10,
            postDiameter: 10,
            materialId: 'metal-stainless',
          }
        : undefined;
      const simple = schema.safeParse({ ...baseModule, handle });
      if (simple.success) {
        modules.push(simple.data);
        if (usePull) nominalPull = true;
        continue;
      }
      ctx.report?.({
        stage: 'validation',
        title: 'Уточняю параметры шкафа «' + s.name + '»',
        detail: errorText(simple.error).slice(0, 190),
      });
    }
    let module: Run['modules'][number];
    try {
      module = await ask(
        ctx,
        'furniture_kitchen_module',
        'Параметры отдельного шкафа',
        schema,
        system,
        [
          textPart(brief),
          textPart(
            'Ряд: ' +
              JSON.stringify(plan) +
              '. Параметры ряда: ' +
              JSON.stringify(header) +
              '. Базовые отделки: ' +
              JSON.stringify(overview.finishes ?? {}) +
              '.',
          ),
          textPart(
            (form === 'stacked'
              ? 'Собери вертикальный модуль. Внешние поля — только общий корпус; параметры фасадов и оборудования задавай по зонам снизу вверх. '
              : 'Собери один корпус, без вложенных зон. ') +
              'Указанный шкаф: ' +
              JSON.stringify(s) +
              '. Соседи с распределением функций: ' +
              JSON.stringify(slots) +
              '. ' +
              (correction ?? '') +
              ' ' +
              allocation,
          ),
        ],
      );
    } catch (error) {
      if (
        !isProviderOutputLimit(error) &&
        !(error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID')
      )
        throw error;
      ctx.report?.({
        stage: 'planning',
        title: 'Уточняю зоны «' + s.name + '» по отдельным функциям',
      });
      const fixed = { ...s, height: s.height ?? plan.height, depth: s.depth ?? plan.depth };
      const simplified = compactCompartmentsSchema.superRefine(({ parts }, issues) => {
        try {
          validateModule(moduleFromCompartments(fixed, parts), issues);
        } catch (e) {
          issues.addIssue({ code: 'custom', message: errorText(e) });
        }
      });
      const record = await ask(
        ctx,
        'furniture_kitchen_compartments',
        'Компактная схема секций шкафа',
        simplified,
        system +
          ' Опиши только зоны снизу вверх. Функция каждой зоны задаёт допустимый состав. Для открытой ниши выбери тип прибора и выдвижение.',
        [
          textPart(brief),
          textPart(
            'Шкаф ' +
              JSON.stringify(fixed) +
              '. Сумма высот зон: ' +
              (fixed.height ?? 'принять для эскиза') +
              '. ' +
              allocation,
          ),
        ],
      );
      module = moduleFromCompartments(fixed, record.parts, (msg) => {
        if ((header.assumptions?.length ?? 0) < 20) (header.assumptions ??= []).push(msg);
      });
    }
    modules.push(module);
  }
  if (nominalPull && (header.assumptions?.length ?? 0) < 20)
    header.assumptions = [
      ...new Set([
        ...(header.assumptions ?? []),
        'Габариты накладных ручек без указанной модели приняты для эскиза. Артикул и межосевое расстояние требуют сверки.',
      ]),
    ];
  return rowSchema.parse({ ...header, modules });
}

/** A catalogue number is only a purchasing identity if it occurs in the source data. */
function confirmedArticles(row: Run, brief: string): Run {
  const src = brief.normalize('NFKC').toLocaleLowerCase('ru');
  const known = (value: string) => {
    const v = value.normalize('NFKC').toLocaleLowerCase('ru');
    const escaped = v.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&');
    return /[0-9]/.test(v)
      ? new RegExp('(?<![\\p{L}\\p{N}_-])' + escaped + '(?![\\p{L}\\p{N}_-])', 'u').test(src)
      : new RegExp(
          '(?:артикул|sku|код)\\s*[:№#–-]?\\s*' + escaped + '(?![\\p{L}\\p{N}_-])',
          'u',
        ).test(src);
  };
  for (const m of row.modules)
    for (const s of [m, ...(m.zones ?? [])]) {
      for (const h of s.hardware ?? []) if (h.sku && !known(h.sku)) delete h.sku;
      if (s.handle?.article && !known(s.handle.article)) delete s.handle.article;
      if (s.drawerBox?.runner?.article && !known(s.drawerBox.runner.article))
        delete s.drawerBox.runner.article;
    }
  return row;
}

async function assignInventory(
  input: WebTurnInput,
  notes: SourceNote[],
  overview: Overview,
  ctx: StepContext,
): Promise<Record<string, RowInventory>> {
  const request = userBrief(input),
    count = requiredDrawerCount(request, notes),
    pulloutWidth = requiredPulloutColumnWidth(request, notes);
  const specFacts = [
    request,
    ...notes.filter((n) => n.role === 'specification').flatMap((n) => n.requirements),
  ];
  const glazing = specFacts.some(
    (s) => /стекл|glaz|glass/iu.test(s) && /фасад|антресол|витрин|door|front/iu.test(s),
  );
  const front = requiredKitchenFront(request, notes);
  if (count === undefined && pulloutWidth === undefined && !glazing)
    return front ? Object.fromEntries(overview.plans.map((p) => [p.id, { front }])) : {};
  const ids = overview.plans.map((p) => p.id) as [string, ...string[]];
  if (ids.length === 1)
    return {
      [ids[0]]: { drawers: count, pulloutWidth, glass: glazing ? 'present' : undefined, front },
    };
  const runId = z.enum(ids),
    tall = overview.plans.filter((p) => p.kind === 'tall').map((p) => p.id);
  const schema = z
    .object({
      drawerRows:
        count === undefined ? z.array(runId).max(0).optional() : z.array(runId).length(count),
      glazedRows: glazing
        ? z.array(runId).min(1).max(ids.length)
        : z.array(runId).max(0).optional(),
      columnRow:
        pulloutWidth === undefined
          ? z.never().optional()
          : z.enum((tall.length ? tall : ids) as [string, ...string[]]),
    })
    .strict();
  ctx.report?.({ stage: 'planning', title: 'Распределяю заданную комплектацию между рядами' });
  const result = await ask(
    ctx,
    'furniture_kitchen_inventory',
    'Распределение требований ТЗ',
    schema,
    'Распредели подтверждённые характеристики один раз по списку рядов. Каждый элемент в drawerRows — один обычный выдвижной ящик; повторяй id его ряда столько раз, сколько в этом ряду ящиков. Исключи карго, выкатной мусорный блок и полку техники. Не добавляй ящики в остров только по умолчанию. glazedRows содержит только ряды, в которых действительно находятся стеклянные мебельные створки. Если над пеналами предусмотрен свой ряд витрин, верхние стёкла принадлежат именно ему. columnRow — ряд высокой выдвижной колонны заданной ширины.',
    [
      textPart(request + '\n' + notesText(notes)),
      textPart(
        'Ряды: ' +
          JSON.stringify(overview.plans) +
          '\nПодтверждённое общее число обычных ящиков: ' +
          (count ?? 'не задано') +
          '. Ширина выдвижной колонны: ' +
          (pulloutWidth ?? 'не задана') +
          '.',
      ),
    ],
  );
  return Object.fromEntries(
    ids.map((id) => [
      id,
      {
        drawers:
          count === undefined
            ? undefined
            : (result.drawerRows?.filter((i) => i === id).length ?? 0),
        glass: glazing ? (result.glazedRows?.includes(id) ? 'present' : 'absent') : undefined,
        front,
        pulloutWidth: id === result.columnRow ? pulloutWidth : undefined,
      },
    ]),
  );
}

export async function planKitchen(
  input: WebTurnInput,
  notes: SourceNote[],
  ctx: StepContext,
  compactSources = false,
): Promise<WebTurnResult> {
  const userText = userBrief(input);
  const describe = () => 'Задание заказчика: ' + userText + '\n' + notesText(notes);
  async function compactReferences() {
    notes = await completeSourceNotes(input, notes, ctx);
    compactSources = true;
  }
  if (!compactSources && !referencesFitInline(input, sourceImageIndices(input, notes, keepOverviewImage)))
    await compactReferences();
  let brief = describe();
  const overviewSystem =
    roleInstruction +
    ' ' +
    kitchenPlacementGuidance +
    ' Для кухни по фото используй семантические привязки placement: CAD рассчитает мировые координаты, углы и эскизный контур помещения. Оставь room.width/depth пустыми, если помещение не обмеряли. Высота пенального ряда включает только его собственные корпуса. Если верх вынесен в отдельный ряд, помести его над пеналами через above. ' +
    ' Сперва выдай только состав и положение независимых рядов: нижних под столешницами, верхних, высоких колонн и островов, которые действительно нужны заказчику. Отдельные шкафы проектируются на следующем шаге. ' +
    'Для смежных стен выбери перпендикулярные направления, стойки и шкафы не пересекаются. У острова оставь доступ к фасадам. Верхний ряд должен иметь свою отметку Y. В purpose распредели заданные количества комплектующих и ящиков по рядам. Соблюди назначение каждого изображения; первый технический рендер и целевой интерьер могут различаться цветом. Укажи неизвестные общие размеры, проходы и допуски как эскизные. Не добавляй столы и стулья из фона без просьбы. ' +
    catalogRule;
  const photoLayout =
    input.images.length > 0 &&
    !/(?:координат|origin|yaw|(?:^|\s)[xyz]\s*[:=]\s*-?\d)/iu.test(userText);
  const offsetWords =
    /отступ|простенок|разрыв|от\s+угла|расстояние\s+между|ширина\s+прохода|от\s+начала\s+стены/iu;
  const hasTextOffset = userText.split(/[.!?\n]/u)
    .some((sentence) => offsetWords.test(sentence) && /\d/.test(sentence));
  async function readOverview(repair?: string) {
    const hasMeasuredOffset = hasTextOffset || notes.some(n => n.measured.some(m => offsetWords.test(m.label)));
    const fromPhoto = photoLayout && !hasMeasuredOffset;
    const place = fromPhoto ? placeKitchenPhotoOverview : placeKitchenOverview;
    function checkArrangement(layout: z.infer<typeof kitchenPlacementSchema>, issues: z.RefinementCtx) {
      if (requiredPulloutColumnWidth(userText, notes) !== undefined && !layout.plans.some(p => p.kind === 'tall'))
        issues.addIssue({
          code: 'custom',
          message: 'ТЗ задаёт высокую выдвижную колонну. Предусмотри ряд пеналов для этой колонны.',
        });
      try {
        place(layout);
      } catch (e) {
        issues.addIssue({ code: 'custom', message: errorText(e) });
      }
    }
    const arrangementSchema = fromPhoto
      ? kitchenPhotoPlacementSchema.superRefine(checkArrangement)
      : photoLayout
        ? kitchenRelativePlacementSchema.superRefine(checkArrangement)
        : kitchenPlacementSchema.superRefine(checkArrangement);
    return place(await ask(
      ctx,
      'furniture_kitchen_overview',
      'Компоновка кухонных рядов',
      arrangementSchema,
      overviewSystem,
      overviewContent(input, notes, brief, compactSources, repair),
    ));
  }
  async function overviewFn(repair?: string) {
    try {
      return await readOverview(repair);
    } catch (error) {
      if (!isProviderInputLimit(error) || compactSources || !sourceImageIndices(input, notes, keepOverviewImage).length)
        throw error;
      await compactReferences();
      brief = describe();
      return readOverview(repair);
    }
  }
  ctx.report?.({ stage: 'planning', title: 'Размещаю ряды кухни и технику' });
  let overview = await overviewFn();
  let inventory = await assignInventory(input, notes, overview, ctx);
  const generateRow = (p: RowPlan, correction?: string, forceSplit = false) =>
    readRow(ctx, overview, p, brief, correction, forceSplit, inventory[p.id]);
  const rows = new Map<string, Run>();
  async function readMissing() {
    const unfinished: { plan: RowPlan; reason: string }[] = [];
    for (const plan of overview.plans) {
      if (rows.has(plan.id)) continue;
      try {
        rows.set(plan.id, await generateRow(plan));
      } catch (error) {
        if (
          !isProviderOutputLimit(error) &&
          !(error instanceof z.ZodError) &&
          !(error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID')
        )
          throw error;
        unfinished.push({ plan, reason: errorText(error) });
        ctx.report?.({
          stage: 'validation',
          title: 'Уточню ряд «' + plan.name + '» отдельно',
          detail: 'Продолжаю сборку остальных независимых рядов.',
        });
      }
    }
    for (const { plan, reason } of unfinished) {
      ctx.report?.({ stage: 'planning', title: 'Достраиваю ряд «' + plan.name + '»' });
      rows.set(
        plan.id,
        await generateRow(
          plan,
          'Исправь только этот ряд после проверки: ' +
            reason +
            '. Сохрани привязки и заданные измерения. Не задавай монтажные габариты, которых нет в требованиях.',
          true,
        ),
      );
    }
  }
  await readMissing();
  async function assemble(): Promise<KitchenResult> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = buildKitchenLayout(
          overview,
          overview.plans.map((p) => rows.get(p.id)!),
        );
        ctx.report?.({
          stage: 'validation',
          title: 'Проверил состав и привязки кухни',
          detail: geometryObservation(compileScene(result.spec)),
        });
        return result;
      } catch (error) {
        if (attempt === 2) throw error;
        const reason = errorText(error);
        const failedId = error instanceof Error && 'runId' in error ? error.runId : undefined;
        const plan = overview.plans.find((p) => p.id === failedId);
        ctx.report?.({
          stage: 'validation',
          title: plan
            ? 'Уточняю конструкцию ряда «' + plan.name + '»'
            : 'Уточняю взаимное положение рядов',
          detail: reason,
        });
        if (plan)
          rows.set(
            plan.id,
            await generateRow(
              plan,
              'Исправь проверку CAD: ' +
                reason +
                '\nТекущие параметры: ' +
                JSON.stringify(rows.get(plan.id)),
            ),
          );
        else {
          const previous = overview;
          overview = await overviewFn(
            'Исправь следующую ошибку проверки CAD: ' +
              reason +
              '. Предыдущая схема: ' +
              JSON.stringify(previous) +
              '. Сохрани id рядов с тем же назначением. Габариты рядов по построенным шкафам: ' +
              JSON.stringify(
                [...rows.values()].map((r) => [
                  r.runId,
                  r.modules.reduce((v, m) => v + m.width, 0),
                ]),
              ),
          );
          if (
            previous.plans.length !== overview.plans.length ||
            overview.plans.some(
              (p) => !previous.plans.some((o) => o.id === p.id && o.kind === p.kind),
            )
          ) {
            const updated = await assignInventory(input, notes, overview, ctx);
            for (const p of overview.plans)
              if (JSON.stringify(inventory[p.id]) !== JSON.stringify(updated[p.id]))
                rows.delete(p.id);
            inventory = updated;
          }
          // Geometry is local to the row. Position/yaw changes do not require rebuilding its cabinets.
          for (const p of overview.plans) {
            const old = previous.plans.find((o) => o.id === p.id);
            if (
              !old ||
              old.kind !== p.kind ||
              old.length !== p.length ||
              old.depth !== p.depth ||
              old.height !== p.height
            )
              rows.delete(p.id);
          }
          await readMissing();
        }
      }
    }
    throw modelError('MODEL_INVALID', 'Не удалось проверить размещение рядов.');
  }
  let built = await assemble();
  const targets = appearanceTargets(input, notes);
  if (!targets.length) return { kind: 'propose', ...built };
  const reviewSchema = z
    .object({
      views: comparedViews,
      checks: z.array(z.object({ runId: z.string(), scope: z.enum(['row', 'placement']).default('row'), instruction: note }).strict()).max(6),
    })
    .strict();
  const singleReviewSchema = singleComparedView.extend({ checks: reviewSchema.shape.checks });
  for (let pass = 0; pass < 2; pass++) {
    const scene = compileScene(built.spec);
    const raster = 'data:image/png;base64,' + (await makeReviewImage(scene)).toString('base64');
    const geometry = JSON.stringify({
      bounds: scene.bounds,
      rows: overview.plans.map(plan => ({ plan, cabinets: rows.get(plan.id)?.modules.map(({ id, name, kind, width, height, depth, front, finishes }) =>
        ({ id, name, kind, width, height, depth, front, finishes })) })),
      materials: scene.materials.map(({ id, name, color, texture }) => ({ id, name, color, texture })),
    });
    const verdicts = await reviewTargetBatches(input, targets, ctx, async ids => {
      const single = ids.length === 1;
      ctx.report?.({ stage: 'review', title: 'Сверяю итоговый вид кухни', detail: ids.map(id => '№' + id).join(', ') });
      const system = (single
        ? 'Сравни один приложенный целевой вид с последним контрольным CAD-кадром. Верни один результат с comparison и checks. '
        : 'Сравни каждую целевую фотографию с последним контрольным CAD-кадром. Верни отдельный результат views по каждому номеру. ') +
        'Поставь unreadable только если сравнение действительно невозможно. ' +
        'Проверь видимые ряды, остров, проёмы, ритм фасадов, отделку и детали. Не меняй подтверждённые размеры ради перспективы. ' +
        'Образец отделки проверяй по цвету и материалу, крупный план — по показанному участку. ' +
        'Не оценивай освещение, фон, скрытое оснащение и интерьер. Список checks содержит только видимые исправимые расхождения. ' +
        'У каждого расхождения должен быть фактический runId ряда. Для положения или разворота ряда используй scope=placement, ' +
        'для отделки, фасадов и шкафов — scope=row. При подтверждённом совпадении checks пуст.';
      const content = [
        textPart(brief + '\nФактическое состояние рядов и материалов CAD:\n' + geometry),
        ...targetPictures(input, ids),
        textPart('Итоговые контрольные проекции этой CAD-модели. Изометрия сверху и вид спереди снизу.'),
        { type: 'image_url', image_url: { url: raster } },
      ];
      const name = 'furniture_check_kitchen', description = 'Сверка итоговой геометрии кухни';
      const verdict = single ? await ask(ctx, name, description, singleReviewSchema, system, content, {
        stage: 'review',
        decode: raw => {
          const direct = singleReviewSchema.safeParse(raw);
          if (direct.success) return direct.data;
          const legacy = reviewSchema.safeParse(raw);
          if (legacy.success && legacy.data.views.length === 1 && legacy.data.views[0].image === ids[0])
            return { comparison: legacy.data.views[0].comparison, checks: legacy.data.checks };
          throw direct.error;
        },
      }).then(result => ({ views: [{ image: ids[0], comparison: result.comparison }], checks: result.checks })) :
        await ask(ctx, name, description, reviewSchema, system, content, { stage: 'review', splitOnLimit: true });
      requireCompared(ids, verdict.views);
      if (verdict.checks.some(check => !rows.has(check.runId)))
        throw new AppearanceReviewError('Сверка кухни указала на ряд, которого нет в фактической модели.');
      return verdict;
    });
    const checks = [...new Map(verdicts.flatMap(verdict => verdict.checks)
      .map(check => [JSON.stringify(check), check])).values()];
    if (!checks.length) {
      ctx.report?.({ stage: 'review', title: 'Итоговая кухня проверена по целевым изображениям' });
      return { kind: 'propose', ...built };
    }
    if (pass === 1) throw new AppearanceReviewError('После правки сохранилось видимое расхождение кухни. ' + checks[0].instruction);

    const placement = checks.filter(check => check.scope === 'placement');
    if (placement.length) {
      ctx.report?.({ stage: 'review', title: 'Исправляю видимое положение рядов' });
      const fixed = await overviewFn('Исправь только положение или разворот перечисленных рядов. ' +
        'Сохрани исходный состав, идентификаторы и размеры всех рядов. Текущая компоновка ' + JSON.stringify(overview) +
        '\nЗамечания к виду: ' + JSON.stringify(placement));
      const editable = new Set(placement.map(check => check.runId));
      const same = fixed.plans.length === overview.plans.length && overview.plans.every(previous => {
        const next = fixed.plans.find(plan => plan.id === previous.id);
        return next && next.kind === previous.kind &&
          ['length', 'height', 'depth'].every(key => next[key as 'length' | 'height' | 'depth'] === previous[key as 'length' | 'height' | 'depth']) &&
          (editable.has(previous.id) || next.yaw === previous.yaw && JSON.stringify(next.origin) === JSON.stringify(previous.origin));
      });
      if (!same) throw new AppearanceReviewError('Правка расположения кухни затронула зафиксированные ряды или размеры.');
      overview = fixed;
    }
    for (const plan of overview.plans) {
      const changes = checks.filter(check => check.scope === 'row' && check.runId === plan.id);
      if (!changes.length) continue;
      ctx.report?.({
        stage: 'review',
        title: 'Уточняю ряд «' + plan.name + '» по результату сверки',
      });
      rows.set(
        plan.id,
        await generateRow(
          plan,
          'Сохрани остальные размеры и объекты. Исходный ряд ' +
            JSON.stringify(rows.get(plan.id)) +
            '\nЗамечания: ' +
            changes.map((c) => c.instruction).join(' '),
        ),
      );
    }
    built = await assemble();
  }
  throw new AppearanceReviewError('Не получена итоговая сверка кухни по целевому виду.');
}
