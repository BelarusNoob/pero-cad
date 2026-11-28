import { createHash } from 'node:crypto';
import { rotateY, transformedAabb, yawMatrix } from '@bazis/geometry';
import { z } from 'zod';
import { axes, rectangle, transformPath } from './contours.js';
import { edgeFingerPull, topFingerGrip, topFingerGripDefaults } from './edge-recess.js';
import { cutDrawerEdgeNotch } from './drawer-edge-notch.js';
import { tonalPullDimensions, tonalPullMaterial, tonalPullSection } from './facade-tonal-profile.js';
import { multiplyRotation } from './frames.js';
import { compileScene } from './scene.js';
import { freePanelSchema, material, modelError, moduleSchema, webSpecSchema, type Frame, type FreePanel, type Module, type Plane,
  type Milling, type Segment, type Vec2, type Vec3, type WebSpec } from './spec.js';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u);
const caption = z.string().trim().min(1).max(140);
const mm = z.number().finite().positive().max(12_000);
const coordinate = z.number().finite().min(-24_000).max(24_000).default(0);
const offset = z.number().finite().min(0).max(24_000).default(0);
const count = (max: number) => z.number().int().min(1).max(max);
export const storageConstructionLimits = { width: 24, height: 20, extraPanels: 200 } as const;
const placement = {
  id, name: caption, x: coordinate.optional(), y: coordinate, z: coordinate,
  yaw: moduleSchema.shape.yaw.describe('Поворот всего блока вокруг вертикали. Не меняет локальные размеры или направление открывания.'),
};
const finishes = z.object({
  boardMaterial: id.optional(), frontMaterial: id.optional(), backMaterial: id.optional(), edgeMaterial: id.optional(),
  exteriorMaterial: id.optional().describe('Плита той же толщины для наружных боковин и крышки.'),
  plinthMaterial: id.optional().describe('Отделка цоколя, плитный материал той же толщины.'),
}).strict();
const hardwareArticle = z.string().trim().min(1).max(120).optional();
const facePull = z.object({
  kind: z.enum(['edge', 'bar', 'recessed']),
  length: mm.max(3000), width: mm.max(100).optional(), projection: mm.max(100).optional()
    .describe('Вылет накладной ручки или глубина фрезерованного захвата, мм.'),
  orientation: z.enum(['vertical', 'horizontal']).default('vertical'),
  side: z.enum(['free', 'left', 'right', 'center']).default('free'),
  openEdge: z.enum(['left', 'right', 'top', 'bottom', 'free']).optional()
    .describe('Открыть фрезеровку к этому торцу. free выбирает свободный край напротив петли или верх горизонтального захвата.'),
  profile: z.enum(['top-j','tonal-profile','edge-notch']).optional().describe('Обратный захват, сквозная верхняя выемка либо накладной профиль.'),
  bottomOffset: z.number().finite().nonnegative().optional().describe('Отступ нижнего края вертикальной ручки от низа отдельного фасада, мм.'),
  edgeOffset: z.number().finite().nonnegative().optional().describe('Отступ ручки от выбранной кромки фасада, мм.'),
  estimatedDimensions: z.array(z.enum(['length', 'width', 'depth'])).max(3).optional()
    .describe('Поля захвата, оценённые по фото. Их можно подогнать к пласти. Остальные размеры заданы точно.'),
  materialId: id.default('metal-aluminum-graphite'), sku: hardwareArticle,
}).strict();
const drawerInset = z.number().finite().min(0).max(300);
const drawerSideInset = z.number().finite().min(0).max(4000);
const front = z.object({
  kind: z.enum(['open', 'doors', 'mirror', 'flap', 'drawers', 'fixed']),
  count: count(12).optional().describe('Количество равных створок или ящиков в зоне. Для откидных створок — число независимых фасадов в горизонтальном ряду.'),
  fixedHeights: z.array(mm).min(2).max(12).optional()
    .describe('Высоты неподвижных горизонтальных накладок снизу вверх вместе с зазорами. Сумма равна высоте закрытой зоны.'),
  drawerHeights: z.array(mm).min(2).max(12).optional().describe('Высоты соседних ярусов ящиков снизу вверх, включая фасадные зазоры. Сумма равна высоте зоны.'),
  drawerPulls: z.array(facePull.nullable()).min(1).max(12).optional().describe('Захваты отдельных ящиков снизу вверх. null означает отсутствие захвата.'),
  doorPulls: z.array(facePull.nullable()).min(1).max(12).optional().describe('Ручки независимых створок слева направо. null означает отсутствие ручки.'),
  drawerFrame: z.object({ left: drawerSideInset, right: drawerSideInset, bottom: drawerInset, top: drawerInset }).strict().optional()
    .describe('Ширины неподвижного обрамления всего вертикального ряда; ноль на стороне без обрамления.'),
  materialId: id.optional().describe('Материал фасада; для зеркальной двери — материал несущей плиты под стеклом.'),
  edgeMaterialId: id.optional().describe('Кромка для этой отделки фасада.'),
  mirrorMaterialId: id.optional().describe('Материал зеркального стекла только для kind=mirror.'),
  hinge: z.enum(['top', 'bottom']).optional().describe('Горизонтальная ось откидной створки. По умолчанию снизу.'),
  boxMaterialId: id.optional(), bottomMaterialId: id.optional(),
  travel: mm.optional().describe('Ход ящика в мм. Не задавай, если он не подтверждён.'),
  pull: facePull.optional().describe('Торцевая ручка, ручка-скоба или фрезерованный карман на лицевой пласти каждой створки зоны.'),
}).strict();
const rod = z.object({
  y: mm.describe('Высота оси штанги от низа зоны, мм.'),
  z: mm.optional().describe('Расстояние оси штанги от фасадной плоскости, мм. Пропусти для установки по середине свободной глубины.'),
  diameter: mm.max(100).default(25), materialId: id.default('metal-stainless'), sku: hardwareArticle,
}).strict();
const zone = z.object({
  id, name: caption,
  height: mm.describe('Высота зоны до указанной размерной плоскости верхней перегородки, мм.'),
  upperDatum: z.enum(['center','top','bottom']).optional().describe('Для внутренней горизонтальной перегородки: верхняя/нижняя поверхность или ось, до которой подписана высота зоны. По умолчанию center.'),
  upperFrontSeam: mm.optional().describe('Отдельно подтверждённая высота оси наружного зазора до следующего фасада, от низа корпуса, мм. Не меняет высоту зоны или внутреннюю перегородку.'),
  upperDivider: z.enum(['shoe-shelf','open-shelf']).optional().describe('Верхняя перегородка служит полкой между двумя открытыми ячейками.'),
  openDividers:z.array(mm).min(1).max(storageConstructionLimits.extraPanels).optional()
    .describe('Координаты осей стоек в открытом ярусе, мм от левой границы внешнего отсека.'),
  shelves: z.union([z.number().int().min(0).max(40), z.array(mm).max(storageConstructionLimits.extraPanels)]).default(0)
    .describe('Количество равномерных полок или высоты нижних плоскостей полок от низа зоны. Перегородки между зонами в это число не включаются.'),
  front: front.optional(),
  rods: z.array(rod).max(12).optional(),
}).strict();
const topTierZone = zone.extend({
  frontHeight: mm.optional().describe(
    'Фактическая высота видимой верхней створки, мм. Независима от height короба. Технологические зазоры рассчитываются отдельно.',
  ),
});
const bay = z.object({
  id, name: caption,
  width: mm.describe('Наружная ширина колонки до оси общей перегородки. Сумма bay.width равна block.width.'),
  front: front.optional().describe('Общая высокая дверь или пара дверей на весь отсек. Для одной сплошной двери над несколькими внутренними уровнями задай front здесь; у зон пропусти front.'),
  zones: z.array(zone).min(1).max(storageConstructionLimits.extraPanels+1).describe('Зоны снизу вверх. Сумма их высот равна block.height минус цоколь и общая антресоль.'),
}).strict();
const slats = z.object({
  count: count(120), width: mm, projection: mm.max(100), materialId: id,
  spacing: mm.optional().describe('Шаг центров; при отсутствии рейки равномерно распределяются по панели.'),
}).strict();
const hookRow = z.object({
  count: count(40), x: offset, y: offset,
  width: mm.optional().describe('Ширина занятой области вдоль панели. Если отсутствует, до правой кромки.'),
  hookWidth: mm.max(160).default(20), height: mm.max(160).default(50), projection: mm.max(160).default(38),
  spacing: mm.optional(), materialId: id.default('metal-stainless'), sku: hardwareArticle,
  centres: z.array(offset).min(2).max(40).optional().describe('Измеренные центры от левой границы ряда вдоль панели.'),
  mountRail: z.object({ height: mm.max(180), thickness: mm.max(60), materialId: id }).strict().optional(),
}).strict();
const wallShelf = z.object({
  id, name: caption, x: offset, y: offset,
  width: mm, depth: mm, thickness: mm.max(150).optional(), materialId: id, edgeMaterial: id.optional(),
}).strict();
const wallMirror = z.object({
  id, name: caption, x: offset, y: offset, width: mm, height: mm, thickness: mm.max(30).optional(),
  materialId: id.default('front-mirror-silver-4'),
}).strict();
const wallPanel = z.object({
  ...placement, x: coordinate, width: mm, height: mm, materialId: id,
  thickness: mm.max(150).optional(), backingMaterialId: id.optional(),
  slats: slats.optional(), hookRows: z.array(hookRow).max(8).optional(), shelves: z.array(wallShelf).max(16).optional(),
  mirrors: z.array(wallMirror).optional().describe('Настенные зеркала на лице этой основы. x и y — координаты от нижнего левого угла панели. Каждый элемент отдельная физическая деталь.'),
}).strict();
const block = z.object({
  ...placement, width: mm.min(100), height: mm.min(100), depth: mm.min(60),
  plinth: z.number().finite().min(0).max(300).default(0).describe('Высота цоколя входит в общую высоту блока.'),
  back: z.boolean().default(true), finishes: finishes.optional(), sharedSides: moduleSchema.shape.sharedSides, sharedTop: moduleSchema.shape.sharedTop,
  frontCorners: moduleSchema.shape.frontCorners,
  flushFacades: z.boolean().optional().describe('Привязка наружных поверхностей фасадов к общей лицевой плоскости блока при разной толщине створок.'),
  frontSetback: z.number().finite().min(0).max(150).optional()
    .describe('Расстояние от лицевой плоскости закрытых фасадов до переднего края корпуса, включая монтажный зазор.'),
  drawerFrontFit: z.literal('inset').optional().describe('Вкладные фасады единственного банка ящиков. Передние торцы деталей корпуса остаются видимыми.'),
  frontStile: z.object({ bayId: id, side: z.enum(['left', 'right']), width: mm }).strict().optional()
    .describe('Неподвижная опорная стойка на внешней плоскости одиночной распашной двери. Добавляется только по явно заданному конструктивному стыку со смежной перегородкой.'),
  bays: z.array(bay).min(1).max(storageConstructionLimits.extraPanels+1),
  topTier: topTierZone.optional().describe('Общая антресоль на всю ширину. Её наружная высота считается от нижней поверхности пола антресоли до верха корпуса и входит в block.height.'),
  openNiche: z.object({
    bayIds: z.array(id).min(1).max(24),
    lining: wallPanel.omit({ yaw: true, z: true }).optional(),
  }).strict().optional().describe('Открытая сверху ниша над смежными отсеками. Облицовка задана в локальных координатах корпуса и крепится к его задней стенке.'),
}).strict();

export const storageCompositionSchema = z.object({
  name: caption, finishes: finishes.optional(),
  blocks: z.array(block).min(1).max(24).describe(
    'Положение блоков задаётся в мировых миллиметрах. Напольные блоки без x ставятся слева направо. Отдельная общая антресоль над несколькими корпусами может быть своим блоком с указанной высотой y. Открытую стеновую нишу над скамьёй задавай настенной панелью над отдельным низким блоком.',
  ),
  wallPanels: z.array(wallPanel).max(20).optional().describe('Зеркала, настенные основы с рейками и ряды крючков.'),
  sharedPlinths: z.array(z.object({ id, name: caption, blockIds: z.array(id).min(2).max(24) }).strict()).max(12).optional(),
  assumptions: z.array(z.string().trim().min(1).max(300)).max(18).optional(),
}).strict();

type Block = z.infer<typeof block> & { x: number };
type StorageZone = z.infer<typeof zone>;
type Front = z.infer<typeof front>;
type WallPanel = z.infer<typeof wallPanel>;
type Placement = Pick<Block, 'id' | 'name' | 'x' | 'y' | 'z' | 'yaw'>;
type Parts = {
  panels: NonNullable<z.input<typeof webSpecSchema.shape.panels>>;
  solids: NonNullable<z.input<typeof webSpecSchema.shape.solids>>;
  groups: NonNullable<WebSpec['groups']>;
  motions: NonNullable<WebSpec['motions']>;
  objectEdits: NonNullable<WebSpec['objectEdits']>;
  omittedRecesses: number;
};
type Cabinet = {
  frame: Block;
  material: string;
  edge: string;
  frontMaterial: string;
  backMaterial: string;
  thickness: number;
  frontSpace: number;
  frontDatum?: number;
  innerBack: number;
};
type Cell = { left: number; right: number; bottom: number; top: number };
const EPS = 0.05;
const FACE_GAP = 2;
const mirrorStock = 'front-mirror-silver-4';

function fail(label: string, detail: string): never {
  throw modelError('MODEL_INVALID', label + ' — ' + detail);
}
function key(...parts: string[]) {
  const text = parts.join('-');
  return text.length <= 64 ? text : text.slice(0, 44) + '-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 19);
}
export function storageWallShelfId(wallId:string,shelfId:string) {
  return key(wallId,'wall-shelf',shelfId);
}
export function storageFrontStileId(blockId: string, bayId: string) {
  return key(blockId, 'front-stile', bayId) + '/panel';
}

export function storageFrontStileSeats(blockId: string,
  input: Pick<Block, 'bays' | 'drawerFrontFit' | 'frontCorners' | 'openNiche' | 'topTier'>) {
  if (input.drawerFrontFit || input.frontCorners || input.openNiche || input.topTier) return [];
  let left = 0;
  return input.bays.flatMap((bay, index) => {
    const start = left, end = left + bay.width;
    left = end;
    const cover = bay.front && bay.front.kind !== 'open' ? bay.front : undefined;
    const section = bay.zones.length === 1 ? bay.zones[0] : undefined;
    const front = cover ?? section?.front;
    const sectionId = cover ? 'cover' : section?.id;
    if (!sectionId || front?.kind !== 'doors' || (front.count ?? 1) !== 1 ||
        cover && bay.zones.some(zone => zone.front && zone.front.kind !== 'open')) return [];
    const doorMotionId = key(key(blockId, 'bay', bay.id, sectionId), 'doors', '1');
    const common = { bayId: bay.id, start, end, doorMotionId, front };
    const sides = [
      { side: 'left' as const, neighbor: input.bays[index - 1], dividerBayId: input.bays[index - 1]?.id },
      { side: 'right' as const, neighbor: input.bays[index + 1], dividerBayId: bay.id },
    ];
    return sides.flatMap(({ side, neighbor, dividerBayId }) => {
      if (!neighbor || !dividerBayId || neighbor.front && neighbor.front.kind !== 'open' ||
          neighbor.zones.some(zone => zone.front && zone.front.kind !== 'open')) return [];
      return [{ ...common, side, dividerPartId: key(blockId, 'bay-divider', dividerBayId) + '/panel' }];
    });
  });
}
function unique(items: readonly { id: string; name: string }[], parent: string) {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) fail(parent, 'повторяется идентификатор «' + item.id + '».');
    seen.add(item.id);
  }
}
function position(frame: Placement, vector: Vec3): Vec3 {
  const [x, y, z] = rotateY(vector, yawMatrix(frame.yaw));
  return [frame.x + x, frame.y + y, frame.z + z];
}
function vector(frame: Placement, local: Vec3) {
  return rotateY(local, yawMatrix(frame.yaw));
}
function rotation(degrees: number): Frame['rotation'] {
  const half = degrees * Math.PI / 360;
  return [0, Math.sin(half), 0, Math.cos(half)];
}
function stock(materialId: string) {
  const value = material(materialId);
  if (!(value.thickness > 0) || !['board', 'front', 'back'].includes(value.kind))
    fail(value.name, 'нужна плитная заготовка известной толщины.');
  return value.thickness;
}
function panel(parts: Parts, frame: Placement, groupId: string, part: {
  id: string; name: string; role: FreePanel['role']; materialId: string; from: Vec3; size: Vec3;
  normal: 0 | 1 | 2; edge?: string;
}) {
  const { from, size, normal } = part;
  if (size.some(n => !Number.isFinite(n) || n < EPS)) fail(part.name, 'деталь не помещается в заданные габариты.');
  const to = from.map((value, i) => value + size[i]) as Vec3;
  const world = transformedAabb(from, to, frame.yaw, [frame.x, frame.y, frame.z]);
  const axis = normal === 1 || frame.yaw % 180 === 0 ? normal : 2 - normal;
  const plane: Plane = axis === 0 ? 'yz' : axis === 1 ? 'xz' : 'xy';
  const [u, v, thickness] = axes[plane].map(i => world.max[i] - world.min[i]);
  parts.panels.push({
    id: part.id, name: part.name.slice(0, 140), groupId, materialId: part.materialId, role: part.role,
    plane, uSize: u, vSize: v, thickness, x: world.min[0], y: world.min[1], z: world.min[2],
    ...(part.edge ? { band: true, edgeMaterial: part.edge } : {}),
  });
  return part.id + '/panel';
}
function leafLayers(front: Front, cabinetMaterial: string): { materialId: string; depth: number }[] {
  const backing = front.materialId ?? cabinetMaterial;
  const layers = [{ materialId: backing, depth: stock(backing) }];
  if (front.kind !== 'mirror') return layers;
  const glass = front.mirrorMaterialId ?? mirrorStock;
  if (glass === backing || backing === mirrorStock) fail('Зеркальный фасад', 'укажите отдельную несущую плиту и зеркальное стекло.');
  return [{ materialId: glass, depth: stock(glass) }, ...layers];
}
function faceCount(front: Front, label: string) {
  if (front.hinge && front.kind !== 'flap') fail(label, 'горизонтальная ось применяется только к откидной створке.');
  return front.count ?? 1;
}
function shelfPositions(zone: StorageZone, cell: Cell, outerBottom: number, thickness: number) {
  const bed = zone.shelves;
  const gap = typeof bed === 'number' ? (cell.top - cell.bottom - bed * thickness) / (bed + 1) : 0;
  if (typeof bed === 'number' && bed && gap < 12) fail(zone.name, 'указанное число полок не помещается по высоте.');
  const positions = typeof bed === 'number'
    ? Array.from({ length: bed }, (_, i) => cell.bottom + gap * (i + 1) + thickness * i)
    : bed.map(y => y + outerBottom).sort((a, b) => a - b);
  if (positions.some((y, i) => y < cell.bottom - EPS || y + thickness > cell.top + EPS ||
      (i > 0 && positions[i - 1] + thickness > y + EPS)))
    fail(zone.name, 'полки выходят за пределы отделения или пересекаются.');
  return positions;
}
function composeRods(parts: Parts, cabinet: Cabinet, section: StorageZone, cell: Cell,
  bottom: number, shelves: readonly number[], groupId: string, partId: string) {
  const { frame, frontSpace, innerBack, thickness } = cabinet;
  for (const [i, rod] of (section.rods ?? []).entries()) {
    const y = bottom + rod.y, z = rod.z ?? (frontSpace + innerBack) / 2, r = rod.diameter / 2;
    if (y - r < cell.bottom - EPS || y + r > cell.top + EPS || z - r < frontSpace - EPS || z + r > innerBack + EPS ||
        shelves.some(shelf => y + r > shelf + EPS && y - r < shelf + thickness - EPS))
      fail(section.name, 'штанга №' + (i + 1) + ' задевает полку или стенки.');
    material(rod.materialId);
    const [x, py, pz] = position(frame, [cell.left, y, z]);
    parts.solids.push({
      id: key(partId, 'rod', String(i + 1)), name: 'Штанга ' + (i + 1), groupId,
      role: 'hardware', ...(rod.sku ? { sku: rod.sku } : {}), materialId: rod.materialId,
      x, y: py, z: pz, rotation: rotation(frame.yaw + 90),
      geometry: { kind: 'revolution', height: cell.right - cell.left, bottomRadius: r, topRadius: r },
    });
  }
}
function mountPull(parts: Parts, frame: Placement, groupId: string, handle: z.infer<typeof facePull> | undefined,
  outer: Cell, faceZ: number, hingeRight = false): string[] {
  if (!handle || handle.kind === 'recessed') return [];
  material(handle.materialId);
  const vertical = handle.orientation === 'vertical';
  const spanX = outer.right - outer.left, spanY = outer.top - outer.bottom;
  const tonal=handle.profile==='tonal-profile', estimate=new Set(handle.estimatedDimensions);
  const nominalWidth=handle.width ?? (tonal?tonalPullDimensions.width:16);
  const width=tonal&&estimate.has('width')?Math.max(tonalPullDimensions.width,nominalWidth):nominalWidth;
  const nominalProjection=handle.projection??22, projection=tonal&&estimate.has('depth')?
    Math.max(tonalPullDimensions.projection,nominalProjection):nominalProjection;
  if(tonal&&(!vertical||handle.side==='center'||width<tonalPullDimensions.width-EPS||
      projection-tonalPullDimensions.flange<tonalPullDimensions.clearDepth-EPS))
    fail(frame.name,'для тонального профиля нужен вертикальный край, ширина от 12 мм и свободный ход пальцев 18 мм. Уточните ширину или вылет ручки.');
  const w = vertical ? width : handle.length, h = vertical ? handle.length : width;
  if (w + 2 > spanX || h + 2 > spanY) fail(frame.name, 'ручка не помещается на фасаде.');
  const atRight = handle.side === 'free' ? !hingeRight : handle.side === 'right';
  const offset=handle.edgeOffset ?? (handle.kind==='edge'?1:Math.min(25,(spanX-w)/2));
  const x = vertical && handle.side!=='center' ? (atRight ? outer.right-w-offset : outer.left+offset) : outer.left+(spanX-w)/2;
  const y = vertical && handle.bottomOffset!==undefined ? outer.bottom+handle.bottomOffset :
    !vertical && handle.kind === 'edge' ? outer.top - h - 1 : outer.bottom + (spanY - h) / 2;
  if (x<outer.left-EPS || x+w>outer.right+EPS || y<outer.bottom-EPS || y+h>outer.top+EPS)
    fail(frame.name,'привязка ручки выходит за границу её фасада.');
  if(tonal){
    const anchor=position(frame,[x,y,faceZ]),id=key(groupId,'pull','bar');
    const turn=Math.SQRT1_2;
    parts.solids.push({id,name:'Профильная ручка в тон фасада',groupId,role:'handle',materialId:tonalPullMaterial,
      ...(handle.sku&&{sku:handle.sku}),x:anchor[0],y:anchor[1],z:anchor[2],
      rotation:multiplyRotation(rotation(frame.yaw),[-turn,0,0,turn]),
      geometry:{kind:'extrusion',height:h,contours:[tonalPullSection(width,projection,atRight)]}});
    return [id+'/solid'];
  }
  const ids: string[] = [];
  const add = (suffix: string, role: string, origin: Vec3, width: number, height: number, depth: number) => {
    const [x, y, z] = position(frame, origin), id = key(groupId, 'pull', suffix);
    parts.solids.push({
      id, name: role === 'handle' ? (handle.kind === 'edge' ? 'Торцевая ручка' : 'Ручка-скоба') : 'Опора ручки',
      groupId, role, materialId: handle.materialId, ...(role === 'handle' && handle.sku ? { sku: handle.sku } : {}),
      x, y, z, rotation: rotation(frame.yaw),
      geometry: { kind: 'extrusion', height: depth, contours: [rectangle(width, height)] },
    });
    ids.push(id + '/solid');
  };
  const shaft = handle.kind === 'edge' ? projection : Math.min(projection, Math.max(1, width / 2));
  add('bar', 'handle', [x, y, faceZ - projection], w, h, shaft);
  if (projection > shaft + EPS) {
    const foot = Math.min(width, handle.length / 4);
    for (let i = 0; i < 2; i++) {
      const along = i ? handle.length - foot : 0;
      add(String(i + 1), 'handle-post', [x + (vertical ? 0 : along), y + (vertical ? along : 0), faceZ - projection + shaft],
        vertical ? w : foot, vertical ? foot : h, projection - shaft);
    }
  }
  return ids;
}

const recessMargin = 2;
const recessWeb = 4;
const minimumRecess = { length: 16, width: 6, depth: 2 } as const;
function fitRecess(handle: z.infer<typeof facePull>, lengthMax: number, widthMax: number, depthMax: number) {
  const photo = new Set(handle.estimatedDimensions);
  function dimension(key: keyof typeof minimumRecess, wanted: number | undefined, limit: number, fallback: number) {
    const minimum = minimumRecess[key];
    if (limit < minimum) return;
    if (wanted !== undefined && !photo.has(key)) return wanted >= minimum && wanted <= limit + 1e-7 ? wanted : undefined;
    return Math.min(limit, wanted !== undefined && wanted >= minimum ? wanted : Math.max(minimum, fallback));
  }
  const length = dimension('length', handle.length, lengthMax, Math.min(110, lengthMax * .45));
  const mouth = dimension('width', handle.width, widthMax, 16);
  const depth = dimension('depth', handle.projection, depthMax, 8);
  return length !== undefined && mouth !== undefined && depth !== undefined ? { length, mouth, depth } : undefined;
}

function millPull(parts: Parts, id: string, frame: Placement, handle: z.infer<typeof facePull> | undefined,
  face: Cell, z: number, hingeRight = false) {
  if (handle?.kind !== 'recessed') return;
  const host = parts.panels.find(part => part.id + '/panel' === id);
  if (!host) fail(frame.name, 'не найдена пласть для фрезерованного захвата.');
  const margin = recessMargin;
  const edge = handle.openEdge === 'free' ? handle.orientation === 'horizontal' ? 'top' : hingeRight ? 'left' : 'right' : handle.openEdge;
  let vertical = edge ? edge === 'left' || edge === 'right' : handle.orientation === 'vertical';
  const w = face.right - face.left, h = face.top - face.bottom;
  const [u, v, n] = axes[host.plane];
  const origin: Vec3 = [host.x ?? 0, host.y ?? 0, host.z ?? 0];
  const uv = (p: Vec3): Vec2 => {
    const world = position(frame, p);
    return [world[u] - origin[u], world[v] - origin[v]];
  };
  const surface = vector(frame, [0, 0, 1])[n] > 0 ? 'min' : 'max';
  function edgeCut(cut: Milling) {
    const rotate = ([x, y]: Vec2) => uv([face.left + x, face.bottom + y, z]);
    const [a, b, c] = [rotate([0, 0]), rotate([1, 0]), rotate([0, 1])];
    const mirrored = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) < 0;
    const profile = mirrored ? cut.profile.map(([offset, depth]): Vec2 => [-offset, depth]) : cut.profile;
    host!.milling = [...(host!.milling ?? []), { ...cut, path: transformPath(cut.path, rotate), profile }];
  }
  if (handle.profile === 'top-j') {
    const { minimumLength, minimumEnd } = topFingerGripDefaults;
    const available = w - 2 * minimumEnd;
    const length = handle.estimatedDimensions?.includes('length') ? Math.min(handle.length, available) : handle.length;
    if (length < minimumLength || length > available + EPS)
      fail(host.name, 'обратный захват должен помещаться между целыми концами фасада. Допустимая длина — от ' + minimumLength + ' до ' + Math.max(0, available).toFixed(1) + ' мм.');
    edgeCut(topFingerGrip([w, h], host.thickness, length, (w - length) / 2, surface === 'min' ? 'max' : 'min'));
    return;
  }
  const capacity = (upright: boolean) => [(upright ? h : w) - 2 * margin, (upright ? w : h) - (edge ? margin : 2 * margin), host.thickness - recessWeb] as const;
  const limits = capacity(vertical);
  let fitted = fitRecess(handle, ...limits);
  const estimateOnly = handle.estimatedDimensions && new Set(handle.estimatedDimensions).size === 3;
  if (!fitted && estimateOnly) {
    if (!edge) {
      vertical = !vertical;
      fitted = fitRecess(handle, ...capacity(vertical));
    }
    if (!fitted) { parts.omittedRecesses++; return; }
  }
  if (!fitted) {
    const shown = limits.map(limit => Math.max(0, limit).toFixed(1)).join(' × ');
    fail(host.name, 'заданный фрезерованный захват не помещается. Доступные длина × ширина × глубина ' + shown +
      ' мм при отступе по 2 мм и остатке материала 4 мм. Минимум для захвата 16 × 6 × 2 мм.');
  }
  const { mouth, length, depth } = fitted;
  const bottom = Math.max(margin, Math.min(h - length - margin, handle.bottomOffset ?? (h - length) / 2));
  if (edge) {
    edgeCut(edgeFingerPull(edge, [w, h], length, mouth, depth, vertical ? bottom : (w - length) / 2, surface));
    return;
  }
  const available = (vertical ? w : h) - mouth;
  const atRight = handle.side === 'free' ? !hingeRight : handle.side === 'right';
  const inset = Math.max(margin, Math.min(available - margin, handle.edgeOffset ?? margin));
  const x = vertical ? face.left + mouth / 2 + (handle.side === 'center' ? available / 2 : atRight ? available - inset : inset) :
    face.left + (w - length) / 2;
  const y = vertical ? face.bottom + bottom :
    face.top - mouth / 2 - (handle.side === 'center' ? available / 2 : inset);
  const half = mouth / 2;
  const mill: Milling = { id: 'finger-pull', name: 'Фрезерованный захват', face: surface,
    path: [{ type: 'line', start: uv([x, y, z]), end: uv([x + (vertical ? 0 : length), y + (vertical ? length : 0), z]) }],
    profile: [[-half, 0], [-half * .66, depth], [half * .66, depth], [half, 0]] };
  host.milling = [...(host.milling ?? []), mill];
}
function composeDrawers(parts: Parts, cabinet: Cabinet, front: Front, section: StorageZone,
  partId: string, outer: Cell, inside: Cell, layers: ReturnType<typeof leafLayers>, quantity: number) {
  const { frame, edge, frontSpace, innerBack } = cabinet;
  const wall = front.boxMaterialId ?? cabinet.material, bottomMat = front.bottomMaterialId ?? cabinet.backMaterial;
  const t = stock(wall), base = stock(bottomMat);
  const inset=frame.drawerFrontFit==='inset';
  const rail = inset ? {left:Math.max(0,inside.left-outer.left),right:Math.max(0,outer.right-inside.right),
    bottom:Math.max(0,inside.bottom-outer.bottom),top:Math.max(0,outer.top-inside.top)} :
    front.drawerFrame ?? { left: 0, right: 0, bottom: 0, top: 0 };
  const left = outer.left + rail.left, right = outer.right - rail.right;
  const d = innerBack - frontSpace - 12;
  const facade = layers[0], stop = cabinet.frontDatum ?? frontSpace - facade.depth;
  const boxFront = stop + facade.depth;
  const x = Math.max(inside.left + 13, left + FACE_GAP + 2), x1 = Math.min(inside.right - 13, right - FACE_GAP - 2);
  const w = x1 - x, travel = front.travel ?? d;
  const faceSpan = (outer.top - outer.bottom) / quantity;
  const authored = front.drawerHeights;
  const heights = inset ? Array.from({length:quantity},(_,i)=>(authored?.[i]??faceSpan)*
    (1-(rail.bottom+rail.top)/(outer.top-outer.bottom))+(i===0?rail.bottom:0)+(i===quantity-1?rail.top:0)) : authored;
  if (front.drawerPulls && front.drawerPulls.length !== quantity)
    fail(section.name, 'назначьте по одному положению захвата на каждый ящик.');
  if (authored && (authored.length !== quantity || Math.abs(authored.reduce((a, b) => a + b, 0) - faceSpan * quantity) > EPS))
    fail(section.name, 'число и сумма высот ящиков должны совпадать с заявленным рядом и высотой зоны.');
  const border = (end: string, label: string, x: number, y: number, w: number, h: number) => {
    if (w <= EPS || h <= EPS) return;
    panel(parts, frame, key(partId, 'drawer-frame'), { id: key(partId, 'frame', end), name: 'Обрамление ящиков · ' + label, role: 'fixed-fascia',
      materialId: facade.materialId, from: [x, y, stop], size: [w, h, facade.depth], normal: 2, edge });
  };
  if (front.drawerFrame && !inset) {
    parts.groups.push({ id: key(partId, 'drawer-frame'), name: 'Обрамление ящиков', moduleId: frame.id });
    border('left', 'слева', outer.left, outer.bottom, rail.left, outer.top - outer.bottom);
    border('right', 'справа', right, outer.bottom, rail.right, outer.top - outer.bottom);
    border('bottom', 'снизу', left, outer.bottom, right - left, rail.bottom);
    border('top', 'сверху', left, outer.top - rail.top, right - left, rail.top);
  }
  let bottom = outer.bottom;
  for (let i = 0; i < quantity; i++) {
    const id = key(partId, 'drawer', String(i + 1)), name = 'Ящик ' + (i + 1) + ' · ' + section.name;
    const top = bottom + (heights?.[i] ?? faceSpan);
    const insideSpan = (inside.top - inside.bottom) / quantity;
    const rowBottom = bottom + (i === 0 ? rail.bottom : 0), rowTop = top - (i === quantity - 1 ? rail.top : 0);
    const separate = heights || front.drawerFrame;
    const y = (separate ? Math.max(inside.bottom, rowBottom) : inside.bottom + i * insideSpan) + 6;
    const boxHeight = separate ? Math.min(inside.top, rowTop) - y - 6 : insideSpan - 12;
    const pull = front.drawerPulls ? front.drawerPulls[i] ?? undefined : front.pull;
    if (pull?.openEdge && pull.kind !== 'recessed') fail(section.name, 'открытый к торцу паз задаётся только для фрезерованного захвата.');
    const reverse = pull?.profile === 'top-j';
    if (reverse && (pull.kind !== 'recessed' || pull.openEdge !== 'top'))
      fail(section.name, 'обратный захват задаётся только для выборки в верхнем торце фасада ящика.');
    // Clear the smallest ceiling along the approach, including a recessed roof or a fixed top rail.
    const approach = topFingerGripDefaults.minimumGap + 1;
    const topFace = reverse ? Math.min(rowTop, inside.top) - approach : rowTop - FACE_GAP;
    const height = reverse ? Math.min(boxHeight, topFace - topFingerGripDefaults.drop - 3 - y) : boxHeight;
    if (reverse && (topFace - rowBottom - FACE_GAP < topFingerGripDefaults.drop + Math.max(20, facade.depth) || height - base < 20))
      fail(name, 'по высоте не помещаются просвет для пальцев, обратный захват и передняя стенка коробки.');
    if (Math.min(w - 2 * t, d - 2 * t, height - base) < 15 || travel > d + EPS)
      fail(section.name, 'коробка ящика или её ход выходят за свободное отделение.');
    parts.groups.push({ id, name: name.slice(0, 140), moduleId: frame.id });
    const face = { left: left + FACE_GAP, bottom: rowBottom + FACE_GAP, right: right - FACE_GAP, top: topFace };
    bottom = top;
    const moving = [panel(parts, frame, id, {
      id: key(id, 'face'), name: 'Фасад ' + name, materialId: facade.materialId, role: 'drawer-front', normal: 2,
      from: [face.left, face.bottom, stop],
      size: [face.right - face.left, face.top - face.bottom, facade.depth], edge,
    })];
    if(pull?.profile==='edge-notch'){
      const index=parts.panels.length-1;
      parts.panels[index]=cutDrawerEdgeNotch(freePanelSchema.parse(parts.panels[index]),{
        widthMm:pull.length,dropMm:pull.width??14,
      });
    }else{
      moving.push(...mountPull(parts, frame, id, pull, face, stop));
      millPull(parts, moving[0], frame, pull, face, stop);
    }
    const add = (suffix: string, label: string, from: Vec3, size: Vec3, normal: 0 | 1 | 2, materialId = wall) =>
      moving.push(panel(parts, frame, id, { id: key(id, suffix), name: label, materialId, role: 'loose', from, size, normal }));
    add('bottom', 'Дно ' + name, [x, y, boxFront], [w, base, d], 1, bottomMat);
    add('left', 'Левая боковина ' + name, [x, y + base, boxFront], [t, height - base, d], 0);
    add('right', 'Правая боковина ' + name, [x + w - t, y + base, boxFront], [t, height - base, d], 0);
    add('inner-front', 'Передняя стенка ' + name, [x + t, y + base, boxFront], [w - 2 * t, height - base, t], 2);
    add('back', 'Задняя стенка ' + name, [x + t, y + base, boxFront + d - t], [w - 2 * t, height - base, t], 2);
    parts.motions.push({ id, label: name.slice(0, 140), kind: 'drawer', base: 0,
      tracks: [{ type: 'slide', partIds: moving, offset: vector(frame, [0, 0, -travel]) }] });
  }
}
function composeFacades(parts: Parts, cabinet: Cabinet, section: StorageZone, partId: string, outer: Cell, inside: Cell) {
  const front = section.front;
  if (!front) return;
  if(front.doorPulls&&(front.kind!=='doors'&&front.kind!=='mirror'||front.pull))
    fail(section.name,'у распашных створок можно задать общий комплект либо отдельные ручки.');
  for(const pull of front.doorPulls??[front.pull]){
    if (pull?.openEdge && pull.kind !== 'recessed') fail(section.name, 'открытый к торцу паз задаётся только для фрезерованного захвата.');
    if (pull?.profile==='top-j' && front.kind !== 'drawers') fail(section.name, 'обратный верхний захват применяется только к фасаду ящика.');
    if(pull?.profile==='edge-notch'&&front.kind!=='drawers')fail(section.name,'сквозная верхняя выемка применяется к фасаду ящика.');
    if (pull?.profile==='tonal-profile' && pull.kind!=='bar')
      fail(section.name,'накладной профиль в тон требует отдельной фасадной ручки.');
  }
  if ((front.drawerHeights || front.drawerFrame || front.drawerPulls) && front.kind !== 'drawers')
    fail(section.name, 'высоты ярусов и обрамление применяются только к выдвижным ящикам.');
  if (front.fixedHeights && front.kind !== 'fixed')
    fail(section.name, 'высоты неподвижных накладок применяются только к глухой облицовке.');
  if (front.kind === 'open') {
    if (front.count !== undefined || front.hinge || front.pull)
      fail(section.name, 'открытый проём не содержит створок и ручек.');
    return;
  }
  const quantity = faceCount(front, section.name), layers = leafLayers(front, cabinet.frontMaterial);
  if(front.doorPulls&&front.doorPulls.length!==quantity)fail(section.name,'число позиций ручек не совпадает с числом створок.');
  if (front.kind === 'fixed') {
    if (front.pull || front.travel || front.hinge)
      fail(section.name, 'глухие накладки не содержат ручек и механизмов движения.');
    const { frame, frontSpace } = cabinet, layer = layers[0], edge=front.edgeMaterialId??cabinet.edge;
    const height = outer.top - outer.bottom;
    const bands = front.fixedHeights ?? Array.from({length:quantity},()=>height/quantity);
    if (bands.length !== quantity || Math.abs(bands.reduce((total,h)=>total+h,0)-height)>EPS || bands.some(h=>h<=2*FACE_GAP+EPS))
      fail(section.name, 'размеры неподвижных накладок не сходятся с высотой отсека.');
    const group = key(partId, 'fixed-bands');
    parts.groups.push({ id:group, name:'Неподвижные накладки', moduleId:frame.id });
    let y = outer.bottom;
    for (const [i, h] of bands.entries()) {
      panel(parts, frame, group, {
        id:key(partId,'fixed-band',String(i+1)), name:'Неподвижная отделочная панель '+(i+1), role:'fixed-fascia',
        materialId:layer.materialId, normal:2, edge,
        from:[outer.left+FACE_GAP,y+FACE_GAP,cabinet.frontDatum??frontSpace-layer.depth],
        size:[outer.right-outer.left-2*FACE_GAP,h-2*FACE_GAP,layer.depth],
      });
      y += h;
    }
    return;
  }
  if (front.kind === 'drawers') {
    if ((typeof section.shelves === 'number' ? section.shelves : section.shelves.length) || section.rods?.length)
      fail(section.name, 'в объёме выдвижных коробок не должно быть полок или штанг.');
    composeDrawers(parts, cabinet, front, section, partId, outer, inside, layers, quantity);
    return;
  }
  const span = (outer.right - outer.left) / quantity;
  const { frame, frontSpace } = cabinet, edge=front.edgeMaterialId??cabinet.edge;
  for (let i = 0; i < quantity; i++) {
    const id = key(partId, front.kind, String(i + 1));
    const name = (front.kind === 'mirror' ? 'Зеркальная створка' : front.kind === 'flap' ? 'Откидной фасад' : 'Распашная створка') +
      ' ' + (i + 1) + ' · ' + section.name;
    parts.groups.push({ id, name: name.slice(0, 140), moduleId: frame.id });
    const x = outer.left + i * span + FACE_GAP, y = outer.bottom + FACE_GAP, w = span - 2 * FACE_GAP;
    const h = outer.top - outer.bottom - 2 * FACE_GAP;
    const stop = cabinet.frontDatum ?? frontSpace - layers.reduce((n, layer) => n + layer.depth, 0);
    let z = stop;
    const moving = layers.map((layer, j) => {
      const part = panel(parts, frame, id, {
        id: key(id, j ? 'backing' : 'face'), name: j ? 'Подложка · ' + name : name,
        role: j ? 'loose' : 'front', normal: 2, materialId: layer.materialId,
        from: [x, y, z], size: [w, h, layer.depth],
        ...(front.kind !== 'mirror' || j ? { edge } : {}),
      });
      z += layer.depth;
      return part;
    });
    const flap = front.kind === 'flap', top = front.hinge === 'top';
    const pull=front.doorPulls?front.doorPulls[i]??undefined:front.pull;
    const pickedEdge = pull?.openEdge;
    const right = pickedEdge === 'left' ? true : pickedEdge === 'right' ? false : i % 2 !== 0 ||
      quantity === 1 && !pickedEdge && (pull?.kind === 'recessed'||pull?.profile==='tonal-profile') &&
        pull.orientation === 'vertical' && pull.side === 'left';
    const face = { left: x, right: x + w, bottom: y, top: y + h };
    moving.push(...mountPull(parts, frame, id, pull, face, stop, right));
    millPull(parts, moving[0], frame, pull, face, stop, right);
    const pivot: Vec3 = flap ? [x, top ? y + h : y, stop] : [right ? x + w : x, y, stop];
    parts.motions.push({ id, label: name.slice(0, 140), kind: 'door', base: 0,
      tracks: [{ type: 'hinge', partIds: moving, axis: vector(frame, flap ? [1, 0, 0] : [0, 1, 0]),
        pivot: position(frame, pivot), angleDegrees: (flap ? top : !right) ? 90 : -90 }] });
  }
}
function composeZone(parts: Parts, cabinet: Cabinet, groupId: string, partId: string,
  section: StorageZone, outer: Cell, inside: Cell, frontBounds = outer) {
  if (inside.right - inside.left < storageConstructionLimits.width || inside.top - inside.bottom < storageConstructionLimits.height)
    fail(section.name, 'отделение слишком мало с учётом толщины каркаса.');
  const shelves = shelfPositions(section, inside, outer.bottom, cabinet.thickness);
  const { frame, material, edge, frontSpace, innerBack, thickness } = cabinet;
  if(section.openDividers){
    if(section.front&&section.front.kind!=='open'||shelves.length||section.rods?.length)
      fail(section.name,'сначала укажите отдельную открытую ячейку для фасада, дополнительной полки или штанги.');
    const half=thickness/2, joints=section.openDividers.map(x=>outer.left+x).sort((a,b)=>a-b);
    const starts=[inside.left,...joints.map(x=>x+half)], ends=[...joints.map(x=>x-half),inside.right];
    if(ends.some((x,i)=>x-starts[i]<storageConstructionLimits.width-EPS))
      fail(section.name,'открытые ячейки по ширине не помещаются с учётом толщины стоек и боковин.');
    for(const [i,x] of joints.entries())panel(parts,frame,groupId,{
      id:key(partId,'cell-divider',String(i+1)),name:'Стойка между открытыми ячейками',role:'partition',
      materialId:material,edge,normal:0,from:[x-half,inside.bottom,frontSpace],
      size:[thickness,inside.top-inside.bottom,innerBack-frontSpace],
    });
  }
  for (const [i, y] of shelves.entries()) {
    panel(parts, frame, groupId, {
      id: key(partId, 'shelf', String(i + 1)), name: section.name + ' · Полка ' + (i + 1),
      role: 'shelf', normal: 1, materialId: material, edge,
      from: [inside.left, y, frontSpace + 3], size: [inside.right - inside.left, thickness, innerBack - frontSpace - 3],
    });
  }
  composeRods(parts, cabinet, section, inside, outer.bottom, shelves, groupId, partId);
  composeFacades(parts, cabinet, section, partId, frontBounds, inside);
}

function hasLeaves(front: Front | undefined) {
  return !!front && front.kind !== 'open' && front.kind !== 'drawers';
}

export function acceptsSeparateFrontSeam(front:Pick<Front,'kind'|'fixedHeights'>|undefined) {
  return !!front&&front.kind!=='open'&&front.kind!=='drawers'&&!front.fixedHeights;
}

function nicheOpening(input: Block) {
  const opening = input.openNiche;
  if (!opening) return;
  const first = input.bays.findIndex(bay => bay.id === opening.bayIds[0]);
  const last = first + opening.bayIds.length - 1;
  const members = input.bays.slice(first, last + 1);
  if (first < 0 || members.length !== opening.bayIds.length || input.topTier || input.sharedTop ||
      input.sharedSides?.left || input.sharedSides?.right || input.frontCorners || input.drawerFrontFit ||
      members.some((bay, i) => bay.id !== opening.bayIds[i] || bay.front && bay.front.kind !== 'open' ||
        bay.zones.at(-1)?.front?.kind !== 'open')) fail(input.name, 'Ниша должна иметь непрерывный ряд смежных открытых отсеков.');
  const floor = members.map(bay => input.height - bay.zones.at(-1)!.height);
  const left = input.bays.slice(0, first).reduce((width, bay) => width + bay.width, 0);
  const right = left + members.reduce((width, bay) => width + bay.width, 0);
  return { first, last, floor, left, right, lining: opening.lining };
}

function composeBlock(parts: Parts, input: Block, seamMotions:Set<string>, defaults?: z.infer<typeof finishes>): Module {
  const { id, name, height, width, depth, plinth, bays, topTier } = input;
  unique(bays, name);
  for (const bay of bays) {
    const drawer=bay.front;
    if (drawer?.kind!=='drawers') continue;
    const existing=bay.zones.filter(z=>z.front?.kind==='drawers');
    const available=bay.zones.filter(z=>(!z.front || z.front.kind==='open') && !z.rods?.length &&
      (typeof z.shelves==='number' ? z.shelves===0 : z.shelves.length===0));
    if (existing.length) {
      // A row-level drawer label can repeat drawer fronts already assigned to the physical boxes.
      for (const zone of existing) zone.front={...drawer,...zone.front};
    } else if (available.length===1) available[0].front=drawer;
    else if (available.length && available.length===bay.zones.length && available.length===drawer.count)
      for (const zone of available) zone.front={...drawer,count:1};
    else fail(bay.name,'укажите свободный ярус для выдвижной коробки.');
    delete bay.front;
  }
  if (Math.abs(bays.reduce((sum, b) => sum + b.width, 0) - width) > EPS)
    fail(name, 'ширины вертикальных секций должны давать заданную ширину блока.');
  const opening = nicheOpening(input);
  const leftOpen = opening?.first === 0, rightOpen = opening?.last === bays.length - 1;
  const floorAt = (index: number) => opening && opening.floor[index - opening.first];
  const finish = { ...defaults, ...input.finishes };
  const material = finish.boardMaterial ?? 'board-oak', frontMaterial = finish.frontMaterial ?? material;
  const edge = finish.edgeMaterial ?? 'edge-oak', backMaterial = finish.backMaterial ?? 'back-hdf';
  const thickness = stock(material), innerBack = depth - (input.back ? stock(backMaterial) : 0);
  if (opening && finish.exteriorMaterial && Math.abs(stock(finish.exteriorMaterial) - thickness) > EPS)
    fail(name, 'отделка открытой ниши должна соответствовать толщине исходной плиты.');
  const leftWall=input.sharedSides?.left ? 0 : thickness, rightWall=input.sharedSides?.right ? 0 : thickness;
  const ownTop = input.sharedTop ? 0 : thickness;
  const faces = [...bays.flatMap(b => [b.front,...b.zones.map(zone=>zone.front)]),topTier?.front]
    .filter((face): face is Front => !!face && face.kind!=='open');
  if(input.drawerFrontFit && (topTier || bays.length!==1 || bays[0].zones.length!==1 || faces.length!==1 ||
      faces[0].kind!=='drawers' || input.frontCorners)) fail(name,'вкладные фасады требуют одного прямоугольного проёма без верхней секции.');
  const leafDepth = Math.max(0, ...faces.map(front => leafLayers(front, frontMaterial).reduce((n, layer) => n + layer.depth, 0)));
  if (input.frontSetback !== undefined && (!input.flushFacades || input.drawerFrontFit || input.frontCorners || input.frontSetback + EPS < leafDepth))
    fail(name, 'привяжите фасады к общей плоскости и учтите толщину створок в отступе корпуса.');
  const frontSpace = input.frontSetback ?? leafDepth;
  const cabinet = { frame: input, material, edge, frontMaterial, backMaterial, thickness, innerBack, frontSpace,
    ...((input.flushFacades || input.drawerFrontFit) && { frontDatum: 0 }) };
  const topStart = height - (topTier?.height ?? 0), half = thickness / 2;
  const frontHeight = topTier?.frontHeight;
  if(topTier?.upperFrontSeam!==undefined)fail(name,'над антресолью нет следующего фасада для отдельного стыка.');
  // The partition remains at topStart. The visible seam is positioned between the two facade gaps.
  const frontSeam = frontHeight === undefined ? topStart : height - frontHeight - 2 * FACE_GAP;
  if (frontHeight !== undefined && (!hasLeaves(topTier?.front) || frontSeam <= plinth + 2 * FACE_GAP + EPS))
    fail(name, 'высота верхней створки требует фасада антресоли и свободного места для нижних фасадов.');
  if (topStart - plinth < thickness + ownTop + 20 || innerBack - frontSpace < 35)
    fail(name, 'внутренние размеры блока недостаточны после установки фасадов и перегородок.');
  const groupId = key(id, 'inside');
  parts.groups.push({ id: groupId, name: (name + ' · Отделения').slice(0, 140), moduleId: id });
  const addPartition = (id: string, label: string, from: Vec3, size: Vec3, normal: 0 | 1) =>
    panel(parts, input, groupId, { id, name: label, role: 'partition', materialId: material, edge, from, size, normal });
  const stile = input.frontStile;
  if (stile) {
    const seat = storageFrontStileSeats(id, input).find(seat => seat.bayId === stile.bayId && seat.side === stile.side);
    if (!seat || seat.end - seat.start - stile.width < 2 * FACE_GAP + storageConstructionLimits.width)
      fail(name, 'для опорной стойки нужны соседний открытый отсек, общая перегородка и место для одной распашной двери.');
    const finish = leafLayers(seat.front, frontMaterial)[0];
    // One plate must reach the divider from the same front datum as the leaf.
    if (Math.abs(frontSpace - finish.depth) > EPS)
      fail(name, 'плита опорной стойки должна доходить от наружной плоскости фасада до переднего торца перегородки.');
    panel(parts, input, groupId, {
      id: key(id, 'front-stile', stile.bayId), name: 'Неподвижная опорная стойка', role: 'partition',
      materialId: finish.materialId, edge, normal: 2,
      from: [stile.side === 'left' ? seat.start : seat.end - stile.width, plinth, 0],
      size: [stile.width, height - plinth, frontSpace],
    });
  }
  const clearDepth = innerBack - frontSpace;
  let left = 0;
  for (const [i, b] of bays.entries()) {
    unique(b.zones, b.name);
    const right = left + b.width;
    if (Math.abs(b.zones.reduce((sum, section) => sum + section.height, 0) - (topStart - plinth)) > EPS)
      fail(b.name, 'высоты зон не совпадают с высотой блока за вычетом цоколя и антресоли.');
    const start = left + (i === 0 ? leftWall : half), end = right - (i === bays.length - 1 ? rightWall : half);
    const narrow = stile?.bayId === b.id ? stile : undefined;
    const facadeLeft = narrow?.side === 'left' ? left + narrow.width : left;
    const facadeRight = narrow?.side === 'right' ? right - narrow.width : right;
    let bottom = plinth, insideBottom=plinth+thickness, facadeBottom=plinth;
    const covered=b.front && b.front.kind!=='open' ? b.front : undefined;
    const insideMotions: NonNullable<WebSpec['motions']> = [];
    for (const [j, section] of b.zones.entries()) {
      const top = bottom + section.height, partId = key(id, 'bay', b.id, section.id);
      const internal=j<b.zones.length-1;
      if (section.upperDivider && (!internal || covered || section.front?.kind && section.front.kind!=='open' ||
          b.zones[j+1].front?.kind && b.zones[j+1].front?.kind!=='open'))
        fail(section.name,'полка должна разделять две открытые ячейки.');
      const dividerY=top-(section.upperDatum==='top' ? thickness : section.upperDatum==='bottom' ? 0 : half);
      const inside = {left:start,right:end,bottom:insideBottom,top:internal ? dividerY : top-(topTier ? 0 : ownTop)};
      const nested=!!covered && section.front?.kind==='drawers';
      const beforeMotion=parts.motions.length;
      const nestedCabinet=nested ? {...cabinet,frontDatum:undefined,frontSpace:frontSpace+stock(section.front?.materialId ?? frontMaterial)+3} : cabinet;
      const bounds = { left, right, bottom, top };
      const adjoining = frontHeight !== undefined && !internal && !covered && hasLeaves(section.front);
      if (frontHeight !== undefined && !internal && !covered && !adjoining && frontSeam < topStart - EPS)
        fail(section.name, 'верхний фасад перекрывает открытый проём или выдвижную секцию.');
      if(section.upperFrontSeam!==undefined&&(!internal||covered||section.upperDivider||
        !acceptsSeparateFrontSeam(section.front)||!acceptsSeparateFrontSeam(b.zones[j+1].front)))
        fail(section.name,'отдельный наружный стык требует двух соседних закрытых фасадов.');
      const facadeTop=section.upperFrontSeam??(adjoining?frontSeam:top);
      const movedSeam=section.upperFrontSeam!==undefined||b.zones[j-1]?.upperFrontSeam!==undefined;
      if(movedSeam && (facadeTop-facadeBottom<=2*FACE_GAP+storageConstructionLimits.height ||
        facadeTop>topStart+EPS&&!adjoining || facadeBottom<plinth-EPS))
        fail(section.name,'наружный стык не оставляет места для соседних фасадов и технологических зазоров.');
      composeZone(parts,nestedCabinet,groupId,partId,covered && !nested ? {...section,front:undefined} : section,
        bounds,inside,{ left:facadeLeft,right:facadeRight,bottom:facadeBottom,top:facadeTop });
      if(movedSeam)for(const motion of parts.motions.slice(beforeMotion))seamMotions.add(motion.id);
      if (nested) insideMotions.push(...parts.motions.slice(beforeMotion));
      if (section.upperDivider) panel(parts,input,groupId,{
        id:key(partId,section.upperDivider),name:section.upperDivider==='shoe-shelf'?'Обувная полка':'Полка между открытыми ячейками',
        role:'shelf',materialId:material,edge,normal:1,
        from:[start,dividerY,frontSpace],size:[end-start,thickness,clearDepth],
      });
      else if (internal) addPartition(key(partId, 'divider'), b.name + ' · Межсекционная перегородка',
        [start, dividerY, frontSpace], [end - start, thickness, clearDepth], 1);
      insideBottom=dividerY+thickness;
      bottom = top;
      facadeBottom=facadeTop;
    }
    if (covered) {
      if (covered.kind==='drawers') fail(b.name,'общий выдвижной фасад задаётся вместе с коробкой соответствующей зоны.');
      const n=parts.motions.length;
      const bounds={left,right,bottom:plinth,top:topStart};
      composeFacades(parts,cabinet,{id:b.id,name:b.name,height:topStart-plinth,shelves:0,front:covered},
        key(id,'bay',b.id,'cover'),{...bounds,left:facadeLeft,right:facadeRight,top:frontSeam},{...bounds,left:start,right:end});
      const doorIds=parts.motions.slice(n).map(m=>m.id);
      for (const motion of insideMotions) motion.requiresOpen=doorIds;
    }
    const level = floorAt(i), neighboringLevel = floorAt(i + 1);
    if (opening && level === undefined) panel(parts, input, groupId, {
      id: key(id, 'top', b.id), name: b.name + ' · Крышка', role: 'shelf', materialId: finish.exteriorMaterial ?? material, edge,
      normal: 1, from: [start, height - thickness, frontSpace], size: [end - start, thickness, clearDepth],
    });
    const dividerTop = level !== undefined && neighboringLevel !== undefined ? Math.max(level, neighboringLevel) :
      opening && (level !== undefined || neighboringLevel !== undefined) ? height : topStart - (topTier ? 0 : ownTop);
    if (i < bays.length - 1 && dividerTop - plinth > thickness + EPS)
      addPartition(key(id, 'bay-divider', b.id), b.name + ' · Вертикальная перегородка',
        [right - half, plinth + thickness, frontSpace],
        [thickness, dividerTop - plinth - thickness, clearDepth], 0);
    left = right;
  }
  if (opening) {
    const side = (at: number, sideRole: 'side-l' | 'side-r', level: number) => {
      if (level <= plinth + thickness + EPS) return;
      panel(parts, input, groupId, { id: key(id, sideRole, 'niche'), name: 'Боковина нижнего корпуса', role: 'side',
        materialId: finish.exteriorMaterial ?? material, edge, normal: 0, from: [at, plinth + thickness, frontSpace],
        size: [thickness, level - plinth - thickness, clearDepth] });
    };
    if (leftOpen) side(0, 'side-l', opening.floor[0]);
    if (rightOpen) side(width - thickness, 'side-r', opening.floor.at(-1)!);
    const lining = opening.lining;
    if (lining) {
      const thickness = lining.thickness ?? stock(lining.materialId);
      const clear = innerBack - frontSpace - thickness - (lining.slats?.projection ?? 0);
      if (!input.back || lining.x < opening.left - EPS || lining.x + lining.width > opening.right + EPS ||
        lining.y < plinth - EPS || lining.y + lining.height > height + EPS || clear < 10 ||
        lining.shelves?.some(shelf => shelf.depth > clear)) fail(lining.name, 'Облицовка и полки должны помещаться в открытой нише.');
      const [x, y, z] = position(input, [lining.x, lining.y, innerBack - thickness]);
      composeWallPanel(parts, { ...lining, x, y, z, yaw: input.yaw }, id);
    }
  }
  if (topTier) {
    addPartition(key(id, 'top-tier-divider'), 'Общая перегородка под антресолью',
      [leftWall, topStart, frontSpace], [width - leftWall - rightWall, thickness, clearDepth], 1);
    composeZone(parts, cabinet, groupId, key(id, 'top-tier', topTier.id), topTier,
      { left: 0, right: width, bottom: topStart, top: height },
      { left: leftWall, right: width - rightWall, bottom: topStart + thickness, top: height - ownTop },
      { left: 0, right: width, bottom: frontSeam, top: height });
  }
  return moduleSchema.parse({ id, name, x: input.x, y: input.y, z: input.z, yaw: input.yaw,
    width, height, depth, plinth, back: input.back,
    sharedSides: input.sharedSides, sharedTop: input.sharedTop, frontCorners: input.frontCorners,
    ...(opening && { openCabinetShell: { left: leftOpen, right: rightOpen } }),
    boardMaterial: material, backMaterial, edgeMaterial: edge, frontClearance: input.drawerFrontFit ? 0 : frontSpace });
}
function rowPositions(span: number, width: number, count: number, spacing?: number) {
  const gap = spacing === undefined ? (span - width * count) / (count + 1) : spacing - width;
  const used = width * count + gap * (count - 1), start = (span - used) / 2;
  if (gap < -EPS && count > 1 || used > span + EPS) return;
  return Array.from({ length: count }, (_, i) => start + i * (width + gap));
}
function polygon(vertices: Vec2[]): Segment[] {
  return vertices.map((start, i) => ({ type: 'line' as const, start, end: vertices[(i + 1) % vertices.length] }));
}
function composeWallPanel(parts: Parts, input: WallPanel, moduleId?: string) {
  const { id, name, width, height, materialId, backingMaterialId, slats } = input;
  const thickness = input.thickness ?? stock(materialId);
  const groupId = key(id, 'panel-assembly');
  parts.groups.push({ id: groupId, name, ...(moduleId && { moduleId }) });
  panel(parts, input, groupId, { id, name, materialId, normal: 2, role: 'fixed-fascia',
    from: [0, 0, 0], size: [width, height, thickness] });
  if (backingMaterialId) panel(parts, input, groupId, {
    id: key(id, 'backing'), name: name + ' · Подложка', materialId: backingMaterialId, normal: 2, role: 'loose',
    from: [0, 0, thickness], size: [width, height, stock(backingMaterialId)],
  });
  const slatStarts = slats ? rowPositions(width, slats.width, slats.count, slats.spacing) : [];
  if (!slatStarts) fail(name, 'рейки не помещаются в заданную ширину и шаг.');
  if (slats) for (const [i, x] of slatStarts.entries()) panel(parts, input, groupId, {
    id: key(id, 'slat', String(i + 1)), name: name + ' · Рейка ' + (i + 1), normal: 2, role: 'loose',
    materialId: slats.materialId, from: [x, 0, -slats.projection], size: [slats.width, height, slats.projection],
  });
  const mountZ = -(slats?.projection ?? 0);
  unique(input.mirrors ?? [], name);
  for (const mirror of input.mirrors ?? []) {
    const depth = mirror.thickness ?? stock(mirror.materialId);
    if (mirror.x + mirror.width > width + EPS || mirror.y + mirror.height > height + EPS)
      fail(mirror.name, 'зеркало выходит за границу опорной панели.');
    panel(parts, input, groupId, {id:key(id,'wall-mirror',mirror.id),name:mirror.name,materialId:mirror.materialId,
      normal:2,role:'fixed-fascia',from:[mirror.x,mirror.y,mountZ-depth],size:[mirror.width,mirror.height,depth]});
  }
  unique(input.shelves ?? [], name);
  for (const shelf of input.shelves ?? []) {
    const thickness = shelf.thickness ?? stock(shelf.materialId);
    if (shelf.x + shelf.width > width + EPS || shelf.y + thickness > height + EPS)
      fail(shelf.name, 'настенная полка выходит за ширину или высоту опорной панели.');
    panel(parts, input, groupId, {
      id: storageWallShelfId(id,shelf.id), name: shelf.name, materialId: shelf.materialId,
      normal: 1, role: 'shelf', edge: shelf.edgeMaterial,
      from: [shelf.x, shelf.y, mountZ - shelf.depth], size: [shelf.width, thickness, shelf.depth],
    });
  }
  for (const [rowIndex, row] of (input.hookRows ?? []).entries()) {
    const span = row.width ?? width - row.x, rail = row.mountRail;
    if (row.x + span > width + EPS || span < row.hookWidth - EPS ||
        row.y + Math.max(row.height, rail?.height ?? 0) > height + EPS)
      fail(name, 'ряд крючков выходит за заданную область панели.');
    let starts = row.centres ? row.centres.map(x=>row.x+x-row.hookWidth/2) : rowPositions(span, row.hookWidth, row.count, row.spacing)?.map(x => x + row.x);
    if (slats && !rail && row.spacing === undefined && !row.centres) {
      const centres = slatStarts.map(x => x + slats.width / 2)
        .filter(x => x - row.hookWidth / 2 >= row.x - EPS && x + row.hookWidth / 2 <= row.x + span + EPS);
      if (centres.length >= row.count) starts = Array.from({ length: row.count }, (_, i) => {
        const n = row.count === 1 ? Math.round((centres.length - 1) / 2) : Math.round(i * (centres.length - 1) / (row.count - 1));
        return centres[n] - row.hookWidth / 2;
      });
    }
    if (!starts || starts.length!==row.count || starts.some((x, i) => x<row.x-EPS||x+row.hookWidth>row.x+span+EPS||
        i > 0 && x < starts![i - 1] + row.hookWidth - EPS) ||
        (slats && !rail && starts.some(x => !slatStarts.some(slat => {
          const centre = x + row.hookWidth / 2;
          return centre >= slat - EPS && centre <= slat + slats.width + EPS;
        }))))
      fail(name, 'крючки не помещаются или центры крепления требуют общей монтажной планки.');
    if (rail) panel(parts, input, groupId, {
      id: key(id, 'hook-rail', String(rowIndex + 1)), name: name + ' · Планка ряда крючков',
      materialId: rail.materialId, normal: 2, role: 'fixed-fascia',
      from: [row.x, row.y, mountZ - rail.thickness], size: [span, rail.height, rail.thickness],
    });
    material(row.materialId);
    const a = Math.min(row.projection, row.height) * 0.22, p = row.projection, h = row.height;
    const contour = polygon([[0, 0], [p, 0], [p, h * 0.62], [p - a, h * 0.62], [p - a, a], [a, a], [a, h], [0, h]]);
    for (const [i, x] of starts.entries()) {
      const [px, y, z] = position(input, [x, row.y, mountZ - (rail?.thickness ?? 0)]);
      parts.solids.push({
        id: key(id, 'hook', String(rowIndex + 1), String(i + 1)), name: 'Крючок ' + (i + 1), groupId,
        role: 'hardware', materialId: row.materialId, ...(row.sku ? { sku: row.sku } : {}),
        x: px, y, z, rotation: rotation(input.yaw + 90), geometry: { kind: 'extrusion', height: row.hookWidth, contours: [contour] },
      });
    }
  }
}

/** Validate one actual wall element without introducing a temporary cabinet into the design. */
export function buildStorageWall(args: unknown): WebSpec {
  const wall = wallPanel.parse(args);
  const parts: Parts = { panels: [], solids: [], groups: [], motions: [], objectEdits: [], omittedRecesses: 0 };
  composeWallPanel(parts, wall);
  const { omittedRecesses, ...objects } = parts;
  if(parts.panels.length>storageConstructionLimits.extraPanels)fail(wall.name,
    'детализированных панелей больше допустимых '+storageConstructionLimits.extraPanels+'. Разделите конструкцию на отдельные модели.');
  const spec = webSpecSchema.parse({ version: 1, name: wall.name, ...objects });
  compileScene(spec);
  return spec;
}

export function buildStorageComposition(args: unknown): { spec: WebSpec; text: string } {
  const input = storageCompositionSchema.parse(args);
  unique([...input.blocks, ...(input.wallPanels ?? []), ...(input.sharedPlinths ?? [])], input.name);
  const parts: Parts = { panels: [], solids: [], groups: [], motions: [], objectEdits: [], omittedRecesses: 0 };
  let nextX: number | undefined;
  const placed: Block[] = input.blocks.map(block => {
    const bounds = transformedAabb([0, 0, 0], [block.width, block.height, block.depth], block.yaw, [0, 0, 0]);
    const onFloor = Math.abs(block.y) < EPS;
    const x = block.x ?? (onFloor ? (nextX ?? 0) - bounds.min[0] : 0);
    if (onFloor) nextX = Math.max(nextX ?? x + bounds.max[0], x + bounds.max[0]);
    return { ...block, x };
  });
  const seamMotions=new Set<string>();
  const modules = placed.map(block => composeBlock(parts, block, seamMotions, input.finishes));
  for (const wall of input.wallPanels ?? []) composeWallPanel(parts, wall);
  const sharedRuns = input.sharedPlinths?.map(run => ({ id: run.id, name: run.name, kind: 'plinth', moduleIds: run.blockIds }));
  const moduleById = new Map(modules.map(module => [module.id, module]));
  const shared = new Set((sharedRuns ?? []).flatMap(run => run.moduleIds));
  const plinthMaterials = new Map<string, string>();
  const switchMaterial = (partId: string, materialId: string, module: Module) => {
    if (materialId === module.boardMaterial) return;
    if (Math.abs(stock(materialId) - stock(module.boardMaterial)) > EPS)
      fail(module.name, 'отделка корпуса или цоколя должна соответствовать толщине исходной плиты.');
    parts.objectEdits.push({ action: 'setMaterial', target: { kind: 'part', id: partId }, materialId });
  };
  for (const [i, block] of placed.entries()) {
    const module = modules[i], finish = { ...input.finishes, ...block.finishes };
    if (finish.exteriorMaterial) {
      for (const side of ['side-l', 'side-r', 'top']) {
        if (side==='side-l' && (module.sharedSides?.left || module.openCabinetShell?.left) ||
            side==='side-r' && (module.sharedSides?.right || module.openCabinetShell?.right) ||
            side==='top' && (module.sharedTop || module.openCabinetShell)) continue;
        switchMaterial(module.id + '/' + side, finish.exteriorMaterial, module);
      }
    }
    if (module.plinth) {
      const finishId = finish.plinthMaterial ?? module.boardMaterial;
      plinthMaterials.set(module.id, finishId);
      if (!shared.has(module.id)) switchMaterial(module.id + '/plinth', finishId, module);
    }
  }
  for (const run of sharedRuns ?? []) {
    const [first] = run.moduleIds.map(id => moduleById.get(id));
    const materials = new Set(run.moduleIds.map(id => plinthMaterials.get(id)));
    if (!first || materials.has(undefined) || materials.size !== 1)
      fail(run.name, 'единый цоколь требует непрерывного ряда блоков с совместимой отделкой цоколя.');
    switchMaterial(run.id + '/run', [...materials][0]!, first);
  }
  const { omittedRecesses, ...objects } = parts;
  const note = 'Фрезерованные захваты требуют подбора на малых фасадах. Деталей без эскизного захвата — ' + omittedRecesses + '.';
  const assumptions = [...new Set([...(input.assumptions ?? []), ...(omittedRecesses ? [note] : [])])];
  if(parts.panels.length>storageConstructionLimits.extraPanels)fail(input.name,
    'детализированных панелей больше допустимых '+storageConstructionLimits.extraPanels+'. Разделите конструкцию на отдельные модели.');
  const spec = webSpecSchema.parse({ version: 1, name: input.name, modules, ...objects, sharedRuns, assumptions });
  const scene=compileScene(spec);
  if(seamMotions.size) {
    const moved=new Set(scene.motions?.filter(motion=>seamMotions.has(motion.id)).flatMap(motion=>motion.tracks.flatMap(track=>track.partIds)));
    const clash=scene.motionWarnings?.find(warning=>seamMotions.has(warning.motionId)||moved.has(warning.againstId));
    if(clash)throw Object.assign(modelError('MODEL_INVALID',clash.message+' Уточните положение наружного стыка.'),{frontSeamMotionConflict:true});
  }
  const summary = input.blocks.map(({ name, width, height, depth }) => name + ' — ' + [width, height, depth].join(' × ') + ' мм.');
  return { spec, text: [input.name, ...summary, ...assumptions].join('\n\n') };
}
