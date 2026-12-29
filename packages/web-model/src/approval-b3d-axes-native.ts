import { createHash } from 'node:crypto';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { clipAxis, type Axis, type Hit, type Stock } from './approval-b3d-axes-clip.js';
import { validNativeEntry, validNativeMember } from './approval-b3d-axes-structure.js';
import { coordinate, groupTypes } from './approval-b3d-bounds.js';
import type { readApproval } from './approval-b3d-model.js';
import { projectedRange, segmentLength } from './contours.js';
import { nativeChild, nativeContour, nativeFrame, nativeValue, type NativeNode } from './native-artifact.js';
import type { Frame } from './spec.js';

type Model = ReturnType<typeof readApproval>;
type Row = Record<string, unknown>;
const epsilon = 1e-6;
function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error('Снимок БАЗИС не подтверждает ' + detail + '.');
}

function record(item: unknown): Record<string, unknown> {
  check(item && typeof item === 'object' && !Array.isArray(item), 'полноту записи');
  return item as Record<string, unknown>;
}

function vector(input: unknown) {
  check(Array.isArray(input) && input.length === 3 && coordinate(input[0]) && coordinate(input[1]) && coordinate(input[2]),
    'координаты вектора');
  return new Vector3(input[0], input[1], input[2]);
}

function near(a: number[], b: number[], detail: string) {
  check(a.length === b.length && a.every((n, i) => Math.abs(n - b[i]) <= epsilon), detail);
}

function matrix(frame: Frame) {
  return new Matrix4().makeRotationFromQuaternion(new Quaternion(...frame.rotation).normalize()).setPosition(...frame.origin);
}

function observed(input: unknown) {
  const frame = record(input);
  const x = vector(frame.x_global), y = vector(frame.y_global), z = vector(frame.z_global);
  near([x.length(), y.length(), z.length(), x.dot(y), x.dot(z), y.dot(z), x.clone().cross(y).dot(z)],
    [1, 1, 1, 0, 0, 0, 1], 'правую ортонормальную систему координат');
  return new Matrix4().makeBasis(x, y, z).setPosition(vector(frame.origin_global));
}

export function assertNativeFramesRightHanded(snapshot: unknown): void {
  const { objects, object_count } = record(snapshot);
  check(Array.isArray(objects) && objects.length > 0 && objects.length <= 10_000 &&
    objects.length === object_count, 'состав снимка');
  for (const object of objects) observed(record(object).frame);
}

function list(node: NativeNode | undefined, field: string, item: string) {
  const section = nativeChild(node, field);
  check(!section || (section.value === undefined && section.children.every(n => n.name === item && n.value === undefined)),
    'структуру списка B3D');
  return section?.children ?? [];
}

function validatePanel(node: NativeNode, row: Row) {
  check(coordinate(row.thickness) && row.thickness > 0 && row.thickness === nativeValue(node, 'Thick') &&
    typeof row.material === 'string' && row.material.trim() && row.material === nativeValue(node, 'Mat') &&
    !nativeChild(node, 'Thick')?.children.length && !nativeChild(node, 'Mat')?.children.length &&
    !nativeChild(node, 'Contour')?.children.length && row.bent === false && !nativeChild(node, 'BentContour') &&
    !nativeValue(node, 'Bent'), 'форму, толщину и материал панели');
  check(Array.isArray(row.butts) && row.butts.length === list(node, 'Butts', 'Butt').length &&
    Array.isArray(row.cuts) && row.cuts.length === list(node, 'Cuts', 'Cut').length, 'число обработок панели');
  const outline = nativeContour(node, 'Contour', 100_000), contour = record(row.contour);
  const edges = contour.elements;
  check(Array.isArray(edges) && edges.length === outline.length, 'число участков контура');
  function point(actual: unknown, expected: number[]) {
    check(Array.isArray(actual) && actual.length === 2 && expected.every((n, i) => coordinate(actual[i]) &&
      Math.abs(actual[i] - n) <= epsilon), 'точки контура панели');
  }
  for (const [index, segment] of outline.entries()) {
    const edge = record(edges[index]);
    check(edge.index === index && edge.kind === segment.type && coordinate(edge.length) && edge.length > 0 &&
      Math.abs(segmentLength(segment) - edge.length) <= epsilon, 'вид и длину участка контура');
    if (segment.type !== 'circle') {
      point(edge.start, segment.start);
      point(edge.end, segment.end);
    }
    if (segment.type !== 'line') point(edge.center, segment.center);
    if (segment.type === 'arc') check(edge.dir === !segment.clockwise, 'направление дуги');
    if (segment.type === 'circle') check(typeof edge.dir === 'boolean' && segment.radius > 0 &&
      segment.radius === edge.radius, 'радиус окружности');
  }
  const [left, right] = projectedRange(outline, [1, 0]), [bottom, top] = projectedRange(outline, [0, 1]);
  point(contour.min, [left, bottom]);
  point(contour.max, [right, top]);
  point([contour.width, contour.height], [right - left, top - bottom]);
}

function validateIssues(row: Row) {
  check(Array.isArray(row.issues), 'полноту чтения объекта');
  const gaps = new Set<string>();
  for (const issue of row.issues) {
    check(Array.isArray(issue) && issue.length === 2, 'причину пропуска поля');
    const [key, reason] = issue;
    check(!gaps.has(key) && ((key === 'IsFastener' && row.is_list && row.is_fastener === null &&
      (reason === 'unavailable' || reason === 'invalid_boolean')) ||
      (reason === 'unavailable' && (key === 'Holes' && row.holes === null ||
        key === 'AsPanel' && row.type !== 'panel' || key === 'MaterialName' && row.is_list && row.material === null))),
    'доступность сведений о геометрии');
    gaps.add(key);
  }
  check((row.holes !== null || gaps.has('Holes')) &&
    (!row.is_list || typeof row.is_fastener === 'boolean' || gaps.has('IsFastener')), 'доступность свойств объекта');
}

function validateHoles(uid: number, row: Row, definitions: NativeNode[], world: Matrix4, axes: Axis[]) {
  const holes = row.holes === null ? [] : row.holes;
  check(Array.isArray(holes) && holes.length === definitions.length, 'число определений отверстий');
  for (const [index, hole] of definitions.entries()) {
    const measured = record(holes[index]);
    check(measured.index === index && measured.owner_uid === row.uid && measured.owner_path === row.path,
      'владельца и индекс оси');
    const radius = nativeValue(hole, 'Radius'), depth = nativeValue(hole, 'Depth'), mode = nativeValue(hole, 'DrillMode');
    check(coordinate(radius) && radius > 0 && measured.diameter === radius * 2 && coordinate(depth) && depth > 0 &&
      measured.depth === depth && (mode === 1 || mode === 2) && mode === measured.drill_mode_code, 'параметры отверстия');
    const start = vector(measured.position_local), direction = vector(measured.direction_local);
    check(['X', 'Y', 'Z'].every((key, i) => nativeValue(hole, key) === start.getComponent(i) &&
      nativeValue(hole, 'Dir' + key) === direction.getComponent(i)), 'локальную ось отверстия');
    const point = vector(measured.position_global), normal = vector(measured.direction_global);
    near([direction.length(), normal.length()], [1, 1], 'единичное направление оси');
    near(start.applyMatrix4(world).toArray(), point.toArray(), 'начало мировой оси');
    near(direction.transformDirection(world).toArray(), normal.toArray(), 'направление мировой оси');
    const end = point.clone().addScaledVector(normal, depth).toArray();
    near(start.addScaledVector(direction, depth).toArray(), end, 'конец мировой оси');
    axes.push({ ownerUid: uid, index, mode, diameter: measured.diameter, start: point.toArray(), end });
  }
}

function pose(matrix: Matrix4): Frame {
  return { origin: new Vector3().setFromMatrixPosition(matrix).toArray(),
    rotation: new Quaternion().setFromRotationMatrix(matrix).normalize().toArray() };
}

export function confirmNativeFrames(bytes: Buffer, model: Model, input: unknown, identity: string) {
  const snapshot = record(input);
  check(record(snapshot.capture).sha256 === createHash('sha256').update(bytes).digest('hex') && model.identity === identity,
    'идентичность выбранной копии B3D');
  const { members, summary, tree, catalog } = model;
  check(snapshot.schema === 2 && snapshot.ok === true && snapshot.units === 'mm' && snapshot.tree_complete === true &&
    snapshot.uid_complete === true && !Object.hasOwn(snapshot, 'error') &&
    (!Object.hasOwn(snapshot, 'truncated') || snapshot.truncated === false) &&
    (!Object.hasOwn(snapshot, 'consistent_snapshot') || snapshot.consistent_snapshot === true) && Array.isArray(snapshot.issues) &&
    snapshot.issues.length === 0, 'полноту снимка');
  check(tree.valid && !summary.duplicates && !summary.misplaced && !summary.unresolved && members.size === summary.objects &&
    catalog.size === summary.catalogEntries && Array.isArray(snapshot.objects) && snapshot.objects.length === members.size &&
    members.size <= 10_000 && summary.panels > 0 && snapshot.object_count === members.size &&
    snapshot.panel_count === summary.panels && snapshot.hole_count === summary.holes &&
    snapshot.hole_owner_count === summary.holeOwners && snapshot.butt_count === summary.butts &&
    snapshot.cut_count === summary.cuts, 'состав дерева B3D');
  for (const entry of catalog.values()) check(validNativeEntry(entry), 'структуру каталога крепежа');
  const groups = new Map<number, Frame>(), world = new Map<number, Matrix4>();
  const panels = new Map<number, Frame>(), axes: Axis[] = [];
  const paths = new Map<number, string>(), counts = new Map<number | undefined, number>();
  let i = 0, compound = 0;
  for (const [uid, { node, parent }] of members) {
    const row = record(snapshot.objects[i++]);
    const index = counts.get(parent) ?? 0, parentPath = parent === undefined ? null : paths.get(parent);
    const path = parentPath === null ? String(index) : parentPath + '/' + index;
    check(row.uid === uid && row.parent_uid === (parent ?? null) && row.native_parent_uid === parent &&
      row.path === path && row.parent_path === parentPath, 'владельца объекта');
    paths.set(uid, path);
    counts.set(parent, index + 1);
    const type = nativeValue(node, 'Type'), trans = nativeChild(node, 'Trans'), fastId = nativeValue(node, 'FastID');
    check(typeof type === 'number' && !nativeChild(node, 'ID')?.children.length &&
      (type === 3001 ? typeof fastId === 'number' && !nativeChild(node, 'FastID')?.children.length : !nativeChild(node, 'FastID')),
    'тип и идентификатор объекта');
    check(validNativeMember(node, type, model.animations), 'структуру полей объекта B3D');
    const linked = typeof fastId === 'number' ? catalog.get(fastId) : undefined;
    const holes = [...list(node, 'Holes', 'Hole'), ...list(linked, 'Holes', 'Hole')];
    const group = groupTypes.has(type);
    const kind = group ? row.is_fastener === true ? 'compound_fastener' : 'list' :
      type === 4002 ? 'panel' : holes.length ? 'hole_owner' : 'object';
    check(row.type === kind && row.is_list === group && (group ? row.child_count === list(node, 'Objs', 'Obj').length :
      !nativeChild(node, 'Objs') && row.is_fastener === undefined && row.child_count === undefined), 'тип и состав объекта');
    if (row.is_fastener === true) compound++;
    validateIssues(row);
    if (type === 4002) validatePanel(node, row);
    for (const key of ['Vis', 'Symmetrize', 'Symmetrized']) {
      const prop = nativeChild(node, key);
      check(!prop || (prop.value === (key === 'Vis') && !prop.children.length), 'видимость и отсутствие отражения');
    }
    const global = observed(row.frame);
    if (type === 4002) panels.set(uid, pose(global));
    const outer = parent === undefined ? new Matrix4() : world.get(parent)!;
    const local = outer.clone().invert().multiply(global);
    near(local.elements.slice(12, 15), vector(row.position).toArray(), 'локальное положение');
    let frame: Frame;
    if (trans) {
      check(trans.value === undefined && trans.children.length === 7 &&
        trans.children.every(field => !field.children.length && coordinate(field.value)) &&
        ['X', 'Y', 'Z', 'Rx', 'Ry', 'Rz', 'Rw'].every(key => nativeChild(trans, key)), 'полноту записанного положения');
      frame = nativeFrame(node);
    } else {
      check(type === 1001 || group, 'тип группы без положения');
      frame = pose(local);
      if (group) groups.set(uid, frame);
    }
    const restored = matrix(frame);
    near(restored.elements, local.elements, 'локальный поворот и положение');
    restored.premultiply(outer);
    near(restored.elements, global.elements, 'мировой поворот и положение');
    world.set(uid, restored);
    validateHoles(uid, row, holes, restored, axes);
  }
  check(counts.get(undefined) === snapshot.root_count && compound === snapshot.compound_fastener_count, 'состав групп');
  check(groups.size === summary.missingTransforms, 'все пропущенные положения');
  return { groups, panels, axes };
}

// Даже в пределах допуска сдвиг у самой грани может изменить вид попадания.
// Повторяем отсечение по мировым данным из снимка в том же порядке пар.
export function confirmNativeHits(native: ReturnType<typeof confirmNativeFrames>, blanks: Stock[], axes: Axis[], hits: Hit[]) {
  const stocks = blanks.map(({ panel, adjusted }) => {
    const pose = native.panels.get(panel.uid)!;
    near(matrix(panel).elements, matrix(pose).elements, 'положение панели на карте');
    return { panel: { ...panel, ...pose }, adjusted };
  });
  check(native.axes.length === axes.length, 'все оси на карте');
  let count = 0;
  for (const [i, measured] of native.axes.entries()) {
    const axis = axes[i];
    check(axis.ownerUid === measured.ownerUid && axis.index === measured.index &&
      axis.mode === measured.mode && axis.diameter === measured.diameter, 'определение оси на карте');
    near(axis.start, measured.start, 'начало оси на карте');
    near(axis.end, measured.end, 'конец оси на карте');
    for (const stock of stocks) {
      const observed = clipAxis(stock, measured);
      if (!observed) continue;
      const hit = hits[count++];
      check(hit && observed.panelUid === hit.panelUid && observed.ownerUid === hit.ownerUid &&
        observed.index === hit.index && observed.kind === hit.kind && observed.through === hit.through,
      'вид попадания оси в панель');
      near([...observed.entry, ...observed.exit, observed.length], [...hit.entry, ...hit.exit, hit.length],
        'границы попадания оси в панель');
    }
  }
  check(count === hits.length, 'число попаданий осей в панели');
}
