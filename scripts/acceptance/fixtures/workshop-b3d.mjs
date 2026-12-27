import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

const field = (name, value) => ({ name, value, children: [] });
const node = (name, ...children) => ({ name, children });

function integer(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return bytes;
}

function doubles(values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeDoubleLE(value, i * 8));
  return bytes;
}

function section(root) {
  const names = new Map();
  function collect(record) {
    if (!names.has(record.name)) names.set(record.name, names.size);
    record.children.forEach(collect);
  }
  function encode(record) {
    const { value } = record;
    if (Buffer.isBuffer(value)) return [Buffer.of(7), integer(value.length), value];
    if (typeof value === 'string') {
      const utf16 = Buffer.from(value, 'utf16le');
      return [Buffer.of(6), integer(utf16.length / 2), utf16];
    }
    if (typeof value === 'number') {
      if (!record.real && Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff)
        return [Buffer.of(4), integer(value)];
      return [Buffer.of(5), doubles([value])];
    }
    return [Buffer.of(value === undefined ? 0 : value ? 1 : 2)];
  }
  collect(root);
  const dictionary = [...names.keys()].map(name => Buffer.from(name, 'latin1'));
  const parts = [integer(names.size), ...dictionary.flatMap(name => [integer(name.length), name])];
  function append(record) {
    parts.push(integer(names.get(record.name)), integer(record.children.length), ...encode(record));
    record.children.forEach(append);
  }
  append(root);
  return Buffer.concat(parts);
}

const line = (a, b) => Buffer.concat([Buffer.of(16), doubles([...a, ...b])]);
const circle = (center, radius) => Buffer.concat([Buffer.of(17), doubles([...center, radius])]);
const arc = (center, a, b) => Buffer.concat([Buffer.of(18), doubles([...center, ...a, ...b]), Buffer.of(1)]);
const contour = (name, segments) => field(name, Buffer.concat([integer(segments.length), ...segments]));

const outline = [
  line([0, 0], [140, 0]), line([140, 0], [140, 72]), arc([132, 72], [140, 72], [132, 80]),
  line([132, 80], [0, 80]), line([0, 80], [0, 0]),
];
const cutSection = [line([0, -1], [4, -1]), line([4, -1], [4, 3]), line([4, 3], [0, 3]), line([0, 3], [0, -1])];
const fields = entries => entries.map(([name, value]) => field(name, value));

function transform(x, y, z, incomplete = false) {
  return node('Trans', ...fields([['X', x], ['Y', y], ['Z', z], ['Rx', 0], ['Ry', 0], ['Rz', 0]]),
    ...(incomplete ? [] : [field('Rw', 1)]));
}

function stockPanel(index, omittedCuts, fault, label, shape = outline) {
  const cuts = Array.from({ length: omittedCuts }, (_, i) => node('Cut',
    ...fields([['Name', 'Неподтверждённая операция ' + (i + 1)], ['Sign', ''], ['Elem', -1], ['Thickness', 0]]),
    contour('Contour', cutSection), contour('Trajectory', [circle([30 + i * 10, 30], 4)]), field('Front', true), node('Params')));
  const notes = fault === 'object-notes-geometry' ? [field('TriData', Buffer.alloc(0))] : [];
  return node('Obj',
    ...fields([['Type', 4002], ['Name', label?.name ?? ('Контрольная панель ' + (index + 1))], ['ID', 400 + index],
      ['Mat', 'Контрольная плита'], ['Thick', 18], ['TexDir', 2]]),
    ...(label?.position ? [field('ArtPos', label.position)] : []),
    transform(index * 170, 2 * index, 0), node('Params', node('ObjectNotes', ...notes)), contour('Contour', shape),
    ...(cuts.length ? [node('Cuts', ...cuts)] : []));
}

const catalogId = 1122;

function furnitureReference(index, fault) {
  return node('Obj',
    ...fields([['Type', 3001], ['Name', 'Контрольная ссылка'], ['ID', 1000 + index], ['Color', 0],
      ['BazisFlags', fault === 'unexpected-flags' ? 3 : 2]]),
    transform(10 + index * 12, 14, 17, fault === 'missing-transform'),
    node('Params', ...(fault === 'fastener-params' ? [node('ObjectNotes')] : [])),
    field('FastID', fault === 'unmatched-reference' ? catalogId + 1 : catalogId), field('SalonType', 0),
    ...(fault === 'instance-mesh' ? [field('TriData', Buffer.alloc(0))] : []));
}

function catalogEntry(fault) {
  const hole = node('Hole', ...fields([['X', 0], ['Y', 0], ['Z', 0], ['DirX', 0], ['DirY', 0],
    ['DirZ', fault === 'invalid-hole-direction' ? 0 : -1], ['Radius', 3], ['Depth', 14], ['DrillMode', 2]]));
  return node('F' + catalogId,
    ...fields([['Name', 'Контрольная запись фурнитуры'], ['FastID', catalogId], ['DatumMode', 1], ['ParamType', 6],
      ['ParamOffset', 12], ['Color', 0], ['MinX', -3], ['MinY', -3], ['MinZ', -14], ['MaxX', 3], ['MaxY', 3], ['MaxZ', 0]]),
    node('Holes', hole), field('RotHoleIndex', -1), field('RotEdgeIndex', -1),
    ...(fault === 'catalog-mesh' ? [field('TriData', Buffer.alloc(0))] : []),
    ...(fault === 'catalog-edges' ? [node('Edges', field('Edge', 0))] : []));
}

function nativeDocument(major, minor, model, ...catalog) {
  return Buffer.concat([
    Buffer.of(0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0),
    section(node('Header', field('Version', minor))),
    Buffer.of(1, 0, 0, 255, 1),
    deflateSync(section(node('Document', field('VersionMajor', major), field('VersionMinor', minor), ...catalog, model))),
  ]);
}

export function makeAuthoredDimensionB3dFixture() {
  const square = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]];
  const panel = node('Obj', ...fields([['ID', 400], ['Type', 4002], ['Name', 'Контрольный куб'], ['Mat', 'Контроль'], ['Thick', 1000]]),
    contour('Contour', square.map((point, index) => line(point, square[(index + 1) % square.length]))));
  const real = (name, value) => ({ ...field(name, value), real: true });
  const dimension = node('Obj', ...fields([['Type', 9000], ['ID', 900], ['Name', 'Размер1'], ['Color', 8421376]]),
    node('Trans', ...[['X', 0], ['Y', 1000], ['Z', 1000], ['Rx', 0], ['Ry', 0], ['Rz', 0], ['Rw', 1]].map(([key, value]) => real(key, value))),
    ...[['Size', 1000], ['Length', 84], ['Value', 950], ['TextOffset', 0], ['SignOffset', 1]].map(([key, value]) => real(key, value)));
  return nativeDocument(23, 15, node('Model', panel, dimension));
}

export function makeExpandedTreeB3dFixture() {
  const member = stockPanel(0, 0, undefined);
  const group = (type, id, name, pose, ...children) => node('Obj', ...fields([['Type', type], ['ID', id], ['Name', name]]),
    ...(type === 1005 ? [field('JointLength', 0)] : []), node('Params'), pose, node('Objs', ...children));
  const frame = node('Obj', ...fields([['Type', 1001], ['ID', 205], ['Name', 'Контрольная рамка'],
    ['Width', 1000], ['Height', 300], ['Depth', 0], ['DatumMode', 6]]), transform(900, 900, 0));
  const lowest = group(1005, 203, 'Контрольный блок', transform(0, 0, 40), member);
  const block = group(1004, 202, 'Контрольный узел', transform(0, 30, 0), lowest);
  const sectionGroup = group(4001, 201, 'Контрольная секция', transform(100, 0, 0), block);
  const rootPose = node('Trans', ...fields([['X', 10], ['Y', 20], ['Z', 30],
    ['Rx', 0], ['Ry', 0], ['Rz', Math.SQRT1_2], ['Rw', Math.SQRT1_2]]));
  const root = group(1005, 200, 'Контрольное изделие', rootPose, frame, sectionGroup);
  return nativeDocument(23, 15, node('Model', root));
}

function nativeMeshFixtureData(legacyEdgeCount, openRing = false, referencePointCount = 0) {
  const matrix = doubles([.001, 0, 0, 0, 0, -.001, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const vertices = [[0, 0, 0], [100, 0, 0], [0, 60, 0], [0, 0, 20]];
  const faces = [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]];
  function face(indexes) {
    const [a, b, c] = indexes.map(index => vertices[index]);
    const [x, y, z] = b.map((coordinate, axis) => coordinate - a[axis]);
    const [u, v, w] = c.map((coordinate, axis) => coordinate - a[axis]);
    const cross = [y * w - z * v, z * u - x * w, x * v - y * u];
    const normal = cross.map(value => value / Math.hypot(...cross));
    const record = Buffer.alloc(112);
    const floats = [...a, ...b, ...c, ...normal, ...normal, ...normal, ...normal, 0, 0, 1, 0, 0, 1];
    floats.forEach((value, index) => record.writeFloatLE(value, index * 4));
    return record;
  }
  const surfaces = ['Контрольная поверхность A', 'Контрольная поверхность B'].map((name, index) => {
    const text = Buffer.from(name, 'utf16le');
    return Buffer.concat([integer(text.length / 2), text, matrix, Buffer.of(0), integer(2), ...faces.slice(index * 2, index * 2 + 2).map(face)]);
  });
  const triData = Buffer.concat([integer(surfaces.length), ...surfaces]);
  const firstLine = legacyEdgeCount === undefined ? [vertices[0], vertices[1]] : [vertices[1], vertices[0]];
  const secondEdgeHeader = openRing ? [integer(3), doubles([0, 0, 0, 0, 0, 1])] : [integer(4)];
  const referencePoint = Buffer.concat([integer(0), integer(1), doubles(vertices[3])]);
  const edgeData = Buffer.concat([integer(legacyEdgeCount ?? 2), integer(1), integer(2), doubles(firstLine.flat()),
    ...secondEdgeHeader, integer(3), doubles([...vertices[1], ...vertices[2], ...vertices[3]]),
    ...Array(referencePointCount).fill(referencePoint)]);
  return { triData, edgeData };
}

export function makeNativeMeshB3dFixture() {
  const { triData, edgeData } = nativeMeshFixtureData();
  const h = Math.SQRT1_2;
  const mesh = node('Obj', ...fields([['ID', 701], ['Type', 10000], ['Name', 'Контрольная сетка'], ['Mat', 'Контроль']]),
    node('Params', node('MaterialAttendance', node('List'))),
    node('Trans', ...fields([['X', 10], ['Y', 20], ['Z', 30], ['Rx', h], ['Ry', 0], ['Rz', 0], ['Rw', h]])),
    field('TriData', triData), field('Edges', edgeData));
  const group = node('Obj', ...fields([['ID', 700], ['Type', 1005], ['Name', 'Контрольный узел'], ['JointLength', 0]]), node('Params'),
    node('Trans', ...fields([['X', 1000], ['Y', 0], ['Z', 100], ['Rx', 0], ['Ry', 0], ['Rz', h], ['Rw', h]])), node('Objs', mesh));
  return nativeDocument(23, 15, node('Model', group));
}

export function makeCatalogMeshB3dFixture({
  missingEntry = false, root = false, legacy = false, openRing = false, rectangular = false, edit,
  legacyReferencePointCount = 0, legacyEdgeCount = 3 + legacyReferencePointCount,
} = {}) {
  const { triData, edgeData } = nativeMeshFixtureData(legacy ? legacyEdgeCount : undefined, openRing, legacy ? legacyReferencePointCount : 0);
  const fitting = node('F800', ...fields([['FastID', 800], ['Name', 'Контрольный крепёж'], ['DatumMode', 1], ['ParamOffset', 0],
    ['MinX', 0], ['MinY', 0], ['MinZ', 0], ['MaxX', 100], ['MaxY', 60], ['MaxZ', 20],
    ['RotTriIndex', 2], ['RotEdgeIndex', 2], ['RotHoleIndex', legacy ? -1 : 1]]),
    ...(legacy ? [] : [node('Holes', node('Hole', ...fields([['X', 12], ['Y', 8], ['Z', 20], ['DirX', 0], ['DirY', 0], ['DirZ', -1],
      ['Radius', 2], ['Depth', 4], ['DrillMode', 2]])))]), field('TriData', triData), field('Edges', edgeData));
  const instance = (id, fastId, x) => node('Obj', ...fields([['ID', id], ['Type', 3001], ['FastID', fastId],
    ['Name', 'Контрольный крепёж'], ['SalonType', 0]]), ...(legacy ? [] : [field('BazisFlags', 2)]),
    node('Params'), transform(x, 0, 0));
  const catalog = node('FurnList', ...(missingEntry ? [] : [fitting]), catalogEntry());
  if (root || legacy) {
    const panel = stockPanel(0, 0, undefined, undefined, rectangular ? rectangle(140, 80) : outline);
    const model = node('Model', panel, instance(702, 800, 0), instance(703, 800, 150));
    edit?.(model, catalog);
    return nativeDocument(legacy ? 10 : 23, legacy ? 13 : 15, model, catalog);
  }
  const nested = node('Obj', ...fields([['ID', 704], ['Type', 4004], ['Name', 'Контрольная группа крепежа']]), node('Params'),
    node('Objs', instance(703, 800, 120), instance(705, catalogId, 0)));
  const group = node('Obj', ...fields([['ID', 700], ['Type', 1005], ['Name', 'Контрольный узел'], ['JointLength', 0]]), node('Params'),
    node('Objs', instance(702, 800, 0), nested));
  return nativeDocument(23, 15, node('Model', group), catalog);
}

export function makeEdgeTreatmentB3dFixture() {
  const corners = [[0, 0], [500, 0], [500, 300], [0, 300]];
  const band = [1, 1, 3, 4].map((allowance, index) => node('Butt', ...fields([['Elem', index], ['Mat', 'Контрольная кромка'],
    ['Sign', 'К1'], ['Thick', 1], ['Width', 0], ['Clip', false], ['Allowance', allowance], ['Overhung', index < 2 ? .5 : 0]]),
    ...(index < 2 ? [field('Cut', 0)] : [])));
  const part = node('Obj', ...fields([['ID', 400], ['Type', 4002], ['Name', 'Контрольная панель'], ['Mat', 'Контрольная плита'],
    ['Thick', 18], ['TexDir', 1], ['TexAngle', Math.PI / 2], ['MtWidth', 3000], ['Vis', true]]),
    transform(0, 0, 0), node('Params', node('CutSections')), node('Butts', ...band),
    contour('Contour', corners.map((point, index) => line(point, corners[(index + 1) % corners.length]))));
  return nativeDocument(23, 15, node('Model', part));
}

const rectangle = (width, height) => {
  const points = [[0, 0], [width, 0], [width, height], [0, height]];
  return points.map((point, index) => line(point, points[(index + 1) % points.length]));
};

export function makeSignedExtrusionB3dFixture() {
  const section = (id, x, width, thickness, planes = []) => node('Obj',
    ...fields([['ID', id], ['Type', 2004], ['Name', 'Контрольное тело'], ['Mat', 'Контрольный материал'], ['Thickness', thickness]]),
    node('Params'), transform(x, 0, 0), contour('Contour', rectangle(width, 20)), node('ClipPlanes', ...planes));
  const h = Math.SQRT1_2;
  const plane = (x, z, d) => node('', ...fields([['x', x], ['y', 0], ['z', z], ['d', d]]));
  return nativeDocument(23, 15, node('Model', section(900, 0, 30, -20), section(901, 50, 10, 30,
    [plane(-h, h, 0), plane(-h, -h, 30 * h)])));
}

export function makeBendReferenceB3dFixture() {
  const path = [line([0, 0], [50, 0]), arc([50, 50], [50, 0], [100, 50])];
  const panel = node('Obj', ...fields([['ID', 902], ['Type', 4002], ['Name', 'Контрольный гиб'], ['Mat', 'Контрольный материал'],
    ['Thick', 18], ['Bent', false], ['BentDirection', 1], ['InterlayerThickness', 0]]),
    node('Params'), transform(0, 0, 0), contour('Contour', rectangle(50 + 25 * Math.PI, 80)), contour('BentContour', path));
  return nativeDocument(23, 15, node('Model', panel));
}

export function makeDeferredProfileB3dFixture() {
  const cut = node('Cut', ...fields([['Name', 'Контрольная выемка'], ['Elem', -1], ['Thickness', 0]]),
    contour('Contour', rectangle(3, 5)), contour('Trajectory', []));
  const panel = node('Obj', ...fields([['ID', 903], ['Type', 4002], ['Name', 'Контрольная панель'], ['Mat', 'Контрольный материал'], ['Thick', 18]]),
    contour('Contour', rectangle(140, 80)), node('Cuts', cut));
  const sweep = node('Obj', ...fields([['ID', 904], ['Type', 2001], ['Name', 'Контрольный профиль'], ['Mat', 'Контрольный материал']]),
    node('Params'), transform(0, 0, 0), contour('Contour', rectangle(5, 20)),
    contour('Trajectory', [arc([30, 30], [40, 30], [30, 40])]));
  return nativeDocument(23, 15, node('Model', panel, sweep));
}

export function makeReferenceCurvesB3dFixture() {
  const plate = stockPanel(0, 0);
  const reference = node('Obj', ...fields([['ID', 906], ['Type', 8100], ['Name', 'Опорный контур'], ['Color', 8421376]]),
    transform(95, 25, -20), node('Params', node('MaterialAttendance', node('List'))),
    contour('Contour', [...rectangle(20, 30), circle([0, 0], 1)]));
  const section = node('Obj', ...fields([['ID', 907], ['Type', 2004], ['Name', 'Сложное сечение'],
    ['Mat', 'Контрольный материал'], ['Thickness', -2]]), node('Params'), transform(55, 40, -3),
    contour('Contour', [25, 24, 23].map(radius => circle([0, 0], radius))), node('ClipPlanes'));
  const group = node('Obj', ...fields([['ID', 908], ['Type', 1005], ['Name', 'Контрольный блок']]),
    transform(0, 0, 0), node('Params'), node('Objs', plate, reference, section));
  return nativeDocument(23, 15, node('Model', group));
}

export function makeWorkshopB3dFixture({ panels = 1, references = 2, omittedCuts = 1, fault, labels = [] } = {}) {
  const room = node('Obj', ...fields([['Type', 1001], ['Name', 'Контрольная рамка'], ['ID', 100], ['Color', 0],
    ['Width', 2150], ['Height', 1200], ['Depth', 450], ['GridSize', 0], ['LDistance', 0]]), node('Params'));
  const members = Array.from({ length: panels }, (_, i) => stockPanel(i, i === 0 ? omittedCuts : 0, fault, labels[i]));
  const fittings = Array.from({ length: references }, (_, i) => furnitureReference(i, fault));
  const group = node('Obj', ...fields([['Type', 1005], ['Name', 'Контрольное изделие'], ['ID', 200], ['JointLength', 0]]),
    node('Params'), transform(5, 12, 30), node('Objs', ...members, ...(fault === 'nested-reference' ? fittings : [])));
  const catalog = fault === 'missing-catalog' ? [] : [node('FurnList', catalogEntry(fault),
    ...(fault === 'duplicate-catalog-entry' ? [catalogEntry()] : []))];
  if (fault === 'duplicate-catalog-list') catalog.push(node('FurnList', catalogEntry()));
  const model = node('Model', room, group, ...(fault === 'nested-reference' ? [] : fittings));
  return nativeDocument(25, 17, model, ...catalog);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [output, mode, extra] = process.argv.slice(2);
  const fixtures = new Map([[undefined, makeWorkshopB3dFixture], ['--expanded-tree', makeExpandedTreeB3dFixture], ['--native-mesh', makeNativeMeshB3dFixture]]);
  fixtures.set('--catalog-mesh', makeCatalogMeshB3dFixture);
  fixtures.set('--edge-treatment', makeEdgeTreatmentB3dFixture);
  fixtures.set('--signed-extrusion', makeSignedExtrusionB3dFixture);
  fixtures.set('--bend-reference', makeBendReferenceB3dFixture);
  fixtures.set('--reference-curves', makeReferenceCurvesB3dFixture);
  const fixture = fixtures.get(mode);
  if (!output || extra !== undefined || !fixture)
    throw new Error('Укажите путь нового контрольного B3D и существующий тип контрольного образца.');
  await writeFile(output, fixture(), { flag: 'wx' });
}
