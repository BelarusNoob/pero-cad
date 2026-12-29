import { requireAssembly as ensure, type AssemblyTree, type Tags } from './approval-b3d-assembly-codec.js';
import { roundoff } from './approval-b3d-axes-clip.js';
import { coordinate } from './approval-b3d-bounds.js';
import { nativeChild, nativeFrame, nativeProperties, nativeValue, type NativeNode } from './native-artifact.js';

export const transformKeys = ['X', 'Y', 'Z', 'Rx', 'Ry', 'Rz', 'Rw'];
export const field = (node: NativeNode, name: string) => nativeChild(node, name)!;

export function fields(node: NativeNode, names: string[]) {
  ensure(node.value === undefined && node.children.length === names.length &&
    names.every((name, i) => node.children[i].name === name));
}

// Эскиз уже сверен с серверной сценой. Здесь допускаем только известные
// места записи, точные типы и штатную вложенность модуля и его групп.
export function sketchLayout({ header, document, tags }: AssemblyTree) {
  const groups: NativeNode[] = [];
  const ids = new Set<number>();
  const names = new Set<string>();
  let max = 0;

  function typed(node: NativeNode) {
    const { name, value } = node;
    const tag = tags.get(node);
    if (value === undefined) ensure(tag === 0);
    else {
      ensure(!node.children.length);
      if (typeof value === 'string') ensure(tag === 6);
      else if (Buffer.isBuffer(value)) ensure(tag === 7);
      else if (typeof value === 'boolean') ensure(tag === (value ? 1 : 2));
      else if (['Version', 'VersionMajor', 'VersionMinor', 'Type', 'ID', 'FileType'].includes(name))
        ensure(tag === (value > 255 ? 4 : 3));
      else ensure(tag === 5 && Number.isFinite(value));
    }
    for (const child of node.children) typed(child);
  }
  typed(header);
  typed(document);
  fields(header, ['Version', 'Thumbnail', 'Article']);
  const article = field(header, 'Article');
  fields(article, ['Name', 'ID', 'LDistance', 'LDistance.Min', 'LDistance.Max', 'Furniture', 'FileType', 'ExtraInfo', 'RotationList']);
  fields(field(article, 'ExtraInfo'), []);
  fields(field(article, 'RotationList'), []);
  fields(document, ['VersionMajor', 'VersionMinor', 'Estimate', 'FurnList', 'Model', 'ModelParams', 'Camera']);
  fields(field(document, 'Estimate'), []);
  const catalog = field(document, 'FurnList'), model = field(document, 'Model');
  fields(catalog, []);
  fields(model, ['Obj']);
  fields(field(document, 'ModelParams'), ['Name']);
  const camera = field(document, 'Camera');
  fields(camera, ['Trackball', 'AngleX', 'AngleY', 'MoveX', 'MoveY', 'Scale', 'FixedPos', 'PerspAspect',
    'NavPos', 'NavAngleOfView', 'NavRot']);
  for (const key of ['FixedPos', 'NavPos']) fields(field(camera, key), ['x', 'y', 'z']);
  fields(field(camera, 'NavRot'), ['x', 'y', 'z', 'q']);

  function visit(node: NativeNode, depth: number) {
    const id = nativeValue(node, 'ID'), kind = nativeValue(node, 'Type'), name = nativeValue(node, 'Name');
    ensure(node.name === 'Obj' && typeof id === 'number' && id > 0 && !ids.has(id) && typeof name === 'string');
    ids.add(id);
    names.add(name);
    max = Math.max(max, id);
    const pose = field(node, 'Trans');
    fields(pose, transformKeys);
    ensure(pose.children.every(c => coordinate(c.value)));
    const frame = nativeFrame(node);
    const params = field(node, 'Params');
    fields(params, ['User']);
    for (const row of field(params, 'User').children) {
      ensure(row.name === 'Var');
      fields(row, ['Name', 'Value']);
    }
    const props = nativeProperties(node);
    const common = ['Type', 'Name', 'ID', 'Trans', 'Params'];
    if (depth < 2) {
      fields(node, [...common, 'Objs']);
      const children = field(node, 'Objs');
      ensure(kind === 4001 && children.children.length && children.value === undefined &&
        [...frame.origin, ...frame.rotation].every((v, i) => v === Number(i === 6)));
      if (depth === 0) ensure(props.get('PERO_MODULE_ID') === 'sketch' && props.size === 1 && name === nativeValue(article, 'Name'));
      else ensure(props.has('PERO_GROUP_ID') && props.get('PERO_SKETCH_ONLY') === '1' &&
        props.size === 3 + [...props.keys()].filter(k => k.startsWith('PHOTO_PART_')).length &&
        (props.has('PHOTO_MOTION_JSON') || props.get('PHOTO_FIXED') === 'true'));
      groups.push(node);
      for (const child of children.children) visit(child, depth + 1);
    } else {
      ensure(kind === 4002 || kind === 2004 || kind === 2001);
      if (kind === 4002) common.splice(2, 0, 'ArtPos');
      const shape = kind === 4002 ? ['Thick', 'Contour'] : kind === 2004 ?
        ['Thickness', 'Contour', 'ClipPlanes'] : ['Trajectory', 'Contour'];
      fields(node, [...common, 'Mat', ...shape]);
      if (kind === 2004) fields(field(node, 'ClipPlanes'), []);
      ensure(props.has(kind === 4002 ? 'PERO_PANEL_ID' : 'PERO_SOLID_ID') && props.has('PERO_MATERIAL_ID') &&
        props.has('PERO_MATERIAL_COLOR') && props.get('PERO_MATERIAL_APPEARANCE_ESTIMATED') === 'true' &&
        props.size === 4 + Number(props.has('PERO_ORIGIN_PART_ID')));
    }
  }
  visit(model.children[0], 0);
  return { groups, max, names, catalog, model, article };
}

// Переносятся только обозначение типа и имена поверхностей. Материал плиты,
// подпись экземпляра и пользовательские параметры образца сюда не попадают.
function technicalName(value: unknown, surface: boolean) {
  ensure(typeof value === 'string' && value.length <= 96);
  if (!value && surface) return;
  ensure(/^[A-Za-zА-Яа-яЁё0-9_№Ø⌀][A-Za-zА-Яа-яЁё0-9_№Ø⌀ ×(),+-]*$/u.test(value) &&
    !/\d(?:[ ()+-]*\d){9}/u.test(value) && !/\b(?:https?|www|file|mailto|ftp)\b/iu.test(value));
  const code = (v: string) => /^[a-z0-9_-]+$/iu.test(v) && /[0-9]/u.test(v);
  if (code(value)) return;
  const label = surface
    ? /^(?:поверхность|креп[её]ж|фурнитура|винт|вставка|шуруп|болт|метизы|контрольная поверхность|материал|металл|сталь|хром|никель|цинк|латунь|серебро|золото|пластик|алюминий|steel|metal|default|surface|material)(?: |$)/iu
    : /^(?:контрольная запись фурнитуры|креп[её]ж|конфирмат|винт|евровинт|стяжка|шуруп|саморез|шкант|болт|screw|fastener)(?: |$)/iu;
  const match = label.exec(value);
  ensure(match);
  // Слово «Винт» перед произвольным примечанием не делает его маркировкой.
  const suffix = value.slice(match[0].length).split(/[ (),+-]+/u).filter(Boolean);
  for (const token of suffix) {
    ensure(code(token) || /^[МMØ⌀№]?\d+(?:[×xх]\d+)*(?:мм|mm)?$/iu.test(token) ||
      /^(?:[a-z]|мм|mm|хром|цинк|никель|сталь|матовый|белый|ч[её]рный|серый|din|iso|гост)$/iu.test(token));
  }
}

const integerFields = new Set(['FastID', 'DatumMode', 'ParamType', 'Color', 'RotEdgeIndex', 'RotTriIndex',
  'RotHoleIndex', 'SalonType', 'DrillMode', 'Tag']);

function exactFields(node: NativeNode, tags: Tags, expected: Record<string, number>) {
  fields(node, Object.keys(expected));
  ensure(tags.get(node) === 0 && node.children.every(n =>
    tags.get(n) === expected[n.name] && (expected[n.name] === 0 || !n.children.length)));
}

// Узкая форма исходного владельца. В новую сборку записываем штатный
// пустой Params, поэтому это условие относится только к образцу.
export function checkEnvelopeOwner(node: NativeNode, tags: Tags) {
  exactFields(node, tags, { Type: 4, Name: 6, ID: 4, Trans: 0, Params: 0, FastID: 4, SalonType: 3 });
  exactFields(field(node, 'Trans'), tags, { X: 5, Y: 5, Z: 5, Rx: 5, Ry: 5, Rz: 5, Rw: 5 });
  const params = field(node, 'Params');
  exactFields(params, tags, { User: 0 });
  exactFields(field(params, 'User'), tags, {});
}

// Отсутствие объёма устанавливаем по полному составу полей, включая
// их порядок. Пустые TriData, Edges и другие секции сюда не подходят.
export function checkEnvelopeEntry(entry: NativeNode, tags: Tags) {
  technicalName(nativeValue(entry, 'Name'), false);
  exactFields(entry, tags, {
    Name: 6, FastID: 4, DatumMode: 3, ParamType: 3, ParamOffset: 5,
    MinX: 5, MinY: 5, MinZ: 5, MaxX: 5, MaxY: 5, MaxZ: 5, Holes: 0, RotHoleIndex: 4, RotEdgeIndex: 4,
  });
  ensure(nativeValue(entry, 'DatumMode') === 3 && nativeValue(entry, 'ParamType') === 1 &&
    nativeValue(entry, 'RotHoleIndex') === -1 && nativeValue(entry, 'RotEdgeIndex') === -1);
  const holes = field(entry, 'Holes');
  fields(holes, ['Hole', 'Hole']);
  holes.children.forEach((hole, index) => {
    exactFields(hole, tags, { X: 5, Y: 5, Z: 5, DirX: 5, DirY: 5, DirZ: 5, Radius: 5, Depth: 5, DrillMode: 3 });
    ensure(nativeValue(hole, 'DrillMode') === index + 1 && nativeValue(hole, 'DirX') === 1 &&
      nativeValue(hole, 'DirY') === 0 && nativeValue(hole, 'DirZ') === 0 &&
      nativeValue(hole, 'Y') === 0 && nativeValue(hole, 'Z') === 0);
  });
  const [first, second] = holes.children;
  const depth = nativeValue(first, 'Depth'), joint = nativeValue(second, 'X'), offset = nativeValue(entry, 'ParamOffset');
  ensure(nativeValue(first, 'X') === 0 && coordinate(depth) && coordinate(joint) && coordinate(offset) &&
    Math.abs(depth - joint) <= roundoff && Math.abs(offset - joint) <= roundoff);
}

// Вторая наблюдаемая форма после сохранения в БАЗИС 10.13. Проверяем
// всю запись в исходном порядке, в том числе разрядность целых полей.
function checkSplitSurfaceEntry(entry: NativeNode, tags: Tags) {
  function typed(node: NativeNode, expected: Record<string, number>) {
    fields(node, Object.keys(expected));
    ensure(tags.get(node) === 0 && node.children.every(n => tags.get(n) === expected[n.name]));
  }
  typed(entry, {
    Name: 6, FastID: 4, DatumMode: 3, ParamType: 3, ParamOffset: 5,
    MinX: 5, MinY: 5, MinZ: 5, MaxX: 5, MaxY: 5, MaxZ: 5, Holes: 0,
    TriData: 7, Edges: 7, RotHoleIndex: 4, RotEdgeIndex: 4,
  });
  ensure(nativeValue(entry, 'DatumMode') === 1 && nativeValue(entry, 'ParamType') === 6 &&
    nativeValue(entry, 'ParamOffset') === 0 && nativeValue(entry, 'RotHoleIndex') === -1 &&
    nativeValue(entry, 'RotEdgeIndex') === -1);
  const holes = field(entry, 'Holes');
  fields(holes, ['Hole', 'Hole']);
  holes.children.forEach((hole, index) => {
    typed(hole, { X: 5, Y: 5, Z: 5, DirX: 5, DirY: 5, DirZ: 5, Radius: 5, Depth: 5, DrillMode: 3 });
    ensure(nativeValue(hole, 'DrillMode') === index + 1 && nativeValue(hole, 'DirX') === 0 &&
      nativeValue(hole, 'DirY') === 0 && nativeValue(hole, 'DirZ') === -1);
  });
  const [first, second] = holes.children;
  const start = nativeValue(first, 'Z'), depth = nativeValue(first, 'Depth');
  ensure(typeof start === 'number' && typeof depth === 'number' && nativeValue(second, 'Z') === start - depth &&
    nativeValue(first, 'X') === nativeValue(second, 'X') && nativeValue(first, 'Y') === nativeValue(second, 'Y'));
}

// После проекции проверяем только короткий вариант Edges. Для этого
// достаточно заголовка TriData и полей записи, без обхода поверхностей.
export function checkCatalogEdgeWord(entry: NativeNode, source: Tags) {
  const mesh = nativeValue(entry, 'TriData');
  ensure(Buffer.isBuffer(mesh));
  const edges = nativeValue(entry, 'Edges');
  if (Buffer.isBuffer(edges) && edges.length === 4) {
    // Одно слово не доказывает геометрию рёбер. Кроме пустого списка
    // допускаем только наблюдённые при сохранении сочетания B3D 10.13.
    const word = edges.readUInt32LE(), surfaces = mesh.readUInt32LE();
    if (word === 9 && surfaces === 2) checkSplitSurfaceEntry(entry, source);
    else ensure(word === 0 || (word === 9 && surfaces === 1 && !nativeChild(entry, 'RotEdgeIndex') &&
      nativeValue(entry, 'RotTriIndex') === 1));
  }
  return mesh;
}

export function copyCatalogTags(entry: NativeNode, source: Tags, target: Tags) {
  technicalName(nativeValue(entry, 'Name'), false);
  // Сетка прочитана и проверена readJointModel. Имена могут находиться
  // и внутри двоичной записи, поэтому сверяем каждую секцию TriData.
  const mesh = checkCatalogEdgeWord(entry, source);
  let at = 4;
  for (let i = 0; i < mesh.readUInt32LE(); i++) {
    const end = at + 4 + 2 * mesh.readUInt32LE(at);
    technicalName(mesh.toString('utf16le', at + 4, end), true);
    at = end + 16 * 8 + 1;
    at += 4 + mesh.readUInt32LE(at) * 112;
  }
  ensure(at === mesh.length);
  transferTags(entry, source, target);
}

export function copyEnvelopeTags(entry: NativeNode, source: Tags, target: Tags) {
  checkEnvelopeEntry(entry, source);
  transferTags(entry, source, target);
}

function transferTags(entry: NativeNode, source: Tags, target: Tags) {
  function visit(n: NativeNode) {
    const tag = source.get(n);
    ensure(tag !== undefined && tag <= 7 && (tag !== 6 || n.name === 'Name') &&
      (tag !== 7 || n.name === 'TriData' || n.name === 'Edges'));
    if (integerFields.has(n.name)) ensure(tag === 3 || tag === 4);
    target.set(n, tag);
    for (const child of n.children) visit(child);
  }
  visit(entry);
}
