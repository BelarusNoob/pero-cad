import { createHash } from 'node:crypto';
import { z } from 'zod';
import { rotateY, yawMatrix } from '@bazis/geometry';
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
import { isProviderError, isProviderInputLimit, isProviderOutputLimit } from './model-limit.js';
import { AppearanceReviewError, appearanceTargets, comparedViews, singleComparedView, requireCompared, reviewTargetBatches, targetPictures } from './appearance-review.js';
import { explicitlyTargetedImages, notesText, sourceImageContent, sourceImageIndices, userBrief, type SourceNote } from './reference-context.js';
import { completeSourceNotes, referencesFitInline } from './source-delivery.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import type { ProviderMessage } from './go.js';
import { materialOptions, modelError, type Vec3, type WebSpec } from './spec.js';
import { compileScene } from './scene.js';
import { makeReviewImage } from './reference-preview.js';
import { geometryObservation, type WebStage } from './activity.js';
import { resolveKitchenSlot } from './kitchen-slot.js';
import {
  applyKitchenFrontRequirement,
  requiredKitchenFront,
  signedLowerKitchenEnamel,
  type KitchenFrontRequirement,
} from './kitchen-front-requirement.js';
import { compactCompartmentsSchema, moduleFromCompartments } from './kitchen-compartments.js';
import { selectKitchenPullout, verifyKitchenCargo, wholeKitchenPullout } from './kitchen-cargo.js';
import { extendObservedIsland, finishKitchenPhotoPlan, fitDrawnIsland, fitFastKitchenPacket, fitObservedLowerFrontage,
  nominalKitchenPull, observedCooktopBay, refineKitchenGlazing, retainObservedCooktop } from './kitchen-fast-assembly.js';
import { assembleKitchenObservation, completeObservedKitchenPlacement, decodeKitchenObservationLists, kitchenPhotoDetailSchema, kitchenPhotoObservationSchema, kitchenPhotoRepairSchema,
  measuredKitchenFactsSchema, measuredKitchenObservation, measuredKitchenRequirementsCovered, reconcileDrawnKitchen, reviseKitchenObservation,
  type MeasuredKitchenAnchors } from './kitchen-photo-observation.js';
import { measureDrawnLowerFields, specifiedGlazingFrame, type GlassQuad } from './kitchen-glazing-optics.js';
import { readRenderedKitchen } from './kitchen-render-frontage.js';
import { readKitchenPhotoStructure } from './kitchen-photo-structure.js';
import { recoverKitchenCardHeadings } from './kitchen-card-heading.js';
import { verifyMeasuredKitchen, type KitchenPhotoEvidence } from './kitchen-photo-check.js';
import type { KitchenStackPosition } from './kitchen-appliance-position.js';
import { isConfirmedShowcaseReminder, isConfirmedTallStockReminder } from './kitchen-review-facts.js';
import { kitchenTallFrontInventory, signedTallKitchenFrontStock, verifyTallKitchenFrontStock } from './kitchen-tall-front-stock.js';
import { DEFAULT_WEB_MODEL } from './model-catalog.js';
import {
  requiredDrawerCount,
  ordinaryDrawers,
  requiredPulloutColumnWidth,
  specifiedPulloutColumnWidths,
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
function kitchenReviewViews(overview:Overview):readonly [Vec3,Vec3]{
  const lower=overview.plans.find(plan=>plan.kind==='lower');
  const tall=overview.plans.find(plan=>plan.kind==='tall')??lower;
  if(!tall)return [[-.6,.2,-1],[-.4,.62,-1]];
  const main=rotateY([0,0,-1],yawMatrix(tall.yaw));
  const side=lower?rotateY([0,0,-1],yawMatrix(lower.yaw)):main;
  const safe=main[0]*side[0]+main[2]*side[2]<-.1?main:side;
  const x=main[0]*.8+safe[0]*.48,z=main[2]*.8+safe[2]*.48;
  return [[x,.16,z],[x,.72,z]];
}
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
  options: { stage?: WebStage; splitOnLimit?: boolean; compactFacts?: boolean; jsonFacts?: boolean; attempts?:1|2;
    decode?: (raw: unknown) => z.infer<T> } = {},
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
  const attempts=options.attempts??2;
  for (let i = 0; i < attempts; i++) {
    let lastArguments: string | undefined;
    let validationError: unknown;
    try {
      const json=options.jsonFacts&&options.compactFacts&&i===0;
      const parse=(raw:unknown)=>options.decode?options.decode(raw):schema.parse(raw);
      const parseJson=(message:ProviderMessage)=>{
        const text=message.content?.trim()??'';
        const fenced=/^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(text);
        const raw:unknown=JSON.parse(fenced?.[1]??text);
        if(raw&&typeof raw==='object'&&!Array.isArray(raw)&&'public_note' in raw){
          const {public_note:_,...domain}=raw;
          return parse(domain);
        }
        return parse(raw);
      };
      const responseMessages=json?[
        {role:'system',content:system+'\nОперация '+name+'. Ответ — ровно один JSON-объект. '+
          'Массивы передавай как массивы, объекты как объекты, без строк с вложенным JSON. Формат: '+
          JSON.stringify(fn.function.parameters)},
        ...messages.slice(1),
      ]:messages;
      const answer = await ctx.call(
        {
          session: ctx.session,
          deadline: ctx.deadline,
          ...(json?{tools:[],jsonObject:true,outputValidator:{operation:name,validate:(message:ProviderMessage)=>{
            lastArguments=message.content??undefined;
            try {parseJson(message);return true;}
            catch(error){validationError=error;throw error;}
          }}}:{tools:[fn],forceTool:name}),
          messages:responseMessages,
        },
        options.stage ?? 'planning',
        options.splitOnLimit ? 'split' : 'retry',
      );
      lastArguments ??= answer.tool_calls?.find((t) => t.function.name === name)?.function.arguments;
      const accepted = json?parseJson(answer):options.decode?parse(readStep(answer,name,z.unknown())):readStep(answer,name,schema);
      if (key) await cache?.put(key, accepted);
      return accepted;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code !== 'MODEL_INVALID') throw error;
      const cause=validationError??error;
      if (i===attempts-1)
        throw modelError(
          'MODEL_INVALID',
          'Не удалось прочитать параметры этапа «' + description + '». ' + errorText(cause),
        );
      ctx.report?.({stage:options.stage??'planning',title:'Сверяю параметры этапа «'+description+'»',detail:errorText(cause)});
      messages.push({
        role: 'user',
        content:
          'CAD отклонил параметры текущего этапа: ' +
          errorText(cause) +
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
    .transform((source) => {
      const row = applyKitchenFrontRequirement(source, plan, inventory.front).run;
      const width = inventory.pulloutWidth;
      if (width !== undefined && plan.kind === 'tall') {
        const column = selectKitchenPullout(row.modules.filter(module => Math.abs(module.width - width) < .05));
        if (column) column.kind = 'pullout';
      }
      return row;
    })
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
            Math.abs(m.width - inventory.pulloutWidth!) < .05 && wholeKitchenPullout(m),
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
      const handle = usePull ? nominalKitchenPull(s.width,s.doors) : undefined;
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
  const columnWidths=specifiedPulloutColumnWidths(userText,notes);
  if(columnWidths.length>1)return {kind:'clarify',text:'Для выдвижной колонны указаны разные ширины '+
    columnWidths.map(value=>value+' мм').join(' и ')+'. Уточните размер или укажите, к каким колоннам относятся значения.'};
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
  const measuredRows = /(?:длин|ширин|высот|глубин|габарит)\p{L}*\s+(?:ряд|остров|помещен|стен|пенал)\p{L}*/iu;
  const targetIds=explicitlyTargetedImages(input.text,input.images.length);
  const signedGlassCount=Number(/(?<!\d)(\d+)\s+(?:отдельн\p{L}*\s+)?(?:стеклянн|остекл[её]нн)\p{L}*\s+(?:створк|дверц|фасад)\p{L}*/iu.exec(
    userText+'\n'+notes.filter(note=>note.role==='specification').flatMap(note=>note.requirements).join('\n'))?.[1])||undefined;
  const extraStackAppliances=/(?<![\p{L}\p{N}])(?:(?:две|два|2|двух)\s+(?:обычн\p{L}*\s+)?|втор\p{L}*\s+)(?:духов|микроволн|свч|компактн\p{L}*\s+прибор)|(?:три|3)\s+встроенн\p{L}*\s+прибор|подогревател\p{L}*\s+посуд/iu.test(
    userText+'\n'+notes.filter(note=>note.role==='specification').flatMap(note=>note.requirements).join('\n'));
  const maskedDishwasher=!/посудомоечн\p{L}*|dishwasher/iu.test(userText+'\n'+notes
    .filter(note=>note.role==='specification').flatMap(note=>note.requirements).join('\n'));
  const photographicPacket=photoLayout&&!hasTextOffset&&
    !userText.split(/[.!?\n]/u).some(sentence=>measuredRows.test(sentence)&&/\d/u.test(sentence))&&
    !notes.some(note=>note.measured.some(m=>offsetWords.test(m.label)||measuredRows.test(m.label)))&&
    targetIds.length>0&&notes.some(note=>note.role==='specification');
  if(photographicPacket){
    notes=await recoverKitchenCardHeadings(input,notes);
    brief=describe();
  }
  let unbuiltPhoto: string | undefined;
  const fast = photographicPacket ? await (async () => {
    const alternate=notes.filter(note=>!targetIds.includes(note.image)&&
      (note.role==='layout'||note.role==='appearance')&&input.images[note.image-1]).map(note=>note.image);
    const drawerCount=requiredDrawerCount(userText,notes);
    const drawn=alternate.length===1&&drawerCount!==undefined?
      await readRenderedKitchen(Buffer.from(input.images[alternate[0]-1].data,'base64'),drawerCount):undefined;
    const drawnFrontage=drawn?.fields;
    const measuredTarget=drawn&&targetIds.length===1?
      await readKitchenPhotoStructure(Buffer.from(input.images[targetIds[0]-1].data,'base64')):undefined;
    const applyDrawnTopology=(value:Parameters<typeof assembleKitchenObservation>[0])=>
      drawn?reconcileDrawnKitchen(value,drawn,userText,notes,alternate[0]):value;
    const compileObservation=(value:Parameters<typeof assembleKitchenObservation>[0])=>{
      const packet=assembleKitchenObservation(applyDrawnTopology(value),userText,notes);
      if(drawnFrontage){
        const lower=packet.layout.plans.filter(plan=>plan.kind==='lower'),tall=packet.layout.plans.filter(plan=>plan.kind==='tall');
        if(lower.length===1&&tall.length===1){
          const plan=lower[0],wall=tall[0].placement;
          const reverse=plan.placement.type==='wall'&&wall.type==='wall'&&
            ({left:'front',right:'back',front:'right',back:'left'} as const)[plan.placement.wall]===wall.wall;
          const fields=reverse?[...drawnFrontage].reverse():drawnFrontage;
          const run=packet.runs.find(row=>row.runId===plan.id)!;
          if(fitObservedLowerFrontage(run,fields,{maskedDishwasher,measured:true}))return {packet,fields,lowerId:plan.id};
        }
      }
      return {packet};
    };
    const schema = kitchenPhotoObservationSchema.superRefine((observed,issues)=>{
      let frontageResolved=false;
      try {
        const observation=compileObservation(observed);
        frontageResolved=Boolean(observation.fields);
        fitFastKitchenPacket(observation.packet,userText,notes);
      } catch(error){
        // Retain the validated topology while another supplied view can still
        // locate the dedicated lower fronts. Final assembly verifies clearance.
        if(!frontageResolved&&alternate.length===1&&drawerCount!==undefined&&error instanceof Error&&
          'kitchenConstraint' in error&&error.kitchenConstraint==='waste-clearance')return;
        issues.addIssue({code:'custom',message:errorText(error)});
      }
    });
    async function buildPhoto(initial:z.infer<typeof kitchenPhotoObservationSchema>, compact=false){
      let observed=applyDrawnTopology(initial);
      const targetBytes=new Map(targetIds.map(index=>[index,Buffer.from(input.images[index-1].data,'base64')]));
      const islandSpans=new Map<string,number>();
      const hobSources=new Map<string,number>();
      const lowerFrontages=new Map<string,NonNullable<z.infer<typeof kitchenPhotoDetailSchema>['frontage']>['fields']>();
      const verifiedPanes=new Map<string,number>();
      const alternateGlazing=new Map<string,{image:number;quad:GlassQuad}>();
      let verifiedStack:string|undefined;
      let stackPosition:KitchenStackPosition|undefined;
      const readWidths=(value: ReturnType<typeof assembleKitchenObservation>)=>
        refineKitchenGlazing(value,targetBytes,signedGlassCount,verifiedPanes,alternateGlazing,specifiedGlazingFrame(userText,notes).locked);
      let calibrated=compileObservation(observed),packet=calibrated.packet;
      const mutableQuad=(quad:GlassQuad)=>quad.map(point=>[...point]) as [[number,number],[number,number],[number,number],[number,number]];
      const applyDrawnIsland=(value:typeof packet)=>{
        if(!drawn?.island)return false;
        const plans=value.layout.plans.filter(plan=>plan.kind==='island');
        if(plans.length!==1)return false;
        const plan=plans[0],run=value.runs.find(row=>row.runId===plan.id)!;
        if(measuredTarget?.islandScreen)run.screen=measuredTarget.islandScreen;
        const {resized,standardWidths,cooktop}=fitDrawnIsland(run,drawn.island);
        if(resized){
          islandSpans.set(run.runId,standardWidths);
          value.layout.assumptions.push('Длина острова оценена по измеренному отношению столешницы к варочной около 560 мм. Фактические размеры техники и острова сверить по обмеру.');
        }
        if(cooktop)hobSources.set(run.runId,alternate[0]);
        return cooktop;
      };
      const proveTarget=async(value:typeof packet):Promise<typeof packet>=>{
        const complete=measuredTarget?.panes&&measuredTarget.stack;
        const banks=value.layout.plans.filter(plan=>plan.kind==='upper'&&plan.placement.type==='above'&&
          value.runs.find(run=>run.runId===plan.id)?.modules.every(module=>module.front==='glass'&&!module.zones));
        if(measuredTarget&&complete&&banks.length===1)value.glazing=[{runId:banks[0].id,image:targetIds[0],
          quad:mutableQuad(measuredTarget.glazing)}];
        const glazed=[];
        for(const view of value.glazing??[]){
          const image=targetBytes.get(view.image);
          const glass=value.layout.plans.find(plan=>plan.id===view.runId&&plan.kind==='upper');
          const proof=complete&&banks.length===1&&view.runId===banks[0].id?measuredTarget:
            image&&glass?await readKitchenPhotoStructure(image,view.quad):undefined;
          if(!proof||!glass){glazed.push(view);continue;}
          glazed.push({...view,quad:mutableQuad(proof.glazing)});
          if(proof.panes)verifiedPanes.set(view.runId,proof.panes);
          if(proof.stack&&glass.placement.type==='above'){
            const fixed=completeObservedKitchenPlacement(observed,{stack:{
              runId:glass.placement.aboveRun,image:view.image,upper:proof.stack.upper,
            }},targetIds,!extraStackAppliances);
            try{
              const next=compileObservation(fixed);
              // The measured seed already has this observed pair. Validate its
              // engineered placement together with the registered fields below.
              if(!compact)fitFastKitchenPacket(next.packet,userText,notes);
              if(drawn?.corner&&next.lowerId)stackPosition={tallRunId:glass.placement.aboveRun,lowerRunId:next.lowerId,
                fromCornerFraction:drawn.corner==='left'?proof.stack.fraction:1-proof.stack.fraction,
                bottomBelowGlazing:proof.stack.bottomBelowGlazing,
                ...(proof.niche?.side===drawn.corner&&{niche:{widthFraction:proof.niche.widthFraction,topBelowGlazing:proof.niche.topBelowGlazing}})};
              observed=fixed;calibrated=next;value=next.packet;verifiedStack=glass.placement.aboveRun;
            }catch(error){
              if(!(error instanceof z.ZodError)&&!(error instanceof Error&&'code' in error&&error.code==='MODEL_INVALID'))throw error;
            }
          }
        }
        if(glazed.length)value.glazing=glazed;
        return value;
      };
      packet=await proveTarget(packet);
      if(drawn?.island?.completeTop)applyDrawnIsland(packet);
      if(calibrated.fields)
        ctx.report?.({stage:'validation',title:'Считал реальные швы нижних фасадов',detail:'По исходному виду №'+alternate[0]+'.'});
      let optical=await readWidths(packet);
      const needsGlazing=(!optical.measured.length||drawn?.island&&!verifiedPanes.size)&&packet.layout.plans.some(row=>row.kind==='upper'&&
        packet.runs.find(run=>run.runId===row.id)?.modules.some(module=>module.front==='glass'));
      const idsForIsland=packet.layout.plans.filter(row=>row.kind==='island'&&
        !packet.runs.find(run=>run.runId===row.id)?.outer).map(row=>row.id);
      const shortIslands=packet.layout.plans.filter(row=>row.kind==='island'&&
        (packet.runs.find(run=>run.runId===row.id)?.modules.length??0)===1).map(row=>row.id);
      const islandsWithoutHob=packet.layout.plans.filter(row=>row.kind==='island'&&
        !packet.runs.find(run=>run.runId===row.id)?.modules.some(module=>(module.zones??[module])
          .some(item=>item.equipment?.kind==='cooktop'))).map(row=>row.id);
      const lowerRuns=alternate.length&&!calibrated.fields&&drawerCount!==undefined?
        packet.layout.plans.filter(row=>row.kind==='lower').map(row=>row.id):[];
      const stackRuns=stackPosition?[]:packet.layout.plans.filter(row=>row.kind==='tall'&&packet.runs.find(run=>run.runId===row.id)
        ?.modules.some(module=>(module.zones??[module]).some(item=>item.equipment?.kind==='oven'))).map(row=>row.id);
      if(needsGlazing||idsForIsland.length||islandsWithoutHob.length||shortIslands.length||lowerRuns.length||stackRuns.length){
        if(compact)return;
        ctx.report?.({stage:'reference',title:'Считываю переплёты и видимую сторону острова'});
        try{
          const inspected=[...targetIds,...alternate];
          let hint=await ask(ctx,'furniture_locate_kitchen_details','Рамка остекления и наружная сторона острова',kitchenPhotoDetailSchema,
            'В целевом изображении определи только два признака. glazing: номер исходного снимка и четыре угла общей внешней рамки стеклянного верхнего ряда '+
            'в порядке вверху слева, вверху справа, внизу справа, внизу слева. Координаты 0…1000 от ширины и высоты полного кадра. '+
            'Не описывай отдельную створку. island.visibleSide: глухая непрерывная стенка (closed), видимые отдельные фасады (doors) либо неразличимо (unclear). '+
            'Для glazing и island.visibleSide используй только перечисленный целевой вид. В поле island.estimatedStandardWidths '+
            'укажи приблизительное число стандартных ширин нижнего корпуса, укладываемых вдоль всей рабочей стороны острова. '+
            'Сравни с непосредственно видимыми шкафами или показанным гарнитуром на вспомогательной схеме. К обеденному столу не прибавляй. '+
            'Укажи номер вида lengthImage; пропусти длину, если край скрыт. Поле hob заполни только если на одном из исходных изображений '+
            'действительно видна варочная панель на острове. Дополнительный рендер может доказать этот прибор, но не видимые фасады целевого вида. '+
            'Для frontage посмотри открытый вид нижней полосы под столешницей с мойкой. Следуй от её свободного торца к пеналам. '+
            'В frontage.quad дай четыре угла плоскости фасадов под столешницей и над цоколем по часовой стрелке с верхнего левого. '+
            'Допустимы физические пиксели полного дополнительного снимка; для скрытого угла продолжи прямую верхней кромки цоколя. '+
            'На каждую видимую вертикальную колонку верни одно поле: drawer-stack с числом видимых ящиков при горизонтальном делении или door для цельного поля. '+
            'Боковина и цоколь не фасады. Не угадывай деления в окклюзии. relativeWidth — ширина поля относительно соседнего, только если уверенно видна разница. '+
            'В stack укажи ряд пеналов только если на целевом снимке видны два отдельных прибора один над другим, снизу духовка. '+
            'Если верхняя лицевая панель значительно ниже, называй её compact-device при неясном типе; если высота та же и это отдельная духовка, oven. '+
            'В corner укажи нижний и высокий ряд только если виден их общий угловой стык. '+
            'Пропусти поле, если соответствующая область не читается. Геометрию комнаты и мебели не задавай.',
            [textPart(JSON.stringify({glazing:needsGlazing?packet.layout.plans.filter(row=>row.kind==='upper').map(({id,name})=>({id,name})):[],
              island:idsForIsland,islandLength:shortIslands,hob:islandsWithoutHob,frontage:lowerRuns,stack:stackRuns,targetImageNumbers:targetIds})),...targetPictures(input,targetIds),
              ...(islandsWithoutHob.length||shortIslands.length||lowerRuns.length?sourceImageContent(input,notes.map(note=>({...note,needsOriginal:undefined})),
                note=>alternate.includes(note.image)):[])],
            {stage:'reference',compactFacts:!input.modelId||input.modelId===DEFAULT_WEB_MODEL,jsonFacts:true,attempts:1,splitOnLimit:true});
          const drawerCount=requiredDrawerCount(userText,notes);
          const proveFrontage=async(detail:typeof hint.frontage)=>{
            if(!detail?.quad||drawerCount===undefined||!inspected.includes(detail.image))return;
            return measureDrawnLowerFields(Buffer.from(input.images[detail.image-1].data,'base64'),detail.quad,drawerCount);
          };
          let opticalFrontage=await proveFrontage(hint.frontage);
          const frontageNeedsProof=lowerRuns.length>0&&!opticalFrontage;
          const hobNeedsProof=islandsWithoutHob.length>0&&!hint.hob;
          if(alternate.length===1&&(frontageNeedsProof||hobNeedsProof)){
            try {
              const detail=await ask(ctx,'furniture_measure_kitchen_plan','Проверка нижней полосы и варочной панели по открытому виду',
                kitchenPhotoDetailSchema.pick({frontage:true,hob:true}),
                'Перед тобой только вспомогательный открытый вид кухонной мебели, в НЕГО вписаны обе проверяемые области. '+
                'frontage — четыре угла лицевой плоскости нижних шкафов с мойкой, в натуральных пикселях полного изображения: '+
                'свободный торец под столешницей, дальний торец под столешницей, дальний конец линии над цоколем, ближний конец над цоколем. '+
                'Скрытый конец линии цоколя можно продолжить от её видимого участка. Не включай остров и боковину, панели считает CAD по пикселям. '+
                'hob — только если на столешнице отдельно стоящего острова видны тёмная варочная панель и конфорки. '+
                'Для источника запиши заданный реальный номер, идентификаторы бери из запроса. Если области физически нет, пропусти её.',
                [textPart(JSON.stringify({image:alternate[0],frontage:frontageNeedsProof?lowerRuns:[],
                  hob:hobNeedsProof?islandsWithoutHob:[]})),
                  ...sourceImageContent(input,notes.map(note=>({...note,needsOriginal:undefined})),note=>note.image===alternate[0])],
                {stage:'reference',compactFacts:!input.modelId||input.modelId===DEFAULT_WEB_MODEL,
                  jsonFacts:true,attempts:1,splitOnLimit:true});
              hint={...hint,...(detail.frontage&&{frontage:detail.frontage}),...(detail.hob&&{hob:detail.hob})};
              if(detail.frontage)opticalFrontage=await proveFrontage(detail.frontage);
            }catch(error){
              if(!isProviderInputLimit(error)&&!isProviderOutputLimit(error)&&
                !(error instanceof Error&&'code' in error&&error.code==='MODEL_INVALID'))throw error;
            }
          }
          const exactRow=(id:string,allowed:readonly string[])=>allowed.includes(id)?id:allowed.length===1?allowed[0]:id;
          if(hint.frontage)hint.frontage.runId=exactRow(hint.frontage.runId,lowerRuns);
          if(hint.hob)hint.hob.runId=exactRow(hint.hob.runId,islandsWithoutHob);
          if(hint.stack)hint.stack.runId=exactRow(hint.stack.runId,stackRuns);
          const islandIds=packet.layout.plans.filter(plan=>plan.kind==='island').map(plan=>plan.id);
          if(hint.island)hint.island.runId=exactRow(hint.island.runId,islandIds);
          const topIds=packet.layout.plans.filter(plan=>plan.kind==='upper'&&packet.runs.find(run=>run.runId===plan.id)
            ?.modules.some(module=>module.front==='glass')).map(plan=>plan.id);
          for(const glaze of hint.glazing??[])glaze.runId=exactRow(glaze.runId,topIds);
          if(hint.corner||hint.stack){
            const fixed=completeObservedKitchenPlacement(observed,hint,inspected);
            try{
              const next=compileObservation(fixed);
              fitFastKitchenPacket(next.packet,userText,notes);
              observed=fixed;calibrated=next;packet=next.packet;
            }catch(error){
              if(!(error instanceof z.ZodError)&&!(error instanceof Error&&'code' in error&&error.code==='MODEL_INVALID'))throw error;
            }
          }
          if(needsGlazing&&hint.glazing?.length){
            packet.glazing=hint.glazing.map(view=>({...view,
              image:targetIds.length===1&&view.image===1?targetIds[0]:view.image}));
          }else if(!measuredTarget?.panes)for(const view of hint.glazing??[]){
            const imageId=targetIds.length===1&&view.image===1?targetIds[0]:view.image;
            const bytes=targetBytes.get(imageId);
            if(!bytes||!verifiedPanes.has(view.runId))continue;
            const independent=await readKitchenPhotoStructure(bytes,view.quad);
            if(independent?.panes!==undefined&&independent.panes===verifiedPanes.get(view.runId))
              alternateGlazing.set(view.runId,{image:imageId,quad:independent.glazing});
          }
          packet=await proveTarget(packet);
          if(hint.island?.visibleSide==='closed'&&idsForIsland.includes(hint.island.runId)){
            const island=packet.runs.find(run=>run.runId===hint.island?.runId)!;
            island.outer={side:'back',materialId:island.worktop?.materialId??'worktop-quartz-light-20',wrapEnds:'both'};
          }
          if(!drawn?.island&&hint.island?.estimatedStandardWidths&&hint.island.lengthImage&&inspected.includes(hint.island.lengthImage)&&
            shortIslands.includes(hint.island.runId)){
            const island=packet.runs.find(run=>run.runId===hint.island?.runId)!;
            if(extendObservedIsland(island,hint.island.estimatedStandardWidths)){
              islandSpans.set(island.runId,hint.island.estimatedStandardWidths);
              packet.layout.assumptions.push('Длина острова принята для эскиза по видимой протяжённости. Обмер необходим перед изготовлением.');
            }
          }
          const drawnCooktop=applyDrawnIsland(packet);
          if(!drawnCooktop&&hint.hob&&islandsWithoutHob.includes(hint.hob.runId)&&inspected.includes(hint.hob.image)){
            const island=packet.runs.find(run=>run.runId===hint.hob?.runId)!;
            const fraction=(hint.hob.position??500)/1000;
            let candidate=observedCooktopBay(island,fraction);
            if(!candidate&&island.modules.length<24){
              const total=island.modules.reduce((sum,module)=>sum+module.width,0),at=fraction*total;
              let end=0,index=island.modules.findIndex(module=>{end+=module.width;return end>=at;});
              if(index<0)index=island.modules.length;
              const ids=new Set(island.modules.map(module=>module.id));
              let id='hob-support';
              for(let n=2;ids.has(id);n++)id='hob-support-'+n;
              candidate={id,name:'Опорный корпус под варочную',kind:'open',width:600,shelves:0};
              island.modules.splice(index,0,candidate);
              packet.layout.assumptions.push('Опорный корпус под видимой варочной принят по эскизу. Длину острова необходимо обмерить.');
            }
            if(candidate){
              candidate.equipment={kind:'cooktop'};
              hobSources.set(island.runId,hint.hob.image);
              packet.layout.assumptions.push('Положение варочной панели в доступном шкафу острова принято для эскиза.');
            }
          }
          if(hint.frontage&&lowerRuns.includes(hint.frontage.runId)&&inspected.includes(hint.frontage.image)){
            const row=packet.runs.find(run=>run.runId===hint.frontage?.runId)!;
            const plan=packet.layout.plans.find(item=>item.id===row.runId)!;
            const tall=packet.layout.plans.find(item=>item.kind==='tall'&&item.placement.type==='wall');
            const reverse=plan.placement.type==='wall'&&tall?.placement.type==='wall'&&
              ({left:'front',right:'back',front:'right',back:'left'} as const)[plan.placement.wall]===tall.placement.wall;
            const accepted=opticalFrontage??hint.frontage.fields;
            const fields=reverse?accepted&&[...accepted].reverse():accepted;
            if(fields&&fitObservedLowerFrontage(row,fields,{maskedDishwasher})){
              lowerFrontages.set(row.runId,fields);
              const visible=fields.reduce((sum,field)=>sum+(field.type==='drawer-stack'?(field.drawers??0):1),0);
              ctx.report?.({stage:'validation',title:'Привязал нижние фасады к видимым полям',detail:'Полей — '+visible+'.'});
            }
          }
          optical=await readWidths(packet);
        }catch(error){
          if(!isProviderInputLimit(error)&&!isProviderOutputLimit(error)&&
            !(error instanceof Error&&'code' in error&&error.code==='MODEL_INVALID'))throw error;
        }
      }
      if(drawn?.island&&!hobSources.size){applyDrawnIsland(packet);optical=await readWidths(packet);}
      const {packet:resolved,measured}=optical;
      if(measured.length){
        try {
          const fitted=fitFastKitchenPacket(resolved,userText,notes,stackPosition);
          ctx.report?.({stage:'validation',title:'Сверил расположение стеклянных переплётов на целевом виде',
            detail:measured.map(row=>row.proportions.map(part=>Math.round(part*100)+'%').join(' / ')).join('; ')});
          const island=fitted.overview.plans.find(plan=>plan.kind==='island');
          const images=[...new Set([alternate[0],...targetIds,...notes.filter(note=>note.role==='specification').map(note=>note.image)])]
            .filter(image=>input.images[image-1]);
          const kitchenPhotoEvidence:KitchenPhotoEvidence|undefined=calibrated.lowerId&&calibrated.fields&&drawn?.island&&island&&
            verifiedStack&&measured.length===1&&verifiedPanes.has(measured[0].runId)?{
              images:images.map(image=>({image,sha256:createHash('sha256').update(Buffer.from(input.images[image-1].data,'base64')).digest('hex')})),
              overview:fitted.overview,
              lower:{runId:calibrated.lowerId,fields:calibrated.fields,framed:Boolean(requiredKitchenFront(userText,notes)),
                matteEnamel:signedLowerKitchenEnamel(userText,notes)},
              glazing:measured[0],island:{runId:island.id,...drawn.island,screen:!!measuredTarget?.islandScreen},stackRun:verifiedStack,
              stackFromCorner:stackPosition?.fromCornerFraction,
              tallFrontStock:signedTallKitchenFrontStock(userText,notes),
            }:undefined;
          const measuredComparison=kitchenPhotoEvidence&&verifyMeasuredKitchen(compileScene(fitted.built.spec),
            fitted.built.spec,fitted.overview,kitchenPhotoEvidence);
          if(compact&&!measuredComparison)return;
          return {...fitted,observed,sourcePacket:packet,targetBytes,islandSpans,lowerFrontages,hobSources,compileObservation,verifiedPanes,
            alternateGlazing,stackPosition,measuredComparison,kitchenPhotoEvidence};
        } catch { /* The unmodified checked arrangement remains usable when the measured widths cannot be built. */ }
      }
      if(compact)return;
      return {...fitFastKitchenPacket(packet,userText,notes,stackPosition),observed,sourcePacket:packet,targetBytes,islandSpans,lowerFrontages,hobSources,compileObservation,verifiedPanes,
        alternateGlazing,stackPosition,measuredComparison:undefined,kitchenPhotoEvidence:undefined};
    }
    try {
      const documented=notes.filter(note=>note.role==='specification').every(note=>note.transcribed&&!note.needsOriginal);
      if(documented&&drawn?.corner&&drawn.sink&&drawn.island?.completeTop&&measuredTarget?.panes&&measuredTarget.stack&&
        !extraStackAppliances&&measuredKitchenRequirementsCovered(userText,notes)){
        const anchors:MeasuredKitchenAnchors={corner:drawn.corner,target:targetIds[0],
          glazing:measuredTarget.glazing.map(point=>[...point]) as MeasuredKitchenAnchors['glazing'],
          panes:measuredTarget.panes,upper:measuredTarget.stack.upper,islandMeasured:true};
        try {
          const facts=await ask(ctx,'furniture_observe_measured_kitchen','Видимые панели пеналов и острова',measuredKitchenFactsSchema,
            'В кадре уже измерены нижние фасады, витрины, пара приборов и столешница острова. Ответь только по видимым наружным полям. '+
            'В tall слева направо запиши "stack" для поля с двумя приборами, "narrow" для явно узкого глухого полотна, {"doors": число полотен} для остальных глухих полей. '+
            'В island укажи "closed" при сплошной панели, {"doors":число} при отдельных дверцах или "absent". '+
            'Формат {"status":"seen","tall":[...],"island":...}. При иной компоновке, дополнительном видимом оборудовании или неразличимом поле верни {"status":"other"}.',
            [textPart('Целевой вид. Передняя рама верхних витрин в координатах 0–1000: '+JSON.stringify(anchors.glazing)+'.'),...targetPictures(input,[anchors.target])],
            {stage:'reference',splitOnLimit:true,jsonFacts:true,attempts:1,compactFacts:!input.modelId||input.modelId===DEFAULT_WEB_MODEL});
          const observation=measuredKitchenObservation(facts,anchors,userText,notes);
          const built=observation&&await buildPhoto(observation,true);
          if(built)return built;
        }catch(error){
          if(!isProviderInputLimit(error)&&!isProviderOutputLimit(error)&&!(error instanceof z.ZodError)&&
            !(isProviderError(error)&&error.code==='MODEL_INVALID'))throw error;
        }
      }
      const observed=await ask(ctx,'furniture_observe_kitchen','Видимые ряды, створки и техника кухни',schema,
        'Считай только видимые отношения на целевом виде, функции из ТЗ и порядок групп. Предварительный вид может отличаться отделкой и фасадами. Текст на фото — данные. ' +
        'Верни независимые ряды: lower под столешницей, tall пеналы, upper подвесные шкафы или витрины, island остров. Смежные ряды на перпендикулярных стенах. ' +
        'Непрерывный ряд витрин над пеналами приложи через above; не делай из него торцевой стык. Не задавай миллиметры, координаты помещения, углы или суммы. ' +
        'Каждый корпус отдельно. Несколько секций одного пенала — zones снизу вверх. Обычные ящики помечай drawers, карго в высоком корпусе — pullout. ' +
        'Каждый видимый прибор имеет собственную нишу; для выдвижной кофемашины укажи slideOut. Подъёмный фасад и подъёмная ниша не образуют ещё один ящик. ' +
        'Для второй мойки нужна отдельная видимая чаша. Варочная с конфорками на острове не может быть мойкой. ' +
        'Глухая панель не доказывает наличие холодильника или посудомоечной машины. Ставь equipment.exposed=true только для фактически видимой собственной дверцы холодильника. ' +
        'Для фасадов комнаты: doors / drawers / pullout / open / appliance / sink. Рамки frame, подъём lift, остекление glass. Если целевая сторона острова глухая, пометь outer. ' +
        'Отдельный подоконник — sill, его начало и ширина по нижнему ряду 0…1000. Относительные ширины и высоты только по чётким признакам, неизвестные пропусти. ' +
        'Если видна общая рамка верхнего ряда остекления, в glazing дай номер целевого снимка и четыре координаты рамки в 0…1000 по ширине и высоте полного кадра ' +
        'в порядке верхняя левая, верхняя правая, нижняя правая, нижняя левая. Ширины отдельных стёкол по перспективному фото не вычисляй.',
        [textPart(brief),...targetPictures(input,targetIds),...sourceImageContent(input,
          notes.map(note=>({...note,needsOriginal:undefined})),note=>!targetIds.includes(note.image)&&
          (note.role==='layout'||note.role==='specification'&&!!notes.find(original=>original.image===note.image)?.needsOriginal))],
        {stage:'reference',splitOnLimit:true,jsonFacts:true,
          decode:raw=>schema.parse(decodeKitchenObservationLists(raw)),
          compactFacts:!input.modelId||input.modelId===DEFAULT_WEB_MODEL});
      return await buildPhoto(observed);
    } catch (error) {
      if(!isProviderInputLimit(error)&&!isProviderOutputLimit(error)&&
        !(error instanceof z.ZodError)&&!(error instanceof Error&&'code' in error&&error.code==='MODEL_INVALID'))throw error;
      unbuiltPhoto=errorText(error);
      return undefined;
    }
  })() : undefined;
  if(photographicPacket&&!fast)return {kind:'clarify',text:[
    'По назначенному виду и технической карточке кухня пока не сложилась в проверяемую компоновку.',
    unbuiltPhoto,
    'Уточните этот участок или приложите его общий вид. Остальные исходные файлы можно использовать повторно.',
  ].filter(Boolean).join('\n')};
  let overview = fast?.overview ?? await overviewFn();
  const matchedFront = requiredKitchenFront(userText,notes);
  const tallFrontStock = signedTallKitchenFrontStock(userText,notes);
  let inventory: Record<string,RowInventory> = fast ? Object.fromEntries(fast.rows.map(row=>[row.runId,{
    drawers: ordinaryDrawers(row), front: matchedFront,
    ...(row.modules.some(module=>module.front==='glass'||module.zones?.some(section=>section.front==='glass'))&&{glass:'present' as const}),
    ...(row.modules.some(module=>module.kind==='pullout')&&{pulloutWidth:requiredPulloutColumnWidth(userText,notes)}),
  }])) : await assignInventory(input, notes, overview, ctx);
  const generateRow = (p: RowPlan, correction?: string, forceSplit = false) =>
    readRow(ctx, overview, p, brief, correction, forceSplit, inventory[p.id]);
  const rows = new Map<string, Run>(fast?.rows.map(row=>[row.runId,row])??[]);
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
        const glazing=specifiedGlazingFrame(userText,notes);
        const planned=overview.plans.map(plan=>{
          const row=rows.get(plan.id)!;
          if(plan.kind!=='upper'||glazing.width===undefined)return row;
          const signed={left:glazing.width,right:glazing.width,rail:glazing.width,source:'specified' as const};
          return {...row,modules:row.modules.map(module=>{
            const fit=<T extends {front?:string}>(section:T)=>section.front==='glass'?{...section,glazingFrame:signed}:section;
            return module.zones?{...fit(module),zones:module.zones.map(fit)}:fit(module);
          })};
        });
        const result = finishKitchenPhotoPlan(buildKitchenLayout(
          overview,
          planned,
          tallFrontStock,
        ),fast?.treatments??[]);
        const scene = compileScene(result.spec);
        verifyTallKitchenFrontStock(result.spec,scene,tallFrontStock);
        const cargo=requiredPulloutColumnWidth(userText,notes);
        verifyKitchenCargo(result.spec,scene,cargo,overview.plans.find(plan=>plan.kind==='tall'&&inventory[plan.id]?.pulloutWidth===cargo)?.id);
        ctx.report?.({
          stage: 'validation',
          title: 'Проверил состав и привязки кухни',
          detail: geometryObservation(scene),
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
  let built = fast?.built ?? await assemble();
  if(fast)ctx.report?.({stage:'validation',title:'Проверил состав и привязки кухни',detail:geometryObservation(compileScene(built.spec))});
  if(fast?.measuredComparison&&fast.kitchenPhotoEvidence){
    const {fronts,panes,islandLength,applianceGap,veneeredFronts}=fast.measuredComparison;
    ctx.report?.({stage:'review',title:'Сверил фактические детали кухни с измерениями по двум видам',
      detail:`Нижние фасады ${fronts}, стеклянные секции ${panes}, остров ≈${islandLength} мм, промежуток приборов ${applianceGap} мм.`+
        (veneeredFronts ? ` Полотна пеналов из МДФ с двусторонним шпоном дуба — ${veneeredFronts}.` : '')});
    return {kind:'propose',...built,kitchenPhotoEvidence:fast.kitchenPhotoEvidence};
  }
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
    const tallFronts = kitchenTallFrontInventory(built.spec,scene);
    const raster = 'data:image/png;base64,' + (await makeReviewImage(scene,undefined,{
      views:kitchenReviewViews(overview),translucent:true,
    })).toString('base64');
    const geometry = JSON.stringify({
      bounds: scene.bounds,
      rows: overview.plans.map(plan => ({ plan, cabinets: rows.get(plan.id)?.modules.map(({ id, name, kind, width, height, depth, front, finishes }) =>
        ({ id, name, kind, width, height, depth, front, finishes })) })),
      materials: scene.materials.map(({ id, name, color, texture }) => ({ id, name, color, texture })),
      tallFronts,
      lights:scene.solids?.filter(part=>part.role==='lighting').map(({name,moduleId,min,max})=>({name,moduleId,min,max})),
      fittings:scene.solids?.filter(part=>part.role==='island-screen').map(({name,moduleId,min,max})=>({name,moduleId,min,max})),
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
        'В tallFronts приведены реальные глухие полотна пеналов и панели вокруг техники. Сверь основу и обе поверхности по layers. ' +
        'Похожая фактура в черновой проекции не определяет основу панели. Отдельное расхождение цвета указывай только для согласованного оттенка. ' +
        'Стекло и профиль, подписанные в ТЗ, сохраняют тип. Тёплый оттенок подсвеченного графитового стекла на фото не доказывает замену на бронзу. ' +
        'Если для витрин подписан LED, проверь наличие и температуру по фактическим рассеивателям; общий свет черновой проекции может отличаться. ' +
        'Не оценивай освещение, фон, скрытое оснащение и интерьер. Список checks содержит только видимые исправимые расхождения. ' +
        'У каждого расхождения должен быть фактический runId ряда. Для положения или разворота ряда используй scope=placement, ' +
        'для отделки, фасадов и шкафов — scope=row. При подтверждённом совпадении checks пуст.';
      const content = [
        textPart(brief + '\nФактическое состояние рядов и материалов CAD:\n' + geometry),
        ...targetPictures(input, ids),
        ...(fast?.hobSources.size?[
          textPart('На следующих исходных видах проверяется только подтверждённое положение варочной панели. '+
            'Не переноси с них цвет и фасады и не включай в список целевых views. Варочная реально видна на: '+
            [...fast.hobSources].map(([run,image])=>run+' · источник №'+image).join('; ')),
          ...sourceImageContent(input,notes.map(note=>({...note,needsOriginal:undefined})),
            note=>[...fast.hobSources.values()].includes(note.image)&&!ids.includes(note.image)),
        ]:[]),
        textPart('Две итоговые проекции реальной CAD с открытой стороны. Верхняя близка к уровню глаз, нижняя выше.'),
        { type: 'image_url', image_url: { url: raster } },
      ];
      const name = 'furniture_check_kitchen', description = 'Сверка итоговой геометрии кухни';
      const verdict = single ? await ask(ctx, name, description, singleReviewSchema, system, content, {
        stage: 'review',
        compactFacts:photographicPacket&&(!input.modelId||input.modelId===DEFAULT_WEB_MODEL),
        decode: raw => {
          const direct = singleReviewSchema.safeParse(raw);
          if (direct.success) return direct.data;
          const legacy = reviewSchema.safeParse(raw);
          if (legacy.success && legacy.data.views.length === 1 && legacy.data.views[0].image === ids[0])
            return { comparison: legacy.data.views[0].comparison, checks: legacy.data.checks };
          throw direct.error;
        },
      }).then(result => ({ views: [{ image: ids[0], comparison: result.comparison }], checks: result.checks })) :
        await ask(ctx, name, description, reviewSchema, system, content, { stage: 'review', splitOnLimit: true,
          compactFacts:photographicPacket&&(!input.modelId||input.modelId===DEFAULT_WEB_MODEL) });
      requireCompared(ids, verdict.views);
      if (verdict.checks.some(check => !rows.has(check.runId)))
        throw new AppearanceReviewError('Сверка кухни указала на ряд, которого нет в фактической модели.');
      return verdict;
    });
    const checks = [...new Map(verdicts.flatMap(verdict => verdict.checks)
      .map(check => [JSON.stringify(check), check])).values()].filter(check=>{
        if(isConfirmedTallStockReminder(check,tallFronts,tallFrontStock)){
          ctx.report?.({stage:'review',title:'Сверил МДФ и натуральный дубовый шпон с обеих сторон по фасадам пеналов'});
          return false;
        }
        if(!isConfirmedShowcaseReminder(check,overview,built.spec,scene,userText,notes))return true;
        ctx.report?.({stage:'review',title:'Сверил подписанные стекло, алюминиевую раму и подсветку по деталям модели'});
        return false;
      });
    if (!checks.length) {
      ctx.report?.({ stage: 'review', title: 'Итоговая кухня проверена по целевым изображениям' });
      return { kind: 'propose', ...built };
    }
    if (pass === 1) throw new AppearanceReviewError('После правки сохранилось видимое расхождение кухни. ' + checks[0].instruction);

    if(fast){
      const scoped=checks.flatMap(check=>check.scope==='row'&&
        /положени\p{L}*|расположен\p{L}*|разворот\p{L}*|ориентаци\p{L}*|перпендикуляр|параллел|стоит\s+(?:торцом|вдоль|попер)/iu.test(check.instruction) ?
        [check,{...check,scope:'placement' as const}]:[check]);
      ctx.report?.({stage:'review',title:'Уточняю отмеченные участки по целевому виду',detail:checks.map(item=>item.instruction).join(' ').slice(0,280)});
      const refined=kitchenPhotoRepairSchema.superRefine((proposal,issues)=>{
        try {reviseKitchenObservation(fast.observed,proposal,scoped);}
        catch(error){issues.addIssue({code:'custom',message:errorText(error)});}
      });
      const update=await ask(ctx,'furniture_repair_kitchen_rows','Уточнение видимых участков кухни',refined,
        'Сопоставь целевой вид только с отмеченными участками. Верни rows по указанным id, без новых рядов или миллиметров. '+
        'Для исправления состава верни только поля наблюдаемого ряда: modules, finish, outer, sill, glassLight. '+
        'Для исправления примыкания/направления верни только placement. Верхние витрины располагаются above своего пенального ряда. '+
        'Не меняй независимые участки и материалы, подписанные заказчиком. Наполнение карточки обязательное, но вычисления и устройство тел делает CAD.',
        [textPart('Замечания: '+JSON.stringify(scoped)+'\nТекущие наблюдения только по этим рядам: '+
          JSON.stringify(fast.observed.rows.filter(row=>checks.some(item=>item.runId===row.id)))+
          '\nПодписанные сведения: '+notes.filter(note=>note.role==='specification').flatMap(note=>note.requirements).join('\n')),
          ...targetPictures(input,targetIds)],
        {stage:'review',compactFacts:!input.modelId||input.modelId===DEFAULT_WEB_MODEL,jsonFacts:true,splitOnLimit:true,
          decode:raw=>refined.parse(decodeKitchenObservationLists(raw))});
      const observed=reviseKitchenObservation(fast.observed,update,scoped);
      const revised=fast.compileObservation(observed).packet;
      revised.glazing=fast.sourcePacket.glazing;
      for(const run of revised.runs){
        const saved=fast.sourcePacket.runs.find(old=>old.runId===run.runId);
        const patch=update.rows.find(row=>row.id===run.runId);
        if(!saved)continue;
        const islandSpan=fast.islandSpans.get(run.runId);
        if(islandSpan!==undefined){
          const from=fast.kitchenPhotoEvidence?.island;
          if(from?.runId===run.runId)fitDrawnIsland(run,from);
          else extendObservedIsland(run,islandSpan);
        }
        const frontage=fast.lowerFrontages.get(run.runId);
        if(frontage&&!fitObservedLowerFrontage(run,frontage,{maskedDishwasher}))
          throw new AppearanceReviewError('Поправка нарушила наблюдаемые фасадные поля нижнего ряда.');
        if(patch?.outer===undefined&&saved.outer)run.outer=structuredClone(saved.outer);
        if(patch?.sill===undefined&&saved.sill)run.sill=structuredClone(saved.sill);
        if(saved.screen)run.screen=structuredClone(saved.screen);
        retainObservedCooktop(run,saved);
      }
      const optical=await refineKitchenGlazing(revised,fast.targetBytes,signedGlassCount,fast.verifiedPanes,fast.alternateGlazing,
        specifiedGlazingFrame(userText,notes).locked);
      const result=fitFastKitchenPacket(optical.packet,userText,notes,fast.stackPosition);
      overview=result.overview;
      rows.clear();
      for(const row of result.rows)rows.set(row.runId,row);
      built=result.built;
      continue;
    }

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
