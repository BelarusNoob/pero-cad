import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SceneAuxiliaryObject } from './auxiliary-object.js';
import { coordinate, face, hole, id, millingSchema, planeSchema, quaternion, scalar, segment, size, title, vec2, vec3 } from './geometry-schema.js';
import { sceneEditSchema } from './scene-edits-schema.js';
export { millingSchema, planeSchema, vec2 } from './geometry-schema.js';
export const frontMillingSchema = z.object({
  count: z.number().int().min(1).max(12),
  inset: size,
  spacing: size,
  cornerRadius: z.number().min(0).max(500).default(0),
  face: face.default('min'),
  profile: z.array(vec2).min(3).max(32),
}).strict();
const fastenerSku = z.string().trim().min(1).max(120);
const runnerSchema = z.object({
  family: z.enum(['blum-movento', 'blum-tandem', 'generic']),
  brand: z.string().trim().min(1).max(40).optional(),
  nominalLength: size.min(180).max(900),
  travel: size.max(900).optional(),
  article: fastenerSku.optional(),
  sideStabilizer: z.boolean().default(false),
}).strict();
const drawerBoxSchema = z.object({
  materialId: id.optional(),
  bottomMaterialId: id.optional(),
  height: size.optional(),
  bottomInset: z.number().min(0).max(50).optional(),
  sideClearance: z.number().min(0.1).max(50).optional(),
  runner: runnerSchema.optional(),
}).strict();
const hangingSchema = z.object({
  family: z.literal('camar'),
  series: z.string().trim().min(1).max(40).default('807'),
  railSeries: z.string().trim().min(1).max(40).default('897'),
  article: fastenerSku.optional(),
}).strict();
const handleSchema = z.object({
  kind: z.enum(['bar', 'knob']).optional(),
  length: size.max(1200),
  centers: z.number().finite().min(0).max(1150),
  projection: size.max(150),
  barDiameter: size.max(100),
  section: z.enum(['round', 'rectangular']).default('round'),
  barDepth: size.max(50).optional(),
  postDiameter: size.max(100),
  screwDiameter: size.max(10).default(4.5),
  materialId: id.default('metal-brass'),
  orientation: z.enum(['horizontal', 'vertical']).default('horizontal'),
  xRatio: scalar.min(0).max(1).default(0.5),
  yRatio: scalar.min(0).max(1).default(0.5),
  article: fastenerSku.optional(),
}).strict();
const common = {
  id,
  name: title,
  x: coordinate.default(0),
  y: coordinate.default(0),
  z: coordinate.default(0),
};
export const assemblySchema = z
  .object({
    ...common,
    template: z.literal('round-drawer-430'),
    configuration: z.enum(['closed', 'open']).default('closed'),
    handlePlacement: z.enum(['original', 'centered']).optional(),
    finishes: z.record(id, id).optional(),
  })
  .strict();
export const moduleSchema = z
  .object({
    ...common,
    kitchenRow: z.object({ id, name: title, kind: z.enum(['lower','upper','tall','island']) }).strict().optional(),
    width: size.min(100),
    height: size.min(100),
    depth: size.min(60),
    yaw: z
      .union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
      .default(0),
    shelves: z.number().int().min(0).max(40).default(0),
    shelfFrontInset: z.number().finite().nonnegative().optional()
      .describe('Отступ полок от передней грани корпуса в мм. Ноль означает полную глубину.'),
    doors: z.number().int().min(0).max(12).default(0),
    drawers: z.number().int().min(0).max(12).default(0),
    drawerLayout: z.enum(['stacked', 'side-by-side']).optional(),
    drawerBox: drawerBoxSchema.optional(),
    partitions: z.number().int().min(0).max(12).default(0),
    shelfGrid: openShelvingSchema.optional(),
    frontMilling: frontMillingSchema.optional(),
    frontHandle: handleSchema.optional(),
    frontClearance: z.number().finite().min(0).max(150).optional(),
    sharedSides: z.object({left:z.boolean().optional(),right:z.boolean().optional()}).strict().optional()
      .describe('На указанной стороне корпус примыкает к боковине соседнего корпуса и использует её как опору.'),
    sharedTop: z.literal(true).optional().describe('Верх корпуса закрывает отдельная общая крышка. Боковины доходят до её нижней пласти.'),
    openCabinetShell: z.object({ left: z.boolean(), right: z.boolean() }).strict().optional()
      .describe('У корпуса открытый верх. Указанные боковины состоят из отдельных панелей нижних отсеков.'),
    frontCorners: z.object({ radiusMm: size.min(.01).max(3000), sides: z.array(z.enum(['left', 'right'])).min(1).max(2).optional(),
      sideRadiiMm: z.object({ left: size.min(.01).max(3000).optional(), right: size.min(.01).max(3000).optional() }).strict().optional(),
      sideWidthsMm: z.object({ left: size.optional(), right: size.optional() }).strict().optional()
        .describe('Минимальная ширина неподвижной щеки по видимому стыку, отдельно от радиуса её поворота.'),
      separateStock: z.literal(true).optional().describe('Переход составлен из явно заданных отдельных фасадной и боковой деталей.'),
      cheekMaterialId: id.optional() }).strict().optional()
      .describe('Радиус перехода неподвижного переднего обрамления к наружным боковинам в плоскости XZ.'),
    hingeSides: z.array(z.enum(['left', 'right'])).max(12).optional(),
    doorPullPositions: z.array(z.tuple([z.number().min(0).max(1),z.number().min(0).max(1)])).max(12).optional(),
    insetDoors: z.object({
      frameGap: size.min(.5).max(20),
      meetingGap: size.min(1).max(30),
      trim: z.object({width: size.min(.5).max(25), materialId: id}).strict().optional(),
    }).strict().optional().describe('Вкладные двери в открытом проёме корпуса. Зазоры заданы в мм, кант имеет собственный контур.'),
    doorAngle: scalar.min(5).max(170).optional(),
    topStyle: z.enum(['inset', 'overlap', 'cover-fronts']).optional(),
    edgeBanding: z.boolean().optional(),
    hanging: hangingSchema.optional(),
    plinth: z.number().finite().min(0).max(300).default(0),
    back: z.boolean().default(true),
    backThickness: z.number().finite().positive().optional()
      .describe('Толщина накладной задней стенки в мм. Не меняет толщину дна ящика.'),
    countertop: z.boolean().default(false),
    worktopThickness: size.max(150).optional(),
    worktopOpenings: z
      .array(
        z
          .object({
            x: z.number().nonnegative(),
            z: z.number().nonnegative(),
            width: size,
            depth: size,
            radius: z.number().min(0).max(500).default(0),
          })
          .strict(),
      )
      .max(12)
      .optional(),
    boardMaterial: id.default('board-oak'),
    frontMaterial: id.default('front-sage'),
    backMaterial: id.default('back-hdf'),
    edgeMaterial: id.default('edge-oak'),
    topMaterial: id.default('worktop-stone'),
    fittingsSchedule: z
      .object({
        joinery: z.boolean().optional().describe('true только при подтверждённой ведомости крепежа этого корпуса.'),
        hinges: z.boolean().optional().describe('true только при подтверждённой ведомости петель этого корпуса.'),
        runners: z.boolean().optional().describe('true только при подтверждённой ведомости направляющих этого корпуса.'),
      })
      .strict()
      .optional()
      .describe('Признаки подтверждённой комплектации. Нужны позиции fittings с точным moduleId. Без ведомости пропусти поле.'),
  })
  .strict();
export const freePanelSchema = z
  .object({
    ...common,
    plane: planeSchema,
    rotation: quaternion.optional(),
    groupId: id.optional(),
    uSize: size,
    vSize: size,
    thickness: size.max(150),
    materialId: id,
    role: z
      .enum([
        'shelf',
        'side',
        'front',
        'drawer-front',
        'partition',
        'back',
        'countertop',
        'fixed-fascia',
        'loose',
      ])
      .default('loose'),
    outline: z
      .enum(['rectangle', 'ellipse', 'rounded', 'custom'])
      .default('rectangle'),
    radius: z.number().finite().min(0).max(3000).default(0),
    bend: z
      .object({
        outerRadius: size,
        startDegrees: z.number().finite().min(-360).max(360),
        arcDegrees: z.number().finite().positive().lt(360,'Гиб панели требует дуги меньше 360° и раздельных торцов. Уточните место стыка или задайте отдельные сегменты.'),
      })
      .strict()
      .optional(),
    contours: z.array(z.array(segment).min(1).max(120)).max(24).optional(),
    band: z.boolean().default(false),
    edgeMaterial: id.default('edge-oak'),
    holes: z.array(hole).max(120).default([]),
    milling: z.array(millingSchema).max(24).optional(),
  })
  .strict();
const profileEnd=z.enum(['auto','square','x','y','z']).default('auto');
const profilePoint=z.tuple([coordinate,coordinate,coordinate]);
export const profileSchema=z.object({
  id,name:title,groupId:id.optional(),materialId:id,
  from:profilePoint,to:profilePoint,width:size,depth:size,endWidth:size.optional(),
  fromCut:profileEnd,toCut:profileEnd,normal:vec3.optional(),
  role:z.string().trim().min(1).max(60).default('brace'),
}).strict();
export type MemberProfile=z.infer<typeof profileSchema>;
export const freeSolidSchema = z.object({
  ...common,
  materialId: id,
  rotation: quaternion.optional(),
  groupId: id.optional(),
  role: z.string().trim().min(1).max(60).default('component'),
  sku: fastenerSku.optional(),
  geometry: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('extrusion'), height: size,
      contours: z.array(z.array(segment).min(1).max(120)).min(1).max(24),
    }).strict(),
    z.object({
      kind: z.literal('revolution'), height: size,
      bottomRadius: size, topRadius: size,
    }).strict(),
    z.object({
      kind: z.literal('turned'),
      profile: z.array(segment).min(1).max(120),
    }).strict(),
  ]),
}).strict();
export const freeGroupSchema = z.object({
  id, name: title, parentId: id.optional(), moduleId: id.optional(),
  properties: z.object({ PERO_OPENING_METHOD: title.optional(), PERO_HARDWARE_BRAND: title.optional(),
    PERO_MECHANISM_TYPE: z.enum(['drawer-slide', 'flap-horizontal']).optional() }).strict().optional(),
}).strict();
const partIds = z.array(z.string().trim().min(1).max(200)).min(1).max(200);
export const motionSchema = z.object({
  id, label: title, kind: z.enum(['door', 'drawer']),
  base: z.union([z.literal(0), z.literal(1)]).default(0),
  requiresOpen: z.array(z.string().trim().min(1).max(200)).optional(),
  tracks: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('slide'), partIds, offset: vec3 }).strict(),
    z.object({ type: z.literal('hinge'), partIds, axis: vec3, pivot: vec3,
      angleDegrees: scalar.min(-360).max(360),
    }).strict(),
  ])).min(1).max(12),
}).strict();
export const webSpecSchema = z
  .object({
    version: z.literal(1),
    name: title,
    modules: z.array(moduleSchema).max(80).default([]),
    panels: z.array(freePanelSchema).max(200).default([]),
    solids: z.array(freeSolidSchema).max(200).optional(),
    profiles:z.array(profileSchema).optional(),
    groups: z.array(freeGroupSchema).max(80).optional(),
    motions: z.array(motionSchema).max(100).optional(),
    assemblies: z.array(assemblySchema).max(8).optional(),
    objectEdits: z.array(sceneEditSchema).optional(),
    sharedRuns: z
      .array(
        z
          .object({
            id,
            name: title,
            kind: z.enum(['countertop', 'plinth']),
            moduleIds: z.array(id).min(2).max(40),
          })
          .strict(),
      )
      .max(80)
      .optional(),
    fittings: z
      .array(
        z
          .object({
            id,
            sku: z.string().trim().min(1).max(120),
            name: title,
            group: z.enum(['hardware', 'fastener']),
            quantity: z.number().int().positive().max(50000),
            moduleId: id.optional(),
          })
          .strict(),
      )
      .max(300)
      .optional(),
    assumptions: z.array(z.string().max(300)).max(20).default([]),
  })
  .strict();
export type WebSpec = z.infer<typeof webSpecSchema>;
export type Module = WebSpec['modules'][number];
type FittingGroup = NonNullable<WebSpec['fittings']>[number]['group'];

export function fittingGroupsByModule(fittings: WebSpec['fittings']): Map<string, Set<FittingGroup>> {
  const groups = new Map<string, Set<FittingGroup>>();
  for (const line of fittings ?? []) {
    if (!line.moduleId) continue;
    const linked = groups.get(line.moduleId) ?? new Set();
    linked.add(line.group);
    groups.set(line.moduleId, linked);
  }
  return groups;
}

export function confirmedFittingsSchedule(
  schedule: Module['fittingsSchedule'],
  groups?: ReadonlySet<FittingGroup>,
): Module['fittingsSchedule'] {
  if (!schedule) return schedule;
  const unconfirmedFasteners = !groups?.has('fastener') && (schedule.joinery || schedule.hinges);
  const unconfirmedRunners = !groups?.has('hardware') && schedule.runners;
  if (!unconfirmedFasteners && !unconfirmedRunners) return schedule;
  const confirmed = { ...schedule };
  if (unconfirmedFasteners) {
    if (confirmed.joinery === true) delete confirmed.joinery;
    if (confirmed.hinges === true) delete confirmed.hinges;
  }
  if (unconfirmedRunners) delete confirmed.runners;
  return Object.values(confirmed).some(value => value !== undefined) ? confirmed : undefined;
}

export function withoutUnconfirmedFittingFlags(spec: WebSpec): WebSpec {
  const groups = fittingGroupsByModule(spec.fittings);
  const modules = spec.modules.map(module => {
    const { fittingsSchedule, ...body } = module;
    const confirmed = confirmedFittingsSchedule(fittingsSchedule, groups.get(module.id));
    if (confirmed === fittingsSchedule) return module;
    return confirmed ? { ...body, fittingsSchedule: confirmed } : body;
  });
  return modules.some((module, index) => module !== spec.modules[index]) ? { ...spec, modules } : spec;
}

export type FreePanel = WebSpec['panels'][number];
export type FreeSolid = z.infer<typeof freeSolidSchema>;
export type Milling = z.infer<typeof millingSchema>;
export type Motion = z.infer<typeof motionSchema>;
export type MotionTrack = Motion['tracks'][number];
export type MotionWarning = {
  motionId: string;
  partId: string;
  againstId: string;
  at: number;
  message: string;
};
export type Vec2 = z.infer<typeof vec2>;
export type Vec3 = [number, number, number];
export type Plane = z.infer<typeof planeSchema>;
export type Segment = z.infer<typeof segment>;
export type Hole = z.infer<typeof hole>;
export type Edge = {
  contourIndex: number;
  segmentIndex: number;
  materialId: string;
  thickness: number;
  width: number;
  allowanceMm?: number;
  overhangMm?: number;
  cutIndex?: number;
  // Продольный припуск полосы кромки из OpenCutList.
  cutLengthIncreaseMm?: number;
};
export type Frame = {
  origin: Vec3;
  rotation: [number, number, number, number];
};
export type Group = {
  id: string;
  moduleId: string;
  name: string;
  parentId?: string;
  translation?: Vec3;
  properties?: Record<string, string>;
};
export type B3dExtrusionCaps = {
  lower: { slope: Vec2; offset: number };
  upper: { slope: Vec2; offset: number };
};
export type ExtrusionGeometry = Extract<FreeSolid['geometry'], { kind: 'extrusion' }> & {
  componentStarts?: number[];
};
export type Solid = {
  id: string;
  sourcePartId?: string;
  moduleId: string;
  groupId?: string;
  name: string;
  sourcePartNumber?: string;
  materialId: string;
  role?: string;
  sku?: string;
  min: Vec3;
  max: Vec3;
  frame: Frame;
  geometry: Exclude<FreeSolid['geometry'], { kind: 'extrusion' }> | ExtrusionGeometry;
  b3dExtrusionCaps?: B3dExtrusionCaps;
};
export type ScenePanel = {
  id: string;
  sourcePartId?: string;
  moduleId: string;
  name: string;
  sourcePartNumber?: string;
  materialId: string;
  role: string;
  plane: Plane;
  min: Vec3;
  max: Vec3;
  contours?: Segment[][];
  edges: Edge[];
  holes: Hole[];
  milling?: Milling[];
  bend?: {
    center: Vec2;
    outerRadius: number;
    thickness: number;
    startDegrees: number;
    arcDegrees: number;
  };
  groupId?: string;
  frame?: Frame & { width: number; height: number; thickness: number };
  openCutList?: { allowanceMm: Vec3; edgeDecrementMm: Vec2; grained: boolean };
};
export type PreviewPart = {
  id: string;
  moduleId: string;
  groupId?: string;
  name: string;
  materialId: string;
  min: Vec3;
  max: Vec3;
  role: 'component' | 'fastener';
  source?: 'b3d';
  primitive?: 'lines';
  appearanceEditable: boolean;
};
export type Material = {
  id: string;
  name: string;
  kind: 'board' | 'front' | 'back' | 'edge' | 'metal' | 'finish' | 'component';
  color: string;
  thickness: number;
  unit: 'м²' | 'м' | 'шт';
  stockForm?: 'linear-profile' | 'turned-blank';
  stockWidth?: number;
  /** Identification from the manufacturer's catalogue. An estimate still needs a separate supplier rate. */
  product?: { manufacturer: string; decor: string; article: string; collection?: string; source?: string };
  appearanceEstimate?: boolean;
  thicknessEstimate?: boolean;
  doubleSided?: true;
  panelLayers?: { core: string; front: string; back: string };
  /** Preview PBR parameter, not a measured gloss coefficient. */
  roughness?: number;
  /** A per-object finish keeps the procurement identity of the source material. */
  baseMaterialId?: string;
  sourceMaterialId?: string;
  texture?: {image:string;rotationDeg?:number;scaleMm?:number;scaleMmY?:number};
};
/** Авторский размер в мировых осях сцены, в миллиметрах. */
export type AuthoredDimension = {
  id: string;
  source: 'skp' | 'b3d';
  kind: 'linear' | 'radius' | 'diameter';
  start: Vec3;
  end: Vec3;
  lineStart: Vec3;
  lineEnd: Vec3;
  valueMm: number;
  label?: string;
  labelPosition?: Vec3;
};
/** Видимая сторона сохранённого сечения удовлетворяет dot(normal, xyzMm) + constantMm >= 0. */
export type SectionPlane = {
  normal: Vec3;
  constantMm: number;
  lineColor: string;
  lineWidthPx: number;
  fillColor?: string;
};
export type Scene = {
  referenceView?: { direction: Vec3; flipDepth: boolean; perspectiveOnly?: true };
  sectionPlane?: SectionPlane;
  groupSectionPlanes?: (SectionPlane & { groupId: string })[];
  units: 'mm';
  name: string;
  modules: { id: string; name: string }[];
  materials: Material[];
  panels: ScenePanel[];
  bounds: { min: Vec3; max: Vec3 };
  groups?: Group[];
  solids?: Solid[];
  previewParts?: PreviewPart[];
  motions?: Motion[];
  motionWarnings?: MotionWarning[];
  estimatedMotionIds?: string[];
  authoredDimensions?: AuthoredDimension[];
  auxiliaryObjects?: SceneAuxiliaryObject[];
  /** Число экземпляров крепежа B3D, для которых в документе не подтверждена геометрия. */
  unresolvedB3dFasteners?: number;
  unresolvedB3dBendThickness?: number;
  unresolvedB3dSweepBodies?: number;
  unresolvedB3dSectionFill?: number;
  importWarnings?: { partId: string; code: 'UNSUPPORTED_B3D_MACHINING' | 'UNSUPPORTED_B3D_EDGE_TREATMENTS'; count: number }[];
};

const materials: Material[] = [
  { id:'component-island-screen-light',name:'Светлая панель над столешницей, материал по согласованию',kind:'component',
    color:'#d9d2c7',roughness:.62,thickness:0,unit:'шт',appearanceEstimate:true },
  { id:'component-kitchen-faucet-dark',name:'Смеситель тёмный, модель и отделка по согласованию',kind:'component',
    color:'#302b28',roughness:.30,thickness:0,unit:'шт',appearanceEstimate:true },
  { id:'board-graphite-16-sketch',name:'ЛДСП графитовая 16 мм, декор по эскизу',kind:'board',
    color:'#313733',thickness:16,unit:'м²',appearanceEstimate:true },
  { id:'edge-graphite-sketch',name:'Кромка графитовая 1 мм, декор по эскизу',kind:'edge',
    color:'#313733',thickness:1,unit:'м',appearanceEstimate:true },
  { id:'component-cabinet-door-trim',name:'Декоративный кант створки, профиль по эскизу',kind:'component',
    color:'#353c36',thickness:0,unit:'м²',appearanceEstimate:true },
  { id:'component-cutlery-insert',name:'Вкладыш для столовых приборов',kind:'component',
    color:'#777770',thickness:0,unit:'шт',appearanceEstimate:true },
  { id:'component-drawer-drying-rack',name:'Сушка нижнего крепления',kind:'component',
    color:'#a8afb2',thickness:0,unit:'шт',appearanceEstimate:true },
  { id:'component-kitchen-waste-bin',name:'Съёмное мусорное ведро',kind:'component',
    color:'#474948',thickness:0,unit:'шт',appearanceEstimate:true },
  { id:'board-egger-light-18-sketch',name:'ЛДСП EGGER 18 мм, декор и толщина эскизные',kind:'board',
    color:'#e5ded3',thickness:18,unit:'м²',appearanceEstimate:true,thicknessEstimate:true },
  { id:'worktop-avant-5800-travertin-supp-20-sketch',name:'Кварцевый агломерат AVANT 5800 «Травертин Супп»',kind:'board',
    color:'#ddd0be',thickness:20,unit:'м²',appearanceEstimate:true,thicknessEstimate:true,
    texture:{image:'light-travertine-grain',scaleMm:1200,rotationDeg:0},
    product:{manufacturer:'AVANT',article:'5800',decor:'Травертин Супп'} },
  { id:'component-caster-tread',name:'Колесо роликовой опоры, чёрный полимер',kind:'component',
    color:'#28282a',thickness:0,unit:'шт',appearanceEstimate:true },
  { id:'component-caster-housing',name:'Кожух роликовой опоры, чёрный полимер',kind:'component',
    color:'#1f2023',thickness:0,unit:'шт',appearanceEstimate:true },
  { id:'component-tonal-pull',name:'Накладная ручка в тон фасада, материал по согласованию',kind:'component',
    color:'#cfc3b4',thickness:0,unit:'шт',appearanceEstimate:true },
  { id:'component-wood-pull',name:'Деревянная ручка, порода и артикул по согласованию',kind:'component',
    color:'#805e48',thickness:0,unit:'шт',appearanceEstimate:true },
  { id:'profile-veneered-custom',name:'Профиль с натуральным шпоном и тонировкой, основа по согласованию',kind:'component',
    color:'#805e48',thickness:0,unit:'м',stockForm:'linear-profile' },
  { id:'profile-laminated-custom',name:'Профиль с ламинированной отделкой, сечение по детали',kind:'component',
    color:'#a18b72',thickness:0,unit:'м',stockForm:'linear-profile' },
  { id:'profile-solid-wood-custom',name:'Деревянный профиль из массива, порода по согласованию',kind:'component',
    color:'#927660',thickness:0,unit:'м',stockForm:'linear-profile' },
  { id:'turned-wood-custom',name:'Точёная деревянная вставка, порода по согласованию',kind:'component',
    color:'#805e48',thickness:0,unit:'шт',stockForm:'turned-blank' },
  { id: 'board-egger-u702-st9-16', name: 'ЛДСП EGGER U702 ST9 Кашемир серый 16 мм', kind: 'board',
    color: '#b8ada1', thickness: 16, unit: 'м²' },
  { id: 'board-egger-h3157-st12-16', name: 'ЛДСП EGGER H3157 ST12 Дуб Виченца 16 мм', kind: 'board',
    color: '#c9ac83', thickness: 16, unit: 'м²', texture: { image: 'pale-oak-grain', scaleMm: 700 } },
  { id: 'front-eterno-symphony-etw01', name: 'МДФ IDM Eterno Symphony ETW01 18 мм', kind: 'front',
    color: '#d7c9b9', thickness: 18, unit: 'м²', roughness: .86, appearanceEstimate: true, thicknessEstimate: true,
    product: { manufacturer: 'IDM Eterno', decor: 'Symphony', article: 'ETW01', collection: 'Wood-1', source: 'https://idm-eterno.ru/designs/symphony' } },
  { id: 'board-wood-light-preview-16', name: 'ЛДСП, светлый древесный декор · 16 мм эскизно', kind: 'board',
    color: '#cdbca5', thickness: 16, unit: 'м²', roughness: .79, appearanceEstimate: true, thicknessEstimate: true,
    texture: { image: 'pale-oak-grain', scaleMm: 700 } },
  { id: 'board-beige-matte-preview-16', name: 'ЛДСП, однотонный тёплый бежевый · 16 мм эскизно', kind: 'board',
    color: '#c7b9a6', thickness: 16, unit: 'м²', roughness: .87, appearanceEstimate: true, thicknessEstimate: true },
  { id: 'front-beige-matte-preview-18', name: 'МДФ, бежевый матовый · 18 мм эскизно', kind: 'front',
    color: '#d7c9b9', thickness: 18, unit: 'м²', roughness: .86, appearanceEstimate: true, thicknessEstimate: true },
  { id: 'edge-beige-matte-preview', name: 'Кромка тёплая бежевая · 1 мм эскизно', kind: 'edge',
    color: '#cfc0ad', thickness: 1, unit: 'м', roughness: .86, appearanceEstimate: true, thicknessEstimate: true },
  { id: 'edge-wood-light-preview', name: 'Кромка светлая древесная · 1 мм эскизно', kind: 'edge',
    color: '#c7b095', thickness: 1, unit: 'м', roughness: .8, appearanceEstimate: true, thicknessEstimate: true },
  { id: 'front-mirror-silver-4', name: 'Зеркало серебряное 4 мм', kind: 'front',
    color: '#edeeee', thickness: 4, unit: 'м²' },
  { id: 'front-oak-pale-19', name: 'МДФ 19 мм, светлый выбеленный дубовый шпон', kind: 'front',
    color:'#d7c3ad', thickness:19,unit:'м²',texture:{image:'pale-oak-grain',scaleMm:600} },
  { id: 'board-oak-pale-18', name: 'Дубовый декор светлый, плита 18 мм', kind:'board',
    color:'#d7c3ad',thickness:18,unit:'м²',texture:{image:'pale-oak-grain',scaleMm:600} },
  { id:'back-oak-pale-3',name:'Задняя стенка 3 мм, светлый дубовый декор',kind:'back',color:'#d3bfa9',thickness:3,unit:'м²',texture:{image:'pale-oak-grain',scaleMm:600} },
  { id:'edge-oak-pale',name:'Кромка ABS Выбеленный дуб 1 мм',kind:'edge',color:'#d4bfaa',thickness:1,unit:'м' },
  { id:'front-glass-bronze-6',name:'Стекло тёплая бронза 6 мм',kind:'front',color:'#a67856',thickness:6,unit:'м²' },
  { id:'metal-bronze-satin',name:'Тонкий алюминиевый профиль, сатинированная бронза',kind:'metal',color:'#987356',thickness:0,unit:'м²' },
  { id: 'board-light-laminate-18', name: 'ЛДСП светлая 18 мм', kind: 'board',
    color: '#e5ded3', thickness: 18, unit: 'м²' },
  { id: 'front-oak-veneer-19', name: 'МДФ 19 мм, двусторонний натуральный дубовый шпон', kind: 'front',
    color: '#c5a083', thickness: 19, unit: 'м²' },
  { id: 'front-oak-veneered-mdf-19-sketch', name: 'МДФ, двусторонний натуральный шпон дуба · 19 мм эскизно', kind: 'front',
    color: '#d7c3ad', thickness: 19, unit: 'м²', texture: {image:'pale-oak-grain', scaleMm:600},
    panelLayers: {core:'mdf', front:'natural-oak-veneer', back:'natural-oak-veneer'},
    appearanceEstimate: true, thicknessEstimate: true },
  { id: 'front-glass-graphite-6', name: 'Стекло графитовое 6 мм', kind: 'front',
    color: '#545b62', thickness: 6, unit: 'м²' },
  { id: 'front-glass-clear-6', name: 'Стекло прозрачное 6 мм', kind: 'front',
    color: '#e5edf0', thickness: 6, unit: 'м²' },
  { id: 'metal-aluminum-graphite', name: 'Алюминиевый профиль, графит', kind: 'metal',
    color: '#424044', thickness: 0, unit: 'м²' },
  { id: 'metal-stainless', name: 'Нержавеющая сталь', kind: 'metal',
    color: '#a8acaf', thickness: 0, unit: 'м²' },
  { id: 'component-appliance-dark', name: 'Установочный объём техники, тёмный', kind: 'component',
    color: '#222528', thickness: 0, unit: 'м²' },
  { id: 'component-appliance-glass', name: 'Тёмное стекло бытового прибора', kind: 'component',
    color: '#353d40', thickness: 0, unit: 'м²' },
  { id: 'component-light-diffuser', name: 'Светорассеиватель LED', kind: 'component',
    color: '#fce1b0', thickness: 0, unit: 'м²' },
  { id: 'component-light-ring', name: 'Кольцевой светорассеиватель', kind: 'component',
    color: '#fff5df', thickness: 0, unit: 'шт', appearanceEstimate: true },
  { id: 'component-light-housing', name: 'Корпус врезного светильника, материал по согласованию', kind: 'component',
    color: '#37312b', thickness: 0, unit: 'шт', roughness: .7, appearanceEstimate: true },
  { id: 'component-upholstery-neutral', name: 'Мягкое сиденье, обивка и наполнение по согласованию', kind: 'component',
    color: '#8d8579', thickness: 0, unit: 'м²' },
  { id: 'worktop-quartz-light-20', name: 'Кварцевый агломерат светлый 20 мм', kind: 'board',
    color: '#ddd1bf', thickness: 20, unit: 'м²' },
  { id: 'worktop-quartz-travertine-light-20', name: 'Кварцевый агломерат «Светлый травертин» 20 мм', kind: 'board',
    color: '#ddd0be', thickness: 20, unit: 'м²', texture: { image: 'light-travertine-grain', scaleMm: 1200, rotationDeg: 0 } },
  { id: 'worktop-quartz-light', name: 'Кварцевый агломерат светлый, по толщине детали', kind: 'board',
    color: '#ddd1bf', thickness: 20, unit: 'м²' },
  { id: 'worktop-wood-finish-sketch', name: 'Столешница, тёмная древесная отделка по толщине детали', kind: 'component',
    color: '#4a3d31', thickness: 0, unit: 'м²', roughness: .79, texture: { image: 'oak-veneer', scaleMm: 390 },
    appearanceEstimate: true, thicknessEstimate: true },
  { id: 'board-enamel-ivory', name: 'МДФ 18 мм, тёплая белая эмаль', kind: 'board',
    color: '#dfd5c9', thickness: 18, unit: 'м²' },
  { id: 'board-enamel-white', name: 'МДФ 18 мм, белая эмаль', kind: 'board',
    color: '#f1eeea', thickness: 18, unit: 'м²' },
  { id: 'front-enamel-ivory', name: 'МДФ 22 мм, тёплая белая эмаль', kind: 'front',
    color: '#dfd5c9', thickness: 22, unit: 'м²' },
  { id: 'front-enamel-white', name: 'МДФ 22 мм, белая эмаль', kind: 'front',
    color: '#f1eeea', thickness: 22, unit: 'м²' },
  { id: 'board-plain-white-15', name: 'ЛДСП однотонная белая 15 мм', kind: 'board',
    color: '#ece9e1', thickness: 15, unit: 'м²' },
  { id: 'metal-brass', name: 'Сатинированная латунь', kind: 'metal',
    color: '#ba9160', thickness: 0, unit: 'м²' },
  { id: 'metal-zinc', name: 'Оцинкованная сталь фурнитуры', kind: 'metal',
    color: '#a7a5a0', thickness: 0, unit: 'м²' },
  {
    id: 'board-oak',
    name: 'ЛДСП Дуб натуральный 16 мм',
    kind: 'board',
    color: '#bc9974',
    thickness: 16,
    unit: 'м²',
  },
  {
    id: 'board-white',
    name: 'ЛДСП Белый 16 мм',
    kind: 'board',
    color: '#e7e3da',
    thickness: 16,
    unit: 'м²',
  },
  {
    id: 'board-graphite',
    name: 'ЛДСП Графит 18 мм',
    kind: 'board',
    color: '#535859',
    thickness: 18,
    unit: 'м²',
  },
  {
    id: 'front-sage',
    name: 'МДФ Шалфей 18 мм',
    kind: 'front',
    color: '#97a28c',
    thickness: 18,
    unit: 'м²',
  },
  {
    id: 'front-oak',
    name: 'МДФ Дуб 18 мм',
    kind: 'front',
    color: '#bf9770',
    thickness: 18,
    unit: 'м²',
  },
  {
    id: 'front-ivory',
    name: 'МДФ Слоновая кость 18 мм',
    kind: 'front',
    color: '#e7dfd1',
    thickness: 18,
    unit: 'м²',
  },
  {
    id: 'front-graphite',
    name: 'МДФ Антрацит 18 мм',
    kind: 'front',
    color: '#515756',
    thickness: 18,
    unit: 'м²',
  },
  {
    id: 'back-hdf',
    name: 'ХДФ натуральная 3 мм',
    kind: 'back',
    color: '#b29879',
    thickness: 3,
    unit: 'м²',
  },
  {
    id: 'back-white',
    name: 'ХДФ белая 3 мм',
    kind: 'back',
    color: '#eeebe2',
    thickness: 3,
    unit: 'м²',
  },
  {
    id: 'worktop-stone',
    name: 'Столешница Камень 38 мм, заготовка 650',
    kind: 'board',
    color: '#85867e',
    thickness: 38,
    unit: 'м',
    stockWidth: 650,
  },
  {
    id: 'worktop-oak',
    name: 'Столешница Дуб 38 мм, заготовка 650',
    kind: 'board',
    color: '#ae8763',
    thickness: 38,
    unit: 'м',
    stockWidth: 650,
  },
  {
    id: 'edge-oak',
    name: 'Кромка ABS Дуб 1 мм',
    kind: 'edge',
    color: '#a98765',
    thickness: 1,
    unit: 'м',
  },
  {
    id: 'edge-white',
    name: 'Кромка ABS Белая 1 мм',
    kind: 'edge',
    color: '#e7e3da',
    thickness: 1,
    unit: 'м',
  },
  {
    id: 'edge-oak-2',
    name: 'Кромка ABS Дуб 2 мм',
    kind: 'edge',
    color: '#a98765',
    thickness: 2,
    unit: 'м',
  },
  {
    id: 'edge-white-2',
    name: 'Кромка ABS Белая 2 мм',
    kind: 'edge',
    color: '#e7e3da',
    thickness: 2,
    unit: 'м',
  },
];
// These are finishes of the verified assembly. Its parts have individual thicknesses.
const tones: { source: string; option: Material }[] = [
  {
    source: 'oak',
    option: {
      id: 'reference-oak',
      name: 'Дуб натуральный',
      kind: 'front',
      color: '#92704a',
      unit: 'м²',
      thickness: 0,
    },
  },
  {
    source: 'oak',
    option: {
      id: 'tone-oak-smoked',
      name: 'Дуб дымчатый',
      kind: 'front',
      color: '#654b36',
      unit: 'м²',
      thickness: 0,
    },
  },
  {
    source: 'steel',
    option: {
      id: 'reference-steel',
      name: 'Сталь графитовая',
      kind: 'metal',
      color: '#1b1b1c',
      unit: 'м²',
      thickness: 0,
    },
  },
  {
    source: 'steel',
    option: {
      id: 'tone-steel-satin',
      name: 'Сталь сатинированная',
      kind: 'metal',
      color: '#858a8e',
      unit: 'м²',
      thickness: 0,
    },
  },
  {
    source: 'leather',
    option: {
      id: 'reference-leather',
      name: 'Кожа тёмная',
      kind: 'finish',
      color: '#1d1b19',
      unit: 'м²',
      thickness: 0,
    },
  },
  {
    source: 'leather',
    option: {
      id: 'tone-leather-cognac',
      name: 'Кожа коньячная',
      kind: 'finish',
      color: '#975b38',
      unit: 'м²',
      thickness: 0,
    },
  },
];
export function materialOptions(): Material[] {
  return materials.map((m) => ({ ...m }));
}
export function finishOptions(): Material[] {
  return tones.map((t) => ({ ...t.option }));
}

const customEdgeId = /^(edge-(?:oak|white))-custom-([0-9]+(?:p[0-9]+)?(?:e-?[0-9]+)?)$/;
const catalogEdgeId = /^(edge-(?:oak|white))(?:-2)?$/;

export function resolveEdgeMaterial(
  requestedId: string,
  thicknessMm: number,
  sceneMaterials: readonly Material[] = [],
): Material {
  if (!Number.isFinite(thicknessMm) || thicknessMm <= 0)
    throw modelError('MODEL_INVALID', 'Толщина кромки должна быть положительным числом.');
  const family = catalogEdgeId.exec(requestedId)?.[1] ?? customEdgeId.exec(requestedId)?.[1];
  if (family && (thicknessMm === 1 || thicknessMm === 2))
    return materials.find(({ id }) => id === (thicknessMm === 1 ? family : family + '-2'))!;
  const source = family ? materials.find(({ id }) => id === family) :
    sceneMaterials.find(({ id }) => id === requestedId) ?? materials.find(({ id }) => id === requestedId);
  if (source?.kind !== 'edge')
    throw modelError('MODEL_INVALID', 'В каталоге кромок отсутствует материал: ' + requestedId);
  if (!family && source.thickness === thicknessMm) return source;

  const slug = String(thicknessMm).replace('.', 'p');
  const id = family ? family + '-custom-' + slug :
    'edge-custom-' + createHash('sha256').update(JSON.stringify([source.id, thicknessMm])).digest('hex').slice(0, 32);
  const decor = source.name.replace(/\s+[0-9]+(?:[.,][0-9]+)?\s*(?:мм|mm)\s*$/iu, '');
  const { baseMaterialId: _base, ...physical } = source;
  return {
    ...physical, id, name: `${decor} ${String(thicknessMm).replace('.', ',')} мм`,
    thickness: thicknessMm, unit: 'м',
  };
}

const backVariant=/^(back-(?:hdf|white))-custom-(\d+(?:p\d)?)$/u;

export function resolveBackMaterial(id:string,thicknessMm?:number):Material {
  const family=backVariant.exec(id)?.[1]??id;
  const base=materials.find(m=>m.id===family);
  if(base?.kind!=='back')throw modelError('MODEL_INVALID','Проверьте материал задней стенки.');
  if(thicknessMm===undefined)return material(id);
  const thickness=Math.round(thicknessMm*10)/10;
  if(!Number.isFinite(thickness)||thickness<=0)
    throw modelError('MODEL_INVALID','Укажите положительную толщину задней стенки с точностью 0,1 мм.');
  if(thickness===base.thickness)return base;
  const name=base.name.replace(/\s+[\d.,]+ мм$/u,'')+' '+String(thickness).replace('.',',')+' мм';
  return {...base,id:family+'-custom-'+String(thickness).replace('.','p'),name,thickness};
}

export function material(id: string): Material {
  const found = materials.find((m) => m.id === id);
  if (found) return found;
  const back=backVariant.exec(id);
  if(back){
    const resolved=resolveBackMaterial(back[1],Number(back[2].replace('p','.')));
    if(resolved.id===id)return resolved;
  }
  const custom = customEdgeId.exec(id);
  if (custom) {
    const resolved = resolveEdgeMaterial(custom[1], Number(custom[2].replace('p', '.')));
    if (resolved.id === id) return resolved;
  }
  throw modelError('MODEL_INVALID', 'Материал отсутствует в каталоге: ' + id);
}
export function modelError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}
export function changeWebMaterial(
  input: WebSpec,
  fromId: string,
  toId: string,
  currentScene?: Scene,
): WebSpec {
  const spec = webSpecSchema.parse(input);
  const currentMaterials = new Map(currentScene?.materials.map((entry) => [entry.id, entry]));
  const selected = currentMaterials.get(fromId);
  const appearance = selected?.baseMaterialId ? selected : undefined;
  if (fromId.startsWith('appearance-') && !appearance)
    throw modelError('MATERIAL_INVALID', 'Выбранное оформление отсутствует в актуальной редакции.');
  const baseId = appearance?.baseMaterialId ?? fromId;
  const sourceTone = tones.find((entry) => entry.option.id === baseId);
  const targetTone = tones.find((entry) => entry.option.id === toId);
  if (sourceTone && sourceTone.source !== targetTone?.source) {
    throw modelError(
      'MATERIAL_INVALID',
      'Для этой сборки выберите совместимую отделку того же материала.',
    );
  }
  const from = sourceTone?.option ?? (selected?.kind === 'edge' ? selected : material(baseId));
  const to = sourceTone ? targetTone!.option : material(toId);
  if (from.kind !== to.kind || from.unit !== to.unit || from.stockForm !== to.stockForm) {
    throw modelError(
      'MODEL_INVALID',
      'Выберите материал того же назначения и единицы закупки.',
    );
  }

  type Edit = NonNullable<WebSpec['objectEdits']>[number];

  if (appearance && currentScene) {
    if (baseId === toId)
      throw modelError('MATERIAL_INVALID', 'Выберите другой исходный материал.');
    const affected = [...currentScene.panels, ...(currentScene.solids ?? [])]
      .filter((part) => part.materialId === fromId);
    if (!affected.length)
      throw modelError(
        'MATERIAL_INVALID',
        'Выбранное оформление отсутствует на деталях актуальной редакции.',
      );
    const parents = new Map((currentScene.groups ?? []).map(({ id, parentId }) => [id, parentId]));
    const history = spec.objectEdits ?? [];
    const replacements: Edit[] = [];
    for (const part of affected) {
      const groups = new Set<string>();
      for (let id = part.groupId; id && !groups.has(id); id = parents.get(id)) groups.add(id);
      let color: string | undefined;
      let texture: Material['texture'];
      for (const edit of history) {
        if (edit.action !== 'setAppearance' && edit.action !== 'setMaterial') continue;
        const { kind, id } = edit.target;
        const applies = kind === 'part' ? id === part.id
          : kind === 'module' ? id === part.moduleId : groups.has(id);
        if (!applies) continue;
        if (edit.action === 'setMaterial') {
          const assigned = currentMaterials.get(edit.materialId);
          color = assigned?.baseMaterialId ? assigned.color : undefined;
          texture = assigned?.baseMaterialId ? assigned.texture : undefined;
        } else {
          color = edit.color ?? color;
          texture = edit.texture ?? texture;
        }
      }
      if (!color && !texture) {
        color = appearance.color !== from.color ? appearance.color : undefined;
        texture = appearance.texture;
      }
      const target = { kind: 'part' as const, id: part.id };
      replacements.push({ action: 'setMaterial', target, materialId: toId });
      if (color || texture) replacements.push({ action: 'setAppearance', target, color, texture });
    }
    spec.objectEdits = [...history, ...replacements];
    return spec;
  }

  let changed = false;
  if (spec.objectEdits) {
    spec.objectEdits = spec.objectEdits.flatMap((edit): Edit[] => {
      if (edit.action === 'setMaterial') {
        if (edit.materialId === fromId) {
          changed = true;
          return [{ ...edit, materialId: toId }];
        }
        const assigned = currentMaterials.get(edit.materialId);
        if (assigned?.baseMaterialId === fromId) {
          changed = true;
          return [
            { ...edit, materialId: toId },
            { action: 'setAppearance', target: edit.target, color: assigned.color, texture: assigned.texture },
          ];
        }
      } else if (edit.action === 'setEdge' && edit.edge && from.kind === 'edge') {
        const edge = edit.edge;
        const actual = resolveEdgeMaterial(edge.materialId, edge.thickness, currentScene?.materials);
        const legacy = actual.id !== fromId && edge.materialId === fromId && (!currentScene ||
          currentScene.panels.find(({ id }) => id === edit.target.id)?.edges.some((stored) =>
            stored.materialId === fromId && stored.thickness === edge.thickness));
        if (actual.id === fromId || legacy) {
          changed = true;
          const thickness = legacy && from.thickness === to.thickness ? edge.thickness : to.thickness;
          const replacement = resolveEdgeMaterial(toId, thickness);
          return [{ ...edit, edge: { ...edge, materialId: replacement.id, thickness: replacement.thickness } }];
        }
      }
      return [edit];
    });
  }

  if (sourceTone) {
    for (const instance of spec.assemblies ?? []) {
      const original = 'reference-' + sourceTone.source,
        previous = instance.finishes?.[sourceTone.source] ?? original;
      if (previous === fromId) {
        instance.finishes = { ...instance.finishes };
        if (toId === original) delete instance.finishes[sourceTone.source];
        else instance.finishes[sourceTone.source] = toId;
        changed = true;
      }
    }
    if (!changed)
      throw modelError(
        'MATERIAL_INVALID',
        'В текущей редакции эта отделка отсутствует.',
      );
    return spec;
  }
  for (const m of spec.modules)
    for (const key of [
      'boardMaterial',
      'backMaterial',
      'frontMaterial',
      'edgeMaterial',
      'topMaterial',
    ] as const) {
      if (m[key] === fromId) {
        m[key] = toId;
        changed = true;
      }
    }
  for (const p of spec.panels) {
    if (p.materialId === fromId) {
      p.materialId = toId;
      p.thickness = to.thickness;
      changed = true;
    }
    if (p.edgeMaterial === fromId) {
      p.edgeMaterial = toId;
      changed = true;
    }
  }
  for (const m of spec.modules) {
    if (m.drawerBox?.materialId === fromId) {
      m.drawerBox.materialId = toId;
      changed = true;
    }
    if (m.drawerBox?.bottomMaterialId === fromId) {
      m.drawerBox.bottomMaterialId = toId;
      changed = true;
    }
    if (m.frontHandle?.materialId === fromId) {
      m.frontHandle.materialId = toId;
      changed = true;
    }
  }
  for (const solid of spec.solids ?? []) {
    if (solid.materialId === fromId) {
      solid.materialId = toId;
      changed = true;
    }
  }
  if (!changed)
    throw modelError(
      'MODEL_INVALID',
      'Исходный материал отсутствует в выбранной редакции.',
    );
  return spec;
}
export function demoWebSpec(): WebSpec {
  return webSpecSchema.parse({
    version: 1,
    name: 'Угловая кухня с колонной',
    modules: [
      {
        id: 'sink',
        name: 'Тумба под мойку',
        width: 900,
        height: 860,
        depth: 580,
        doors: 2,
        plinth: 100,
        countertop: true,
        worktopOpenings: [
          { x: 170, z: 90, width: 540, depth: 390, radius: 25 },
        ],
      },
      {
        id: 'drawers',
        name: 'Тумба с тремя ящиками',
        x: 900,
        width: 650,
        height: 860,
        depth: 580,
        drawers: 3,
        plinth: 100,
        countertop: true,
      },
      {
        id: 'base',
        name: 'Тумба под варочную панель',
        x: 1550,
        width: 600,
        height: 860,
        depth: 580,
        doors: 1,
        shelves: 1,
        plinth: 100,
        countertop: true,
        worktopOpenings: [{ x: 24, z: 46, width: 552, depth: 475, radius: 6 }],
      },
      {
        id: 'column',
        name: 'Высокая колонна',
        x: 2150,
        width: 600,
        height: 2350,
        depth: 580,
        doors: 2,
        shelves: 4,
        plinth: 100,
        frontMaterial: 'front-oak',
      },
      {
        id: 'return-a',
        name: 'Тумба на левом плече',
        x: 580,
        z: -600,
        yaw: 270,
        width: 600,
        height: 860,
        depth: 580,
        doors: 1,
        plinth: 100,
        countertop: true,
      },
      {
        id: 'return-b',
        name: 'Левые ящики',
        x: 580,
        z: -1150,
        yaw: 270,
        width: 550,
        height: 860,
        depth: 580,
        drawers: 2,
        plinth: 100,
        countertop: true,
      },
      {
        id: 'upper-a',
        name: 'Верхний шкаф слева',
        y: 1490,
        z: 245,
        width: 900,
        height: 860,
        depth: 335,
        doors: 2,
        shelves: 2,
        frontMaterial: 'front-ivory',
      },
      {
        id: 'upper-b',
        name: 'Открытый верхний модуль',
        x: 900,
        y: 1490,
        z: 245,
        width: 650,
        height: 860,
        depth: 335,
        shelves: 2,
      },
      {
        id: 'upper-c',
        name: 'Верхний шкаф справа',
        x: 1550,
        y: 1490,
        z: 245,
        width: 600,
        height: 860,
        depth: 335,
        doors: 1,
        shelves: 2,
        frontMaterial: 'front-ivory',
      },
    ],
    panels: [],
    assumptions: [],
    sharedRuns: [
      {
        id: 'worktop-main',
        name: 'Столешница основной линии',
        kind: 'countertop',
        moduleIds: ['sink', 'drawers', 'base'],
      },
      {
        id: 'worktop-left',
        name: 'Столешница левого плеча',
        kind: 'countertop',
        moduleIds: ['return-a', 'return-b'],
      },
      {
        id: 'plinth-main',
        name: 'Цоколь основной линии',
        kind: 'plinth',
        moduleIds: ['sink', 'drawers', 'base', 'column'],
      },
      {
        id: 'plinth-left',
        name: 'Цоколь левого плеча',
        kind: 'plinth',
        moduleIds: ['return-a', 'return-b'],
      },
    ],
  });
}
import { openShelvingSchema } from './open-shelving-definition.js';
