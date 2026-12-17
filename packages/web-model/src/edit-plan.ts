import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  sceneEditSchema,
  sceneEditTargetSchema,
  sceneEditTextureSchema,
  type SceneEdit,
} from './scene-edits-schema.js';
import { editToolCatalog, inspectForEdit, editInspectQuerySchema } from './edit-catalog.js';
import {
  assemblySchema,
  moduleSchema,
  freePanelSchema,
  freeSolidSchema,
  profileSchema,
  freeGroupSchema,
  materialOptions,
  finishOptions,
  resolveEdgeMaterial,
  webSpecSchema,
  modelError,
  type WebSpec,
  type Scene,
} from './spec.js';
import { setLibraryHandlePlacement } from './library.js';
import { compileScene } from './scene.js';
import { listTextureAssets } from './texture-library.js';
import { formatEditReport } from './edit-request.js';

const sources = {
  assembly: { field: 'assemblies', schema: assemblySchema },
  module: { field: 'modules', schema: moduleSchema },
  panel: { field: 'panels', schema: freePanelSchema },
  solid: { field: 'solids', schema: freeSolidSchema },
  profile: { field: 'profiles', schema: profileSchema },
  group: { field: 'groups', schema: freeGroupSchema },
} as const;
type SourceKind = keyof typeof sources;
const target = z
  .object({
    kind: z.enum(['assembly', 'module', 'panel', 'solid', 'profile', 'group', 'part']),
    id: z.string().min(1).max(256),
  })
  .strict();
const sourceActions = ['setParameters', 'addSource', 'removeSource'];
const featureActions = ['changeFeature', 'removeFeature'];
const featureIndex = z.number().int().min(0).max(999);
const recordedAction = z.enum(
  sceneEditSchema.options.map((op) => op.shape.action.value) as [
    SceneEdit['action'],
    ...SceneEdit['action'][],
  ],
);
const recorded = z.object({ index: featureIndex, recordedAction }).strict();
const changeFeature = recorded.extend({ parameters: z.record(z.unknown()) }).strict();
const names = [
  ...sourceActions,
  ...featureActions,
  ...sceneEditSchema.options.map((op) => op.shape.action.value),
] as [string, ...string[]];
const request = z.number().int().min(1).max(999).optional()
  .describe('Номер пункта текущей просьбы. Все операции одного пункта используют один номер.');
export const editObjectsSchema = z
  .object({
    operations: z
      .array(z.object({ action: z.enum(names), target, params: z.record(z.unknown()), request }).strict())
      .min(1)
      .max(64),
  })
  .strict();
export type EditObjectsPatch = z.infer<typeof editObjectsSchema>;
// Чат конструктора может обработать в единой транзакции весь журнал одной редакции.
export const revisionOperationLimit=1000;
export const revisionEditsSchema=editObjectsSchema.extend({
  operations:editObjectsSchema.shape.operations.max(revisionOperationLimit),
});
// The model must see the nested parameter contract, especially when it combines several operations.
// Generate it from the same schemas used by the compiler so a new operation appears automatically.
const sourceTarget = target.extend({
  kind: z.enum(['assembly', 'module', 'panel', 'solid', 'profile', 'group']),
});
const sourceContracts = sourceActions.map((action) =>
  z
    .object({
      action: z.literal(action),
      target: sourceTarget,
      request,
      params: action === 'removeSource' ? z.object({}).strict() : z.record(z.unknown()),
    })
    .strict(),
);
function catalogId(items: { id: string; name: string }[]) {
  if (items.length > 60)
    return z
      .string()
      .min(1)
      .max(128)
      .describe('Точный id из furniture_operations. Для поиска передай resource и search.');
  return z
    .enum(items.map((x) => x.id) as [string, ...string[]])
    .describe(items.map((x) => x.id + ' = ' + x.name).join(', '));
}
function editMaterials(scene?: Scene) {
  return [...new Map([...materialOptions(), ...finishOptions(), ...(scene?.materials ?? [])].map((m) => [m.id, m])).values()];
}
export function editObjectsToolSchema(scene?: Scene) {
  const materials = editMaterials(scene);
  const geometryContracts = sceneEditSchema.options.map((variant) => {
    const { action, target, ...fields } = variant.shape;
    const params: z.ZodRawShape = { ...fields };
    const inPlane =
      'Локальная развёртка: left = min U, right = max U, bottom = min V, top = max V. Для горизонтальной панели XZ без поворота передний торец — bottom (min Z).';
    if ('selector' in fields) params.selector = fields.selector.describe(inPlane);
    if ('corners' in fields) params.corners = fields.corners.describe(inPlane);
    let targetContract: z.ZodTypeAny = target;
    if (
      scene &&
      scene.panels.length +
        (scene.solids?.length ?? 0) +
        (scene.groups?.length ?? 0) +
        scene.modules.length <=
        16
    ) {
      const byKind = {
        part: [...scene.panels, ...(scene.solids ?? [])],
        group: scene.groups ?? [],
        module: scene.modules,
      };
      const eligible = Object.entries(byKind).filter(
        ([kind, objects]) => objects.length && target.shape.kind.safeParse(kind).success,
      );
      const addresses = eligible.map(([kind, objects]) =>
        z.object({ kind: z.literal(kind), id: catalogId(objects) }).strict(),
      );
      if (addresses.length === 1) targetContract = addresses[0];
      if (addresses.length > 1)
        targetContract = z.union([addresses[0], addresses[1], ...addresses.slice(2)]);
    }
    if ('edge' in fields)
      params.edge = fields.edge
        .unwrap()
        .extend({ materialId: catalogId(materials.filter((m) => m.kind === 'edge')) })
        .nullable();
    if ('materialId' in fields)
      params.materialId = catalogId(materials.filter((m) => m.kind !== 'edge'));
    if ('texture' in fields && scene)
      params.texture = sceneEditTextureSchema
        .extend({
          image: catalogId([
            { id: 'none', name: 'сплошной цвет без рисунка' },
            ...listTextureAssets(),
          ]),
        })
        .optional();
    return z.object({ action, target: targetContract, params: z.object(params).strict(), request }).strict();
  });
  const choices: [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]] = [
    sourceContracts[0],
    geometryContracts[0],
    ...sourceContracts.slice(1),
    ...geometryContracts.slice(1),
    z
      .object({
        action: z.literal('changeFeature'),
        target: sceneEditTargetSchema,
        params: changeFeature,
        request,
      })
      .strict(),
    z
      .object({
        action: z.literal('removeFeature'),
        target: sceneEditTargetSchema,
        params: recorded,
        request,
      })
      .strict(),
  ];
  return z.object({ operations: z.array(z.union(choices)).min(1).max(64) }).strict();
}
export const catalogQuerySchema = z
  .object({
    action: z.enum(names).optional(),
    sourceKind: z.enum(['assembly', 'module', 'panel', 'solid', 'profile', 'group']).optional(),
    parameter: z.string().max(70).optional(),
    toolset: z.literal('construction').optional(),
    resource: z.enum(['materials', 'textures']).optional(),
    search: z.string().trim().max(160).optional(),
    offset: z.number().int().nonnegative().max(100000).optional(),
  })
  .strict();
export { editInspectQuerySchema, inspectForEdit };
export const featureQuerySchema = z
  .object({
    targetId: z.string().max(256).optional(),
    index: featureIndex.optional(),
    offset: featureIndex.optional(),
  })
  .strict();
export function inspectFeatures(spec: WebSpec, value: unknown) {
  const q = featureQuerySchema.parse(value),
    entries = spec.objectEdits ?? [];
  const filterId = q.targetId
    ? geometryTarget(spec, { kind: 'part', id: q.targetId }).id
    : undefined;
  const list = entries
    .map((op, index) => ({ op, index }))
    .filter(
      ({ op, index }) =>
        (!q.targetId || op.target.id === q.targetId || op.target.id === filterId) &&
        (q.index === undefined || q.index === index),
    );
  const offset = q.offset ?? 0;
  const items = list.slice(offset, offset + 16).map(({ op, index }) => {
    const { action: recordedAction, target, ...parameters } = op;
    const compact = Object.fromEntries(
      Object.entries(parameters).map(([k, v]) => [
        k,
        JSON.stringify(v).length > 1200
          ? { details: 'см. геометрию объекта в furniture_inspect' }
          : v,
      ]),
    );
    return { index, recordedAction, target, parameters: compact };
  });
  return {
    total: list.length,
    items,
    nextOffset: offset + items.length < list.length ? offset + items.length : undefined,
  };
}
const jsonSchema = (schema: z.ZodTypeAny) => {
  const { $schema: _, ...doc } = zodToJsonSchema(schema, {
    target: 'jsonSchema7',
    $refStrategy: 'none',
  });
  return doc;
};
function shapeOf(kind: SourceKind): Record<string, z.ZodTypeAny> {
  return sources[kind].schema.shape;
}

export function editOperationInfo(value: unknown, scene?: Scene) {
  const q = catalogQuerySchema.parse(value);
  if (q.resource) {
    const query = q.search?.toLocaleLowerCase('ru') ?? '';
    const assets =
      q.resource === 'textures'
        ? listTextureAssets()
        : editMaterials(scene).map(({ id, name, kind }) => ({ id, name, kind }));
    const found = assets.filter((x) =>
      (x.name + ' ' + x.id).toLocaleLowerCase('ru').includes(query),
    );
    const offset = q.offset ?? 0;
    return {
      resource: q.resource,
      total: found.length,
      items: found.slice(offset, offset + 30),
      nextOffset: offset + 30 < found.length ? offset + 30 : undefined,
    };
  }
  if (q.toolset === 'construction')
    return {
      toolset: 'construction',
      usage:
        'Подключены инструменты построения корпуса, гнутых панелей, смены состояния и добавления произвольных сборок. Доступна вся палитра для следующего вызова.',
    };
  if (q.action && featureActions.includes(q.action))
    return {
      action: q.action,
      params: jsonSchema(q.action === 'changeFeature' ? changeFeature : recorded),
      usage:
        'Узнай индекс и тип прежней операции через furniture_features. Сверяются исходная редакция, цель и тип. При изменении указывай только меняющиеся параметры операции.',
    };
  if (q.action === 'removeSource')
    return {
      action: q.action,
      sourceKinds: Object.keys(sources),
      params: {},
      usage:
        'Удаление исходного узла по id. Все сохраняемые связи должны быть действительны в конце транзакции.',
    };
  if ((q.action && sourceActions.includes(q.action)) || q.sourceKind) {
    const action = q.action ?? 'setParameters';
    if (!q.sourceKind)
      return {
        action,
        sourceKinds: Object.keys(sources),
        usage: 'Укажи sourceKind, чтобы узнать параметры исходного узла.',
      };
    const shape = shapeOf(q.sourceKind);
    if (q.parameter) {
      if (!Object.hasOwn(shape, q.parameter) || q.parameter === 'id')
        return { status: 'not-found', parameter: q.parameter };
      return {
        action,
        kind: q.sourceKind,
        parameter: q.parameter,
        schema: jsonSchema(z.object({ [q.parameter]: shape[q.parameter] }).strict()),
      };
    }
    return {
      action,
      kind: q.sourceKind,
      parameters: Object.keys(shape).filter((k) => k !== 'id'),
      requiredOnCreate: Object.entries(shape)
        .filter(([k, v]) => k !== 'id' && !v.isOptional())
        .map(([k]) => k),
      ...(q.sourceKind === 'assembly'
        ? {
            handlePlacement: {
              original: 'положение по рецепту',
              centered: 'на оси выдвижения вместе с ответной присадкой',
            },
          }
        : {}),
    };
  }
  const registry = editToolCatalog();
  if (!q.action)
    return {
      operations: [
        {
          action: 'setParameters',
          summary: 'Изменить параметры исходного узла с пересчётом зависимых деталей.',
        },
        {
          action: 'addSource',
          summary: 'Добавить модуль, сборку, произвольную панель, тело или группу с новым id.',
        },
        { action: 'removeSource', summary: 'Удалить исходный узел по id.' },
        { action: 'changeFeature', summary: 'Исправить параметры выполненной ранее операции.' },
        { action: 'removeFeature', summary: 'Отменить ранее выполненную операцию.' },
        ...registry,
      ],
      toolsets: ['construction'],
      catalogMaterials: editMaterials(scene).map(({ id, name }) => ({ id, name })),
    };
  const op = sceneEditSchema.options.find((v) => v.shape.action.value === q.action);
  if (!op) return { status: 'not-found' };
  const { action: _, target: __, ...parameters } = op.shape;
  return {
    operation: registry.find((r) => r.action === q.action),
    params: jsonSchema(z.object(parameters).strict()),
  };
}

export function editSources(spec: WebSpec) {
  return Object.entries(sources).flatMap(([kind, { field }]) => {
    const items = spec[field] ?? [];
    return items.slice(0, 32).map((i) => ({
      kind,
      id: i.id,
      name: i.name,
        ...(kind === 'panel' || kind === 'solid'||kind==='profile'
          ? { geometryTarget: { kind: 'part', id: i.id + '/' + (kind==='profile'?'solid':kind) } }
        : {}),
      ...('template' in i
        ? {
            template: i.template,
            configuration: i.configuration,
            handlePlacement: i.handlePlacement ?? 'original',
          }
        : {}),
    }));
  });
}

/** A free panel/solid produces exactly one physical part; both stable addresses identify it.
 * Modules and groups may contain many parts and must be inspected explicitly. */
export function geometryTarget(spec: WebSpec, address: z.infer<typeof target>): z.infer<typeof target> {
  if((address.kind==='profile'||address.kind==='part')&&spec.profiles?.some(p=>p.id===address.id))
    return {kind:'part',id:address.id+'/solid'};
  if (address.kind !== 'part' && address.kind !== 'panel' && address.kind !== 'solid')
    return address;
  if (address.kind !== 'solid' && spec.panels.some((p) => p.id === address.id))
    return { kind: 'part', id: address.id + '/panel' };
  if (address.kind !== 'panel' && spec.solids?.some((s) => s.id === address.id))
    return { kind: 'part', id: address.id + '/solid' };
  return { kind: 'part', id: address.id };
}

export function describeEdits(
  patch: EditObjectsPatch,
  scene: Scene,
  spec: WebSpec,
  previous?: WebSpec,
  before?: Scene,
): string {
  const labels = new Map(
    [
      ...(before ? [...before.modules, ...(before.groups ?? []), ...before.panels, ...(before.solids ?? [])] : []),
      ...(previous ? editSources(previous) : []),
      ...scene.modules,
      ...(scene.groups ?? []),
      ...scene.panels,
      ...(scene.solids ?? []),
      ...editSources(spec),
    ].map((x) => [x.id, x.name]),
  );
  const materials = new Map(scene.materials.map((m) => [m.id, m.name]));
  const mm = (n: unknown) =>
    typeof n === 'number' ? n.toLocaleString('ru', { maximumFractionDigits: 3 }) : '';
  const descriptions = patch.operations.map(({ action, target, params, request }) => {
    const name = labels.get(target.id) ?? labels.get(geometryTarget(spec,target).id) ?? target.id;
    if (action === 'changeFeature' && previous) {
      const update = changeFeature.parse(params);
      const feature = previous.objectEdits?.[update.index];
      if (feature) {
        const {action:originalAction,target:originalTarget,...originalParams} = feature;
        action = originalAction;
        target = originalTarget;
        params = {...originalParams, ...update.parameters};
      }
    }
    let text: string;
    if (action === 'addSource') text = 'добавлен элемент';
    else if (action === 'removeSource') text = 'элемент удалён';
    else if (action === 'setParameters') {
      const dimensions = Object.entries({width:'ширина',height:'высота',depth:'глубина'}).flatMap(([key,label]) =>
        typeof params[key] === 'number' ? [label + ' ' + mm(params[key]) + ' мм'] : []);
      text = [...dimensions, ...(typeof params.shelves === 'number' ? ['внутренних полок: '+params.shelves] : []),
        ...(typeof params.frontMaterial === 'string' ? ['материал фасадов «' + (materials.get(params.frontMaterial) ?? params.frontMaterial) + '»'] : []),
        ...(typeof params.configuration === 'string' ? [params.configuration === 'open' ? 'ящик открыт' : 'ящик закрыт'] : []),
        ...(params.handlePlacement === 'centered' ? ['ручка установлена по центральной оси вместе с креплением и присадкой'] : []),
        ...(params.handlePlacement === 'original' ? ['ручка, крепление и присадка возвращены на исходное место'] : []),
      ].join(', ') || 'обновлены заданные параметры';
    }
    else if (action === 'changeFeature' || action === 'removeFeature')
      text =
        action === 'changeFeature'
          ? 'изменены параметры прежней операции'
          : 'прежняя операция отменена';
    else {
      const op = sceneEditSchema.parse({ ...params, target: geometryTarget(spec, target), action });
      switch (op.action) {
        case 'translate':
          text = 'смещение по X, Y, Z на ' + op.delta.map(mm).join(' / ') + ' мм';
          break;
        case 'moveTo':
          text = 'опорная точка перенесена в ' + op.point.map(mm).join(' / ') + ' мм';
          break;
        case 'align':
          text = 'выровнено по оси ' + op.axis.toUpperCase();
          break;
        case 'rotate':
          text = 'поворот на ' + mm(op.angleDeg) + '°';
          break;
        case 'setMaterial':
          text = 'назначен материал «' + (materials.get(op.materialId) ?? op.materialId) + '»';
          break;
        case 'setAppearance': {
          const image = op.texture?.image;
          text = [
            op.color ? 'цвет ' + op.color : undefined,
            image === 'none'
              ? 'текстура снята'
              : image
                ? 'текстура «' +
                  (listTextureAssets().find((t) => t.id === image)?.name ?? image) +
                  '»'
                : undefined,
            op.texture?.rotationDeg !== undefined
              ? 'поворот рисунка ' + mm(op.texture.rotationDeg) + '°'
              : undefined,
            op.texture?.scaleMm ? 'масштаб рисунка ' + mm(op.texture.scaleMm) + ' мм' : undefined,
          ]
            .filter(Boolean)
            .join(', ');
          break;
        }
        case 'setEdge':
          text = op.edge
            ? 'установлена кромка «' +
              resolveEdgeMaterial(op.edge.materialId,op.edge.thickness,scene.materials).name +
              '»'
            : 'кромка снята';
          break;
        case 'resizePanel':
          text =
            'изменены размеры детали в мм ' +
            Object.entries(op.size)
              .map(([axis, n]) => axis.toUpperCase() + ' ' + mm(n))
              .join(', ');
          break;
        case 'treatCorners':
          text =
            op.treatment === 'round'
              ? 'скругление R' + mm(op.size) + ' мм'
              : 'фаска ' + mm(op.size) + ' мм';
          text += ' на ' + op.corners.length + (op.corners.length === 1 ? ' углу' : ' углах');
          break;
        case 'replaceContours':
          text = 'обновлён контур детали';
          break;
        case 'addHole':
          text = 'отверстие Ø' + mm(op.hole.diameter) + ' мм глубиной ' + mm(op.hole.depth) + ' мм';
          break;
        case 'replaceHoles':
          text = 'обновлена присадка, отверстий ' + op.holes.length;
          break;
        case 'addMilling':
          text = 'добавлена фрезеровка «' + op.operation.name + '»';
          break;
        case 'replaceMilling':
          text = 'обновлена фрезеровка, операций ' + op.operations.length;
          break;
        case 'relocateMount':
          text =
            'крепление и ' +
            op.holeIndices.length +
            ' отв. присадки смещены по поверхности на ' +
            op.deltaUV.map(mm).join(' / ') +
            ' мм';
          break;
      }
    }
    return { name, id:target.id, text, request };
  });
  const explicit = descriptions.some(item => item.request !== undefined);
  const groups = new Map<number | string, Map<string, Map<string, string>>>();
  for (const item of descriptions) {
    const key = explicit ? item.request ?? item.text : item.text;
    const line = groups.get(key) ?? new Map();
    const subject = line.get(item.text) ?? new Map();
    subject.set(item.id,item.name);
    line.set(item.text,subject);
    groups.set(key,line);
  }
  const rows = [...groups.entries()].sort(([a],[b]) => typeof a === 'number' && typeof b === 'number' ? a-b : 0)
    .map(([key,group],index) => ({number:typeof key==='number'?key:index+1,details:[...group].map(([text,selected])=>{
      const names=[...new Set(selected.values())];
      const label=selected.size===1?names[0]:names.length<=3?names.join(', ')+' ('+selected.size+' шт.)':'Выбранные детали ('+selected.size+' шт.)';
      return label+' — '+text;
    }).join('. ')+'.'}));
  return formatEditReport(rows);
}

function editSource(
  spec: WebSpec,
  action: string,
  at: z.infer<typeof target>,
  params: Record<string, unknown>,
): WebSpec {
  if (at.kind === 'part')
    throw modelError(
      'MODEL_INVALID',
      'Параметры задаются исходному узлу. Для производной детали используйте операции над part.',
    );
  if (
    Object.hasOwn(params, 'id') ||
    Object.hasOwn(params, '__proto__') ||
    Object.hasOwn(params, 'constructor')
  )
    throw modelError('MODEL_INVALID', 'Идентификатор задаётся один раз в target.');
  const { field, schema } = sources[at.kind],
    items = spec[field] ?? [];
  const original = items.find((i) => i.id === at.id);
  if (action === 'addSource') {
    if (original)
      throw modelError(
        'MODEL_INVALID',
        'Этот id уже занят. Для правки существующего узла используйте setParameters.',
      );
    const item = schema.strict().parse({ ...params, id: at.id });
    return { ...spec, [field]: [...items, item] };
  }
  if (!original)
    throw modelError(
      'MODEL_INVALID',
      'Исходный узел ' + at.id + ' отсутствует. Найдите его через инспекцию.',
    );
  if (action === 'removeSource') {
    z.object({}).strict().parse(params);
    return { ...spec, [field]: items.filter((i) => i.id !== at.id) };
  }
  if (!Object.keys(params).length)
    throw modelError('MODEL_INVALID', 'Укажите изменяемые параметры узла.');
  if (
    at.kind === 'assembly' &&
    Object.keys(params).length === 1 &&
    Object.hasOwn(params, 'handlePlacement')
  ) {
    return setLibraryHandlePlacement(
      spec,
      at.id,
      z.enum(['original', 'centered']).parse(params.handlePlacement),
    );
  }
  const patch = schema.partial().strict().parse(params);
  const merged = { ...original, ...patch };
  if(at.kind==='module' && params.back===false && !Object.hasOwn(params,'backThickness') && 'backThickness' in merged)
    delete merged.backThickness;
  const updated = schema.parse(merged);
  return webSpecSchema.parse({
    ...spec,
    [field]: items.map((i) => (i.id === at.id ? updated : i)),
  });
}

/** A removed source also removes the machining owned by its former parts. References
 * from a surviving part to a deleted host are still checked by the full compiler. */
export function survivingFeatures(spec: WebSpec, features: SceneEdit[]): SceneEdit[] {
  if (!features.length) return features;
  const base = compileScene({ ...spec, objectEdits: undefined });
  const ids = {
    part: new Set([...base.panels, ...(base.solids ?? [])].map((p) => p.id)),
    group: new Set(base.groups?.map((g) => g.id)),
    module: new Set(base.modules.map((m) => m.id)),
  };
  return features.filter((f) => ids[f.target.kind].has(f.target.id));
}

/** Feature indexes address the input revision throughout the transaction. */
export function editExisting(
  input: WebSpec,
  raw: unknown,
  mode:'individual'|'revision'='individual',
): { spec: WebSpec; scene: Scene; changed: boolean; actions: string[] } {
  const { operations } = (mode==='revision'?revisionEditsSchema:editObjectsSchema).parse(raw);
  let next = webSpecSchema.parse(input);
  const previousFeatures: (SceneEdit | null)[] = [...(next.objectEdits ?? [])],
    newEdits: SceneEdit[] = [];
  let sourcesChanged = false,
    featuresChanged = false;
  for (const { action, target: address, params } of operations) {
    if (sourceActions.includes(action)) {
      next = editSource(next, action, address, params);
      sourcesChanged = true;
      continue;
    }
    const target = geometryTarget(next, address);
    if (featureActions.includes(action)) {
      const ref = action === 'changeFeature' ? changeFeature.parse(params) : recorded.parse(params);
      const entry = previousFeatures[ref.index];
      if (
        !entry ||
        entry.action !== ref.recordedAction ||
        entry.target.kind !== target.kind ||
        entry.target.id !== target.id
      )
        throw modelError(
          'MODEL_INVALID',
          'Тип или цель сохранённой операции не совпадают. Проверьте историю операций этой редакции.',
        );
      if (action === 'removeFeature') previousFeatures[ref.index] = null;
      else {
        const { parameters } = changeFeature.parse(params);
        if (
          !Object.keys(parameters).length ||
          Object.hasOwn(parameters, 'action') ||
          Object.hasOwn(parameters, 'target')
        )
          throw modelError('MODEL_INVALID', 'Укажите изменяемые параметры выбранной операции.');
        previousFeatures[ref.index] = sceneEditSchema.parse({ ...entry, ...parameters });
      }
      featuresChanged = true;
      continue;
    }
    if (Object.hasOwn(params, 'target') || Object.hasOwn(params, 'action'))
      throw modelError('MODEL_INVALID', 'Цель и действие задаются вне params.');
    const parsed = sceneEditSchema.safeParse({ ...params, target, action });
    if (!parsed.success) {
      const expected = editOperationInfo({ action });
      throw Object.assign(
        modelError(
          'MODEL_INVALID',
          action +
            ' для ' +
            target.id +
            ': ' +
            parsed.error.issues
              .slice(0, 3)
              .map((e) => e.path.join('.') + ' ' + e.message)
              .join('. '),
        ),
        { expected },
      );
    }
    newEdits.push(parsed.data);
  }
  if (featuresChanged || newEdits.length || (sourcesChanged && previousFeatures.length)) {
    const kept = previousFeatures.filter((f): f is SceneEdit => f !== null);
    const ledger = [...(sourcesChanged ? survivingFeatures(next, kept) : kept), ...newEdits];
    if (ledger.length > revisionOperationLimit)
      throw modelError(
        'MODEL_INVALID',
        'Редакция превышает лимит в 1000 записанных преобразований.',
      );
    next = { ...next, objectEdits: ledger };
  }
  next = webSpecSchema.parse(next);
  const scene = compileScene(next);
  return {
    spec: next,
    scene,
    changed: !isDeepStrictEqual(next, webSpecSchema.parse(input)),
    actions: operations.map((o) => o.action),
  };
}

export function handleAxisRequest(text: string, spec: WebSpec | null): boolean {
  if (
    spec?.assemblies?.length !== 1 ||
    spec.assemblies[0].template !== 'round-drawer-430' ||
    spec.modules.length ||
    spec.panels.length ||
    spec.solids?.length||spec.profiles?.length
  )
    return false;
  const t = text.toLocaleLowerCase('ru').replace(/ё/g, 'е');
  return (
    /ручк|рукоят|handle|ручек/.test(t) &&
    /середин|центр|по оси|выровн|ровно|center|align/.test(t) &&
    !/диаметр|радиус|ширин|глубин|высот|материал|замени|кромк|фрезер|добавь|создай|новую мебель/.test(
      t,
    )
  );
}
export function generalEditRequest(
  text: string,
  spec: WebSpec | null,
  _newReference = false,
): boolean {
  if (!spec) return false;
  const wording = text.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е')
    .replace(/«[^»]*»|"[^"\n]*"/gu, ' ');
  const product = '(?:издели|проект|модел|кухн|гарнитур|шкаф|пенал|тумб|комод|стеллаж|стол|консол|мебел)\\p{L}*';
  const make = '(?:созда(?:й|йте|ть)|с?проектиру(?:й|йте)|с?проектировать|постро(?:й|йте|ить)|сдела(?:й|йте|ть)|собер(?:и|ите)|начн(?:и|ите)|начать)';
  const replacement = new RegExp(`(?<!\\p{L})(?:${make}\\s+(?:(?:совершенно|полностью|абсолютно|теперь)\\s+)?(?:нов|друг)\\p{L}*\\s+${product}|` +
    `${make}\\s+(?:совершенно|полностью|абсолютно)\\s+(?:новое|другое)\\s*$|` +
    `(?:полностью|целиком)\\s+замен(?:и|ите|ить)\\s+(?:эту\\s+|это\\s+|этот\\s+)?${product}|` +
    `замен(?:и|ите|ить)\\s+(?:(?:полностью|целиком|все|весь|всю)\\s+${product}|(?:эту\\s+|это\\s+|этот\\s+)?${product}\\s+(?:целиком|полностью|на\\s+(?:нов|друг)\\p{L}*))|` +
    `${make}\\s+(?:все\\s+)?заново|с\\s+(?:самого\\s+начала|нуля)|from scratch|start over)(?!\\p{L})`, 'gu');
  const negated = /(?<!\p{L})(?:не|без|not|don't)\s+(?:(?!(?:похож|устраива|хвата|видн|совпад|подход)\p{L}*\s)\p{L}+\s+){0,5}$/u;
  const subordinatePart = /(?<!\p{L})(?:ручк|рукоят|фасад|дверц|полк|ящик|кромк|ножк|опор|присадк|сверлен|фрезеров|отверсти|бортик|подоконник)\p{L}*(?!\p{L})/u;
  const directProduct = new RegExp(`(?<!\\p{L})${product}(?!\\p{L})`, 'u');
  const localPurpose = new RegExp(`(?<!\\p{L})(?:для|в|к|на)\\s+${product}(?!\\p{L})`, 'gu');
  for (const clause of wording.split(/[.!?;\n,]+|\s+(?:а|но)\s+/u)) {
    for (const match of clause.matchAll(replacement)) {
      const before = clause.slice(0, match.index);
      const after = clause.slice(match.index + match[0].length);
      if (negated.test(before) || /^\s+(?:не|not)\s/u.test(after)) continue;
      const scratch = /^(?:с\s+|from scratch|start over)|\sзаново$/u.test(match[0]);
      if (scratch && subordinatePart.test(clause) && !directProduct.test(clause.replace(localPurpose, ''))) continue;
      return false;
    }
  }
  return true;
}
