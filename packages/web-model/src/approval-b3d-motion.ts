import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import { encodeTree, fileView, readTree, requireAssembly as ensure, type AssemblyTree } from './approval-b3d-assembly-codec.js';
import { field, fields, sketchLayout, transformKeys } from './approval-b3d-assembly-layout.js';
import { animationNode, isApprovalAnimation, motionJson } from './approval-b3d-motion-record.js';
import { nativeProperties, nativeValue, type NativeNode } from './native-artifact.js';

export { isApprovalAnimation };
type Kind = 'sketch' | 'assembly';
const common = ['Type', 'Name', 'ID', 'Trans', 'Params'];
const moduleNode = (tree: AssemblyTree) => field(tree.document, 'Model').children[0];

// Сопоставление по свойствам и фактическим дочерним объектам. Корень и
// группы обоих файлов имеют единичную позу, поэтому оси уже локальные.
function groupsFor(tree: AssemblyTree, source: ApprovalScene, kind: Kind, animated: boolean) {
  const { tags } = tree, root = moduleNode(tree);
  const props = nativeProperties(root);
  ensure(props.size === 1 && props.get('PERO_MODULE_ID') === 'sketch');
  const movements = new Map(source.motions.map(m => ['motion.' + m.id, m]));
  const parts = new Map(source.parts.map(p => [p.id, p]));
  ensure(movements.size === source.motions.length && parts.size === source.parts.length);
  const groups = [root, ...field(root, 'Objs').children];
  const joint = animated || kind === 'assembly';
  const seen = new Set<string>();
  const targets = new Map<NativeNode, ApprovalScene['motions'][number]>();
  for (const node of groups) {
    const meta = nativeProperties(node), key = meta.get('PERO_GROUP_ID');
    const move = key && movements.get(key);
    fields(node, [...common, ...(animated && move ? ['Anim'] : []), ...(joint ? ['JointLength'] : []), 'Objs']);
    const pose = field(node, 'Trans'), children = field(node, 'Objs').children;
    fields(pose, transformKeys);
    ensure(node.name === 'Obj' && children.length && tags.get(field(node, 'Type')) === 4 &&
      nativeValue(node, 'Type') === (joint ? 1005 : 4001) &&
      pose.children.every((c, i) => c.value === Number(i === 6) && !c.children.length));
    if (joint) {
      const length = field(node, 'JointLength');
      ensure(tags.get(length) === 5 && Object.is(length.value, 0) && !length.children.length);
    }
    if (node === root) continue;
    ensure(key && !seen.has(key) && meta.get('PERO_SKETCH_ONLY') === '1' && meta.size === children.length + 3);
    seen.add(key);
    if (move) {
      ensure(meta.get('PHOTO_MOTION_JSON') === motionJson(move));
      targets.set(node, move);
    } else ensure(key === 'fixed' && meta.get('PHOTO_FIXED') === 'true');
    for (const child of children) {
      const id = nativeProperties(child).get(nativeValue(child, 'Type') === 4002 ? 'PERO_PANEL_ID' : 'PERO_SOLID_ID');
      ensure(id && parts.has(id) && parts.get(id)!.motion === (move ? move.id : undefined) &&
        meta.has('PHOTO_PART_' + id));
      parts.delete(id);
    }
  }
  ensure(!parts.size && targets.size === movements.size);
  return { groups, targets };
}

function staticLayout(tree: AssemblyTree, source: ApprovalScene, kind: Kind) {
  if (kind === 'sketch') sketchLayout(tree);
  else ensure(kind === 'assembly' && field(tree.document, 'Model').children.length > 1);
  // Запрещаем даже вложенный Anim вне групп, в том числе в установках,
  // служебных разделах файла и прочих ветвях, не попадающих в проекцию.
  function noAnimation(n: NativeNode) {
    ensure(n.name !== 'Anim');
    n.children.forEach(noAnimation);
  }
  noAnimation(tree.header);
  noAnimation(tree.document);
  return groupsFor(tree, source, kind, false);
}

export function attachApprovalMotions(bytes: Buffer, source: ApprovalScene, kind: Kind): Buffer {
  const tree = readTree(fileView(bytes));
  const { groups, targets } = staticLayout(tree, source, kind);
  if (!targets.size) return bytes;
  if (kind === 'sketch') for (const node of groups) {
    field(node, 'Type').value = 1005;
    const length = { name: 'JointLength', value: 0, children: [] };
    tree.tags.set(length, 5);
    node.children.splice(-1, 0, length);
  }
  for (const [node, motion] of targets) node.children.splice(-2, 0, animationNode(node, motion, tree.tags));
  const result = encodeTree(tree);
  verifyApprovalMotions(result, bytes, source, kind);
  return result;
}

function removeMotions(tree: AssemblyTree, source: ApprovalScene, kind: Kind) {
  const { groups, targets } = groupsFor(tree, source, kind, true);
  ensure(targets.size > 0);
  for (const node of targets.keys()) {
    ensure(isApprovalAnimation(node, tree.tags));
    node.children.splice(-3, 1);
  }
  if (kind === 'sketch') for (const node of groups) {
    node.children.splice(-2, 1);
    field(node, 'Type').value = 4001;
  }
  return targets.size;
}

// Сравниваем все значения и теги, включая UID, параметры, каталог и камеру.
// У одного дерева BZ85 могут различаться только байты сжатия Rust и Node.
export function verifyApprovalMotions(bytes: Buffer, original: Buffer, source: ApprovalScene, kind: Kind): number {
  const tree = readTree(fileView(bytes)), base = readTree(fileView(original));
  staticLayout(base, source, kind);
  const count = source.motions.length ? removeMotions(tree, source, kind) : 0;
  function same(a: NativeNode, b: NativeNode) {
    ensure(a.name === b.name && tree.tags.get(a) === base.tags.get(b) && a.children.length === b.children.length &&
      (Buffer.isBuffer(a.value) ? Buffer.isBuffer(b.value) && a.value.equals(b.value) : Object.is(a.value, b.value)));
    a.children.forEach((child, i) => same(child, b.children[i]));
  }
  same(tree.header, base.header);
  same(tree.document, base.document);
  return count;
}

// Вход для полной сверки геометрии эскиза. Старые статические редакции
// с PHOTO_MOTION_JSON и без Anim продолжают читаться как раньше.
export function recoverApprovalSketch(bytes: Buffer, source: ApprovalScene): Buffer {
  const tree = readTree(fileView(bytes));
  const animated = nativeValue(moduleNode(tree), 'Type') === 1005;
  if (animated) removeMotions(tree, source, 'sketch');
  staticLayout(tree, source, 'sketch');
  return animated ? encodeTree(tree) : bytes;
}
