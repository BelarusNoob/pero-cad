import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { rotateY, transformedAabb, yawMatrix } from '@bazis/geometry';
import { z } from 'zod';
import { line, rectangle, roundedRect, transformPath } from './contours.js';
import { multiplyRotation } from './frames.js';
import { coordinate, size, title } from './geometry-schema.js';
import { compileScene } from './scene.js';
import { tallFrontStockNote, type KitchenTallFrontStock } from './kitchen-tall-front-stock.js';
import { kitchenCargoTitle, wholeKitchenPullout } from './kitchen-cargo.js';
import { material, materialOptions, modelError, moduleSchema, webSpecSchema, type Frame, type FreePanel, type Material, type Module, type Scene, type Segment, type Vec2, type Vec3, type WebSpec } from './spec.js';

const shortId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/);
const yaw = moduleSchema.shape.yaw;
const assumptions = z.array(z.string().trim().min(1).max(300)).max(20);
const stock = materialOptions();
const cabinetBoards = stock.filter(m => m.kind === 'board' && m.unit === 'м²' && !m.id.startsWith('worktop-'));
const backs = stock.filter(m => m.kind === 'back');
export const kitchenMaterialOptions = {
  boardMaterial: cabinetBoards,
  frontMaterial: stock.filter(m => m.kind === 'front' && !m.id.startsWith('front-glass-')),
  backMaterial: backs,
  edgeMaterial: stock.filter(m => m.kind === 'edge'),
  topMaterial: stock.filter(m => m.kind === 'board'),
  drawerBottomMaterial: [...cabinetBoards, ...backs],
  handleMaterial: stock.filter(m => m.kind === 'metal'),
};
function materialIds(options: readonly Material[]) {
  const ids = options.map(m => m.id) as [string, ...string[]];
  return z.enum(ids);
}
const boardMaterial = materialIds(kitchenMaterialOptions.boardMaterial);
const topMaterial = materialIds(kitchenMaterialOptions.topMaterial);
const finishes = z.object({
  boardMaterial: boardMaterial.optional(), frontMaterial: materialIds(kitchenMaterialOptions.frontMaterial).optional(),
  backMaterial: materialIds(kitchenMaterialOptions.backMaterial).optional(), edgeMaterial: materialIds(kitchenMaterialOptions.edgeMaterial).optional(),
  topMaterial: topMaterial.optional(),
}).strict();
const drawerBox = moduleSchema.shape.drawerBox.unwrap().extend({
  materialId: boardMaterial.optional(), bottomMaterialId: materialIds(kitchenMaterialOptions.drawerBottomMaterial).optional(),
}).optional();
const handle = moduleSchema.shape.frontHandle.unwrap().extend({
  materialId: materialIds(kitchenMaterialOptions.handleMaterial).default('metal-brass'),
}).optional();

const planSchema = z.object({
  id: shortId, name: title, kind: z.enum(['lower', 'upper', 'tall', 'island']),
  origin: z.tuple([coordinate, coordinate, coordinate]), yaw,
  length: size.optional(), depth: size.optional(), height: size.optional(), purpose: z.string().trim().min(1).max(240),
}).strict();
export const kitchenOverviewSchema = z.object({
  name: title, assumptions: assumptions.max(40).default([]), finishes: finishes.optional(), plans: z.array(planSchema).min(1).max(12),
}).strict();

const cutout = z.object({
  x: z.number().nonnegative(), z: z.number().nonnegative(), width: size, depth: size,
  radius: z.number().min(0).max(500).default(0),
}).strict();
const equipment = z.object({
  kind: z.enum(['sink', 'cooktop', 'oven', 'microwave', 'compact-device', 'dishwasher', 'refrigerator', 'coffee-machine']),
  label: title.optional(), width: size.optional(), height: size.optional(), depth: size.optional(),
  cutout: cutout.optional(), slideOut: z.boolean().optional(), surround: z.boolean().optional(),
  faucet:z.literal('arched-dark').optional(),
}).strict();
const glazingFrame = z.object({
  left: size.min(4).optional(), right: size.min(4).optional(), rail: size.min(4).optional(),
  source: z.enum(['photo', 'specified']),
}).strict();
const hardware = z.object({
  name: title, sku: z.string().trim().min(1).max(120).optional(), quantity: z.number().int().positive().max(500),
  group: z.enum(['hardware', 'fastener']).default('hardware'),
}).strict();
const sectionSchema = z.object({
  id: shortId, name: title, kind: z.enum(['doors', 'drawers', 'sink', 'appliance', 'open', 'pullout']),
  height: size.min(100).optional(), depth: size.min(60).optional(),
  doors: z.number().int().min(1).max(6).optional(), drawers: z.number().int().min(1).max(12).optional(),
  shelves: z.number().int().min(0).max(20).optional(),
  front: z.enum(['slab', 'frame', 'glass', 'lift']).optional(),
  glass: z.enum(['graphite', 'clear']).optional(),
  glazingFrame: glazingFrame.optional(),
  finishes: finishes.optional(), drawerBox,
  handle, hanging: moduleSchema.shape.hanging,
  equipment: equipment.optional(), hardware: z.array(hardware).max(12).optional(),
  lightingK: z.number().int().min(2200).max(6500).optional(),
}).strict();
export const kitchenModuleSchema = sectionSchema.extend({
  width: size.min(100),
  zones: z.array(sectionSchema.extend({ height: size.min(100) })).min(2).max(8).optional(),
});

const worktopSchema = z.object({
  materialId: topMaterial.optional(), thickness: size.max(150).optional(),
  windowSill: z.object({ start: z.number().nonnegative(), width: size, extraDepth: size }).strict().optional(),
}).strict();
export const kitchenRunHeaderSchema = z.object({
  runId: shortId, assumptions: assumptions.optional(), finishes: finishes.optional(),
  plinth: z.number().finite().min(0).max(300).optional(), worktop: worktopSchema.nullable().optional(),
}).strict();
export const kitchenRunSchema = kitchenRunHeaderSchema.extend({ modules: z.array(kitchenModuleSchema).min(1).max(24) });
export const kitchenLayoutGuidance = [
  'Все размеры в мм. origin — нижний левый передний угол ряда. При yaw=0 +X идёт вдоль ряда, +Z в глубину, +Y вверх. yaw=90 ведёт ряд вдоль −Z.',
  'Порядок modules вдоль ряда. Сумма ширин равна заданной length. height и depth в плане — наибольший номинальный габарит корпусов. Указывай известные значения; размеры по фото помечай допущениями.',
  'zones снизу вверх. Зоны делят ширину модуля и в сумме дают его высоту. Общие фасады, отделки и ручки наследуются подходящими зонами. Количества могут повторять явные значения зон. Технику и оснащение указывай в конкретной зоне, если адрес неоднозначен. У appliance/open нет дверей, ящиков и ручек.',
  'frame — один реальный фрезерованный пояс. lift — створка на горизонтальной оси. glass — стеклянная вставка и алюминиевые профили на отдельном корпусе без столешницы, ящиков и обычной ручки.',
  'Для мойки и варочной cutout.x/z отсчитываются от переднего левого угла своего модуля; отверстие остаётся внутри опор корпуса. Если под прибором нужны ящики, выдели нижнюю зону ящиков и верхнюю свободную зону под прибор.',
  'Для ниши equipment.width/height/depth — монтажный объём внутри корпуса. Для столешницы высота включает её толщину; lower/island получают общую столешницу по умолчанию, worktop:null отключает её.',
  'windowSill.start отсчитывается вдоль ряда, extraDepth прибавляется сзади. У одной столешницы вдоль ряда одинаковые глубина, материал, уровень и толщина.',
  'В полях материалов используй только разрешённые каталожные ID подходящего назначения. Марку, декор или артикул из ТЗ, которого нет в каталоге, сохрани дословно в assumptions. Стекло задаётся через front:glass и glass.',
  'Артикулы фурнитуры указывай при наличии точного артикула. Для неизвестных артикулов сохрани наименование и количество без sku.',
].join(' ');

export type KitchenOverview = z.infer<typeof kitchenOverviewSchema>;
export type KitchenRun = z.infer<typeof kitchenRunSchema>;
type Plan = z.infer<typeof planSchema>;
type Section = z.infer<typeof sectionSchema>;
type SourceModule = z.infer<typeof kitchenModuleSchema>;
type Worktop = z.infer<typeof worktopSchema>;
type Equipment = z.infer<typeof equipment>;
type EquipmentFit = { x: number; y: number; z: number; width: number; height: number; depth: number };
type Envelope = ReturnType<typeof transformedAabb> & { name: string };

export const kitchenRunDefaults: Record<Plan['kind'], { height: number; depth: number; plinth: number }> = {
  lower: { height: 900, depth: 620, plinth: 100 }, upper: { height: 720, depth: 340, plinth: 0 },
  tall: { height: 2400, depth: 620, plinth: 100 }, island: { height: 900, depth: 820, plinth: 100 },
};
const deviceNames: Record<Equipment['kind'], string> = {
  sink: 'Мойка', cooktop: 'Варочная панель', oven: 'Духовой шкаф', microwave: 'СВЧ', 'compact-device': 'Компактный встроенный прибор',
  dishwasher: 'Посудомоечная машина', refrigerator: 'Холодильник', 'coffee-machine': 'Кофемашина',
};
const epsilon = 0.05;

function reject(message: string, runId?: string): never {
  throw Object.assign(modelError('MODEL_INVALID', message), runId ? { runId } : {});
}

// Preserve stable source ids while leaving room for the generated WebSpec suffixes.
function key(...parts: string[]) {
  const combined = parts.join('-');
  return combined.length <= 63 ? combined : `${combined.slice(0, 43)}-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 19)}`;
}

export function kitchenSectionId(runId: string, moduleId: string, zoneId?: string) {
  return zoneId ? key(runId, moduleId, zoneId) : key(runId, moduleId);
}

function name(base: string, part: string) {
  return `${base} · ${part}`.slice(0, 140);
}

function position(origin: Vec3, yaw: Plan['yaw'], local: Vec3): Vec3 {
  const offset = rotateY(local, yawMatrix(yaw));
  return [origin[0] + offset[0], origin[1] + offset[1], origin[2] + offset[2]];
}

function point(origin: Vec3, yaw: Plan['yaw'], [x, y, z]: Vec3) {
  const world = position(origin, yaw, [x, y, z]);
  return { x: world[0], y: world[1], z: world[2] };
}

function outside(value: number, allowed: number) {
  return value > allowed + epsilon;
}

function unique<T>(items: T[], identity: (item: T) => string, role: string) {
  const seen = new Set<string>();
  for (const item of items) {
    const id = identity(item);
    if (seen.has(id)) reject(`Повторяется ${role} «${id}».`);
    seen.add(id);
  }
}

type RunBuild = {
  modules: Module[]; panels: NonNullable<z.input<typeof webSpecSchema.shape.panels>>;
  solids: NonNullable<z.input<typeof webSpecSchema.shape.solids>>;
  groups: NonNullable<WebSpec['groups']>; motions: NonNullable<WebSpec['motions']>;
  fittings: NonNullable<WebSpec['fittings']>; sharedRuns: NonNullable<WebSpec['sharedRuns']>;
  objectEdits: NonNullable<WebSpec['objectEdits']>; notes: string[]; envelopes: Envelope[];
};

function collect(): RunBuild {
  return { modules: [], panels: [], solids: [], groups: [], motions: [], fittings: [], sharedRuns: [], objectEdits: [], notes: [], envelopes: [] };
}

function addSolid(run: RunBuild, source: { id: string; name: string; groupId: string; location: Vec3; yaw: Plan['yaw']; materialId: string;
    contours: Segment[][]; thickness: number; horizontal?: boolean; role?: string }) {
  const theta = source.yaw * Math.PI / 360;
  const rotation: Frame['rotation'] = [0, Math.sin(theta), 0, Math.cos(theta)];
  const horizontal: Frame['rotation'] = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
  run.solids.push({
    id: source.id, name: source.name, groupId: source.groupId, role: source.role ?? 'component',
    materialId: source.materialId, x: source.location[0], y: source.location[1], z: source.location[2],
    rotation: source.horizontal ? multiplyRotation(rotation, horizontal) : rotation,
    geometry: { kind: 'extrusion', contours: source.contours, height: source.thickness },
  });
  return `${source.id}/solid`;
}

function addFlat(run: RunBuild, part: { id: string; name: string; groupId: string; materialId: string; width: number; height: number;
    thickness: number; origin: Vec3; yaw: Plan['yaw']; role: FreePanel['role']; horizontal?: boolean }) {
  const theta = part.yaw * Math.PI / 360;
  const rotation: Frame['rotation'] = [0, Math.sin(theta), 0, Math.cos(theta)];
  const horizontal: Frame['rotation'] = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
  run.panels.push({ id: part.id, name: part.name, groupId: part.groupId, materialId: part.materialId,
    x: part.origin[0], y: part.origin[1], z: part.origin[2], plane: 'xy', uSize: part.width, vSize: part.height,
    thickness: part.thickness, role: part.role, rotation: part.horizontal ? multiplyRotation(rotation, horizontal) : rotation });
  return `${part.id}/panel`;
}

const glassFrameDepth = 22;

function glazedDoors(run: RunBuild, module: Module, section: Section, front: Vec3, doorCount: number) {
  const { id, width, height, plinth, yaw } = module;
  const span = width / doorCount;
  const faceHeight = height - plinth - 4;
  const defaultRail = Math.min(28, (span - 4) / 4, faceHeight / 4);
  const leftStile = section.glazingFrame?.left ?? defaultRail, rightStile = section.glazingFrame?.right ?? defaultRail;
  const rail = section.glazingFrame?.rail ?? defaultRail;
  const glassMaterial = section.glass === 'clear' ? 'front-glass-clear-6' : 'front-glass-graphite-6';
  const glassThickness = material(glassMaterial).thickness;
  for (let i = 0; i < doorCount; i++) {
    const groupId = key(id, 'glass', String(i + 1));
    const label = name(module.name, `Витрина ${i + 1}`);
    run.groups.push({ id: groupId, moduleId: id, name: label });
    const left = i * span + 2, bottom = plinth + 2, leaf = span - 4;
    const clearWidth = leaf - leftStile - rightStile;
    if (clearWidth <= 0 || faceHeight <= 2 * rail) reject(`${section.name} — стекло не помещается между профилями рамки.`);
    const box = [
      { suffix: 'left', x: 0, y: 0, w: leftStile, h: faceHeight },
      { suffix: 'right', x: leaf - rightStile, y: 0, w: rightStile, h: faceHeight },
      { suffix: 'bottom', x: leftStile, y: 0, w: clearWidth, h: rail },
      { suffix: 'top', x: leftStile, y: faceHeight - rail, w: clearWidth, h: rail },
    ];
    const parts = box.map(({ suffix, x, y, w, h }) => addSolid(run, {
      id: key(groupId, suffix), name: name(label, 'Алюминиевый профиль'), groupId, yaw,
      location: position(front, yaw, [left + x, bottom + y, 0]),
      materialId: 'metal-aluminum-graphite', contours: [rectangle(w, h)], thickness: glassFrameDepth,
    }));
    parts.push(addFlat(run, {
      id: key(groupId, 'pane'), name: name(label, material(glassMaterial).name), groupId, yaw,
      materialId: glassMaterial, width: clearWidth, height: faceHeight - 2 * rail, thickness: glassThickness,
      role: 'front', origin: position(front, yaw, [left + leftStile, bottom + rail, (glassFrameDepth - glassThickness) / 2]),
    }));
    const leftHand = i % 2 === 0;
    run.motions.push({ id: groupId, label, kind: 'door', base: 0, tracks: [{ type: 'hinge', partIds: parts,
      axis: [0, 1, 0], pivot: position(front, yaw, [leftHand ? left : left + leaf, bottom, 0]), angleDegrees: leftHand ? 90 : -90 }] });
  }
}

function finishedDoorParts(module: Module, index: number) {
  const front = `${module.id}/door-${index}`;
  return module.frontHandle ? [front, `${front}-handle/bar`, `${front}-handle/post-0`, `${front}-handle/post-1`] : [front];
}

function liftDoors(run: RunBuild, module: Module, front: Vec3) {
  const { width, height, yaw } = module;
  for (let i = 0; i < module.doors; i++) {
    const label = name(module.name, 'Подъёмный фасад');
    const top = height - (module.worktopThickness ?? 0) - 2;
    run.motions.push({ id: key(module.id, 'lift', String(i + 1)), label, kind: 'door', base: 0, tracks: [{
      type: 'hinge', axis: position([0, 0, 0], yaw, [1, 0, 0]), pivot: position(front, yaw, [i * width / module.doors + 2, top, module.countertop ? 15 : 0]),
      angleDegrees: 90, partIds: finishedDoorParts(module, i),
    }] });
  }
}

function pullout(run: RunBuild, module: Module, front: Vec3, trays: number) {
  const { width, height, plinth, depth, yaw } = module;
  const t = material(module.boardMaterial).thickness;
  const overhang = module.countertop ? 15 : 0;
  const frontThickness = material(module.frontMaterial).thickness;
  const back = module.back ? material(module.backMaterial).thickness : 0;
  const clearDepth = depth - overhang - frontThickness - back - 20;
  const left = t + 12;
  const widthOfTray = width - 2 * left;
  if (widthOfTray < 60 || clearDepth < 60) reject(`${module.name} — выдвижная секция не входит в проём.`);
  const id = key(module.id, 'carriage');
  const label = name(module.name, 'Выдвижная секция');
  run.groups.push({ id, moduleId: module.id, name: label });
  const usable = height - plinth - (module.worktopThickness ?? 0) - 2 * t;
  const step = usable / trays;
  if (step < t + 30) reject(`${module.name} — по высоте не помещаются лотки выдвижной секции.`);
  const moving = finishedDoorParts(module, 0);
  for (let i = 0; i < trays; i++) {
    const y = plinth + 2 * t + 8 + i * step;
    moving.push(addFlat(run, { id: key(id, String(i + 1)), groupId: id, name: name(label, `Полка ${i + 1}`),
      origin: position(front, yaw, [left, y, overhang + frontThickness + 4]), yaw,
      materialId: module.boardMaterial, width: widthOfTray, height: clearDepth, thickness: t, horizontal: true, role: 'shelf' }));
  }
  for (const [i, x] of [left, left + widthOfTray - 12].entries()) {
    moving.push(addSolid(run, { id: key(id, 'post', String(i + 1)), groupId: id, name: name(label, 'Стойка лотков'),
      location: position(front, yaw, [x, plinth + t + 8, overhang + frontThickness + clearDepth - 12]), yaw,
      materialId: 'metal-zinc', contours: [rectangle(12, usable - 16)], thickness: 12, role: 'hardware_proxy' }));
  }
  run.motions.push({ id, label, kind: 'drawer', base: 0, tracks: [{ type: 'slide', partIds: moving,
    offset: position([0, 0, 0], yaw, [0, 0, -Math.min(clearDepth * 0.8, 530)]) }] });
}

function innerClearance(module: Module) {
  const t = material(module.boardMaterial).thickness;
  const back = module.back ? material(module.backMaterial).thickness : 0;
  const top = module.worktopThickness ?? 0, overhang = module.countertop ? 15 : 0;
  const front = module.doors || module.drawers ? material(module.frontMaterial).thickness : 0;
  return { t, front: front + overhang, back: module.depth - back, h: module.height - module.plinth - 2 * t - top };
}

function topOpening(module: Module, device: Equipment, run: RunBuild): NonNullable<Module['worktopOpenings']>[number] {
  if (!module.countertop) reject(`${module.name} — для ${deviceNames[device.kind].toLowerCase()} нужна столешница.`);
  const clear = innerClearance(module);
  const width = Math.min(device.width ? device.width - 18 : 480, module.width - 2 * clear.t - 30);
  const depth = Math.min(device.depth ? device.depth - 18 : 390, clear.back - clear.front - 36);
  const chosen = device.cutout ?? { x: (module.width - width) / 2, z: (clear.front + clear.back - depth) / 2,
    width, depth, radius: Math.min(12, width / 4, depth / 4) };
  if (chosen.width < 45 || chosen.depth < 45 || chosen.radius * 2 > Math.min(chosen.width, chosen.depth) ||
      chosen.x <= clear.t + 0.1 || chosen.x + chosen.width >= module.width - clear.t - 0.1 ||
      chosen.z <= clear.front + 0.1 || chosen.z + chosen.depth >= clear.back - 0.1)
    reject(`${module.name} — монтажный вырез пересекает опоры или выходит за размер корпуса.`);
  if (!device.cutout) run.notes.push(`${module.name}: принят эскизный вырез ${chosen.width} × ${chosen.depth} мм. Сверить с шаблоном выбранной техники.`);
  return chosen;
}

function topDevice(run: RunBuild, module: Module, device: Equipment, opening: ReturnType<typeof topOpening>, front: Vec3) {
  const { id, yaw, height } = module;
  const { x, z, width, depth, radius } = opening;
  const kind = device.kind;
  const externalW = device.width ?? width + 18, externalD = device.depth ?? depth + 18;
  const marginX = (externalW - width) / 2, marginZ = (externalD - depth) / 2;
  const outsideX = x - marginX, outsideZ = z - marginZ;
  const label = name(module.name, device.label ?? deviceNames[kind]);
  if (marginX < 0 || marginZ < 0 || outsideX < 0 || outsideZ < 0 ||
      outside(externalW + outsideX, module.width) || outside(externalD + outsideZ, module.depth))
    reject(`${label} — наружный габарит не перекрывает вырез или выходит за столешницу.`);
  const flush = marginX === 0 && marginZ === 0;
  if (flush) run.notes.push(`${label}: предварительно принят монтаж заподлицо${kind === 'sink' ? ', без выступающей отбортовки' : ''}.`);

  const groupId = key(id, 'device');
  run.groups.push({ id: groupId, moduleId: id, name: name(label, 'Монтажная геометрия') });
  const put = (suffix: string, partName: string, xyz: Vec3, contours: Segment[][], thickness: number, mat: string) => addSolid(run, {
    id: key(groupId, suffix), name: name(label, partName), groupId, yaw,
    location: position(front, yaw, xyz), materialId: mat, contours, thickness, horizontal: true, role: 'appliance-envelope',
  });
  function intersectingShelf(min: Vec3, max: Vec3) {
    if (!module.shelves) return;
    const obstacle = transformedAabb(min, max, yaw, front);
    const { panels } = compileScene({ version: 1, name: module.name, modules: [module], panels: [], assumptions: [] });
    return panels.find(p => p.role === 'shelf' && p.min.every((lower, i) =>
      Math.min(p.max[i], obstacle.max[i]) - Math.max(lower, obstacle.min[i]) > 1e-6));
  }
  const outer = roundedRect(externalW, externalD, radius);
  const bottomTop = module.plinth + material(module.boardMaterial).thickness;
  if (kind === 'sink') {
    const bowlHeight = device.height ?? 180;
    const bowlBottom = height - bowlHeight;
    const floorThickness = 1.5;
    if (bowlHeight <= floorThickness || bowlBottom < bottomTop)
      reject(`${label} — чаша не помещается под столешницей при глубине ${bowlHeight} мм.`);
    const shelf = intersectingShelf([x, bowlBottom, z], [x + width, height, z + depth]);
    if (shelf) reject(`${label} — чаша пересекает полку «${shelf.name}».`);

    const openingPath = roundedRect(width, depth, radius);
    const wall = 2;
    const inner = roundedRect(width - 2 * wall, depth - 2 * wall, Math.max(0, radius - wall));
    const shifted = transformPath(inner, ([u, v]) => [u + wall, v + wall]);
    const rimOrigin: Vec3 = [outsideX, height + 2, outsideZ];
    if (marginX > 0 && marginZ > 0) {
      const gap = transformPath(openingPath, ([u, v]) => [u + marginX, v + marginZ]);
      put('rim', 'Бортик', rimOrigin, [outer, gap], 2, 'metal-stainless');
    } else if (!flush) {
      // The boundaries coincide on two sides. Close the two remaining bands independently.
      const acrossWidth = marginX > 0;
      const margin = acrossWidth ? marginX : marginZ;
      const span = acrossWidth ? externalD : externalW;
      const r = radius;
      const arc = (start: Vec2, end: Vec2, center: Vec2, clockwise = false): Segment =>
        ({ type: 'arc', start, end, center, clockwise });
      const straight = span > 2 * r;
      const band = r ? [
        line([r, 0], [r + margin, 0]),
        arc([r + margin, 0], [margin, r], [r + margin, r], true),
        ...(straight ? [line([margin, r], [margin, span - r])] : []),
        arc([margin, span - r], [r + margin, span], [r + margin, span - r], true),
        line([r + margin, span], [r, span]),
        arc([r, span], [0, span - r], [r, span - r]),
        ...(straight ? [line([0, span - r], [0, r])] : []),
        arc([0, r], [r, 0], [r, r]),
      ] : rectangle(margin, span);
      const paths = acrossWidth
        ? [band, transformPath(band, ([u, v]) => [externalW - u, v], true)]
        : [transformPath(band, ([u, v]) => [v, u], true), transformPath(band, ([u, v]) => [v, externalD - u])];
      for (const [i, path] of paths.entries())
        put(`rim-${i + 1}`, `Опорная полоса ${i + 1}`, rimOrigin, [path], 2, 'metal-stainless');
      run.notes.push(`${label}: предварительно приняты две опорные полосы бортика по сторонам с припуском.`);
    }
    put('walls', 'Стенки чаши', [x, height, z], [openingPath, shifted], bowlHeight - floorThickness, 'metal-stainless');
    put('floor', 'Дно чаши', [x, bowlBottom + floorThickness, z], [openingPath], floorThickness, 'metal-stainless');
    if(device.faucet)mountArchedFaucet(run,module,groupId,front,opening);
    if (!device.height) run.notes.push(`${label}: глубина чаши условно ${bowlHeight} мм.`);
  } else {
    const housingHeight = device.height ?? 55;
    const glassThickness = 4, markerThickness = 0.25;
    const housingTop = flush ? height - glassThickness : height;
    const glassTop = flush ? height - markerThickness : height + glassThickness;
    const housingBottom = height - housingHeight;
    if (housingBottom < bottomTop || housingBottom >= housingTop)
      reject(`${label} — под столешницей не помещается корпус варочной панели.`);
    const shelf = intersectingShelf([x + 2, housingBottom, z + 2], [x + width - 2, housingTop, z + depth - 2]);
    if (shelf) reject(`${label} — корпус варочной панели пересекает полку «${shelf.name}».`);
    put('glass', 'Стекло', [outsideX, glassTop, outsideZ], [outer], glassTop - housingTop, 'component-appliance-dark');
    put('housing', 'Корпус', [x + 2, housingTop, z + 2], [roundedRect(width - 4, depth - 4, Math.max(0, radius - 2))],
      housingTop - housingBottom, 'component-appliance-dark');
    if (!device.height) run.notes.push(`${label}: монтажная высота под столешницей принята ${housingHeight} мм.`);
    const markerR = Math.min(externalW, externalD) * 0.145;
    for (const [i, [u, v]] of [[0.26, 0.26], [0.74, 0.26], [0.26, 0.74], [0.74, 0.74]].entries()) {
      put(`zone-${i + 1}`, `Контур конфорки ${i + 1}`, [outsideX + u * externalW, glassTop + markerThickness, outsideZ + v * externalD], [
        [{ type: 'circle', center: [0, 0], radius: markerR }], [{ type: 'circle', center: [0, 0], radius: markerR - 1.15 }],
      ], markerThickness, 'metal-stainless');
    }
  }
}

function mountArchedFaucet(run:RunBuild,module:Module,groupId:string,front:Vec3,opening:ReturnType<typeof topOpening>) {
  const pipe=9,base=18,body=195,radius=Math.min(74,opening.depth*.19);
  const rear=opening.z+opening.depth, available=module.depth-rear;
  if(available<base*2+9)reject('Смеситель не помещается между задней кромкой чаши и торцом столешницы.');
  const mount=rear+Math.min(53,available-base-4);
  if(mount-2*radius<opening.z+12||mount-2*radius>rear-18)
    reject('Излив смесителя должен оканчиваться над светом чаши.');
  const out=2*radius+pipe,inner=2*radius-pipe,center:Vec2=[radius,body];
  const profile:Segment[]=[
    line([-base,0],[-base,12]),line([-base,12],[-pipe,19]),line([-pipe,19],[-pipe,body]),
    {type:'arc',start:[-pipe,body],end:[out,body],center,clockwise:true},
    line([out,body],[out,body-34]),line([out,body-34],[inner,body-34]),line([inner,body-34],[inner,body]),
    {type:'arc',start:[inner,body],end:[pipe,body],center,clockwise:false},
    line([pipe,body],[pipe,19]),line([pipe,19],[base,12]),line([base,12],[base,0]),line([base,0],[-base,0]),
  ];
  const yaw=((module.yaw+90)%360) as Plan['yaw'];
  addSolid(run,{id:key(groupId,'faucet'),name:'Тёмный дугообразный смеситель',groupId,role:'kitchen-faucet',
    materialId:'component-kitchen-faucet-dark',location:position(front,module.yaw,[opening.x+opening.width/2-pipe,module.height,mount]),
    yaw,contours:[profile],thickness:2*pipe});
  run.notes.push('Смеситель показан эскизной дугой по виду. Артикул, монтажное отверстие и подводку сверить перед изготовлением.');
}

function equipmentFit(module: Module, device: Equipment): EquipmentFit {
  const { t, h, front, back } = innerClearance(module);
  const width = device.width ?? module.width - 2 * t - 16;
  const height = device.height ?? h - (device.slideOut ? t + 22 : 16);
  const depth = device.depth ?? back - front - 24;
  const tray = device.slideOut ? t + 5 : 0;
  if (Math.min(width, height, depth) < 35 || outside(width, module.width - 2 * t) ||
      outside(height + tray, h) || outside(depth, back - front - 2))
    reject(`${module.name} — монтажный габарит техники не помещается в световой проём.`);
  return { x: (module.width - width) / 2, y: module.plinth + t + tray, z: front + 2, width, height, depth };
}

function fillBuiltInOpening(run:RunBuild,module:Module,fit:EquipmentFit,front:Vec3) {
  const {id,yaw,plinth,height,width}=module;
  const {t}=innerClearance(module), stock=material(module.frontMaterial);
  const left=t+1,right=width-t-1,bottom=plinth+t+1,top=height-t-1;
  const margin=5, trimLeft=fit.x-margin,trimRight=fit.x+fit.width+margin;
  const trimBottom=fit.y-margin,trimTop=fit.y+fit.height+margin;
  const strips=[
    ['lower',left,bottom,right-left,trimBottom-bottom],
    ['upper',left,trimTop,right-left,top-trimTop],
    ['left',left,Math.max(bottom,trimBottom),trimLeft-left,Math.min(top,trimTop)-Math.max(bottom,trimBottom)],
    ['right',trimRight,Math.max(bottom,trimBottom),right-trimRight,Math.min(top,trimTop)-Math.max(bottom,trimBottom)],
  ] as const;
  const groupId=key(id,'surround');
  const stable=strips.filter(([, , ,u,v])=>u>=6&&v>=6);
  if(!stable.length)return;
  run.groups.push({id:groupId,moduleId:id,name:name(module.name,'Облицовка монтажного проёма')});
  for(const [side,x,y,u,v] of stable)addFlat(run,{id:key(groupId,side),name:name(module.name,'Облицовка вокруг прибора'),
    groupId,yaw,origin:position(front,yaw,[x,y,Math.max(0,fit.z-2)]),materialId:stock.id,thickness:stock.thickness,
    width:u,height:v,role:'fixed-fascia'});
  run.notes.push(module.name+': поля облицовки вокруг техники эскизные. Вентиляционные зазоры следует сверить с паспортом прибора.');
}

function nicheDevice(run: RunBuild, module: Module, device: Equipment, front: Vec3) {
  const { id, yaw, width } = module;
  const fit = equipmentFit(module, device);
  const label = name(module.name, device.label ?? deviceNames[device.kind]);
  const groupId = key(id, 'device');
  if (device.width === undefined || device.height === undefined || device.depth === undefined)
    run.notes.push(`${label}: эскизный монтажный габарит ${fit.width} × ${fit.height} × ${fit.depth} мм.`);
  run.groups.push({ id: groupId, moduleId: id, name: name(label, 'Монтажная геометрия') });
  const moving = [addSolid(run, { id: key(groupId, 'box'), name: name(label, 'Условный монтажный габарит'), groupId, yaw,
    location: position(front, yaw, [fit.x, fit.y, fit.z]), materialId: 'component-appliance-dark',
    contours: [roundedRect(fit.width, fit.height, Math.min(6, fit.width / 8, fit.height / 8))], thickness: fit.depth, role: 'appliance-envelope' })];
  if (device.kind === 'oven' || device.kind === 'microwave' || device.kind === 'compact-device') {
    const inset = Math.min(22, fit.width / 8, fit.height / 8);
    moving.push(addSolid(run, { id: key(groupId, 'trim'), name: name(label, 'Контур лицевой части'), groupId, yaw,
      location: position(front, yaw, [fit.x, fit.y, fit.z - 1.5]), materialId: 'metal-stainless',
      contours: [rectangle(fit.width, fit.height), transformPath(rectangle(fit.width - 2 * inset, fit.height - 2 * inset), ([x, y]) => [x + inset, y + inset])],
      thickness: 1.5, role: 'appliance-envelope' }));
    // These surfaces describe an installed appliance visually. They belong to its mounting envelope and move with it.
    const windowWidth = fit.width * 0.78, windowHeight = fit.height * 0.54;
    const face = (part: string, caption: string, materialId: string, x: number, y: number, w: number, h: number, depth: number) =>
      addSolid(run, { id: key(groupId, part), name: name(label, caption), groupId, yaw, materialId,
        location: position(front, yaw, [fit.x + x, fit.y + y, fit.z - depth]),
        contours: [roundedRect(w, h, Math.min(3, w / 8, h / 8))], thickness: depth, role: 'appliance-envelope' });
    moving.push(
      face('glass', 'Смотровое стекло', 'component-appliance-glass', (fit.width - windowWidth) / 2,
        fit.height * 0.11, windowWidth, windowHeight, 1),
      face('control', 'Панель управления', 'component-appliance-glass', inset, fit.height * 0.81,
        fit.width - 2 * inset, fit.height * 0.105, 1),
      face('grip', 'Ручка дверцы прибора', 'metal-stainless', fit.width * 0.11, fit.height * 0.73,
        windowWidth, Math.min(16, fit.height * 0.03), Math.min(17, inset)),
    );
    if(device.surround&&!device.slideOut)fillBuiltInOpening(run,module,fit,front);
  }
  if (!device.slideOut) return;
  const { t, front: setback, back } = innerClearance(module);
  moving.push(addFlat(run, { id: key(groupId,'tray'), name: name(label, 'Выкатная полка'), groupId, yaw,
    materialId: module.boardMaterial, width: width - 2 * t - 8, height: back - setback - 10,
    thickness: t, role: 'shelf', origin: position(front, yaw, [t + 4, fit.y, setback + 2]), horizontal: true }));
  run.motions.push({ id: groupId, label: name(label, 'Ход полки'), kind: 'drawer', base: 0, tracks: [{ type: 'slide', partIds: moving,
    offset: position([0, 0, 0], yaw, [0, 0, -Math.min(500, fit.depth * 0.85)]) }] });
}

function addLighting(run: RunBuild, module: Module, kelvin: number, origin: Vec3) {
  const { t, front, back } = innerClearance(module);
  if (back - front < 50) reject(`${module.name} — в корпусе недостаточно места для профиля LED.`);
  const label = name(module.name, `Рассеиватель LED ${kelvin} K`);
  const groupId = key(module.id, 'lighting');
  run.groups.push({ id: groupId, moduleId: module.id, name: label });
  addSolid(run, { id: key(groupId,'strip'), name: label, groupId, yaw: module.yaw,
    location: position(origin, module.yaw, [t + 9, module.height - (module.worktopThickness ?? 0) - t, front + 42]),
    materialId: 'component-light-diffuser', role:'lighting', horizontal: true,
    contours: [rectangle(module.width - 2 * t - 18, 12)], thickness: 5 });
}

type SectionPlacement = {
  id: string; front: Vec3; yaw: Plan['yaw']; width: number; depth: number; height: number; plinth: number;
  finishes: NonNullable<KitchenOverview['finishes']>; worktop: Worktop | null;
  tallFrontStock?: KitchenTallFrontStock;
};

function buildSection(run: RunBuild, section: Section, p: SectionPlacement) {
  const { id, front, yaw, width, depth, height, plinth, worktop } = p;
  const isOpen = section.kind === 'open' || section.kind === 'appliance';
  const isPullout = section.kind === 'pullout';
  const glazed = section.front === 'glass';
  const drawers = section.kind === 'drawers' ? section.drawers ?? 3 : section.drawers ?? 0;
  const doorCount = isOpen ? 0 : isPullout ? 1 : section.doors ?? (section.kind === 'drawers' ? 0 : width >= 700 ? 2 : 1);
  if (isOpen && (section.doors || drawers || section.front || section.handle) ||
      isPullout && (drawers || (section.doors ?? 1) !== 1 || section.front === 'lift' || glazed))
    reject(`${section.name} — фасады, ящики и назначение секции несовместимы.`);
  if (glazed && (drawers || worktop || section.handle))
    reject(`${section.name} — стеклянный фасад с профилем задаётся на отдельном корпусе без столешницы, ящиков и присадки плоской ручки.`);
  if ((section.front === 'lift' || glazed) && !doorCount)
    reject(`${section.name} — открывание требует створки.`);

  const finish = { ...p.finishes, ...section.finishes };
  const offset = glazed ? glassFrameDepth : 0;
  const topMaterial = worktop?.materialId ?? finish.topMaterial ?? (worktop?.thickness && worktop.thickness !== 20
    ? 'worktop-quartz-light' : 'worktop-quartz-light-20');
  const stock = worktop ? material(topMaterial) : undefined;
  const topThickness = worktop?.thickness ?? stock?.thickness ?? 0;
  if (worktop && (topThickness <= 0 || stock?.kind !== 'board'))
    reject(`${section.name} — для столешницы нужен плитный материал положительной толщины.`);
  if (stock && topMaterial !== 'worktop-quartz-light' && Math.abs(topThickness - stock.thickness) > epsilon)
    reject(`${section.name} — материал «${stock.name}» не соответствует заданным ${topThickness} мм. Выберите материал нужной толщины.`);
  const device: Equipment | undefined = section.equipment ?? (section.kind === 'sink' ? { kind: 'sink' } : undefined);
  const openingDevice = device?.kind === 'sink' || device?.kind === 'cooktop';
  if (section.kind === 'sink' && device?.kind !== 'sink') reject(`${section.name} — уточните оборудование модуля мойки.`);
  if (section.kind === 'appliance' && !device) reject(`${section.name} — уточните технику для открытой ниши.`);
  if (device && openingDevice && (device.slideOut || drawers))
    reject(`${section.name} — вырез и пространство под техникой требуют свободной верхней зоны корпуса.`);
  if (device && !openingDevice && (!isOpen || section.shelves || device.cutout))
    reject(`${section.name} — оборудование требует отдельной открытой ниши без пересекающих её полок.`);

  const spans = Math.max(doorCount, 1);
  const frontInset = Math.min(42, (width / spans - 4) / 6, (height - plinth - topThickness) / (Math.max(drawers, 1) * 6));
  const defaultShelves = !device && (section.kind === 'doors' || section.kind === 'open') ? 1 : 0;
  const module = moduleSchema.parse({
    ...finish, ...(!glazed && p.tallFrontStock && {frontMaterial:p.tallFrontStock}),
    id, name: section.name, ...point(front, yaw, [0, 0, offset]), yaw,
    width, depth: depth - offset, height, plinth, doors: glazed ? 0 : doorCount, drawers,
    shelves: isPullout || (device && !openingDevice) ? 0 : section.shelves ?? defaultShelves,
    back: section.kind !== 'sink' && section.kind !== 'appliance',
    drawerBox: section.drawerBox, frontHandle: section.handle, hanging: section.hanging,
    countertop: Boolean(worktop), topMaterial, worktopThickness: worktop ? topThickness : undefined,
    frontMilling: section.front === 'frame' ? { count: 1, inset: frontInset, spacing: 16, cornerRadius: 4,
      profile: [[-3, 0], [-2, 2.2], [2, 2.2], [3, 0]] } : undefined,
  });

  if (glazed) glazedDoors(run, module, section, front, doorCount);
  if (section.front === 'lift') liftDoors(run, module, front);
  if (isPullout) {
    if (section.shelves === 0) reject(`${section.name} — у выдвижной секции укажите хотя бы один лоток.`);
    pullout(run, module, front, section.shelves ?? 4);
    run.notes.push(`${section.name}: конструкция выдвижной секции предварительная, подобрать механизм и проверить нагрузку.`);
  }
  if (device) {
    if (device.kind === 'sink' || device.kind === 'cooktop') {
      const opening = topOpening(module, device, run);
      module.worktopOpenings = [opening];
      topDevice(run, module, device, opening, front);
    } else nicheDevice(run, module, device, front);
    run.notes.push(`${section.name}: техника представлена монтажными габаритами. Сверить установку с паспортом выбранного изделия.`);
  }
  if (section.lightingK) addLighting(run, module, section.lightingK, position(front, yaw, [0, 0, offset]));
  const unconfirmed = [];
  for (const [i, item] of (section.hardware ?? []).entries()) {
    if (!item.sku) unconfirmed.push(`${item.name} (${item.quantity} шт.)`);
    else run.fittings.push({ ...item, sku: item.sku, id: key(id, 'fitting', String(i + 1)), moduleId: id });
  }
  if (unconfirmed.length) run.notes.push(`${section.name}: уточнить артикулы. ${unconfirmed.join(', ')}.`);
  run.modules.push(module);
  run.envelopes.push({ ...transformedAabb([0, 0, 0], [width, height, depth], yaw, front), name: section.name });
  return module.id;
}

type Zone = { section: Section & { height: number }; index: number; worktop: boolean };
type StackPlacement = Pick<SectionPlacement, 'plinth' | 'depth' | 'finishes' | 'worktop'>;

function resolveSections(m: SourceModule, moduleIndex: number, placement: StackPlacement): Section[] {
  const { zones: configured } = m;
  if (!configured) return [m];
  const zones: Zone[] = configured.map((section, index) => ({
    section: { ...section }, index, worktop: Boolean(placement.worktop) && index === configured.length - 1,
  }));
  function conflict(field: string, targets: Zone[]): never {
    const related = targets.length ? targets : zones;
    const path = `modules.${moduleIndex}.${field}`;
    const zoneField = field.startsWith('hardware.') ? 'hardware' : field;
    const relatedPaths = related.map(z => `modules.${moduleIndex}.zones.${z.index}.${zoneField}`);
    const locations = related.map((z, i) => `«${z.section.name}» (${relatedPaths[i]})`).join(', ');
    throw Object.assign(modelError('MODEL_INVALID', `${m.name} — не удалось однозначно применить ${path}. Уточните настройку в зоне ${locations}.`), {
      moduleId: m.id, field, path, relatedPaths, zoneIds: related.map(z => z.section.id),
    });
  }

  const sameKind = zones.filter(({ section }) => section.kind === m.kind);
  const facades = zones.filter(({ section }) => section.kind !== 'open' && section.kind !== 'appliance');
  const doors = facades.filter(({ section }) => section.kind !== 'drawers' || section.doors !== undefined);
  const drawers = facades.filter(({ section }) => section.kind === 'drawers' || section.drawers !== undefined);
  function inheritCount(field: 'doors' | 'drawers' | 'shelves', targets: Zone[]) {
    const value = m[field];
    if (value === undefined) return;
    const values = targets.flatMap(({ section }) => section[field] === undefined ? [] : [section[field]]);
    if (value === 0 && values.every(n => n === 0)) {
      for (const { section } of targets) section[field] = 0;
    } else if (values.includes(value) || values.length > 1 && values.reduce((sum, v) => sum + v, 0) === value) {
      return;
    } else if (targets.length === 1 && targets[0].section[field] === undefined) {
      targets[0].section[field] = value;
    } else conflict(field, targets);
  }
  inheritCount('doors', doors.length ? doors : facades);
  inheritCount('drawers', drawers.length ? drawers : facades.filter(({ section }) => section.kind === 'doors'));

  if (m.front) {
    const targets = facades.filter(z => {
      if (m.front === 'glass') return z.section.kind === 'doors' && !z.worktop && !z.section.drawers && !z.section.handle;
      if (m.front === 'lift') return z.section.kind !== 'pullout' && (z.section.kind !== 'drawers' || z.section.doors);
      return true;
    });
    if (!targets.length && !facades.some(z => z.section.front === m.front)) conflict('front', facades);
    for (const { section } of targets) section.front ??= m.front;
  }
  const glazed = facades.filter(z => z.section.front === 'glass');
  if (m.glass) {
    if (!glazed.length) conflict('glass', facades);
    for (const { section } of glazed) section.glass ??= m.glass;
  }
  if (m.glazingFrame) {
    if (!glazed.length) conflict('glazingFrame', facades);
    for (const { section } of glazed) section.glazingFrame ??= m.glazingFrame;
  }
  if (m.handle) {
    const targets = facades.filter(z => z.section.front !== 'glass');
    if (!targets.length) conflict('handle', facades);
    for (const { section } of targets) section.handle ??= m.handle;
  }

  function inheritOne<K extends 'drawerBox' | 'hanging' | 'lightingK'>(field: K, value: Section[K], targets: Zone[]) {
    if (value === undefined) return;
    if (zones.some(z => isDeepStrictEqual(z.section[field], value))) return;
    if (targets.length !== 1 || targets[0].section[field] !== undefined) conflict(field, targets);
    const receiver: Section = targets[0].section;
    receiver[field] = value;
  }
  inheritOne('drawerBox', m.drawerBox, facades.filter(z => z.section.kind === 'drawers' || z.section.drawers));
  inheritOne('hanging', m.hanging, zones.filter(z => z.index > 0 || placement.plinth === 0));
  const displayZones = glazed.length ? glazed : zones.filter(z => z.section.kind === 'open' || z.section.kind === 'appliance');
  inheritOne('lightingK', m.lightingK, displayZones.length ? displayZones : sameKind);

  if (m.equipment) {
    const device = m.equipment;
    const sameType = zones.filter(({ section }) => section.equipment?.kind === device.kind);
    const matching = sameType.length > 1 && device.label
      ? sameType.filter(({ section }) => section.equipment?.label === device.label)
      : sameType;
    if (matching.length > 1) conflict('equipment', matching);
    if (sameType.length && !matching.length) conflict('equipment.label', sameType);
    if (matching.length === 1) {
      const assigned = matching[0].section.equipment!;
      const merged: Equipment = { ...assigned };
      for (const field of Object.keys(device) as (keyof Equipment)[]) {
        if (device[field] === undefined) continue;
        if (assigned[field] === undefined) Object.assign(merged, { [field]: device[field] });
        else if (!isDeepStrictEqual(device[field], assigned[field]))
          conflict(`equipment.${field}`, matching);
      }
      matching[0].section.equipment = merged;
    } else {
      const top = device.kind === 'sink' || device.kind === 'cooktop';
      const possible = zones.filter(({ section, worktop }) => !section.equipment && (top
        ? worktop && section.kind !== 'drawers' && section.kind !== 'pullout' && !section.drawers &&
          section.front !== 'glass' && (section.kind !== 'sink' || device.kind === 'sink')
        : (section.kind === 'appliance' || section.kind === 'open') && !section.shelves));
      const eligible = top ? possible : possible.filter(({ section, index, worktop }) => {
        const finish = { ...placement.finishes, ...m.finishes, ...section.finishes };
        const t = material(finish.boardMaterial ?? 'board-light-laminate-18').thickness;
        const y = index === 0 ? placement.plinth : 0;
        const top = worktop ? placement.worktop?.thickness ?? material(placement.worktop?.materialId ?? finish.topMaterial ?? 'worktop-quartz-light-20').thickness : 0;
        const back = section.kind === 'open' ? material(finish.backMaterial ?? 'back-white').thickness : 0;
        const extra = device.slideOut ? t + 5 : 0;
        return (device.width === undefined || !outside(device.width, m.width - 2 * t)) &&
          (device.height === undefined || !outside(device.height + extra, section.height - y - 2 * t - top)) &&
          (device.depth === undefined || !outside(device.depth, (section.depth ?? placement.depth) - back - (worktop ? 15 : 0) - 2));
      });
      if (eligible.length !== 1) conflict('equipment', eligible.length ? eligible : possible);
      eligible[0].section.equipment = device;
    }
  }
  inheritCount('shelves', zones.filter(({ section }) => section.equipment?.kind === 'sink' || section.equipment?.kind === 'cooktop' ||
    (!section.equipment && section.kind !== 'appliance')));

  for (const [index, item] of (m.hardware ?? []).entries()) {
    const field = `hardware.${index}`;
    const recorded = zones.flatMap(zone => (zone.section.hardware ?? [])
      .filter(other => other.group === item.group && (item.sku && other.sku ? item.sku === other.sku : item.name === other.name))
      .map(other => ({ zone, other })));
    if (recorded.length) {
      if (recorded.reduce((sum, r) => sum + r.other.quantity, 0) !== item.quantity) conflict(`${field}.quantity`, recorded.map(r => r.zone));
      if (item.sku && recorded.some(r => !r.other.sku)) {
        if (recorded.length !== 1) conflict(`${field}.sku`, recorded.map(r => r.zone));
        const { zone, other } = recorded[0];
        zone.section.hardware = zone.section.hardware!.map(v => v === other ? { ...v, sku: item.sku } : v);
      }
      continue;
    }
    const installed = item.sku ? zones.filter(({ section }) =>
      [section.drawerBox?.runner?.article, section.hanging?.article, section.handle?.article].includes(item.sku)) : [];
    const targets = installed.length ? installed : sameKind;
    if (targets.length !== 1) conflict(field, targets);
    const { section } = targets[0];
    section.hardware = [...(section.hardware ?? []), item];
  }
  return zones.map(zone => zone.section);
}

function buildBase(plan: Plan, run: KitchenRun, overview: KitchenOverview, tallFrontStock?: KitchenTallFrontStock) {
  const result = collect();
  unique(run.modules, (m) => m.id, 'идентификатор модуля');
  const standard = kitchenRunDefaults[plan.kind];
  const finish = {
    boardMaterial: 'board-light-laminate-18', backMaterial: 'back-white',
    frontMaterial: plan.kind === 'tall' ? 'front-oak-veneer-19' : 'front-enamel-ivory', edgeMaterial: 'edge-white',
    ...overview.finishes, ...run.finishes,
  };
  const worktop = run.worktop === undefined ? plan.kind === 'lower' || plan.kind === 'island' ? {} : null : run.worktop;
  const plinth = run.plinth ?? standard.plinth;
  const length = run.modules.reduce((sum, m) => sum + m.width, 0);
  if (plan.length !== undefined && Math.abs(length - plan.length) > epsilon)
    reject(`${plan.name} — сумма ширин ${length} мм, заданная длина ${plan.length} мм.`);

  const worktopIds: string[] = [];
  let along = 0, maxHeight = 0, maxDepth = 0;
  for (const [moduleIndex, m] of run.modules.entries()) {
    const stack = m.zones?.reduce((sum, s) => sum + s.height, 0);
    const height = m.height ?? stack ?? plan.height ?? standard.height;
    const depth = m.depth ?? plan.depth ?? standard.depth;
    if (stack !== undefined && Math.abs(stack - height) > epsilon)
      reject(`${m.name} — высота зон ${stack} мм, высота модуля ${height} мм.`);
    const sections = resolveSections(m, moduleIndex, { worktop, plinth, depth, finishes: finish });
    unique(sections, (s) => s.id, 'идентификатор зоны');

    let y = 0;
    for (const [i, section] of sections.entries()) {
      const top = worktop && i === sections.length - 1 ? worktop : null;
      const sectionHeight = section.height ?? height;
      const sectionDepth = section.depth ?? depth;
      const sectionId = kitchenSectionId(plan.id, m.id, m.zones ? section.id : undefined);
      const cargo = plan.kind === 'tall' && wholeKitchenPullout(m);
      const built = buildSection(result, cargo ? { ...section, name: kitchenCargoTitle(section.name) } : section, {
        id: sectionId, front: position(plan.origin, plan.yaw, [along, y, 0]), yaw: plan.yaw,
        width: m.width, height: sectionHeight, depth: sectionDepth, plinth: i === 0 ? plinth : 0,
        finishes: { ...finish, ...m.finishes }, worktop: top, tallFrontStock,
      });
      if (top) worktopIds.push(built);
      maxDepth = Math.max(maxDepth, sectionDepth);
      y += sectionHeight;
    }
    along += m.width;
    maxHeight = Math.max(maxHeight, y);
  }

  if (plan.height !== undefined && Math.abs(maxHeight - plan.height) > epsilon)
    reject(`${plan.name} — габарит высоты ${maxHeight} мм, задано ${plan.height} мм.`);
  if (plan.depth !== undefined && Math.abs(maxDepth - plan.depth) > epsilon)
    reject(`${plan.name} — глубина корпусов ${maxDepth} мм, задано ${plan.depth} мм.`);
  if (worktopIds.length > 1) result.sharedRuns.push({ id: key(plan.id,'worktop'), name: name(plan.name,'Общая столешница'), kind: 'countertop', moduleIds: worktopIds });
  if (plan.height === undefined && run.modules.some((m) => m.height === undefined && !m.zones))
    result.notes.push(`${plan.name}: высота корпусов без заданного размера принята ${standard.height} мм.`);
  if (plan.depth === undefined && run.modules.some((m) => m.depth === undefined && (!m.zones || m.zones.some(s => s.depth === undefined))))
    result.notes.push(`${plan.name}: глубина корпусов без заданного размера принята ${standard.depth} мм.`);
  if (run.plinth === undefined && plinth > 0) result.notes.push(`${plan.name}: высота цоколя принята ${plinth} мм.`);
  if (!overview.finishes?.boardMaterial && !run.finishes?.boardMaterial && run.modules.some((m) => !m.finishes?.boardMaterial))
    result.notes.push(`${plan.name}: для корпусов без заданного материала принята светлая ЛДСП 18 мм. Марку и декор уточнить.`);
  result.notes.push(...(run.assumptions ?? []));
  return { result, length, maxDepth, maxHeight, worktop, worktopIds };
}

function specOf(name: string, build: RunBuild, assumptions: string[] = []) {
  return webSpecSchema.parse({
    version: 1, name, modules: build.modules, panels: build.panels,
    ...(build.solids.length ? { solids: build.solids } : {}),
    ...(build.groups.length ? { groups: build.groups } : {}),
    ...(build.motions.length ? { motions: build.motions } : {}),
    ...(build.fittings.length ? { fittings: build.fittings } : {}),
    ...(build.sharedRuns.length ? { sharedRuns: build.sharedRuns } : {}),
    ...(build.objectEdits.length ? { objectEdits: build.objectEdits } : {}), assumptions,
  });
}

function extendTop(plan: Plan, row: ReturnType<typeof buildBase>, scene: Scene) {
  const sill = row.worktop?.windowSill;
  if (!sill) return;
  const { start, width, extraDepth } = sill;
  const end = start + width;
  if (outside(end, row.length)) reject(`${plan.name} — переход на подоконник выходит за длину ряда.`);
  const [moduleId] = row.worktopIds;
  const piece = scene.panels.find((p) => p.role === 'countertop' && p.moduleId === (row.result.sharedRuns[0]?.id ?? moduleId));
  if (!piece) reject(`${plan.name} — у перехода отсутствует общая столешница.`);
  const depth = row.result.modules.find((m) => m.id === moduleId)!.depth;
  // Reuse the real through cutouts from the base worktop and extend its rear boundary.
  const points: Vec2[] = [[0, 0], [row.length, 0], [row.length, depth], [end, depth], [end, depth + extraDepth],
    [start, depth + extraDepth], [start, depth], [0, depth]];
  const ring = points.flatMap(([x, z], i) => {
    const next = points[(i + 1) % points.length];
    if (x === next[0] && z === next[1]) return [];
    const project = ([u, v]: Vec2): Vec2 => {
      const world = position(plan.origin, plan.yaw, [u, 0, v]);
      return [world[0] - piece.min[0], world[2] - piece.min[2]];
    };
    return [line(project([x, z]), project(next))];
  });
  row.result.objectEdits.push({ action: 'replaceContours', target: { kind: 'part', id: piece.id },
    contours: [ring, ...(piece.contours?.slice(1) ?? [])] });
  row.result.envelopes.push({ ...transformedAabb([start, piece.min[1] - plan.origin[1], depth],
    [end, piece.max[1] - plan.origin[1], depth + extraDepth], plan.yaw, plan.origin), name: piece.name });
}

function prepareRow(overview: KitchenOverview, source: unknown, tallFrontStock?: KitchenTallFrontStock) {
  const parsed = kitchenRunSchema.safeParse(source);
  if (!parsed.success) {
    const rawId = source && typeof source === 'object' && 'runId' in source && typeof source.runId === 'string' ? source.runId : undefined;
    reject(parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('. '), rawId);
  }
  const run = parsed.data;
  const plan = overview.plans.find((p) => p.id === run.runId);
  if (!plan) reject(`Ряд «${run.runId}» отсутствует в плане.`, run.runId);
  try {
    const row = buildBase(plan, run, overview, plan.kind === 'tall' ? tallFrontStock : undefined);
    const base = compileScene(specOf(plan.name, row.result));
    extendTop(plan, row, base);
    if (row.result.objectEdits.length) compileScene(specOf(plan.name, row.result));
    return { ...row, plan, run };
  } catch (error) {
    if (error instanceof Error && 'moduleId' in error) throw Object.assign(error, { runId: plan.id });
    reject(`${plan.name}: ${error instanceof Error ? error.message : String(error)}`, plan.id);
  }
}

export function validateKitchenRun(overview: unknown, run: unknown): void {
  prepareRow(kitchenOverviewSchema.parse(overview), run);
}

function overlap(a: Envelope, b: Envelope) {
  return a.min.every((n, i) => Math.min(a.max[i], b.max[i]) - Math.max(n, b.min[i]) > 0.1);
}

function packNotes(notes: string[]) {
  const result: string[] = [];
  for (const text of notes) {
    const chunks = text.replace(/\s+/g, ' ').match(/.{1,299}(?:\s|$)|.{1,300}/g) ?? [text];
    for (const chunk of chunks) {
      const trimmed = chunk.trim();
      if (!trimmed) continue;
      const previous = result.at(-1);
      if (previous && previous.length + trimmed.length + 1 <= 300) result[result.length - 1] = previous + ' ' + trimmed;
      else result.push(trimmed);
    }
  }
  return result.length > 20
    ? [...result.slice(0, 19), 'Полный список допущений и уточнений приведён в ответе к этой редакции.']
    : result;
}

export function buildKitchenLayout(overviewSource: unknown, runSources: readonly unknown[],
  tallFrontStock?: KitchenTallFrontStock): { spec: WebSpec; text: string } {
  const overview = kitchenOverviewSchema.parse(overviewSource);
  unique(overview.plans, (p) => p.id, 'идентификатор ряда');
  const rows = runSources.map((run) => prepareRow(overview, run, tallFrontStock));
  const rowById = new Map(rows.map((r) => [r.plan.id, r]));
  if (rowById.size !== rows.length) reject('Состав одного ряда передан повторно.');
  const build = collect(), occupied: Envelope[] = [];
  const summary: string[] = [];
  for (const plan of overview.plans) {
    const row = rowById.get(plan.id);
    if (!row) reject(`Нет состава ряда «${plan.name}».`, plan.id);
    for (const env of row.result.envelopes) {
      const other = occupied.find((previous) => overlap(env, previous));
      if (other) reject(`В компоновке пересекаются «${env.name}» и «${other.name}». Уточните размещение рядов.`);
    }
    occupied.push(...row.result.envelopes);
    const { result } = row;
    build.modules.push(...result.modules.map(m=>({...m,kitchenRow:{id:plan.id,name:plan.name,kind:plan.kind}})));
    build.panels.push(...result.panels);
    build.solids.push(...result.solids);
    build.groups.push(...result.groups);
    build.motions.push(...result.motions);
    build.fittings.push(...result.fittings);
    build.sharedRuns.push(...result.sharedRuns);
    build.objectEdits.push(...result.objectEdits);
    build.notes.push(...result.notes);
    summary.push(`- ${plan.name} — ${row.length} × ${row.maxHeight} × ${row.maxDepth} мм, модулей ${row.run.modules.length}.`);
  }
  const notes = [...new Set([...overview.assumptions, ...build.notes, ...(tallFrontStock ? [tallFrontStockNote] : [])])];
  const spec = specOf(overview.name, build, packNotes(notes));
  compileScene(spec);
  const text = [overview.name, summary.join('\n'), ...(notes.length ? [`### Допущения и уточнения\n\n${notes.map(n => `- ${n}`).join('\n')}`] : [])].join('\n\n');
  return { spec, text };
}
