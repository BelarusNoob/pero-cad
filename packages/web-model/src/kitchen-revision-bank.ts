import { createHash } from 'node:crypto';
import { rotateY, yawMatrix } from '@bazis/geometry';
import { z } from 'zod';
import { rectangle } from './contours.js';
import { framePoint } from './frames.js';
import { id } from './geometry-schema.js';
import { buildKitchenLayout, kitchenModuleSchema, type KitchenRun } from './kitchen-layout.js';
import { compileScene } from './scene.js';
import { material, modelError, webSpecSchema, type FreePanel, type Module, type Motion, type Scene,
  type Vec3, type WebSpec } from './spec.js';

const moduleIds = z.array(id).min(1).max(12);
const stock = { boardMaterialId: id.optional(), backMaterialId: id.optional(), edgeMaterialId: id.optional() };
const zone = kitchenModuleSchema.shape.zones.unwrap().element;
const column = z.object({ moduleIds, zones: z.array(zone).min(2).max(8), ...stock, frontMaterialId: id.optional() }).strict();
const storageColumn = column.extend({ fixedZoneIds: z.array(id).max(8).optional() });
export const kitchenBankRevisionSchema = z.object({
  upper: z.object({ moduleIds, sections: z.number().int().min(1).max(8), ...stock,
    glassMaterialId: id.optional(), frameMaterialId: id.optional(), frameWidthMm: z.number().finite().min(6).max(50).optional() }).strict().optional(),
  applianceColumn: column.optional(),
  storageColumn: storageColumn.optional(),
  conceal: z.array(z.object({ moduleId: id, frontMaterialId: id.optional(),
    opening: z.enum(['door', 'lift']).optional() }).strict()).min(1).max(6).optional(),
}).strict().superRefine((request, context) => {
  const selected = [...(request.upper?.moduleIds ?? []), ...(request.applianceColumn?.moduleIds ?? []),
    ...(request.storageColumn?.moduleIds ?? []),
    ...(request.conceal?.map(item => item.moduleId) ?? [])];
  if (!selected.length || new Set(selected).size !== selected.length)
    context.addIssue({ code: 'custom', message: 'Укажите существующие модули. Каждый модуль можно выбрать один раз.' });
});

type Request = z.infer<typeof kitchenBankRevisionSchema>;
type Body = Scene['panels'][number] | NonNullable<Scene['solids']>[number];
type PartChange = { module: Module; panels: FreePanel[]; solidPositions: Map<string, Vec3>; motion: Motion; trayMotionId: string };
const tolerance = 0.05;
const plus = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const origin = ({ x, y, z }: Module): Vec3 => [x, y, z];
const position = ([x, y, z]: Vec3) => ({ x, y, z });
const close = (a: number, b: number) => Math.abs(a - b) <= tolerance;

function invalid(message: string): never {
  throw modelError('MODEL_INVALID', message);
}

function local(point: Vec3, yaw: Module['yaw']): Vec3 {
  const { c, s } = yawMatrix(yaw);
  return rotateY(point, { c, s: -s });
}

function depthRange(body: Body, yaw: Module['yaw']): [number, number] {
  const a = local(body.min, yaw)[2], b = local(body.max, yaw)[2];
  return [Math.min(a, b), Math.max(a, b)];
}

function sameValue<T>(values: readonly T[], label: string): T {
  if (!values.length || new Set(values).size !== 1) invalid(`Для выбранного ряда согласуйте ${label}.`);
  return values[0];
}

function namespace(kind: string, ids: string[]) {
  const suffix = createHash('sha256').update(JSON.stringify([kind, ...ids])).digest('hex').slice(0, 12);
  return `kb-${suffix}`;
}

function finishes(modules: Module[], wanted: {
  boardMaterialId?: string; backMaterialId?: string; edgeMaterialId?: string; frontMaterialId?: string;
}) {
  return {
    boardMaterial: wanted.boardMaterialId ?? sameValue(modules.map(m => m.boardMaterial), 'материал корпуса'),
    backMaterial: wanted.backMaterialId ?? sameValue(modules.map(m => m.backMaterial), 'задние стенки'),
    edgeMaterial: wanted.edgeMaterialId ?? sameValue(modules.map(m => m.edgeMaterial), 'кромку'),
    frontMaterial: wanted.frontMaterialId ?? sameValue(modules.map(m => m.frontMaterial), 'материал фасадов'),
  };
}

function sizeGlazedFrames(built: WebSpec, width: number) {
  const solids = new Map(built.solids?.map(part => [part.id, part]));
  const owners = new Map(built.groups?.map(group => [group.id, group.moduleId]));
  const modules = new Map(built.modules.map(module => [module.id, module]));
  for (const pane of built.panels.filter(part => part.materialId === 'front-glass-graphite-6')) {
    const group = pane.groupId!;
    const module = modules.get(owners.get(group)!)!;
    const left = solids.get(`${group}-left`)!;
    const [glassU] = local([pane.x, pane.y, pane.z], module.yaw);
    const [leftU] = local([left.x, left.y, left.z], module.yaw);
    const oldWidth = glassU - leftU;
    const delta = width - oldWidth;
    const u = pane.uSize - 2 * delta, v = pane.vSize - 2 * delta;
    if (u < 20 || v < 20) invalid(`«${pane.name}» — после изменения ширины профиля для стекла не хватает места.`);
    const offset = (part: { x: number; y: number; z: number }, x: number, y: number) =>
      position(plus([part.x, part.y, part.z], rotateY([x, y, 0], yawMatrix(module.yaw))));
    Object.assign(pane, { ...offset(pane, delta, delta), uSize: u, vSize: v });
    const edges = [
      { side: 'left', x: 0, y: 0, u: width, v: v + 2 * width },
      { side: 'right', x: -delta, y: 0, u: width, v: v + 2 * width },
      { side: 'bottom', x: delta, y: 0, u, v: width },
      { side: 'top', x: delta, y: -delta, u, v: width },
    ];
    for (const edge of edges) {
      const part = solids.get(`${group}-${edge.side}`);
      if (part?.geometry.kind !== 'extrusion') invalid('Не найдена сформированная секция профиля витрины.');
      Object.assign(part, offset(part, edge.x, edge.y));
      part.geometry.contours = [rectangle(edge.u, edge.v)];
    }
  }
}

function upperSpec(scene: Scene, sources: Module[], request: NonNullable<Request['upper']>): WebSpec {
  const yaw = sameValue(sources.map(m => m.yaw), 'направление ряда');
  const modules = sources.sort((a, b) => local(origin(a), yaw)[0] - local(origin(b), yaw)[0]);
  const first = modules[0], at = local(origin(first), yaw);
  const height = sameValue(modules.map(m => m.height), 'высоту антресолей');
  const depth = sameValue(modules.map(m => m.depth), 'глубину антресолей');
  const shelves = sameValue(modules.map(m => m.shelves), 'расположение полок антресолей');
  let length = 0;
  const glass: string[] = [], frames: string[] = [], fronts: number[] = [];
  const lights: (number | undefined)[] = [];
  for (const module of modules) {
    const [u, y, w] = local(origin(module), yaw);
    if (!close(u, at[0] + length) || !close(y, at[1]) || !close(w, at[2]) ||
        module.doors || module.drawers || module.plinth || module.countertop || !module.back || module.hanging)
      invalid('Антресоли должны находиться в одном непрерывном ряду с отдельными стеклянными створками.');
    length += module.width;
    const panes = scene.panels.filter(part => part.moduleId === module.id && part.role === 'front' && part.groupId &&
      part.materialId.startsWith('front-glass-'));
    if (panes.length !== 1) invalid(`«${module.name}» — требуется одна существующая стеклянная створка.`);
    const frame = (scene.solids ?? []).filter(part => part.groupId === panes[0].groupId);
    if (frame.length !== 4) invalid(`«${module.name}» — не найден стандартный рамочный профиль.`);
    fronts.push(Math.min(...frame.map(part => depthRange(part, yaw)[0])));
    glass.push(panes[0].materialId);
    frames.push(sameValue(frame.map(part => part.materialId), 'материал профиля'));
    const strips = (scene.solids ?? []).filter(part => part.moduleId === module.id && part.materialId === 'component-light-diffuser');
    const temperatures = strips.map(part => Number(/\b(\d{4})\s*K\b/u.exec(part.name)?.[1]));
    if (temperatures.some(value => !Number.isInteger(value))) invalid(`«${module.name}» — уточните параметры световой полосы.`);
    lights.push(!temperatures.length ? undefined : sameValue(temperatures, 'температуру световых полос'));
  }
  const front = fronts[0];
  if (fronts.some(value => !close(value, front))) invalid('Профили антресолей находятся в разных плоскостях.');
  const pane = material(request.glassMaterialId ?? sameValue(glass, 'тип стекла'));
  const frame = material(request.frameMaterialId ?? sameValue(frames, 'материал профилей'));
  if (!pane.id.startsWith('front-glass-') || pane.thickness !== 6 || frame.kind !== 'metal')
    invalid('Для витрин нужен металлический профиль и стекло толщиной 6 мм.');
  const lightingK = sameValue(lights, 'подсветку антресолей');
  const runId = namespace('upper', modules.map(m => m.id));
  const built = buildKitchenLayout({ name: 'Антресоли', plans: [{ id: runId, kind: 'upper', name: 'Антресоли',
    origin: rotateY([at[0], at[1], front], yawMatrix(yaw)), yaw, length, height, depth: at[2] + depth - front, purpose: 'Равные витрины' }] },
    [{ runId, plinth: 0, finishes: finishes(modules, request), modules: Array.from({ length: request.sections }, (_, index) => ({
      id: `glass-${index + 1}`, name: `Антресоль ${index + 1}`, kind: 'doors', front: 'glass', doors: 1,
      width: length / request.sections, shelves, lightingK,
    })) }]).spec;
  if (request.frameWidthMm !== undefined) sizeGlazedFrames(built, request.frameWidthMm);
  built.panels = built.panels.map(part => part.materialId === 'front-glass-graphite-6' ? { ...part, materialId: pane.id } : part);
  built.solids = built.solids?.map(part => part.materialId === 'metal-aluminum-graphite' ? { ...part, materialId: frame.id } : part);
  return built;
}

export function replaceFixedDoors(built: WebSpec, ids: readonly string[], scene = compileScene(built)) {
  const fixed = new Set(ids);
  for (const module of built.modules.filter(value => fixed.has(value.id))) {
    const leaves=scene.panels.filter(part=>part.moduleId===module.id&&part.role==='front'&&/\/door-\d+$/u.test(part.id));
    if(!leaves.length||leaves.length!==module.doors||leaves.some(leaf=>leaf.bend||leaf.milling?.length||leaf.holes.length))
      invalid('Для добора нужны глухие плоские фасады без обработки.');
    const thickness=material(module.frontMaterial).thickness;
    const half = module.yaw * Math.PI / 360;
    const groupId = namespace('fixed', [module.id]);
    (built.groups ??= []).push({ id: groupId, moduleId: module.id, name: 'Глухой добор' });
    for(const [index,leaf] of leaves.entries()){
      const a=local(leaf.min,module.yaw),b=local(leaf.max,module.yaw);
      const corner:Vec3=[Math.min(a[0],b[0]),a[1],Math.min(a[2],b[2])];
      built.panels.push({id:`${groupId}-face${index?'-'+(index+1):''}`,groupId,name:`Глухая панель · ${module.name}`.slice(0,140),
        ...position(rotateY(corner,yawMatrix(module.yaw))),materialId:module.frontMaterial,plane:'xy',
        rotation:[0,Math.sin(half),0,Math.cos(half)],uSize:Math.abs(b[0]-a[0]),vSize:b[1]-a[1],thickness,
        role:'fixed-fascia',outline:'rectangle',radius:0,band:leaf.edges.length>0,edgeMaterial:module.edgeMaterial,holes:[]});
    }
    module.doors = 0;
    module.frontClearance = thickness;
  }
}

function columnSpec(scene: Scene, sources: Module[], request: z.infer<typeof storageColumn>, kind: 'appliance' | 'storage'): WebSpec {
  const stack = sources.sort((a, b) => a.y - b.y);
  const first = stack[0], yaw = first.yaw;
  const [u, , w] = local(origin(first), yaw);
  let height = 0;
  const selected = new Set(stack.map(module => module.id));
  const parts = [...scene.panels, ...(scene.solids ?? [])].filter(part => selected.has(part.moduleId));
  const partIds = new Set(parts.map(part => part.id));
  if (scene.motions?.some(motion => motion.kind === 'drawer' && motion.tracks.some(track => track.partIds.some(value => partIds.has(value)))))
    invalid('Оставьте действующее карго или выкатную полку вне перестраиваемой колонны.');
  for (const module of stack) {
    const [x, y, z] = local(origin(module), yaw);
    if (module.yaw !== yaw || !close(x, u) || !close(z, w) || !close(y, first.y + height) ||
        !close(module.width, first.width) || !close(module.depth, first.depth) || module.countertop || module.hanging ||
        (height > 0 && module.plinth)) invalid('Выберите полный непрерывный вертикальный ряд одинаковой ширины и глубины.');
    height += module.height;
  }
  const { zones } = request;
  const fixed = new Set(request.fixedZoneIds ?? []);
  if (kind === 'appliance') {
    if (!zones.some(part => part.kind === 'appliance') || zones.some(part =>
      part.kind === 'appliance' ? !part.equipment || ['sink', 'cooktop'].includes(part.equipment.kind) || part.equipment.slideOut :
        part.kind !== 'doors' || part.front === 'glass' || part.equipment))
      invalid('В колонне оставьте ниши видимых приборов и секции с глухими фасадами.');
  } else {
    if (parts.some(part => part.role === 'appliance-envelope') || stack.some(module =>
      module.frontHandle || module.frontMilling || module.drawerBox || module.partitions || module.hingeSides?.length))
      invalid('Выбранная колонна уже содержит технику, обработку или специальную фурнитуру.');
    if (scene.groups?.some(group => selected.has(group.moduleId)))
      invalid('В колонне хранения есть отдельная сборка. Уточните, какие её детали нужно перенести.');
    if (zones.filter(part => part.kind === 'open').length !== 1 || zones.some(part =>
      (part.kind !== 'open' && part.kind !== 'doors') || part.front === 'glass' || part.equipment || part.drawers))
      invalid('Для хранения задайте одну открытую нишу и секции с глухими фасадами.');
    if (fixed.size !== (request.fixedZoneIds?.length ?? 0) || [...fixed].some(value => {
      const part = zones.find(candidate => candidate.id === value);
      return !part || part.kind !== 'doors' || (part.doors ?? 1) !== 1 || (part.front && part.front !== 'slab') ||
        part.handle || part.hardware?.length;
    })) invalid('Добор можно задать только для существующей зоны с одним глухим фасадом без ручки и фурнитуры.');
  }
  if (zones.some(part => part.depth !== undefined && !close(part.depth, first.depth)))
    invalid('Глубина каждой зоны должна совпадать с исходной колонной.');
  const runId = namespace(kind, stack.map(m => m.id));
  const name = kind === 'appliance' ? 'Колонна техники' : 'Пенал с открытой нишей';
  const modules: KitchenRun['modules'] = [{ id: 'tower', name, kind: 'doors',
    width: first.width, height, zones }];
  const built = buildKitchenLayout({ name, plans: [{ id: runId, kind: 'tall', name,
    origin: origin(first), yaw, length: first.width, depth: first.depth, height, purpose: name }] },
    [{ runId, plinth: first.plinth, finishes: finishes(stack, request), modules }]).spec;
  if (fixed.size) replaceFixedDoors(built, built.modules.filter((_, index) => fixed.has(zones[index].id)).map(module => module.id));
  return built;
}

function concealAppliance(spec: WebSpec, scene: Scene, placed: Module, source: Module,
  request: NonNullable<Request['conceal']>[number]): PartChange {
  const { yaw, id: moduleId } = source;
  const opening = request.opening ?? 'lift';
  if (source.doors || source.drawers || source.shelves || source.countertop || source.frontHandle || source.hanging)
    invalid(`«${source.name}» — требуется существующая открытая ниша без полок и собственного фасада.`);
  const installed = new Map([...scene.panels, ...(scene.solids ?? [])].filter(part => part.moduleId === moduleId).map(part => [part.id, part]));
  const slides = (spec.motions ?? []).filter(motion => {
    const [track] = motion.tracks;
    return motion.kind === 'drawer' && motion.base === 0 && motion.tracks.length === 1 && track.type === 'slide' &&
      track.partIds.every(value => installed.has(value)) && track.partIds.some(value => installed.get(value)?.role === 'appliance-envelope');
  });
  if (slides.length !== 1) invalid(`«${source.name}» — не найдена одна выкатная полка с техникой.`);
  const [slide] = slides;
  const moving = slide.tracks[0].partIds.map(value => installed.get(value)!);
  const groupId = sameValue(moving.map(part => part.groupId), 'группу выкатной полки');
  if (!groupId || [...installed.values()].some(part => part.groupId === groupId && !moving.includes(part)))
    invalid(`«${source.name}» — часть оборудования не входит в одну траекторию полки.`);
  const finish = material(request.frontMaterialId ?? source.frontMaterial);
  if (finish.kind !== 'front' || finish.id.startsWith('front-glass-') || finish.thickness <= 0)
    invalid('Выкатную нишу закройте глухим мебельным фасадом.');
  const [left, , front] = local(origin(placed), yaw);
  const back = front + placed.depth - (placed.back ? material(placed.backMaterial).thickness : 0) - 2;
  const min = Math.min(...moving.map(part => depthRange(part, yaw)[0]));
  const shift = Math.max(0, front + finish.thickness + 2 - min);
  const displacement = rotateY([0, 0, shift], yawMatrix(yaw));
  const panels: FreePanel[] = [], solidPositions = new Map<string, Vec3>();
  for (const part of moving) {
    const excess = Math.max(0, depthRange(part, yaw)[1] + shift - back);
    if (opening === 'lift' && part.max[1] > placed.y + placed.height - finish.thickness - 4)
      invalid(`«${source.name}» — для открытого подъёмного фасада не хватает верхнего зазора.`);
    const leftOfPart = Math.min(local(part.min, yaw)[0], local(part.max, yaw)[0]);
    if (opening === 'door' && leftOfPart < left + 3 + finish.thickness * Math.sqrt(3) / 2)
      invalid(`«${source.name}» — для выдвижения мимо открытой створки не хватает бокового зазора.`);
    if ('geometry' in part) {
      const solid = spec.solids?.find(value => value.id + '/solid' === part.id);
      if (!solid || excess > tolerance) invalid(`«${part.name}» не помещается за закрытым фасадом.`);
      solidPositions.set(solid.id, plus([solid.x, solid.y, solid.z], displacement));
      continue;
    }
    const panel = spec.panels.find(value => value.id + '/panel' === part.id);
    if (!panel) invalid(`«${part.name}» — исходная полка не найдена.`);
    if (excess > tolerance) {
      const end = part.frame && framePoint(part.frame, [0, 1, 0]);
      const depthStep = end && local(end, yaw)[2] - local(part.frame!.origin, yaw)[2];
      if (panel.role !== 'shelf' || panel.outline !== 'rectangle' || panel.contours || panel.bend || panel.holes.length ||
          panel.milling?.length || !depthStep || !close(depthStep, 1) || panel.vSize - excess < 100)
        invalid(`«${part.name}» — полку с обработкой или другой ориентацией нельзя автоматически укоротить.`);
    }
    panels.push({ ...panel, ...position(plus([panel.x, panel.y, panel.z], displacement)), vSize: panel.vSize - excess });
  }
  const lift = opening === 'lift';
  const module = { ...source, doors: 1, frontMaterial: finish.id, frontMilling: undefined, hingeSides: undefined };
  const pivot = plus(origin(source), rotateY([2, lift ? source.height - 2 : source.plinth + 2, 0], yawMatrix(yaw)));
  const axis = lift ? rotateY([1, 0, 0], yawMatrix(yaw)) : [0, 1, 0] as Vec3;
  const label = `${lift ? 'Подъёмный фасад' : 'Распашной фасад'} · ${source.name}`.slice(0, 140);
  const motion: Motion = { id: namespace('cover', [moduleId]), label, kind: 'door', base: 0,
    tracks: [{ type: 'hinge', partIds: [`${moduleId}/door-0`], axis, pivot, angleDegrees: lift ? 90 : 120 }] };
  return { module, panels, solidPositions, motion, trayMotionId: slide.id };
}

export function rebuildBank(input: WebSpec, raw: unknown): { spec: WebSpec; scene: Scene } {
  const request = kitchenBankRevisionSchema.parse(raw);
  const spec = webSpecSchema.parse(input);
  const before = compileScene(spec);
  const replaced = new Set([...(request.upper?.moduleIds ?? []), ...(request.applianceColumn?.moduleIds ?? []),
    ...(request.storageColumn?.moduleIds ?? [])]);
  const changed = new Set([...replaced, ...(request.conceal?.map(item => item.moduleId) ?? [])]);
  const sourceModules = new Map(spec.modules.map(module => [module.id, module]));
  const partOwners = new Map([...before.panels, ...(before.solids ?? [])].map(part => [part.id, part.moduleId]));
  const groupOwners = new Map((before.groups ?? []).map(group => [group.id, group.moduleId]));
  const translations = new Map<string, Vec3>();
  for (const value of changed) if (!sourceModules.has(value)) invalid(`Исходный модуль ${value} не найден.`);
  const owner = (target: { id: string; kind: 'part' | 'group' | 'module' }) =>
    target.kind === 'part' ? partOwners.get(target.id) : target.kind === 'group' ? groupOwners.get(target.id) : target.id;
  for (const edit of spec.objectEdits ?? []) {
    const moduleId = owner(edit.target);
    if (moduleId && changed.has(moduleId)) {
      if (edit.action !== 'translate' || edit.target.kind !== 'module')
        invalid(`В модуле ${moduleId} есть собственная обработка, которую нельзя переносить автоматически.`);
      translations.set(moduleId, plus(translations.get(moduleId) ?? [0, 0, 0], edit.delta));
    }
    if (edit.action === 'align' && 'target' in edit.to && replaced.has(owner(edit.to.target) ?? '') ||
        edit.action === 'relocateMount' && (replaced.has(partOwners.get(edit.host) ?? '') || edit.fasteners?.some(value => replaced.has(owner(value) ?? ''))))
      invalid('Сохраняемая операция ссылается на перестраиваемую часть пеналов.');
  }
  if (spec.fittings?.some(fitting => fitting.moduleId && replaced.has(fitting.moduleId)) ||
      spec.sharedRuns?.some(run => run.moduleIds.some(value => changed.has(value))))
    invalid('Выбранные модули содержат отдельную фурнитуру или входят в общую конструкцию.');
  const placed = (value: string) => {
    const source = sourceModules.get(value)!;
    return { ...source, ...position(plus(origin(source), translations.get(value) ?? [0, 0, 0])) };
  };
  const original = replaced.size ? compileScene({ ...spec, objectEdits: undefined }) : before;
  const rebuilt: WebSpec[] = [];
  function keepPlacement(ids: string[], fragment: WebSpec) {
    const vectors = ids.map(value => translations.get(value) ?? [0, 0, 0]);
    const delta: Vec3 = [vectors[0][0], vectors[0][1], vectors[0][2]];
    if (vectors.some(value => value.some((coordinate, axis) => !close(coordinate, delta[axis]))))
      invalid('Для перестройки выбранным секциям нужен один общий перенос ряда.');
    if (delta.some(value => value !== 0)) {
      fragment.objectEdits = [...(fragment.objectEdits ?? []), ...fragment.modules.map(module => ({
        action: 'translate' as const, target: { kind: 'module' as const, id: module.id }, delta,
      }))];
    }
    rebuilt.push(fragment);
  }
  if (request.upper) {
    const { moduleIds } = request.upper;
    keepPlacement(moduleIds, upperSpec(original, moduleIds.map(value => sourceModules.get(value)!), request.upper));
  }
  if (request.applianceColumn) {
    const { moduleIds } = request.applianceColumn;
    keepPlacement(moduleIds, columnSpec(original, moduleIds.map(value => sourceModules.get(value)!), request.applianceColumn, 'appliance'));
  }
  if (request.storageColumn) {
    const { moduleIds } = request.storageColumn;
    keepPlacement(moduleIds, columnSpec(original, moduleIds.map(value => sourceModules.get(value)!), request.storageColumn, 'storage'));
  }
  const covers = request.conceal?.map(item => concealAppliance(spec, before, placed(item.moduleId), sourceModules.get(item.moduleId)!, item)) ?? [];
  const coverModules = new Map(covers.map(cover => [cover.module.id, cover.module]));
  const coverPanels = new Map(covers.flatMap(cover => cover.panels.map(panel => [panel.id, panel] as const)));
  const coverSolids = new Map(covers.flatMap(cover => [...cover.solidPositions]));
  const prerequisites = new Map(covers.map(cover => [cover.trayMotionId, cover.motion.id]));
  const keepPart = (part: { id: string }, suffix: string) => !replaced.has(partOwners.get(part.id + suffix) ?? '');
  const keptMotions = (spec.motions ?? []).filter(motion => {
    const removed = motion.tracks.flatMap(track => track.partIds).map(value => replaced.has(partOwners.get(value) ?? ''));
    if (removed.some(Boolean) && !removed.every(Boolean)) invalid(`«${motion.label}» связан с перестраиваемыми и сохраняемыми деталями.`);
    return !removed.includes(true);
  });
  const notes = [...new Set([...spec.assumptions, ...rebuilt.flatMap(fragment => fragment.assumptions),
    ...covers.map(cover => `«${cover.module.name}»: перед выдвижением полки откройте её фасад.`.slice(0, 300))])];
  const result = webSpecSchema.parse({ ...spec,
    modules: [...spec.modules.filter(module => !replaced.has(module.id)).map(module => coverModules.get(module.id) ?? module),
      ...rebuilt.flatMap(fragment => fragment.modules)],
    groups: [...(spec.groups ?? []).filter(group => !replaced.has(groupOwners.get(group.id) ?? '')),
      ...rebuilt.flatMap(fragment => fragment.groups ?? [])],
    panels: [...spec.panels.filter(part => keepPart(part, '/panel')).map(part => coverPanels.get(part.id) ?? part),
      ...rebuilt.flatMap(fragment => fragment.panels)],
    solids: [...(spec.solids ?? []).filter(part => keepPart(part, '/solid')).map(part => {
      const coordinates = coverSolids.get(part.id);
      return coordinates ? { ...part, ...position(coordinates) } : part;
    }), ...rebuilt.flatMap(fragment => fragment.solids ?? [])],
    motions: [...keptMotions.map(motion => {
      const coverId = prerequisites.get(motion.id);
      return coverId ? { ...motion, requiresOpen: [...new Set([...(motion.requiresOpen ?? []), coverId])] } : motion;
    }), ...rebuilt.flatMap(fragment => fragment.motions ?? []), ...covers.map(cover => cover.motion)],
    fittings: [...(spec.fittings ?? []), ...rebuilt.flatMap(fragment => fragment.fittings ?? [])],
    objectEdits: [...(spec.objectEdits ?? []).filter(edit => !replaced.has(owner(edit.target) ?? '')),
      ...rebuilt.flatMap(fragment => fragment.objectEdits ?? [])],
    assumptions: notes.slice(0, 20),
  });
  return { spec: result, scene: compileScene(result) };
}
