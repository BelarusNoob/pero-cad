import { rotateY, yawMatrix } from '@bazis/geometry';
import type { FastCaseworkView } from './fast-casework.js';
import { material, modelError, type Scene, type ScenePanel, type Vec3, type WebSpec } from './spec.js';

export type FastCaseworkCheck = {
  scope: string;
  label: string;
  expected: number;
  actual: number;
  unit: 'mm' | 'count';
  source: 'drawing' | 'size' | 'specification';
};
export type CheckGroup = {
  id: string; name: string; view?: FastCaseworkView; yaw: 0 | 90 | 180 | 270;
  x: number; y: number; z: number; width: number; height: number; depth: number; plinth: number;
  signedDepth: boolean; signedPlinth: boolean; blockIds: string[];
  requestedDepth?: number;
  depthIncludesFittings?: boolean;
  signedSectionEnvelope?: boolean;
  signedBodyEnvelope?: boolean;
};
export type WallShelfCheck = { partId: string; ownerId: string; yaw: CheckGroup['yaw']; width?: number; depth?: number; thickness?: number };
export function measuredBoardConflict(text:string) {
  return Object.assign(modelError('MODEL_INVALID',text),{measuredBoardConflict:true as const});
}
export function isMeasuredBoardConflict(error:unknown):error is Error & {measuredBoardConflict:true} {
  return error instanceof Error&&'measuredBoardConflict' in error&&error.measuredBoardConflict===true;
}
export type FastStockProof = {
  front?: string;
  board?: string;
  back?: string;
  exterior?: string;
  exteriorUnspecified?: boolean;
  specialFronts?: ReadonlyMap<string, string>;
  specialModules?: ReadonlyMap<string, string>;
};

const counts = { shelves: 'Внутренние полки', rods: 'Штанги', drawers: 'Выдвижные ящики',
  flaps: 'Откидные фасады', mirrors: 'Зеркальные двери', wallMirrors: 'Настенные зеркала', hooks: 'Крючки', doors: 'Створки' } as const;
type Counts = Record<keyof typeof counts, number>;
const round = (n: number) => Math.round(n * 1000) / 1000;
const tolerance = .1;
const near = (a: number, b: number) => Math.abs(a - b) <= tolerance;

function local<T extends { min: Vec3; max: Vec3 }>(part: T, group: Pick<CheckGroup, 'x' | 'y' | 'z' | 'yaw'>) {
  const inverse = yawMatrix(((360 - group.yaw) % 360) as CheckGroup['yaw']);
  const a = rotateY([part.min[0] - group.x, part.min[1] - group.y, part.min[2] - group.z], inverse);
  const b = rotateY([part.max[0] - group.x, part.max[1] - group.y, part.max[2] - group.z], inverse);
  return { part, min: a.map((v, i) => Math.min(v, b[i])) as Vec3, max: a.map((v, i) => Math.max(v, b[i])) as Vec3 };
}
type Datum = ReturnType<typeof local<ScenePanel>>;
type Add = (label: string, expected: number, actual: number | undefined, source?: FastCaseworkCheck['source']) => void;

function extents(parts: { min: Vec3; max: Vec3 }[], axis: 0 | 1 | 2) {
  if (!parts.length) return undefined;
  return Math.max(...parts.map(p => p.max[axis])) - Math.min(...parts.map(p => p.min[axis]));
}

/** Physical bounds, including hardware in its authored closed position and owned accessories. */
function ownedCaseworkParts(scene: Scene, spec: WebSpec, group: CheckGroup, extras: readonly string[], wholeScene: boolean) {
  const owned = new Set([...group.blockIds, ...extras]);
  for (const run of spec.sharedRuns ?? []) {
    if (run.kind === 'plinth' && run.moduleIds.every(id => owned.has(id))) owned.add(run.id);
  }
  return [...scene.panels, ...(scene.solids ?? [])].filter(part => wholeScene||owned.has(part.moduleId)).map(part => local(part, group));
}

export function closedCaseworkBounds(scene: Scene, spec: WebSpec, group: CheckGroup, extras: readonly string[], wholeScene: boolean): { min: Vec3; max: Vec3 } {
  if (wholeScene) {
    const { min, max } = local(scene.bounds, group);
    return { min, max };
  }
  const parts = ownedCaseworkParts(scene,spec,group,extras,false);
  if (!parts.length) throw modelError('MODEL_INVALID', 'Не найдены детали для проверки замкнутого габарита корпуса.');
  return {
    min: [0, 1, 2].map(i => Math.min(...parts.map(part => part.min[i]))) as Vec3,
    max: [0, 1, 2].map(i => Math.max(...parts.map(part => part.max[i]))) as Vec3,
  };
}

export function caseworkEnvelopeOutlier(scene:Scene,spec:WebSpec,group:CheckGroup,extras:readonly string[],wholeScene:boolean,
  axis:0|1|2,low:number,high:number) {
  const excess = ({min,max}:{min:Vec3;max:Vec3}) => Math.max(low-min[axis],max[axis]-high);
  const parts=ownedCaseworkParts(scene,spec,group,extras,wholeScene).filter(item=>excess(item)>tolerance);
  return parts.sort((a,b)=>excess(b)-excess(a))[0]?.part.name;
}

function readWidths(parts: Datum[], shell: Datum[], left: number, right: number) {
  const innerLeft = shell.find(p => p.part.role === 'side-l')?.max[0] ??
    parts.find(p => p.part.role === 'side-r' && near(p.max[0], left))?.max[0];
  const innerRight = shell.find(p => p.part.role === 'side-r')?.min[0] ??
    parts.find(p => p.part.role === 'side-l' && near(p.min[0], right))?.min[0];
  if (innerLeft === undefined || innerRight === undefined) return;
  const dividers = shell.filter(p => p.part.role === 'partition' && p.part.id.includes('-bay-divider-'))
    .sort((a, b) => a.min[0] - b.min[0]);
  const boundaries = [innerLeft, ...dividers.map(p => p.max[0])];
  const bays = [...dividers.map(p => p.min[0]), innerRight].map((end, i) => end - boundaries[i]);
  return { width: innerRight - innerLeft, bays };
}

function viewChecks(group: CheckGroup, parts: Datum[], add: Add) {
  const view = group.view;
  if (!view) return;
  const hulls = [...(view.shells?.length ? view.shells : [{ leftMm: 0, rightMm: view.widthMm, topMm: view.heightMm,
    widthMm: view.widthMm }])].sort((a, b) => a.leftMm - b.leftMm);
  for (const [index, hull] of hulls.entries()) {
    const id = group.blockIds[index], body = parts.filter(({ part }) => part.moduleId === id);
    const structure = body.filter(({ part }) => part.role === 'top' || part.role === 'bottom' || part.role === 'side-l' || part.role === 'side-r');
    const suffix = hulls.length === 1 ? '' : ' · корпус ' + (index + 1);
    add('Наружная ширина' + suffix, hull.widthMm, extents(structure, 0));
    add('Верх корпуса' + suffix, hull.topMm, structure.length ? Math.max(...structure.map(part => part.max[1])) : undefined);
    const widths = readWidths(parts, body, hull.leftMm, hull.rightMm);
    if ('clearWidthMm' in hull && typeof hull.clearWidthMm === 'number') add('Чистая ширина корпуса' + suffix, hull.clearWidthMm, widths?.width);
    const columns = (view.columns ?? []).filter(column => (column.leftMm + column.rightMm) / 2 >= hull.leftMm - tolerance &&
      (column.leftMm + column.rightMm) / 2 < hull.rightMm + tolerance).sort((a, b) => a.leftMm - b.leftMm);
    columns.forEach((column, columnIndex) => {
      if (column.clearWidthMm !== undefined && column.clearWidthSource !== 'geometry')
        add('Чистая ширина отсека ' + (columnIndex + 1) + suffix, column.clearWidthMm, widths?.bays[columnIndex]);
      const shelfLevels = column.shelves?.filter(shelf => shelf.confirmed).map(shelf => shelf.levelMm) ?? column.shelfLevelsMm;
      const shelves = body.filter(({ part, min, max }) => (part.role === 'shelf' || part.role === 'partition') &&
        min[0] <= column.leftMm + tolerance && max[0] >= column.rightMm - tolerance && max[1] - min[1] < 150);
      shelfLevels.forEach((level, shelfIndex) => {
        const nearest = shelves.reduce<Datum | undefined>((best, part) => !best || Math.abs(part.min[1] - level) < Math.abs(best.min[1] - level) ? part : best, undefined);
        add('Нижняя плоскость полки ' + (shelfIndex + 1) + ' · отсек ' + (columnIndex + 1) + suffix, level, nearest?.min[1]);
      });
    });
    if (view.topBox && near(hull.topMm, view.heightMm)) {
      const separator = body.find(({ part }) => part.id === id + '-top-tier-divider/panel');
      const roof = body.find(({ part }) => part.role === 'top');
      add('Низ перегородки антресоли' + suffix, view.topBox.bottomMm, separator?.min[1]);
      add('Наружная высота антресоли' + suffix, view.topBox.heightMm, roof && separator ? roof.max[1] - separator.min[1] : undefined);
      if (view.topBox.clearHeightMm !== undefined) add('Чистая высота антресоли' + suffix, view.topBox.clearHeightMm,
        roof && separator ? roof.min[1] - separator.max[1] : undefined);
    }
  }
}

function inventory(scene: Scene, spec: WebSpec): Counts {
  const modules = new Set(spec.modules.map(module => module.id));
  const isMirror = (panel: ScenePanel) => panel.materialId === 'front-mirror-silver-4';
  const motions = scene.motions ?? [];
  return {
    shelves: scene.panels.filter(p => p.role === 'shelf' && modules.has(p.moduleId)).length,
    rods: (scene.solids ?? []).filter(p => /^Штанга \d+$/u.test(p.name)).length,
    drawers: motions.filter(motion => motion.kind === 'drawer').length,
    flaps: motions.filter(motion => motion.kind === 'door' && motion.tracks.some(track => track.type === 'hinge' && Math.abs(track.axis[1]) < .001)).length,
    mirrors: scene.panels.filter(p => p.role === 'front' && isMirror(p)).length,
    wallMirrors: scene.panels.filter(p => p.role === 'fixed-fascia' && isMirror(p)).length,
    hooks: (scene.solids ?? []).filter(p => /^Крючок \d+$/u.test(p.name)).length,
    doors: motions.filter(motion => motion.kind === 'door').length,
  };
}

function verifyStock(scene: Scene, spec: WebSpec, proof: FastStockProof) {
  const materials = new Map(scene.materials.map(item => [item.id, item]));
  const cases = new Set(spec.modules.map(item => item.id));
  const plinths = new Set(spec.sharedRuns?.filter(item => item.kind === 'plinth').map(item => item.id));
  const accepted = new Map<string, FastCaseworkCheck>();
  for (const panel of scene.panels) {
    const outer = panel.role === 'side-l' || panel.role === 'side-r' || panel.role === 'top' || panel.role === 'plinth';
    const facade = panel.role === 'front' || panel.role === 'drawer-front';
    let id: string | undefined, scope: string;
    if (facade && cases.has(panel.moduleId)) {
      id = proof.specialFronts?.get(panel.id) ?? proof.specialModules?.get(panel.moduleId) ?? proof.front;
      scope = 'Фасады';
    } else if (panel.role === 'back' && cases.has(panel.moduleId)) {
      id = proof.back;
      scope = 'Спинки';
    } else if (outer && (cases.has(panel.moduleId) || plinths.has(panel.moduleId))) {
      id = proof.exterior ?? (proof.exteriorUnspecified ? undefined : proof.board);
      scope = 'Наружные детали корпуса';
    } else if (cases.has(panel.moduleId) && (panel.role === 'shelf' || panel.role === 'partition' || panel.role === 'bottom')) {
      id = proof.board;
      scope = 'Внутренние детали корпуса';
    } else continue;
    if (!id) continue;
    const expected = material(id), actual = materials.get(panel.materialId);
    const normal = { xy: 2, xz: 1, yz: 0 }[panel.plane];
    const mm = panel.max[normal] - panel.min[normal];
    if (!actual || (actual.baseMaterialId ?? actual.id) !== id || !near(expected.thickness, mm)) {
      throw modelError('MODEL_INVALID', panel.name + ' — по спецификации «' + expected.name + '», ' + expected.thickness +
        ' мм. В геометрии «' + (actual?.name ?? panel.materialId) + '», ' + round(mm) + ' мм.');
    }
    const label = 'Толщина · ' + expected.name;
    accepted.set(scope + '/' + id, { scope, label, expected: expected.thickness, actual: round(mm), unit: 'mm', source: 'specification' });
  }
  return [...accepted.values()];
}

function rectangularSheet(panel:ScenePanel) {
  if(panel.plane!=='xz'||panel.bend||panel.milling?.length)return false;
  if(!panel.contours?.length)return true;
  const [ring]=panel.contours;
  if(panel.contours.length!==1||ring.length!==4||ring.some(edge=>edge.type!=='line'))return false;
  const corners=ring.flatMap(edge=>edge.type==='line'?[edge.start,edge.end]:[]);
  const u=corners.map(point=>point[0]),v=corners.map(point=>point[1]);
  return near(Math.max(...u)-Math.min(...u),panel.max[0]-panel.min[0])&&
    near(Math.max(...v)-Math.min(...v),panel.max[2]-panel.min[2])&&
    ring.every(edge=>edge.type==='line'&&(near(edge.start[0],edge.end[0])||near(edge.start[1],edge.end[1])));
}

/** Two broad plates with overlapping horizontal footprints cannot occupy the same thickness interval. */
function repeatedBoardVolume(a:ScenePanel,b:ScenePanel) {
  const shared=(axis:0|1|2)=>Math.min(a.max[axis],b.max[axis])-Math.max(a.min[axis],b.min[axis]);
  if(shared(1)<=tolerance||shared(0)<=tolerance||shared(2)<=tolerance)return false;
  const area=(p:ScenePanel)=>(p.max[0]-p.min[0])*(p.max[2]-p.min[2]);
  return shared(0)*shared(2)>=Math.min(area(a),area(b))*.72;
}

export function verifyCompiledFastCasework(scene: Scene, spec: WebSpec, groups: CheckGroup[], expected: Partial<Counts>, wallShelves: readonly WallShelfCheck[] = [],
  stock?: FastStockProof) {
  const checks: FastCaseworkCheck[] = [];
  function check(scope: string, label: string, expected: number, actual: number | undefined, unit: FastCaseworkCheck['unit'], source: FastCaseworkCheck['source']) {
    if (actual === undefined || !Number.isFinite(actual) || !near(expected, actual)) {
      throw modelError('MODEL_INVALID', scope + ' · ' + label + ' по заданию ' + expected + (unit === 'mm' ? ' мм' : '') +
        ', в геометрии ' + (actual === undefined ? 'грань отсутствует' : round(actual)) + '.');
    }
    checks.push({ scope, label, expected, actual: round(actual), unit, source });
  }
  for (const group of groups) {
    const ids = new Set(group.blockIds);
    const plinths = new Set(spec.sharedRuns?.filter(run => run.kind === 'plinth' && run.moduleIds.every(id => ids.has(id))).map(run => run.id));
    const parts = scene.panels.filter(part => ids.has(part.moduleId) || (part.role === 'plinth' && plinths.has(part.moduleId)))
      .map(part => local(part, group));
    const add: Add = (label, expectedMm, actual, source = 'drawing') => check(group.name, label, expectedMm, actual, 'mm', source);
    add('Габаритная ширина', group.width, extents(parts, 0), group.view ? 'drawing' : 'size');
    add('Габаритная высота', group.height, extents(parts, 1), group.view ? 'drawing' : 'size');
    if (group.signedDepth) add('Глубина корпуса', group.depth, extents(parts, 2),
      group.view?.depthMm === group.depth && !group.depthIncludesFittings ? 'drawing' : 'size');
    if (group.signedPlinth) add('Высота цоколя', group.plinth, extents(parts.filter(p => p.part.role === 'plinth'), 1), group.view?.plinthMm ? 'drawing' : 'size');
    viewChecks(group, parts, add);
  }
  const byId = new Map(scene.panels.map(part=>[part.id,part]));
  for (const wallShelf of wallShelves) {
    const panel = byId.get(wallShelf.partId);
    if(panel?.role!=='shelf')throw modelError('MODEL_INVALID','Не найдена физическая панель согласованной настенной полки.');
    const owner=groups.find(group=>group.id===wallShelf.ownerId);
    if(owner?.view&&rectangularSheet(panel)){
      const members=new Set(owner.blockIds);
      const related=new Set(wallShelves.filter(shelf=>shelf.ownerId===owner.id).map(shelf=>shelf.partId));
      const surface=scene.panels.find(other=>other!==panel&&(members.has(other.moduleId)||related.has(other.id))&&
        rectangularSheet(other)&&repeatedBoardVolume(panel,other));
      if(surface)throw measuredBoardConflict(owner.name+' — настенная полка пересекает существующую доску «'+surface.name+
        '». Уточните, отдельная ли это полка и на какой отметке находится её нижняя грань.');
    }
    const rotated = wallShelf.yaw % 180 !== 0;
    for (const [label, required, axis] of [['Ширина', wallShelf.width, rotated ? 2 : 0],
      ['Глубина', wallShelf.depth, rotated ? 0 : 2], ['Толщина', wallShelf.thickness, 1]] as const) {
      if (required !== undefined) check(panel.name, label, required, panel.max[axis] - panel.min[axis], 'mm', 'specification');
    }
  }
  const found = inventory(scene, spec);
  for (const kind of Object.keys(counts) as (keyof Counts)[]) {
    if (expected[kind] !== undefined) check('Комплектация', counts[kind], expected[kind], found[kind], 'count', 'specification');
  }
  if (stock) checks.push(...verifyStock(scene, spec, stock));
  return checks;
}
