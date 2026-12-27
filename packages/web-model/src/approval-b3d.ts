import { isDeepStrictEqual as equal } from 'node:util';
import { limit, readApproval, type Finding } from './approval-b3d-model.js';
import { nativeChild, nativeValue, type NativeNode } from './native-artifact.js';
export { measureApprovalB3d, measureApprovalGeometry, measureApprovalPanels } from './approval-b3d-bounds.js';

type Options = { reference: Buffer; candidate: Buffer; revisionId?: string; material?: { uid: number; expected: string } };

// Любое поле участвует в сравнении. В отчёт пропускаем только известные названия.
const publicFields = new Set(['Type', 'Trans', 'Name', 'ArtPos', 'Mat', 'Thick', 'TexDir', 'TexAngle', 'Color',
  'Contour', 'BentContour', 'Butts', 'Cuts', 'Plastics', 'Params', 'ClipPlanes', 'Trajectory', 'Thickness',
  'TriData', 'Edges', 'FastID', 'Holes', 'JointLength', 'ForEstimate', 'SalonType', 'Symmetrize', 'Symmetrized']);

function fields(node: NativeNode, object: boolean) {
  const values = new Map<string, NativeNode[]>();
  for (const field of node.children) {
    // Дерево и порядок вложений сверяем по ID, не размножая отличие листа по всем его предкам.
    if (object && field.name === 'Objs') continue;
    const group = values.get(field.name) ?? [];
    group.push(field);
    values.set(field.name, group);
  }
  return values;
}

export function inspectApprovalB3d(bytes: Buffer) {
  return readApproval(bytes).summary;
}

export function compareApprovalB3d({ reference, candidate, material }: Options) {
  const a = readApproval(reference), b = readApproval(candidate);
  const findings: Finding[] = [];
  let differences = 0;
  const counts: Record<string, number> = {};
  const changedDrills = new Set<number>();
  function changed(code: string, uid?: number, field?: string) {
    differences++;
    const category = field ?? code;
    counts[category] = (counts[category] ?? 0) + 1;
    if (findings.length < limit) findings.push({ code, uid, field });
  }
  function compareFields(left: NativeNode, right: NativeNode, uid?: number) {
    const x = fields(left, uid !== undefined), y = fields(right, uid !== undefined);
    const code = uid === undefined ? 'B3D_CATALOG' : 'B3D_FIELD';
    if (!equal(left.value, right.value)) changed(code, uid, 'Value');
    if (!equal(left.children.map(n => n.name), right.children.map(n => n.name))) changed(code, uid, 'Structure');
    for (const key of new Set([...x.keys(), ...y.keys()])) {
      if (!equal(x.get(key), y.get(key))) changed(code, uid, publicFields.has(key) ? key : 'Other');
    }
  }
  if (a.summary.profile !== b.summary.profile) changed('B3D_PROFILE');
  if (!equal(a.trailing, b.trailing)) changed('B3D_FIELD', undefined, 'TrailingBytes');
  if (material) {
    const { uid, expected } = material;
    const before = a.members.get(uid)?.node, after = b.members.get(uid)?.node;
    const mat = nativeChild(before, 'Mat');
    if (!before || !after || nativeValue(before, 'Type') !== 4002 || nativeValue(after, 'Type') !== 4002 ||
        !mat || typeof mat.value !== 'string' || mat.value === expected || typeof expected !== 'string' ||
        !expected.trim() || nativeValue(after, 'Mat') !== expected) changed('B3D_MATERIAL', uid, 'Mat');
    // Подменяем только ожидаемое значение в локальном дереве чтения, не весь узел с его метаданными.
    else mat.value = expected;
  }
  for (const id of new Set([...a.catalog.keys(), ...b.catalog.keys()])) {
    const x = a.catalog.get(id), y = b.catalog.get(id);
    if (!x || !y) changed('B3D_CATALOG', undefined, 'FastID');
    else compareFields(x, y);
    if (!equal(nativeChild(x, 'Holes'), nativeChild(y, 'Holes'))) changedDrills.add(id);
  }
  for (const uid of new Set([...a.members.keys(), ...b.members.keys()])) {
    const x = a.members.get(uid), y = b.members.get(uid);
    if (!x || !y) {
      changed('B3D_OBJECT', uid, x ? 'Removed' : 'Added');
      continue;
    }
    if (x.parent !== y.parent) changed('B3D_PARENT', uid);
    if (!equal(x.world, y.world)) changed('B3D_FIELD', uid, 'World');
    const fastId = nativeValue(x.node, 'FastID');
    if (typeof fastId === 'number' && changedDrills.has(fastId)) changed('B3D_HOLES', uid, 'CatalogHoles');
    if (!equal(x.axes, y.axes)) changed('B3D_HOLES', uid, 'WorldAxes');
    compareFields(x.node, y.node, uid);
  }
  if (!equal([...a.members.keys()], [...b.members.keys()])) changed('B3D_FIELD', undefined, 'Order');
  return { before: a.summary, after: b.summary, differences, counts, issues: a.summary.issues + b.summary.issues,
    identity: { before: a.identity, after: b.identity }, findings: [...findings, ...a.findings, ...b.findings].slice(0, limit) };
}
