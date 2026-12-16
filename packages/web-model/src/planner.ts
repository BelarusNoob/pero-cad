import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ActivityReporter } from './activity.js';
import type { PhotoClarificationReference } from './clarification-reference.js';
import type { KitchenRevisionEvidence } from './kitchen-revision-evidence.js';
import { referenceObservation, geometryObservation } from './activity.js';
import { AppearanceReviewError, appearanceTargets, requestsReferenceRepair, requestsWholeAppearance, verifyAndCorrectAppearance, type AppearanceComparison } from './appearance-review.js';
import {
  catalogQuerySchema,
  describeEdits,
  editInspectQuerySchema,
  editObjectsSchema,
  editObjectsToolSchema,
  editOperationInfo,
  editExisting,
  editSources,
  featureQuerySchema,
  generalEditRequest,
  handleAxisRequest,
  inspectFeatures,
  inspectForEdit,
  survivingFeatures,
  type EditObjectsPatch,
} from './edit-plan.js';
import { editRequests } from './edit-request.js';
import { scopeObjectEdits } from './edit-scope.js';
import { isProviderInputLimit, isProviderOutputLimit } from './model-limit.js';
import {
  referenceSchema,
  referenceInstruction,
  checkReference,
  verifiedReferenceCounts,
  type ReferenceIntent,
} from './reference-intent.js';
import { detailViews } from './reference-detail.js';
import { makeReviewImage } from './reference-preview.js';
import { explicitEnvelope } from './dimensions.js';
import { requestedCabinetEdit, verifyCabinetEdit } from './cabinet-edit.js';
import { z } from 'zod';
import { questionsSchema, questionInstructions, type ClarificationQuestion } from './clarification.js';
import { createStepContext, furnitureTool as tool } from './model-steps.js';
import {
  asksForInformation,
  describesKitchen,
  explicitlyTargetedImages,
  notesText,
  readSources,
  sourceImageContent,
  sourceImageIndices,
  resolveRetry,
  restoreKitchenEstimateRequest,
  type SourceNote,
} from './reference-context.js';
import { planKitchen } from './kitchen-generation.js';
import { buildInParts } from './chunked-construction.js';
import { makeValidatedStepCache } from './validated-step-cache.js';
import { completeSourceNotes, referencesFitInline } from './source-delivery.js';
import { buildStorageInStages } from './storage-stages.js';
import { storageAcceptance } from './storage-acceptance.js';
import { expandSelectionEdits, selectionEditSchema } from './edit-selection.js';
import { isKitchenVisualRevision, planKitchenReferenceRevision } from './kitchen-reference-revision.js';
import { isKitchenAssembly } from './kitchen-revision-inventory.js';
import { alignKitchenStoneDirection, kitchenStoneDirection } from './kitchen-stone-direction.js';
import { revisionReferenceImages } from './reference-context.js';
import { compileScene } from './scene.js';
import {
  assemblySchema,
  freeGroupSchema,
  freeSolidSchema,
  motionSchema,
  freePanelSchema,
  materialOptions,
  modelError,
  moduleSchema,
  webSpecSchema,
  withoutUnconfirmedFittingFlags,
  type WebSpec,
} from './spec.js';

export interface WebTurnInput {
  /** Geometry as published by the compiler that produced the revision being edited. */
  previousScene?: import('./spec.js').Scene;
  /** Stable identity of the saved revision passed by the project worker. */
  revisionId?: string;
  pendingEdit?: import('./current-edit.js').PendingEdit;
  /** Verified construction input for the specific current revision, loaded only for structural edits. */
  caseworkSource?: import('./fast-casework.js').CaseworkInput;
  /** Original source batch of the revision under comparison. */
  revisionSources?: boolean;
  revisionCompound?: import('./compound-design.js').CompoundPhotoPlan;
  /** Validated visual observation bound by the server to the same original reference batch. */
  previousCompoundReading?: { observation: unknown; imageSizes?: import('./fast-perception.js').FastImageSize[] };
  dimensionReview?: import('./dimension-review-types.js').DimensionReviewCommand;
  text: string;
  images: Array<{
    mimeType: 'image/jpeg' | 'image/png';
    data: string;
    name?: string;
    byteLength?: number;
    contentHash?: string;
    source?: 'current' | 'project';
    originalReference?: boolean;
    sourceTurnId?: string; sourceTurnOffset?: number; sourceImageNumber?: number;
  }>;
  history: { role: 'user' | 'assistant'; text: string }[];
  current: WebSpec | null;
  referenceEvidence?: KitchenRevisionEvidence;
  /** Server-side source for exact restoration of the requested, previously published parts. */
  referenceSpec?: WebSpec;
  sessionId?: string;
  /** Reuse previously validated steps when an employee retries this same saved turn. */
  resume?: boolean;
  /** Increases only when the user explicitly retries a saved revision edit. */
  revisionRetryGeneration?: number;
  modelId?: string;
  onActivity?: ActivityReporter;
}
export type WebTurnExecution = 'local-parameters' | 'fast-casework';
export type WebTurnResult = (
  | { kind: 'answer'; text: string }
  | { kind: 'clarify'; text: string; questions?: ClarificationQuestion[]; dimensionReview?: import('./dimension-review-types.js').DimensionReviewDraft;
      pendingEdit?: import('./current-edit.js').PendingEdit;
      clarificationReference?: PhotoClarificationReference;
      dimensionPrompt?: { missing: ('width'|'height'|'depth'|'elevation'|'handleLength')[]; canEstimate: boolean } }
  | { kind: 'propose'; text: string; spec: WebSpec; caseworkSource?: import('./fast-casework.js').CaseworkInput; preservedEnvelope?:boolean;
      compoundPlan?: import('./compound-design.js').CompoundPhotoPlan;
      kitchenPhotoEvidence?:import('./kitchen-photo-check.js').KitchenPhotoEvidence }
) & { execution?: WebTurnExecution; newProduct?: true };
const keyId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const edits = z
  .object({
    text: z.string().trim().min(1).max(3000),
    name: z.string().min(1).max(140).optional(),
    modules: z
      .array(moduleSchema.partial().extend({ id: keyId }))
      .max(80)
      .optional(),
    panels: z
      .array(freePanelSchema.partial().extend({ id: keyId }))
      .max(200)
      .optional(),
    assemblies: z
      .array(assemblySchema.partial().extend({ id: keyId }))
      .max(8)
      .optional(),
    solids: z
      .array(freeSolidSchema.partial().extend({ id: keyId }))
      .max(200)
      .optional(),
    groups: z
      .array(freeGroupSchema.partial().extend({ id: keyId }))
      .max(80)
      .optional(),
    motions: z.array(motionSchema).max(100).optional(),
    replaceGeometry: z.boolean().optional(),
    removeIds: z.array(keyId).max(200).optional(),
    assumptions: z.array(z.string().max(300)).max(20).optional(),
    fittings: webSpecSchema.shape.fittings,
    sharedRuns: webSpecSchema.shape.sharedRuns,
  })
  .strict();
const reply = z.object({ text: z.string().trim().min(1).max(3000) }).strict();
const clarification = reply.extend({ questions: questionsSchema.optional() });
const resize = z
  .object({
    id: keyId,
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    depth: z.number().positive().optional(),
  })
  .strict();
const motion = z
  .object({
    id: keyId,
    configuration: z.enum(['closed', 'open']),
  })
  .strict();
const visualVerdict = z.object({
  matches: z.boolean(),
  differences: z
    .array(
      z.object({
        feature: z.enum(['layout', 'silhouette', 'profile', 'handle', 'mounting', 'material']),
        observation: z.string().max(350),
        correction: z.string().max(350),
      }),
    )
    .max(4),
});
const bentPart = z
  .object({
    id: keyId,
    name: z.string().min(1).max(140),
    outerRadius: z.number().positive(),
    height: z.number().positive(),
    thickness: z.number().positive(),
    startDegrees: z.number(),
    arcDegrees: z.number().positive().max(360),
    materialId: keyId,
    centerX: z.number().default(0),
    centerZ: z.number().default(0),
    bottomY: z.number().default(0),
  })
  .strict();
const casework = z
  .object({
    id: keyId,
    name: z.string().min(1).max(140),
    width: z.number().positive(),
    height: z.number().positive(),
    depth: z.number().positive(),
    bottomAboveFloor: z.number().nonnegative(),
    x: z.number().default(0),
    z: z.number().default(0),
    drawerCount: z.number().int().min(0).max(12),
    drawerLayout: z.enum(['side-by-side', 'stacked']),
    doors: z.number().int().min(0).max(12).default(0),
    shelves: z.number().int().min(0).max(25).default(0),
    bodyMaterialId: keyId,
    frontMaterialId: keyId,
    boxMaterialId: keyId.optional(),
    runnerNominalMm: z.number().positive().optional(),
    movento: z.boolean().optional(),
    camar: z.boolean().optional(),
    frontRelief: z
      .object({
        rings: z.number().int().min(1).max(8),
        firstInset: z.number().positive(),
        spacing: z.number().positive(),
        width: z.number().positive(),
        depth: z.number().positive(),
        cornerRadius: z.number().nonnegative().default(0),
        style: z.enum(['stepped', 'v-groove', 'cove']),
      })
      .strict()
      .optional(),
    pull: z
      .object({
        length: z.number().positive(),
        centers: z.number().positive(),
        projection: z.number().positive(),
        section: z.enum(['round', 'rectangular']).default('rectangular'),
        barSize: z.number().positive(),
        orientation: z.enum(['horizontal', 'vertical']).default('horizontal'),
        materialId: keyId.default('metal-brass'),
      })
      .strict()
      .optional(),
    replaceGeometry: z.boolean().optional(),
    assumptions: z.array(z.string().max(300)).max(16).default([]),
  })
  .strict();
function buildCasework(input: WebTurnInput, args: unknown, design?: ReferenceIntent) {
  const v = { ...casework.parse(args), ...explicitEnvelope(input.text) },
    r = v.frontRelief,
    h = v.pull;
  const profile = r
    ? (r.style === 'v-groove'
        ? [
            [-0.5, 0],
            [0, 1],
            [0.5, 0],
          ]
        : r.style === 'cove'
          ? [
              [-0.5, 0],
              [-0.375, 0.66],
              [-0.25, 0.87],
              [0, 1],
              [0.25, 0.87],
              [0.375, 0.66],
              [0.5, 0],
            ]
          : [
              [-0.5, 0],
              [-0.4, 0.2],
              [-0.34, 0.35],
              [-0.25, 0.35],
              [-0.25, 0.6],
              [-0.08, 0.96],
              [0.1, 1],
              [0.31, 1],
              [0.31, 0.48],
              [0.42, 0.35],
              [0.5, 0],
            ]
      ).map(([x, y]) => [x * r.width, y * r.depth])
    : undefined;
  const runner =
    v.movento && v.runnerNominalMm
      ? {
          family: 'blum-movento',
          nominalLength: v.runnerNominalMm,
          article: '760H' + v.runnerNominalMm + '0S',
        }
      : undefined;
  const allowedLengths = [
    250, 270, 300, 320, 350, 380, 400, 420, 450, 480, 500, 520, 550, 580, 600,
  ];
  if (runner && !allowedLengths.includes(runner.nominalLength))
    throw Error('Выбери документированную номинальную длину MOVENTO 760H.');
  const part = {
    id: v.id,
    name: v.name,
    x: v.x,
    y: v.bottomAboveFloor,
    z: v.z,
    width: v.width,
    height: v.height,
    depth: v.depth,
    plinth: 0,
    drawers: v.drawerCount,
    drawerLayout: v.drawerLayout,
    doors: v.doors,
    shelves: v.shelves,
    partitions: v.drawerLayout === 'side-by-side' ? Math.max(0, v.drawerCount - 1) : 0,
    boardMaterial: v.bodyMaterialId,
    frontMaterial: v.frontMaterialId,
    backMaterial: 'back-white',
    back: true,
    topStyle: 'cover-fronts',
    drawerBox: v.drawerCount
      ? {
          materialId: v.boxMaterialId ?? 'board-plain-white-15',
          bottomMaterialId: v.boxMaterialId ?? 'board-plain-white-15',
          ...(runner ? { runner } : {}),
        }
      : undefined,
    hanging: v.camar ? { family: 'camar', series: '807', railSeries: '897' } : undefined,
    frontMilling: r
      ? {
          count: r.rings,
          inset: r.firstInset,
          spacing: r.spacing,
          cornerRadius: r.cornerRadius,
          profile,
        }
      : undefined,
    frontHandle: h
      ? {
          length: h.length,
          centers: h.centers,
          projection: h.projection,
          barDiameter: h.barSize,
          postDiameter: Math.min(h.barSize, 10),
          screwDiameter: 4.5,
          materialId: h.materialId,
          orientation: h.orientation,
          section: h.section,
        }
      : undefined,
  };
  const decisions = design?.allowScaleEstimate
    ? ['Габариты и отметка монтажа оценены по референсу, точный масштаб фото не задан.']
    : [];
  if (runner)
    decisions.push(
      'Для деревянных коробок принят Blum MOVENTO ' +
        runner.article +
        ' (NL ' +
        runner.nominalLength +
        ' мм).',
    );
  if (v.camar)
    decisions.push(
      'Для компоновки принят навес CAMAR 807 с ответной планкой 897. Анкеры подбираются под стену.',
    );
  if (h)
    decisions.push(
      'Ручка ' +
        h.length +
        ' мм, межосевое ' +
        h.centers +
        ' мм. Конкретная отделка и артикул подлежат выбору.',
    );
  if ([v.bodyMaterialId, v.frontMaterialId].some((x) => x.includes('enamel')))
    decisions.push('Оттенок эмали показан для визуального согласования RAL.');
  const text = [
    v.name + ' — ' + [v.width, v.height, v.depth].join(' × ') + ' мм (Ш × В × Г).',
    v.bottomAboveFloor
      ? 'Нижняя грань на отметке ' +
        v.bottomAboveFloor +
        ' мм, верх на ' +
        (v.bottomAboveFloor + v.height) +
        ' мм.'
      : '',
    v.drawerCount
      ? 'Ящиков: ' +
        v.drawerCount +
        (v.drawerLayout === 'side-by-side' ? ' в одном ряду.' : ' по высоте.')
      : '',
    r ? 'На каждом фасаде ' + r.rings + ' профиля фрезеровки глубиной до ' + r.depth + ' мм.' : '',
    h ? 'Ручки смоделированы вместе с отверстиями крепления.' : '',
    decisions.join(' '),
  ]
    .filter(Boolean)
    .join(' ');
  return apply(
    input,
    {
      name: v.name,
      modules: [part],
      replaceGeometry: v.replaceGeometry,
      text,
      assumptions: design ? decisions : v.assumptions,
    },
    design,
  );
}
const tools = [
  tool(
    'furniture_edit_selection',
    'Применить одинаковые параметры сразу к перечисленным объектам. Каждая группа содержит action, kind, ids и params. Все группы проверяются и применяются одной транзакцией.',
    selectionEditSchema,
  ),
  tool(
    'furniture_inspect',
    'Прочитать дерево текущего изделия, найти существующие детали и группы, их координаты, движения, кромку и обработку. Номер строки не является id.',
    editInspectQuerySchema,
  ),
  tool(
    'furniture_features',
    'Посмотреть записанные операции текущей редакции для детали или всей модели. Возвращает индекс, тип, цель и параметры для changeFeature и removeFeature.',
    featureQuerySchema,
  ),
  tool(
    'furniture_operations',
    'Узнать параметры и ограничения операций, материалов, текстур или исходного узла. При необходимости запроси toolset=construction для полного набора инструментов строительства.',
    catalogQuerySchema,
  ),
  tool(
    'furniture_edit_objects',
    'Атомарно применить правки к узлам. У каждого action собственная точная схема params. Для исходного параметрического узла используй setParameters.',
    editObjectsToolSchema(),
  ),
  tool(
    'furniture_resize',
    'Изменить заданные габариты существующего корпуса с сохранением конструкции, отделки и всех операций.',
    resize,
  ),
  tool(
    'furniture_build_casework',
    'Построить готовый корпус, консоль или шкаф с заданной высотной отметкой, рядом или стопкой ящиков, полным набором реек и ручек, фрезерованными фасадами. Профили, траектории, размеры коробок и отверстия рассчитывает CAD. Габариты и отступы в мм.',
    casework,
  ),
  tool(
    'furniture_set_assembly_state',
    'Открыть или закрыть ящик существующей библиотечной тумбы. Укажи id экземпляра из текущей редакции и требуемую конфигурацию.',
    motion,
  ),
  tool(
    'furniture_bent_panel',
    'Построить вертикальную гнутую панель по радиусу, углу, высоте и толщине. Развёртка дуги вычисляется сервером.',
    bentPart,
  ),
  tool(
    'furniture_apply',
    'Создать или обновить указанные модули и детали. Для новой записи нужны размеры. Для изменения существующего id передай только меняющиеся поля.',
    edits,
  ),
  tool(
    'furniture_clarify',
    'Задать конкретный вопрос, когда по фото или тексту невозможно определить существенный параметр. ' + questionInstructions,
    clarification,
  ),
  tool(
    'furniture_answer',
    'Ответить на информационный вопрос по текущему проекту, не меняя модель.',
    reply,
  ),
];
const instruction = [
  'При выборе по референсу различай полость и накладную деталь. У фрезерованного захвата, выходящего на кромку, задай milling.boundary="edge-open" с прямой траекторией вдоль торца и профилем, который пересекает этот торец и сохраняет материал за выборкой. В корпусной композиции используй front.pull.kind="recessed" и openEdge; free означает свободную сторону створки. Радиусный переход корпуса к боковине задаётся frontCorners в горизонтальном сечении. Для кармана в стенке нужны входная плоскость с проёмом, откосы и вторая, заглублённая плоскость. Соседнее сиденье доведи до входной стенки. Габарит изделия и его отметка над полом задаются отдельно.',
  'Для текущей сцены доступны общие мебельные операции. Самостоятельно вызывай furniture_inspect, чтобы найти существующий id, и furniture_operations, чтобы сверить применимость и точную схему params. Выполняй правки через furniture_edit_objects одной транзакцией. Для группы двигай связанную сборку. Для параметрического узла используй setParameters — параметры пересчитывают зависимые детали и крепления. Не пересоздавай остальные предметы ради локального изменения.',
  'Ты инженер-конструктор PERO. Твоя работа — написать параметры мебели для CAD-компилятора. Отвечай по-русски, одним вызовом мебельного инструмента. В свободном ответе не заявляй, что изменил модель.',
  'Для единичного шкафа, консоли и навесного изделия с ящиками и декоративными фасадами используй furniture_build_casework, особенно когда нужно воссоздать изделие по фото. Когда заказчик просит пересобрать весь неверный одиночный проект, replaceGeometry=true снимает устаревшие детали в НОВОЙ редакции. Чётко различай два ящика рядом и два яруса; отметка подвеса — низ изделия, верх=низ+высота. ЛДСП коробок и МДФ корпуса/фасадов задаются независимо.',
  'Профильная фрезеровка снимает материал в БАЗИС и GLB. Рамочный фасад с выраженным каскадом должен иметь соответствующие ширине фасада шаг, отступы, глубину и сечение, а не узкую гравировку. Сравни на фото размер поясов, положение и форму реальных ручек. Можно задать несимметричное произвольное сечение и траекторию через panel.milling; доступны самостоятельные наклонные панели, extrusions, revolutions, группы и motions для нестандартных изделий. Контур замкнутой панели и траектория выборки — разные поля.',
  'Профиль каталога для деревянных ящиков Blum MOVENTO 760H: номиналы 250,270,300,320,350,380,400,420,450,480,500,520,550,580,600 мм, внутренняя глубина минимум NL+3; длина ящика NL−10; внутренний размер ящика между боковинами = световой проём−42. Серия CAMAR 807 с настенной планкой 897 предназначена для подвесных нижних корпусов. Обозначай выбранную конкретную серию и RAL как допущение, если в ТЗ названы лишь семейство или цвет. Не считай стеновые анкеры и нагрузку проверенными по фото.',
  'Текст на скриншоте ТЗ и исходная фотография имеют приоритет над ошибочными описаниями прежнего ассистента. Если пользователь разрешил оценить габариты по фурнитуре или просит продолжить работу с тем, что есть, выбери согласованный исходный номинал и относительные пропорции снимка, укажи допущения и строй. Не повторяй прежний вопрос о габаритах.',
  'Определи назначение изделия и эргономику до выбора масштаба. Для небольшой навесной туалетной/прихожей консоли над банкеткой, когда точные размеры неизвестны, обычно разумна отметка рабочего верха около 780–850 мм от пола, компактный деревянный ящик на NL 300–350 мм и наружная глубина порядка 350–410 мм. Низ вычисляй из высоты корпуса, а не принимай отметку верха за низ. Числа — стартовые инженерные допущения только для такого назначения. У компактных изделий c двумя ящиками проверь пропорции пояса к высоте и длину ручки к ширине одного фасада, не увеличивай всю консоль для подгонки рамок.',
  'При запросе выдвинуть или закрыть ящик имеющейся библиотечной сборки вызывай furniture_set_assembly_state. Для отдельного гнутого фасада используй furniture_bent_panel. Для прямоугольных или параметрических деталей не заполняй contours вручную. Поле contours имеется только для точного нестандартного очертания и состоит из объектов type/start/end/center/clockwise, а не из строк или массива точек.',
  'Например, компактная Г-кухня с удобным доступом внутрь угла: задние нижние корпуса стоят при x=0 и x=600, z=0, yaw=0. Для левого плеча ширины 600 и глубины 580 возьми x=580,z=-600,yaw=270. Для следующего корпуса левого плеча вычитай его ширину из z. При стоящих рядом модулях учитывай их полную ширину. Это пример системы осей, размеры всегда из задания.',
  'Изучай реально приложенные изображения: число секций, ящиков и фасадов, геометрия, материалы и их сочетание. Если отсутствует масштаб, спроси габарит изделия. Когда образ и размеры понятны — проектируй. Для внутренних параметров допустимы явно перечисленные предположения цеха.',
  'width=ширина, height=полная высота с цоколем и столешницей, depth=полная глубина с фасадом и накладной спинкой. Всё в миллиметрах. Оси X вправо, Y вверх, корпус уходит от фасада вдоль +Z. Начало модуля — передний левый нижний угол. yaw задаётся в градусах. Для кухни последовательно размести нижние и верхние модули со своими x,y,z и шириной. Для Г-образной кухни второе плечо имеет yaw=90 либо 270 и собственную координату.',
  'В модулях shelves означает количество внутренних полок на секцию, doors — число распашных створок, drawers — полные выдвижные ящики. partitions — перегородки между секциями. Если обычный шкаф состоит из разных секций, используй несколько отдельных модулей. Мебельный каталог задан ниже, материал выбирай существующим id. Ширина, высота и глубина обязательны у нового корпуса. Текст и name должны быть на русском, стабильные id — латиницей.',
  'Для произвольной панели задай plane, x/y/z, uSize/vSize, thickness, materialId. Локальные u/v: xy=X,Y; xz=X,Z; yz=Y,Z. Для круглой полки outline=ellipse и равные uSize/vSize, для скруглённой outline=rounded и radius, либо точные контуры из линий и дуг для нестандартных очертаний. Для вертикального гнутого фасада задай plane=xy, bend={outerRadius,startDegrees,arcDegrees}, x,z центр гиба, y низ, vSize высота, uSize длина наружной развёртки. Угол ноль +X, увеличение к +Z. Не добавляй скрытую фурнитуру и обработку по одному лишь фото.',
  'При редактировании употребляй существующие id и меняй только запрошенные поля. Для уточнения учитывай предыдущие ответы и картинку. Для нового изделия с достаточным заданием вызывай furniture_apply сразу. Результат, полученные размеры и необходимые допущения кратко укажи в text.',
  'Поле fittings — перечень закупки. Добавляй туда артикулы, количество и вид крепежа только из явно заданного пользователем перечня. Указывай true в fittingsSchedule только для подтверждённой ведомости с позициями fittings того же moduleId. Если заказчик не дал ведомость, пропусти эти флаги и моделируй геометрию. Неподтверждённые артикулы и цены не придумывай.',
  'Есть инженерная библиотечная сборка round-drawer-430: круглая тумба Ø430 × 440 мм с выдвижным стальным лотком, гнутым деревянным фасадом и S-образной ручкой. Если пользователь просит именно этот эталон, помести экземпляр в assemblies с configuration=closed или open. Для изменения состояния сохрани тот же id. При другом размере не заявляй, что шаблон пересчитан: используй параметрические детали по новому ТЗ или уточни конструкцию.',
  'Для общих столешниц и цоколей задай sharedRuns со списком соприкасающихся модулей одного прямого ряда, по одному на плечо. Столешница входит в габарит корпуса. Если изменяешь состав ряда, актуализируй sharedRuns.',
].join('\n');

function merge<T extends { id: string }>(
  items: T[],
  updates: ({ id: string } & Partial<T>)[],
  remove: Set<string>,
): unknown[] {
  const result = new Map<string, object>(
    items.filter((x) => !remove.has(x.id)).map((x) => [x.id, x]),
  );
  const touched = new Set<string>();
  for (const u of updates) {
    if (touched.has(u.id) || remove.has(u.id))
      throw Error('Неоднозначное изменение элемента ' + u.id);
    touched.add(u.id);
    result.set(u.id, { ...result.get(u.id), ...u });
  }
  return [...result.values()];
}
function apply(input: WebTurnInput, args: unknown, design?: ReferenceIntent): WebTurnResult {
  const patch = edits.parse(args),
    previous = input.current,
    base = patch.replaceGeometry ? null : previous,
    remove = new Set(patch.removeIds ?? []);
  if (previous && patch.replaceGeometry)
    throw modelError('MODEL_INVALID', 'Текущий запрос относится к сохранённой модели. Используйте изменение существующих узлов.');
  const known = new Set(
    [
      ...(base?.modules ?? []),
      ...(base?.panels ?? []),
      ...(base?.assemblies ?? []),
      ...(base?.solids ?? []),
      ...(base?.groups ?? []),
    ].map((x) => x.id),
  );
  if ([...remove].some((id) => !known.has(id))) throw Error('Удаление неизвестного элемента.');
  const spec = withoutUnconfirmedFittingFlags(webSpecSchema.parse({
    version: 1,
    name:
      patch.name ??
      previous?.name ??
      patch.assemblies?.[0]?.name ??
      patch.modules?.[0]?.name ??
      patch.panels?.[0]?.name ??
      'Мебель по проекту',
    modules: merge(base?.modules ?? [], patch.modules ?? [], remove),
    panels: merge(base?.panels ?? [], patch.panels ?? [], remove),
    assemblies: merge(base?.assemblies ?? [], patch.assemblies ?? [], remove),
    solids: merge(base?.solids ?? [], patch.solids ?? [], remove),
    groups: merge(base?.groups ?? [], patch.groups ?? [], remove),
    motions: patch.motions ?? base?.motions,
    objectEdits: base?.objectEdits,
    assumptions: patch.assumptions ?? base?.assumptions ?? [],
    fittings: patch.fittings ?? base?.fittings,
    sharedRuns:
      patch.sharedRuns ??
      base?.sharedRuns?.filter((run) => !run.moduleIds.some((id) => remove.has(id))),
  }));
  const locked = spec.modules.length === 1 ? explicitEnvelope(input.text) : {};
  const resized =
    spec.modules.length === 1 &&
    Object.entries(locked).some(
      ([k, v]) => spec.modules[0][k as 'width' | 'depth' | 'height'] !== v,
    );
  if (resized) Object.assign(spec.modules[0], locked);
  if (spec.objectEdits?.length) spec.objectEdits = survivingFeatures(spec, spec.objectEdits);
  if (previous) {
    const normalized = (s: WebSpec) => [
      s.name,
      s.modules,
      s.panels,
      s.assemblies ?? [],
      s.solids ?? [],
      s.groups ?? [],
      s.motions ?? [],
      s.objectEdits ?? [],
      s.sharedRuns ?? [],
      s.fittings ?? [],
      s.assumptions,
    ];
    if (isDeepStrictEqual(normalized(withoutUnconfirmedFittingFlags(webSpecSchema.parse(previous))), normalized(spec))) {
      throw Error(
        'Параметры остались прежними. Выполни действительную правку. Для ящика библиотечной сборки вызови furniture_set_assembly_state с требуемым configuration. Если требование уже выполнено, ответь через furniture_answer.',
      );
    }
  }
  input.onActivity?.({
    stage: 'validation',
    title: 'Проверяю предложенную конструкцию',
    detail: 'Рассчитываю положение деталей и проверяю их геометрию.',
  });
  const scene = compileScene(spec);
  if (design) {
    const hasExplicitDimensions =
      /\d+(?:[.,]\d+)?\s*[×xх]\s*\d+/i.test(input.text) ||
      /ширин\S*\s+\d+[\s\S]{0,85}высот\S*\s+\d+/i.test(input.text);
    const issues = checkReference(design, scene, spec, hasExplicitDimensions, verifiedReferenceCounts(input.text));
    if (issues.length) throw Error(issues.join(' '));
  }
  input.onActivity?.({
    stage: 'validation',
    title: 'Геометрия рассчитана',
    detail: geometryObservation(scene),
  });
  return {
    kind: 'propose',
    text: resized
      ? 'Обновлена конструкция. Габариты корпуса по заданию (Ш × В × Г): ' +
        [spec.modules[0].width, spec.modules[0].height, spec.modules[0].depth].join(' × ') +
        ' мм.'
      : patch.text,
    spec,
  };
}
function invalidMessage(e: unknown) {
  if (e instanceof z.ZodError)
    return e.issues
      .slice(0, 4)
      .map((x) => x.path.join('.') + ': ' + x.message)
      .join('. ');
  return e instanceof Error ? e.message.slice(0, 450) : 'Недопустимая спецификация.';
}

function validateVisualCorrection(input: WebTurnInput, result: Extract<WebTurnResult, { kind: 'propose' }>, design?: ReferenceIntent) {
  const spec = withoutUnconfirmedFittingFlags(result.spec);
  const locked = explicitEnvelope(input.text);
  if (spec.modules.length === 1 && Object.entries(locked).some(([key, value]) =>
    spec.modules[0][key as 'width' | 'depth' | 'height'] !== value))
    throw new AppearanceReviewError('Визуальная правка изменила явно заданные габариты.');
  if (design) {
    const problems = checkReference(design, compileScene(spec), spec, Object.keys(locked).length > 0, verifiedReferenceCounts(input.text));
    if (problems.length) throw new AppearanceReviewError('После визуальной правки нарушены условия проекта. ' + problems[0]);
  }
  return spec === result.spec ? result : { ...result, spec };
}

async function verifyUnchangedAppearance(
  spec: WebSpec, verify: (proposal: Extract<WebTurnResult, { kind: 'propose' }>, report: (comparison: AppearanceComparison) => void) => Promise<WebTurnResult>,
): Promise<WebTurnResult> {
  const base = withoutUnconfirmedFittingFlags(spec);
  const comparisons: AppearanceComparison[] = [];
  const checked = await verify({ kind: 'propose', spec: base, text: 'Проверен внешний вид текущей модели.' },
    value => comparisons.push(value));
  if (checked.kind !== 'propose' || !isDeepStrictEqual(checked.spec, base)) return checked;
  const comparison = comparisons.at(-1);
  if (comparison?.kind === 'matched') return { kind: 'answer', text: 'Видимые детали текущей модели совпадают с референсом.' };
  if (comparison?.kind === 'different') return { kind: 'clarify', text:
    'На референсе найдено расхождение. ' + comparison.observation + ' Какую из деталей исправить?' };
  return { kind: 'clarify', text: 'Для сверки выберите исходное фото текущего изделия.' };
}

function requestsStorageComposition(text: string, design: ReferenceIntent | undefined, notes: readonly SourceNote[]) {
  const location = /прихож\p{L}*|гардеробн\p{L}*|входн\p{L}*\s+зон\p{L}*|\bhallway\b|\bentryway\b|\bwalk[- ]in closet\b/iu;
  const ensemble = /ансамбл\p{L}*|композици\p{L}*\s+(?:мебели\s+)?(?:прихож|гардеробн)\p{L}*|комплект\p{L}*\s+(?:мебели|шкафов)|многомодульн\p{L}*|многосекцион\p{L}*|\bensemble\b/iu;
  const corps = /(?:нескольк\p{L}*|дв[ае]|три|четыре|\d+)\s+(?:(?:отдельн|независим)\p{L}*\s+)?(?:корпус|шкаф|блок|модул)\p{L}*|\b(?:multiple|several|two|three)\s+(?:separate\s+)?(?:cabinets|units|modules)\b/iu;
  const wallPiece = /(?:отдельн|независим|настенн)\p{L}*\s+(?:(?:стенов|декоративн)\p{L}*\s+)?(?:панел|зеркал|рейк|тумб)\p{L}*/iu;
  const multiple = (value: string) => ensemble.test(value) || corps.test(value) || wallPiece.test(value);
  const singleCabinet = /(?:один|одного|одиночн\p{L}*)\s+(?:(?:прост|отдельн)\p{L}*\s+)?(?:шкаф|пенал|корпус)\p{L}*/iu;
  if (singleCabinet.test(text) && !multiple(text)) return false;
  const visual = notes
    .filter(note => note.role === 'layout' || note.role === 'mixed' || note.role === 'appearance')
    .flatMap(note => [note.subject, ...note.layout, ...note.requirements]);
  const written=notes.filter(note=>note.role==='specification').flatMap(note=>[note.subject,...note.requirements]);
  const evidence = [text, design?.subject ?? '', ...(design?.observations ?? []), ...visual,...written].join('\n');
  return location.test(evidence) && (design?.coverage === 'ensemble' || multiple(evidence));
}

export async function planWebTurn(requested: WebTurnInput): Promise<WebTurnResult> {
  const effective = resolveRetry(requested);
  const grain = effective.current && isKitchenAssembly(effective.current) && !asksForInformation(effective.text)
    ? kitchenStoneDirection(effective.text) : undefined;
  if (!grain) return planTurn(requested, false);
  const caption = [
    grain.vertical && (grain.vertical === 'up' ? 'На вертикальных деталях прожилки направлены вверх.' : 'На вертикальных деталях прожилки направлены поперёк.'),
    grain.horizontal && (grain.horizontal === 'along' ? 'На горизонтальных плитах рисунок идёт вдоль длинной стороны.' : 'На горизонтальных плитах рисунок идёт поперёк длинной стороны.'),
  ].filter(Boolean).join(' ');
  // This unambiguous material command has a numeric solution in the actual panel coordinate system.
  const [command,...instructions] = effective.text.trim().split(/[.!?;\n]+/u).map(value=>value.trim()).filter(Boolean);
  const directionOnly = /^(?:(?:пожалуйста[,\s]+)?(?:исправь|измени|поменяй|установи|выставь)\s+)?только\s+(?:направление|ориентацию)\s+(?:рисунка|прожилок|фактуры|текстуры)\s+(?:светлого\s+)?травертина$/iu.test(command) &&
    instructions.every(line=>/^на\s+(?:всех\s+)?(?:(?:вертикальных|горизонтальных)\s+(?:каменных\s+)?(?:деталях|плитах|панелях)|столешницах(?:\s+и\s+(?:отдельном\s+)?подоконнике)?)\s*[—–-]?\s*(?:(?:рисунок|прожилки)\s+)?(?:направь\s+)?(?:вверх|вертикально|попер[её]к|вдоль\s+длинной\s+стороны)$/iu.test(line));
  if (directionOnly && effective.current) {
    effective.onActivity?.({stage:'validation',title:'Сверяю направление прожилок по плоскостям деталей'});
    const verified = alignKitchenStoneDirection(effective.current,grain);
    if (!verified.matched) return {kind:'answer',text:'В этой редакции отсутствуют подходящие плоские детали с фактурой светлого травертина.'};
    return verified.changed
      ? {kind:'propose',spec:verified.spec,text:caption}
      : {kind:'answer',text:'У подходящих каменных деталей менять направление рисунка не требуется.'};
  }
  const result = await planTurn(requested, false);
  if (result.kind !== 'propose') return result;
  const verified = alignKitchenStoneDirection(result.spec,grain);
  if (!verified.changed) return result;
  const changed = {...result,spec:verified.spec,text:result.text+'\nПосле проверки направления по CAD. '+caption};
  const visualInput = { ...effective, images: revisionReferenceImages(requested) };
  if (!appearanceTargets(visualInput, []).length) return changed;
  const review = createStepContext(effective.modelId, effective.sessionId ?? randomUUID(), Infinity, effective.onActivity);
  const notes = visualInput.images.length > 1
    ? await readSources(visualInput, review, effective !== requested || requested.resume === true) : [];
  return verifyAndCorrectAppearance(visualInput, notes, review, changed, {
    existing: requestsWholeAppearance(visualInput) ? 'whole-product' : 'verify-only',
    validate: proposal => validateVisualCorrection(effective, { ...proposal, spec: alignKitchenStoneDirection(proposal.spec, grain).spec }),
  });
}

async function planTurn(requested: WebTurnInput, continuingObjectEdit: boolean, pendingEdit?: string): Promise<WebTurnResult> {
  const resolved=resolveRetry(restoreKitchenEstimateRequest(requested));
  const resuming=resolved!==requested || requested.resume === true;
  const replacement=resolved.current && !asksForInformation(resolved.text) && !requestsReferenceRepair(resolved.text) &&
    !generalEditRequest(resolved.text,resolved.current);
  const input: WebTurnInput=continuingObjectEdit ? requested : resolved.current
    ? {...resolved,current:replacement?null:resolved.current,images:resolved.revisionSources?resolved.images:revisionReferenceImages(requested)}
    : resolved;
  const confirmedCounts = verifiedReferenceCounts(input.text);
  const deadline = Number.POSITIVE_INFINITY;
  const report = input.onActivity;
  const session = input.sessionId || randomUUID();
  const ctx = createStepContext(input.modelId, session, deadline, report);
  const { call } = ctx;
  const newDesign = !input.current && !asksForInformation(input.text);
  if (newDesign) ctx.cache = makeValidatedStepCache(input, resuming);
  const explicitKitchen = newDesign && describesKitchen(input.text);
  let notes: SourceNote[] = [];
  let sourcesRead = false;
  const sourceNotes = async () => {
    if (!sourcesRead && input.images.length) {
      notes = await readSources(input, ctx, resuming, undefined, {compactFacts:explicitKitchen && !!explicitlyTargetedImages(input.text,input.images.length).length});
      sourcesRead = true;
    }
    return notes;
  };
  const stagedStorage = async (reference?: ReferenceIntent, compact = false) => {
    const sources=await sourceNotes();
    return {kind:'propose' as const,...await buildStorageInStages(input,sources,ctx,{
      reference,compact,audit:storageAcceptance(input,sources,ctx),
    })};
  };
  if (resuming)
    report?.({ stage: 'context', title: 'Восстановил исходную просьбу и порядок референсов' });
  if (newDesign && (input.images.length > 1 || explicitKitchen)) {
    await sourceNotes();
    if (
      explicitKitchen ||
      notes.some(
        (n) =>
          (n.role === 'layout' || n.role === 'mixed' || n.role === 'appearance') &&
          describesKitchen(n.subject),
      )
    )
      return planKitchen(input, notes, ctx);
  }
  if (newDesign && requestsStorageComposition(input.text, undefined, notes)) {
    const result = await stagedStorage();
    return { ...result, spec: withoutUnconfirmedFittingFlags(result.spec) };
  }
  if(!continuingObjectEdit && input.current && !asksForInformation(input.text) && isKitchenVisualRevision(input)){
    const original = input.current;
    const finishRevision = async (result: WebTurnResult) => {
      if (result.kind === 'clarify' || !appearanceTargets(input, notes).length) return result;
      if (!sourcesRead && input.images.length > 1) {
        // The specialized kitchen pass may have read these exact sources already.
        notes = await readSources(input, ctx, true);
        sourcesRead = true;
      }
      if (!appearanceTargets(input, notes).length) return result;
      const verify = (proposal: Extract<WebTurnResult, { kind: 'propose' }>, onComparison?: (comparison: AppearanceComparison) => void) =>
        verifyAndCorrectAppearance(input, notes, ctx, proposal, {
          existing: requestsWholeAppearance(input) ? 'whole-product' : 'verify-only',
          validate: next => validateVisualCorrection(input, next),
          onComparison,
        });
      return result.kind === 'propose' ? verify(result) : verifyUnchangedAppearance(original, verify);
    };
    const revision=await planKitchenReferenceRevision(input,ctx);
    if(revision?.additionalChange){
      const remaining=await planTurn({...input,current:revision.kind==='propose'?revision.spec:input.current,
        history:[],text:'Исходная просьба: '+input.text+'\nУже выполненные действия: '+revision.text+
        '\nЗаверши только оставшуюся часть просьбы: '+revision.additionalChange},true,revision.additionalChange);
      if(remaining.kind==='propose')return finishRevision({...remaining,text:[revision.kind==='propose'?revision.text:'',remaining.text].filter(Boolean).join('\n')});
      if(remaining.kind==='answer'&&revision.kind==='propose')return finishRevision({kind:'propose',spec:revision.spec,text:revision.text+'\n'+remaining.text});
      return remaining;
    }
    if(revision)return finishRevision(revision);
  }
  const handleEdit = handleAxisRequest(input.text, input.current);
  const wholeAppearance = requestsWholeAppearance(input);
  const readOnly = !!input.current && asksForInformation(pendingEdit ?? input.text);
  const scoped = !!input.current && !wholeAppearance && !readOnly;
  const currentRequests = scoped ? editRequests(pendingEdit ?? input.text) : [];
  let beforeScene: ReturnType<typeof compileScene> | undefined;
  const inspectScene = () => {
    if (!input.current) throw modelError('MODEL_INVALID', 'Проект ещё не содержит объектов.');
    return (beforeScene ??= !continuingObjectEdit && input.previousScene ? input.previousScene : compileScene(input.current));
  };
  const cabinet = requestedCabinetEdit(pendingEdit ?? input.text, input.current);
  if (input.current?.modules.length && cabinet.shelves.length && !cabinet.moduleId)
    return { kind: 'clarify', text: 'Какому корпусу изменить полки? Укажите его название или идентификатор.' };
  if (input.current?.modules.length && cabinet.conflict)
    return { kind: 'clarify', text: 'В запросе указаны разные значения одного габарита. Какое значение применить?' };
  const locks = input.current && Object.keys(cabinet.dimensions).length ? cabinet.dimensions : explicitEnvelope(input.text);
  const allowResize = cabinet.onlyParameters && !cabinet.changesShelves && Object.keys(cabinet.dimensions).length > 0;
  const sizeOnly =
    !!input.current?.modules.length &&
    allowResize &&
    /(?:только|исключительно)\s+(?:габарит|размер|глубин|ширин|высот)/i.test(input.text) &&
    !/(?:и|затем)\s+(?:добав|убер|поменя|перестро)/i.test(input.text) &&
    !input.images.some((i) => i.source === 'current');
  const objectEdit =
    !sizeOnly &&
    (continuingObjectEdit || handleEdit ||
      generalEditRequest(
        input.text,
        input.current,
        input.images.some((i) => i.source === 'current'),
      ));
  const addressTokens = objectEdit
    ? new Set(input.text.match(/[A-Za-z0-9][A-Za-z0-9_.~:/-]*/g) ?? [])
    : undefined;
  const explicitSets = Boolean(
    addressTokens &&
      input.current &&
      editSources(input.current).filter((s) => addressTokens.has(s.id)).length >= 3,
  );
  const requestedBatch =
    explicitSets &&
    /(?:^|[.!?]\s+)примени\s+(?:указанн[а-я]+|следующ[а-я]+|к\s+перечисленным)\s/iu.test(
      input.text,
    );
  const applicableTools = input.current && !allowResize ? tools.filter(t => t.function.name !== 'furniture_resize') : tools;
  const palette =
    objectEdit && !handleEdit
      ? applicableTools.map((t) =>
          t.function.name === 'furniture_edit_objects'
            ? tool(t.function.name, t.function.description, editObjectsToolSchema(inspectScene()))
            : t,
        )
      : applicableTools;
  const briefContents: unknown[] = [
    {
      type: 'text',
      text: input.text || 'Спроектируй изделие по приложенному референсу.',
    },
  ];
  if (currentRequests.length>1) briefContents.push({ type:'text', text:
    'Пункты для одной транзакции. Поле request связывает операцию с её пунктом. Если setParameters выполняет '+
    'несколько пунктов, передай изменяемые поля отдельными записями для каждого пункта.\n'+
    currentRequests.map(item=>item.number+'. '+item.text).join('\n') });
  if (input.current?.modules.length && cabinet.shelves.length) briefContents.push({ type: 'text',
    text: 'Правка полок относится к корпусу ' + cabinet.moduleId + '. Проверьте исходное число полок. Для добавления или удаления вычислите итоговое число от исходной редакции, для «довести до» задайте названное число. Передайте все требуемые изменения в одной транзакции furniture_edit_objects. Габариты и shelves можно изменить вместе в setParameters.' });
  const controlView: unknown[] = [];
  if (objectEdit && input.current && input.images.length) {
    const before = await makeReviewImage(inspectScene());
    controlView.push({ type: 'text', text: 'Контрольный вид CAD до правки. Сравни геометрию с референсом выше и меняй только запрошенные детали.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + before.toString('base64') } });
  }
  const keepVisual = (note: SourceNote) => note.role !== 'specification';
  let compactSources = false;
  const compactReferences = async () => {
    notes = await completeSourceNotes(input, notes, ctx);
    sourcesRead = true;
    compactSources = true;
  };
  const designContents = () => [
    ...briefContents,
    ...(notes.length ? [{ type: 'text', text: notesText(notes) }] : []),
    ...(compactSources ? [] : sourceImageContent(input, notes, keepVisual)),
    ...controlView,
  ];
  if (!referencesFitInline(input, sourceImageIndices(input, notes, keepVisual))) await compactReferences();
  let contents = designContents();
  async function callWithReferences<T>(send: () => Promise<T>, refresh: () => void): Promise<T> {
    try {
      return await send();
    } catch (error) {
      if (!isProviderInputLimit(error) || compactSources || !sourceImageIndices(input, notes, keepVisual).length)
        throw error;
      await compactReferences();
      contents = designContents();
      refresh();
      return send();
    }
  }
  let design: ReferenceIntent | undefined;
  let detailImage: Buffer | undefined;
  if (input.images.length && !sizeOnly && !objectEdit) {
    report?.({
      stage: 'reference',
      title: 'Рассматриваю референсы и техническое описание',
      detail: 'Изображений — ' + input.images.length + '. Сопоставляю их с просьбой в чате.',
    });
    const history = input.history
      .filter((m) => m.role === 'user')
      .slice(-12)
      .map((m) => m.text)
      .join('\n');
    const inspection: unknown[] = [{ role: 'system', content: referenceInstruction }];
    const refreshInspection = () => {
      inspection[1] = { role: 'user',
        content: [{ type: 'text', text: 'Предыдущие указания заказчика: ' + history }, ...contents] };
    };
    refreshInspection();
    const visualTool = tool(
      'furniture_read_reference',
      'Зафиксировать видимые признаки изделия и требования заказчика.',
      referenceSchema,
    );
    const useSourceEvidence = async () => {
      await sourceNotes();
      contents = designContents();
      report?.({ stage: 'reference', title: 'Передаю исходные данные конструктору',
        detail: 'Сохраняю доступные наблюдения и привязки к вложениям.' });
    };
    for (let i = 0; i < 2; i++) {
      const referenceRequest = {
        messages: inspection,
        tools: [visualTool],
        session,
        deadline,
      };
      let msg;
      try {
        msg = await callWithReferences(
          () => call(referenceRequest, 'reference', sourcesRead ? 'retry' : 'split'),
          refreshInspection,
        );
      } catch (error) {
        if (!isProviderOutputLimit(error)) throw error;
        if (sourcesRead) { await useSourceEvidence(); break; }
        report?.({
          stage: 'reference',
          title: 'Разбираю источники по отдельности после ограничения длины',
        });
        await sourceNotes();
        contents = designContents();
        inspection.splice(1);
        refreshInspection();
        try {
          msg = await callWithReferences(
            () => call({ ...referenceRequest, forceTool: visualTool.function.name }, 'reference'),
            refreshInspection,
          );
        } catch (retryError) {
          if (!isProviderOutputLimit(retryError)) throw retryError;
          await useSourceEvidence();
          break;
        }
      }
      try {
        const call = msg.tool_calls?.find((c) => c.function.name === 'furniture_read_reference');
        design = referenceSchema.parse(JSON.parse(call?.function.arguments ?? msg.content ?? ''));
        report?.({
          stage: 'reference',
          title: 'На референсе распознаны признаки изделия',
          detail: referenceObservation(design),
        });
        break;
      } catch {
        if (i) { await useSourceEvidence(); break; }
        inspection.push({
          role: 'user',
          content:
            'Вызови furniture_read_reference со всеми полями, для неразличимого используй unclear/null.',
        });
      }
    }
    if (newDesign && design?.wantsDesign && describesKitchen(design.subject))
      return planKitchen(input, await sourceNotes(), ctx, compactSources);
    if (
      design?.wantsDesign &&
      ['profiled-frame', 'grooves', 'pocket'].includes(design.frontMachining)
    ) {
      report?.({
        stage: 'detail',
        title: 'Увеличиваю участок фасада',
        detail: 'Выделяю участки изображения, где виден профиль обработки.',
      });
      const enlarged = await detailViews(input.images, design);
      if (enlarged.length) {
        detailImage =
          enlarged.find((v) => v.caption.includes('перспективы'))?.data ?? enlarged[0].data;
        const details: unknown[] = [
          {
            type: 'text',
            text:
              'Перепроверь исходное распознавание на увеличенных реальных пикселях. Отдельно пересчитай вложенные выступающие пояса и промежутки от внешнего края к внутреннему полю на одном фасаде. Не объединяй три видимые ступенчатые рамки в одну просто потому, что это один фасад. Если пояс один, оставь один. Оцени ширину профилей и длину ручки как долю высоты/ширины одного фасада; уточни плоская ли скоба. Сохрани буквальные материалы ТЗ и не придумывай габариты камеры. Исходная запись: ' +
              JSON.stringify(design),
          },
        ];
        for (const view of enlarged)
          details.push(
            { type: 'text', text: view.caption },
            {
              type: 'image_url',
              image_url: {
                url:
                  'data:' +
                  (view.data[0] === 137 ? 'image/png' : 'image/jpeg') +
                  ';base64,' +
                  view.data.toString('base64'),
              },
            },
          );
        let msg;
        try {
          msg = await call(
            {
              messages: [
                { role: 'system', content: referenceInstruction },
                { role: 'user', content: details },
              ],
              tools: [visualTool],
              session,
              deadline,
            },
            'detail',
          );
        } catch (error) {
          if (!isProviderOutputLimit(error)) throw error;
          report?.({
            stage: 'detail',
            title: 'Использую исходное чтение референса',
            detail: 'Увеличенный фрагмент не дал дополнительного результата.',
          });
        }
        const selected = msg?.tool_calls?.find(
          (c) => c.function.name === 'furniture_read_reference',
        );
        if (selected) {
          try {
            design = referenceSchema.parse(JSON.parse(selected.function.arguments));
            report?.({
              stage: 'detail',
              title: 'Детали фасада уточнены',
              detail: referenceObservation(design),
            });
          } catch {
            /* Keep the valid initial measurement. */
          }
        }
      }
    }
  }
  if (newDesign && design?.wantsDesign && requestsStorageComposition(input.text, design, notes)) {
    contents = [];
    const result = await stagedStorage(design, compactSources);
    return { ...result, spec: withoutUnconfirmedFittingFlags(result.spec) };
  }
  const handleTargets = (input.current?.assemblies ?? [])
    .filter((a) => a.template === 'round-drawer-430')
    .map((a) => a.id);
  const compactHandleSchema =
    handleEdit && handleTargets.length
      ? z
          .object({
            operations: z
              .array(
                z
                  .object({
                    action: z.literal('setParameters'),
                    target: z
                      .object({
                        kind: z.literal('assembly'),
                        id: z.enum(handleTargets as [string, ...string[]]),
                      })
                      .strict(),
                    params: z
                      .object({ handlePlacement: z.enum(['centered', 'original']) })
                      .strict(),
                  })
                  .strict(),
              )
              .length(1),
          })
          .strict()
      : undefined;
  const compactHandleTool = compactHandleSchema
    ? tool(
        'furniture_edit_objects',
        'Изменить привязку существующей ручки. centered — по оси выдвижения, original — исходное положение. Фасад, ручка, крепёж и отверстия сохраняют связь.',
        compactHandleSchema,
      )
    : undefined;
  const editInstruction =
    'Для массовой правки используй furniture_edit_selection. Одинаковую операцию для нескольких явных id передавай одной группой. ' +
    'Ты конструктор PERO. Измени существующие детали по просьбе, не воспроизводи всё изделие. Отвечай вызовом мебельного инструмента, один вызов за раз. Оси X вправо, Y вверх, Z вглубь; размеры в мм. Исходные узлы: ' +
    JSON.stringify(input.current ? editSources(input.current) : []) +
    '. ' +
    (handleEdit
      ? 'У круглой сборки ручка может быть в исходном положении или выровнена по оси. Для осевой привязки используй setParameters на assembly с handlePlacement=centered. Координаты винтов перечислять не нужно. Если пользователь спрашивает, а не просит изменить, ответь через furniture_answer.'
      : 'Узнавай ID деталей, привязки и их возможности через furniture_inspect, параметры конкретного действия через furniture_operations. Для смещения целой сборки используй translate на group, для скругления treatCorners на part, для замены материала setMaterial, для текстуры setAppearance, для кромки setEdge. Добавление и удаление исходных узлов: addSource и removeSource, пересчёт параметров существующих: setParameters. Доступны module/assembly/panel/solid/group. Проверь каталог перед выводом о возможности операции.') +
    ' Меняй только детали и свойства из текущей просьбы. Остальные сообщения и старые фото помогают найти детали и задуманный вид, но сами по себе не разрешают дополнительную правку.' +
    ' Чтобы исправить прежнее скругление, кромку, поворот или другую операцию, запроси furniture_features и используй changeFeature/removeFeature. Правки исходников пересчитываются перед операциями над получившимися деталями.' +
    (objectEdit && !handleEdit
      ? ' Указывай настоящий id из каталога. Доступные цеховые кромки: ' +
        materialOptions()
          .filter((m) => m.kind === 'edge')
          .map((m) => m.id + ' = ' + m.name)
          .join(', ') +
        '.'
      : '');
  const userMessage = { role: 'user', content: contents };
  const messages: unknown[] = [
    {
      role: 'system',
      content: objectEdit
        ? editInstruction
        : instruction +
          '\nКаталог: ' +
          JSON.stringify(
            materialOptions().map(({ id, name, kind, thickness }) => ({
              id,
              name,
              kind,
              thickness,
            })),
          ) +
          (design
            ? '\nСверенные с фотографией и ТЗ признаки, которые должны присутствовать в CAD: ' +
              JSON.stringify(design)
            : '') +
          '\nТекущая редакция: ' +
          JSON.stringify(input.current),
    },
    ...input.history
      .slice(handleEdit ? -2 : objectEdit ? -5 : -16)
      .map((x) => ({ role: x.role, content: x.text.slice(0, 5000) })),
    userMessage,
  ];
  async function hasTargetAppearance() {
    if (scoped || continuingObjectEdit || !appearanceTargets(input, notes).length) return false;
    if (input.images.length > 1) await sourceNotes();
    return appearanceTargets(input, notes).length > 0;
  }
  async function checked(result: WebTurnResult, onComparison?: (comparison: AppearanceComparison) => void): Promise<WebTurnResult> {
    if (result.kind !== 'propose') return result;
    const supplied = result.spec;
    const normalized = withoutUnconfirmedFittingFlags(supplied);
    const spec = scoped && input.current && normalized !== supplied
      ? { ...normalized, modules: normalized.modules.map((module,index)=>{
        const previous=input.current?.modules.find(item=>item.id===module.id);
        return isDeepStrictEqual(previous,supplied.modules[index]) ? supplied.modules[index] : module;
      }) }
      : normalized;
    if (spec !== result.spec) result = { ...result, spec };
    if (input.current?.modules.length && cabinet.shelves.length) {
      const checkedEdit = verifyCabinetEdit(input.current, inspectScene(), result.spec, cabinet);
      const details = [
        checkedEdit.completedShelves !== undefined ? 'Полок после перерасчёта: ' + checkedEdit.completedShelves + '.' : '',
        checkedEdit.completedDimensions ? 'Заданные габариты корпуса уточнены по запросу.' : '',
      ].filter(Boolean);
      if (details.length) result = { ...result, spec: checkedEdit.spec, text: [result.text, ...details].join(' ') };
    }
    if (scoped || continuingObjectEdit) return result; // Local CAD edits are validated against their explicit transaction.
    if (await hasTargetAppearance()) {
      return verifyAndCorrectAppearance(input, notes, ctx, result, {
        onComparison,
        ...(wholeAppearance && {existing:'whole-product' as const}),
        ...(detailImage ? { detail: { image: design?.detailRegions?.[0]?.image ?? 1, bytes: detailImage } } : {}),
        validate: proposal => {
          const next = validateVisualCorrection(input, proposal, design);
          if (input.current?.modules.length && cabinet.shelves.length) {
            const edited = verifyCabinetEdit(input.current, inspectScene(), next.spec, cabinet);
            return { ...next, spec: edited.spec };
          }
          return next;
        },
      });
    }
    if ((notes.length && notes.every(note => note.role === 'layout' || note.role === 'specification')) ||
        /(?:по|из)\s+(?:размерному\s+)?(?:чертеж[ау]|схем[ые])/iu.test(input.text.replace(/ё/giu, 'е'))) return result;
    if (!design?.wantsDesign || !detailImage) return result;
    report?.({
      stage: 'review',
      title: 'Строю контрольные виды из CAD-сетки',
      detail: 'Сравню силуэт и лицевую поверхность с исходной фотографией.',
    });
    const scene = compileScene(result.spec);
    const product = await makeReviewImage(scene);
    const original = input.images[(design.detailRegions?.[0]?.image ?? 1) - 1] ?? input.images[0];
    let compare;
    try {
      compare = await call(
        {
          session,
          deadline,
          tools: [
            tool(
              'furniture_compare_geometry',
              'Оценить геометрию принятого CAD-предложения на реальных проекциях.',
              visualVerdict,
            ),
          ],
          messages: [
            {
              role: 'system',
              content:
                'Ты проверяешь мебель по изготовленной CAD-сетке. Сравни исходный снимок и его увеличенный фрагмент с последним изображением: на нём фактические изометрия и фронт CAD. Проверяй силуэт/пропорции, число и размещение физических ящиков, полосы фрезеровки и форму/длину ручек. Освещение, отсутствие предметов интерьера, нейтральный фон и невидимость крепежа к стене не являются дефектами. Результат matches=false только при ясной существенной геометрической ошибке, которую видно и можно исправить. Предлагай точный параметр или количественное изменение. Чертёж без стены показывает предмет изолированно; положение над полом сверяй по числам. При отсутствии точных размеров не требуй фотоизмерений в мм. Ответ — вызов инструмента.',
            },
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text:
                    'Актуальная просьба: ' +
                    input.text +
                    '. Размеры и тип сечения, заданные явно, не оспаривай по теням фото. Исходная фотография, увеличенный фрагмент и фактическая геометрия изделия. Отметки/габариты CAD ' +
                    JSON.stringify(scene.bounds) +
                    '. Сведения: ' +
                    JSON.stringify(design) +
                    '. Предложенные модули: ' +
                    JSON.stringify(result.spec.modules),
                },
                {
                  type: 'image_url',
                  image_url: {
                    url: 'data:' + original.mimeType + ';base64,' + original.data,
                  },
                },
                {
                  type: 'image_url',
                  image_url: {
                    url:
                      'data:' +
                      (detailImage[0] === 137 ? 'image/png' : 'image/jpeg') +
                      ';base64,' +
                      detailImage.toString('base64'),
                  },
                },
                {
                  type: 'image_url',
                  image_url: {
                    url: 'data:image/png;base64,' + product.toString('base64'),
                  },
                },
              ],
            },
          ],
        },
        'review',
      );
    } catch (error) {
      if (!isProviderOutputLimit(error)) throw error;
      const note =
        'Контрольный вид построен. Визуальная сверка с фотографией завершилась по лимиту вывода.';
      return {
        ...result,
        spec: {
          ...result.spec,
          assumptions: [...new Set([...result.spec.assumptions, note])].slice(0, 20),
        },
        text: result.text + '\n' + note,
      };
    }
    const comparisonTool = compare.tool_calls?.find(
      (c) => c.function.name === 'furniture_compare_geometry',
    );
    const verdict = visualVerdict.parse(
      JSON.parse(comparisonTool?.function.arguments ?? compare.content ?? ''),
    );
    if (!verdict.matches) {
      const features = {
        layout: 'компоновка',
        silhouette: 'силуэт',
        profile: 'фрезеровка',
        handle: 'ручки',
        mounting: 'подвес',
        material: 'материалы',
      } as const;
      report?.({
        stage: 'review',
        title: 'Нашёл расхождение с фото',
        detail: [...new Set(verdict.differences.map((d) => features[d.feature]))].join(', '),
      });
      throw Error(
        'Сверка реальной геометрии с фото: ' +
        (verdict.differences.map((d) => d.observation + ' ' + d.correction).join(' ') || 'Сверка выявила расхождение без описания.'),
      );
    }
    report?.({ stage: 'review', title: 'Сверка с референсом завершена' });
    return result;
  }
  async function runObjectPatch(patch:EditObjectsPatch):Promise<WebTurnResult> {
    if (!input.current) throw Error('Сначала создайте изделие.');
    const result=editExisting(input.current,patch);
    if (scoped) {
      let proposal=await checked({kind:'propose',spec:result.spec,text:''});
      if(proposal.kind!=='propose')return proposal;
      const scene=proposal.spec===result.spec?result.scene:compileScene(proposal.spec);
      const operations=[...patch.operations];
      let shelfCompletion:number|undefined;
      if(cabinet.moduleId&&cabinet.shelves.length){
        const original=result.spec.modules.find(item=>item.id===cabinet.moduleId), final=proposal.spec.modules.find(item=>item.id===cabinet.moduleId);
        if(original&&final){
          const flags=['width','height','depth','shelves'] as const;
          const missing=Object.fromEntries(flags.filter(key=>original[key]!==final[key]).map(key=>[key,final[key]]));
          if(Object.keys(missing).length)operations.push({action:'setParameters',target:{kind:'module',id:cabinet.moduleId},params:missing});
          if(original.shelves!==final.shelves)shelfCompletion=final.shelves;
        }
      }
      const changed=scopeObjectEdits(input.current,inspectScene(),proposal.spec,scene,{operations},currentRequests);
      if(!changed.operations.length)return {kind:'answer',text:'В модели уже установлены указанные параметры.'};
      if(changed.skipped){
        const clean=editExisting(input.current,{operations:changed.operations});
        proposal=await checked({kind:'propose',spec:clean.spec,text:''});
        if(proposal.kind!=='propose')return proposal;
        const rebuilt=proposal.spec===clean.spec?clean.scene:compileScene(proposal.spec);
        if(!isDeepStrictEqual(scene,rebuilt))throw modelError('MODEL_INVALID','Подтвердите отдельные конечные состояния. Часть операций взаимно отменяется.');
      }
      report?.({stage:'validation',title:'Проверил изменения выбранных деталей',detail:geometryObservation(scene)});
      const text=describeEdits(changed,scene,proposal.spec,input.current,inspectScene());
      return {...proposal,text:shelfCompletion===undefined?text:
        text.replace('внутренних полок: '+shelfCompletion,'Полок после перерасчёта: '+shelfCompletion)};
    }
    if(!result.changed){
      if(await hasTargetAppearance())return verifyUnchangedAppearance(result.spec,checked);
      return {kind:'answer',text:'В модели уже установлены указанные параметры.'};
    }
    report?.({stage:'validation',title:'Правки проверены в геометрии',detail:geometryObservation(result.scene)});
    return checked({kind:'propose',spec:result.spec,text:describeEdits(patch,result.scene,result.spec,input.current,inspectScene())});
  }
  let inspections = 0,
    fullTools = false;
  const lookupTools=new Set(['furniture_inspect','furniture_operations','furniture_features']);
  const seenLookupResults=new Set<string>();
  let repeatedReads=0;
  for (let attempt = 0; attempt < 3; ) {
    report?.({
      stage: 'planning',
      title: attempt
        ? 'Пересматриваю параметры после проверки'
        : sizeOnly
          ? 'Определяю правку габаритов'
          : input.current
            ? 'Подбираю изменения для текущего изделия'
            : 'Планирую конструкцию изделия',
      ...(sizeOnly ? { detail: 'Меняю размеры существующего корпуса, сохраняя его состав.' } : {}),
    });
    const narrowed =
      design?.wantsDesign &&
      design.frontMachining === 'profiled-frame' &&
      (design.drawers ?? 0) > 0 &&
      attempt < 2;
    const availableTools = fullTools
      ? scoped ? palette.filter(t=>!['furniture_apply','furniture_build_casework','furniture_bent_panel'].includes(t.function.name)) : palette
      : compactHandleTool
        ? [
            compactHandleTool,
            ...palette.filter((t) =>
              ['furniture_operations', 'furniture_clarify', 'furniture_answer'].includes(
                t.function.name,
              ),
            ),
          ]
        : requestedBatch
          ? palette.filter((t) =>
              [
                'furniture_edit_selection',
                'furniture_inspect',
                'furniture_operations',
                'furniture_answer',
                'furniture_clarify',
              ].includes(t.function.name),
            )
          : objectEdit
            ? palette.filter((t) =>
                [
                  'furniture_inspect',
                  'furniture_features',
                  'furniture_operations',
                  'furniture_edit_objects',
                  'furniture_edit_selection',
                  'furniture_resize',
                  'furniture_set_assembly_state',
                  'furniture_clarify',
                  'furniture_answer',
                ].includes(t.function.name),
              )
            : sizeOnly
              ? tools.filter((t) => t.function.name === 'furniture_resize')
              : narrowed
                ? tools.filter((t) =>
                    [
                      'furniture_build_casework',
                      'furniture_operations',
                      'furniture_clarify',
                    ].includes(t.function.name),
                  )
                : !input.current
                  ? tools.filter((t) =>
                      [
                        'furniture_apply',
                        'furniture_build_casework',
                        'furniture_bent_panel',
                        'furniture_clarify',
                        'furniture_answer',
                      ].includes(t.function.name),
                    )
                  : tools;
    // Read-only calls never change the scene. Once repeated lookups stop
    // contributing evidence, give the model the existing data and an edit decision.
    const decisionDue=repeatedReads>=2 || inspections>=16;
    const activeTools=availableTools.filter(t=>
      (!decisionDue||!lookupTools.has(t.function.name))&&(!readOnly||lookupTools.has(t.function.name)||['furniture_answer','furniture_clarify'].includes(t.function.name)));
    let msg;
    try {
      msg = await callWithReferences(
        () => call({
          messages,
          tools: activeTools,
          session,
          deadline,
          ...(requestedBatch && !fullTools ? { forceTool: 'furniture_edit_selection' } : {}),
        }, 'planning', newDesign ? 'split' : 'retry'),
        () => { userMessage.content = contents; },
      );
    } catch (error) {
      if (!isProviderOutputLimit(error) || !newDesign) throw error;
      report?.({
        stage: 'planning',
        title: 'Разделяю изделие на конструктивные узлы',
        detail: 'Каждый узел получит отдельный вызов модели и проверку размеров.',
      });
      const separate = await buildInParts(input, design, ctx, { notes, compact: compactSources });
      if (separate.kind === 'propose' && design) {
        const problems = checkReference(
          design,
          compileScene(separate.spec),
          separate.spec,
          Object.keys(locks).length > 0,
          confirmedCounts,
        );
        if (problems.length)
          throw modelError(
            'MODEL_INVALID',
            'Проверка конструкции по референсу: ' + problems.join(' '),
          );
      }
      return checked(separate);
    }
    const calls = msg?.tool_calls ?? [];
    try {
      if (calls.length !== 1) throw Error('Нужен один вызов мебельного инструмента.');
      const call = calls[0].function,
        args: unknown = JSON.parse(call.arguments);
      if(decisionDue && lookupTools.has(call.name))return { kind:'clarify',
        text:'Какую часть изделия нужно изменить? Можно назвать секцию, положение детали и нужный результат.' };
      const partialResize = call.name === 'furniture_resize' && cabinet.moduleId && cabinet.shelves.length &&
        cabinet.onlyParameters && !requestedBatch && Object.keys(cabinet.dimensions).length > 0;
      if (!activeTools.some((t) => t.function.name === call.name) && !partialResize)
        throw Error('Модель запросила операцию вне переданного контракта.');
      if (lookupTools.has(call.name)) {
        inspections++;
        const info =
          call.name === 'furniture_inspect'
            ? inspectForEdit(inspectScene(), editInspectQuerySchema.parse(args))
            : call.name === 'furniture_features' && input.current
              ? inspectFeatures(input.current, args)
              : editOperationInfo(args, input.current ? inspectScene() : undefined);
        if ('toolset' in info && info.toolset === 'construction') fullTools = true;
        report?.({
          stage: 'context',
          title:
            call.name === 'furniture_inspect'
              ? 'Прочитал объекты CAD-сцены'
              : call.name === 'furniture_features'
                ? 'Нашёл операции предыдущей редакции'
                : 'Проверил доступные операции',
          detail: 'total' in info ? 'Найдено записей: ' + info.total : undefined,
        });
        const content=JSON.stringify(info),key=call.name+'\n'+content;
        const repeated=seenLookupResults.has(key);
        repeatedReads=repeated?repeatedReads+1:0;
        seenLookupResults.add(key);
        messages.push(msg, {
          role: 'tool',
          tool_call_id: calls[0].id,
          content: repeated ? JSON.stringify({alreadyReturned:true,
            next:'Результат совпадает с предыдущим чтением. Используй уже полученные объекты и параметры, чтобы применить правку или задать один вопрос о недостающем выборе.'}) : content,
        });
        continue;
      }
      repeatedReads=0;
      if (call.name === 'furniture_edit_objects' || call.name === 'furniture_edit_selection') {
        if (!input.current) throw Error('Сначала создайте изделие.');
        report?.({ stage: 'validation', title: 'Проверяю правки и привязки деталей' });
        const patch =
          call.name === 'furniture_edit_selection'
            ? expandSelectionEdits(args)
            : editObjectsSchema.parse(
                compactHandleSchema && !fullTools ? compactHandleSchema.parse(args) : args,
              );
        return await runObjectPatch(patch);
      }
      if (call.name === 'furniture_resize') {
        if (!allowResize && (!cabinet.shelves.length || cabinet.otherAction || !cabinet.onlyParameters))
          throw modelError('MODEL_INVALID', 'В запросе есть операции за пределами габаритов. Передайте все изменения через furniture_edit_objects.');
        const operation = resize.parse(args),
          current = input.current?.modules.find((m) => m.id === operation.id);
        if (!current) throw Error('Выбери id существующего корпуса.');
        const dims = {
          width: operation.width ?? current.width,
          height: operation.height ?? current.height,
          depth: operation.depth ?? current.depth,
          ...locks,
        };
        if(scoped)return await runObjectPatch({operations:[{action:'setParameters',target:{kind:'module',id:operation.id},
          params:Object.fromEntries(Object.entries(dims).filter(([field])=>field in operation||field in locks))}]});
        if (
          dims.width === current.width &&
          dims.height === current.height &&
          dims.depth === current.depth
        ) {
          if (cabinet.changesShelves) throw modelError('MODEL_INVALID', 'Изменение должно также затронуть число полок. Используйте furniture_edit_objects.');
          return {
            kind: 'answer',
            text:
              'У корпуса уже заданы размеры ' +
              [dims.width, dims.height, dims.depth].join(' × ') +
              ' мм.',
          };
        }
        return await checked(apply(input, {
          modules: [{ id: operation.id, ...dims }],
          text:
            'Габариты корпуса (Ш × В × Г): ' +
            [dims.width, dims.height, dims.depth].join(' × ') +
            ' мм. Фурнитура и обработка пересчитаны по существующей спецификации.',
        }));
      }
      if (call.name === 'furniture_build_casework')
        return await checked(buildCasework(input, args, design));
      if (call.name === 'furniture_set_assembly_state') {
        const change = motion.parse(args),
          instance = input.current?.assemblies?.find((a) => a.id === change.id);
        if (!instance) throw Error('Сборка с таким id отсутствует в текущей редакции.');
        if(scoped)return await runObjectPatch({operations:[{action:'setParameters',target:{kind:'assembly',id:change.id},
          params:{configuration:change.configuration}}]});
        if (instance.configuration === change.configuration)
          return {
            kind: 'answer',
            text:
              change.configuration === 'open' ? 'Ящик уже выдвинут на 80 мм.' : 'Ящик уже закрыт.',
          };
        return await checked(apply(input, {
          assemblies: [change],
          text:
            change.configuration === 'open'
              ? 'Ящик выдвинут на 80 мм, промежуточные секции направляющих — на 40 мм.'
              : 'Ящик и подвижные секции направляющих возвращены в закрытое положение.',
        }));
      }
      if (call.name === 'furniture_bent_panel') {
        const p = bentPart.parse(args);
        return await checked(
          apply(
            input,
            {
              text:
                'Построена гнутая панель «' +
                p.name +
                '», наружный радиус ' +
                p.outerRadius +
                ' мм, угол ' +
                p.arcDegrees +
                '°.',
              panels: [
                {
                  id: p.id,
                  name: p.name,
                  plane: 'xy',
                  uSize: (p.outerRadius * p.arcDegrees * Math.PI) / 180,
                  vSize: p.height,
                  thickness: p.thickness,
                  role: 'front',
                  materialId: p.materialId,
                  x: p.centerX,
                  y: p.bottomY,
                  z: p.centerZ,
                  bend: {
                    outerRadius: p.outerRadius,
                    startDegrees: p.startDegrees,
                    arcDegrees: p.arcDegrees,
                  },
                },
              ],
            },
            design,
          ),
        );
      }
      if (call.name === 'furniture_apply') return await checked(apply(input, args, design));
      if (call.name === 'furniture_answer' && input.current?.modules.length && cabinet.shelves.length)
        verifyCabinetEdit(input.current, inspectScene(), input.current, cabinet);
      if (
        design?.wantsDesign &&
        (call.name === 'furniture_answer' || call.name === 'furniture_clarify')
      ) {
        const { text } = (call.name === 'furniture_clarify' ? clarification : reply).parse(args);
        if (
          design.allowScaleEstimate &&
          call.name === 'furniture_clarify' &&
          /размер|габарит|масштаб|ширин|высот|глубин|длин/i.test(text)
        )
          throw Error(
            'Заказчик разрешил оценить размеры. Построй параметрическую конструкцию по фото и запиши размерные допущения.',
          );
        if (
          call.name === 'furniture_answer' &&
          (!input.current ||
            checkReference(design, compileScene(input.current), input.current, false, confirmedCounts).length > 0 ||
            /не параметриз|невозмож|не могу|не поддержива|нельзя|не уме/i.test(text))
        )
          throw Error(
            'Проверь доступные мебельные операции: подвес задаётся отметкой Y, milling реальна, управляй раскладкой, профилями и ручками. При необходимости составь произвольную сборку из деталей.',
          );
      }
      if (scoped && call.name === 'furniture_answer')
        throw Error(
          'Указано выполненное изменение. Сначала примени подходящую CAD-операцию и проверь геометрию.',
        );
      if (call.name === 'furniture_answer' && !asksForInformation(input.text) && await hasTargetAppearance()) {
        if (input.current) return await verifyUnchangedAppearance(input.current, checked);
        throw Error('Для визуальной сверки целевого изображения сначала предложи конструкцию CAD.');
      }
      if (call.name === 'furniture_clarify') return { kind: 'clarify', ...clarification.parse(args) };
      if (call.name === 'furniture_answer') return { kind: 'answer', text: reply.parse(args).text };
      throw Error('Неизвестная операция.');
    } catch (e) {
      if (e instanceof AppearanceReviewError) throw e;
      if (
        e instanceof Error &&
        'code' in e &&
        /^(?:PROVIDER_|NEEDS_CONFIGURATION)/.test(String(e.code))
      )
        throw e;
      const reason = invalidMessage(e);
      report?.({
        stage: 'validation',
        title: 'Уточняю параметры после проверки геометрии',
        detail:
          e instanceof Error && 'code' in e && e.code === 'MODEL_INVALID'
            ? reason.slice(0, 200)
            : undefined,
      });
      if (++attempt >= 3)
        throw modelError(
          'MODEL_INVALID',
          'Не удалось построить предложенную конструкцию. ' + reason,
        );
      if (msg) {
        messages.push(msg);
        for (const call of calls)
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify({
              ok: false,
              reason,
              ...(e instanceof Error && 'expected' in e ? { expected: e.expected } : {}),
            }),
          });
      }
      messages.push({
        role: 'user',
        content:
          'Исправь реальные поля конструкции. Ещё раз вызови инструмент с полным исправлением исходной просьбы. ' +
          reason,
      });
    }
  }
  throw modelError('MODEL_INVALID', 'Не получен план изделия.');
}
