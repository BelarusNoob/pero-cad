import { badNative, nativeChild, nativeValue, type NativeNode } from './native-artifact.js';

const axes = ['X', 'Y', 'Z'] as const;
const transformFields = ['X', 'Y', 'Z', 'Rx', 'Ry', 'Rz', 'Rw'];
const instanceFields = new Set(['Type', 'ID', 'Name', 'FastID', 'Trans', 'Params', 'SalonType', 'BazisFlags', 'Color', 'Symmetrize', 'Symmetrized']);
const instanceMetadata = new Set(['MaterialAttendance', 'User', 'ObjectNotes', 'CutSections']);
export const entryFields: ReadonlySet<string> = new Set(['FastID', 'Name', 'DatumMode', 'ParamType', 'ParamOffset', 'Color',
  'MinX', 'MinY', 'MinZ', 'MaxX', 'MaxY', 'MaxZ', 'Holes', 'RotEdgeIndex', 'RotHoleIndex', 'RotTriIndex',
  'Symmetrize', 'ParData', 'LAngle', 'LAngle.Min', 'LAngle.Max', 'SalonType', 'TriData', 'Edges']);
const holeFields = new Set(['X', 'Y', 'Z', 'DirX', 'DirY', 'DirZ', 'Radius', 'Depth', 'DrillMode', 'Contour', 'Tag']);

type CatalogBounds = { min: number[]; max: number[] };
export type B3dCatalogEntry = { fastId: number; name: string; node: NativeNode; hasMesh: boolean };

const measured = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000;
const identifier = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
const nameValue = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const color = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffff;
const empty = (node: NativeNode) => node.value === undefined && node.children.length === 0;

function uniqueFields(node: NativeNode, allowed: ReadonlySet<string>, containers: readonly string[] = []) {
  return node.value === undefined && new Set(node.children.map(field => field.name)).size === node.children.length &&
    node.children.every(field => allowed.has(field.name) && (containers.includes(field.name) ? field.value === undefined : field.children.length === 0));
}

function instanceParams(node: NativeNode) {
  const containers = [...instanceMetadata];
  return uniqueFields(node, instanceMetadata, containers) && node.children.every(field => {
    if (field.name !== 'MaterialAttendance') return empty(field);
    const [list] = field.children;
    return field.children.length === 1 && list.name === 'List' && empty(list);
  });
}

export function readFastenerCatalogReference(node: NativeNode, parentType: unknown): number {
  const invalid = () => badNative('неподдерживаемая структура каталожной фурнитуры 3001.');
  if ((parentType !== undefined && parentType !== 1005 && parentType !== 4001 && parentType !== 4004) || node.name !== 'Obj' ||
    !uniqueFields(node, instanceFields, ['Trans', 'Params']) || nativeValue(node, 'Type') !== 3001) return invalid();
  const fastId = nativeValue(node, 'FastID');
  const trans = nativeChild(node, 'Trans'), params = nativeChild(node, 'Params');
  if (!identifier(fastId) || !identifier(nativeValue(node, 'ID')) || !nameValue(nativeValue(node, 'Name')) ||
    nativeValue(node, 'SalonType') !== 0 || !trans || trans.children.length !== transformFields.length ||
    !uniqueFields(trans, new Set(transformFields)) || !trans.children.every(field => measured(field.value)) ||
    !params || !instanceParams(params)) return invalid();
  const flags = nativeValue(node, 'BazisFlags');
  const ink = nativeValue(node, 'Color');
  if ((flags !== undefined && flags !== 2 && flags !== 18) || (ink !== undefined && !color(ink)) ||
    ['Symmetrize', 'Symmetrized'].some(field => nativeChild(node, field) && nativeValue(node, field) !== false)) return invalid();
  return fastId;
}

function validCatalogHole(hole: NativeNode, bounds: CatalogBounds) {
  if (hole.name !== 'Hole' || !uniqueFields(hole, holeFields)) return false;
  const start = axes.map(axis => nativeValue(hole, axis));
  const direction = axes.map(axis => nativeValue(hole, 'Dir' + axis));
  const radius = nativeValue(hole, 'Radius'), depth = nativeValue(hole, 'Depth');
  const mode = nativeValue(hole, 'DrillMode'), tag = nativeValue(hole, 'Tag');
  const contour = nativeChild(hole, 'Contour');
  if (!start.every(measured) || !direction.every(measured) || Math.abs(Math.hypot(...direction) - 1) > 1e-6 ||
    !measured(radius) || radius <= 0 || !measured(depth) || depth <= 0 ||
    (mode !== undefined && mode !== 1 && mode !== 2) || (tag !== undefined && tag !== -1) ||
    (contour && !Buffer.isBuffer(contour.value))) return false;

  // Координаты отверстия относятся к крепежу. Ссылка на панель в каталоге отсутствует.
  return start.every((value, i) => {
    const end = value + direction[i] * depth;
    return Math.min(value, end) >= bounds.min[i] - .001 && Math.max(value, end) <= bounds.max[i] + .001;
  });
}

function boundaryIndex(node: NativeNode, name: string, count: number) {
  const value = nativeValue(node, name);
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= -1 && value <= count);
}

// Общие ограничения записи действуют и для установки без сетки.
export function catalogBoundsAndIndices(node: NativeNode): CatalogBounds | undefined {
  const min = axes.map(axis => nativeValue(node, 'Min' + axis));
  const max = axes.map(axis => nativeValue(node, 'Max' + axis));
  const mesh = nativeValue(node, 'TriData'), edges = nativeValue(node, 'Edges');
  const holes = nativeChild(node, 'Holes')?.children ?? [];
  if (!min.every(measured) || !max.every(measured) || min.some((value, i) => value > max[i]) ||
      !boundaryIndex(node, 'RotHoleIndex', holes.length) ||
      !boundaryIndex(node, 'RotTriIndex', Buffer.isBuffer(mesh) && mesh.length >= 4 ? mesh.readUInt32LE(0) : 0) ||
      !boundaryIndex(node, 'RotEdgeIndex', Buffer.isBuffer(edges) && edges.length >= 4 ? edges.readUInt32LE(0) : 0)) return;
  return { min, max };
}

export function readFastenerCatalogEntry(node: NativeNode, fastId: number): B3dCatalogEntry {
  const invalid = () => badNative('неподдерживаемая каталожная запись FastID в FurnList.');
  if (node.name !== `F${fastId}` || nativeValue(node, 'FastID') !== fastId || !uniqueFields(node, entryFields, ['Holes', 'ParData'])) return invalid();
  const name = nativeValue(node, 'Name');
  const bounds = catalogBoundsAndIndices(node);
  if (!nameValue(name) || !bounds || !measured(nativeValue(node, 'ParamOffset'))) return invalid();
  const ink = nativeValue(node, 'Color');
  const datum = nativeValue(node, 'DatumMode');
  const parameter = nativeValue(node, 'ParamType');
  const mesh = nativeValue(node, 'TriData'), edges = nativeValue(node, 'Edges');
  const parameters = nativeChild(node, 'ParData');
  const salon = nativeValue(node, 'SalonType');
  if ((ink !== undefined && !color(ink)) || (datum !== undefined && datum !== 1 && datum !== 2 && datum !== 3 && datum !== 5) ||
    (parameter !== undefined && parameter !== 1 && parameter !== 2 && parameter !== 3 && parameter !== 5 && parameter !== 6) ||
    (mesh !== undefined && !Buffer.isBuffer(mesh)) || (edges !== undefined && (!Buffer.isBuffer(mesh) || !Buffer.isBuffer(edges))) ||
    (parameters && !empty(parameters)) || (salon !== undefined && salon !== 0 && salon !== 2) ||
    ['LAngle', 'LAngle.Min', 'LAngle.Max'].some(field => nativeChild(node, field) && !measured(nativeValue(node, field))) ||
    (nativeChild(node, 'Symmetrize') && nativeValue(node, 'Symmetrize') !== false)) return invalid();
  const holes = nativeChild(node, 'Holes')?.children ?? [];
  if (!holes.every(hole => validCatalogHole(hole, bounds))) return invalid();
  return { fastId, name, node, hasMesh: Buffer.isBuffer(mesh) };
}

export function createFastenerCatalog(list: NativeNode | undefined): (fastId: number) => B3dCatalogEntry {
  if (!list || list.value !== undefined) badNative('фурнитура 3001 требует каталог FurnList.');
  const source = new Map<number, NativeNode>();
  const validated = new Map<number, B3dCatalogEntry>();
  for (const entry of list.children) {
    const fastId = nativeValue(entry, 'FastID');
    if (!identifier(fastId) || entry.name !== `F${fastId}` || source.has(fastId))
      badNative('некорректный или повторяющийся FastID в каталоге FurnList.');
    source.set(fastId, entry);
  }
  return fastId => {
    const saved = validated.get(fastId);
    if (saved) return saved;
    const entry = source.get(fastId);
    if (!entry) return badNative('FastID фурнитуры 3001 отсутствует в FurnList.');
    const definition = readFastenerCatalogEntry(entry, fastId);
    validated.set(fastId, definition);
    return definition;
  };
}
