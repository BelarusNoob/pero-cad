import { encodeTree, fileView, readTree, requireAssembly as ensure, type AssemblyTree, type Tags } from './approval-b3d-assembly-codec.js';
import { field, fields } from './approval-b3d-assembly-layout.js';
import { readJointModel } from './approval-b3d-joint-model.js';
import { verifyApprovalMotions } from './approval-b3d-motion.js';
import { checkRunnerFit } from './approval-b3d-runner-fit.js';
import { matches, numberOf, readMount, readRunnerSample } from './approval-b3d-runner-sample.js';
import type { Pose, RunnerAssemblyInput } from './approval-b3d-runner-types.js';
import { framePoint, identity, multiplyRotation } from './frames.js';
import { nativeChild, nativeFrame, nativeProperties, nativeValue, type NativeNode } from './native-artifact.js';
import type { Frame, Vec3 } from './spec.js';

export type { RunnerAssemblyInput } from './approval-b3d-runner-types.js';

const xyz = ['X', 'Y', 'Z'];
const objects = (node: NativeNode) => field(node, 'Objs').children;
const slots = (tree: AssemblyTree) => objects(field(tree.document, 'Model').children[0]);
const catalog = (tree: AssemblyTree) => field(tree.document, 'FurnList').children;
const uid = (node: NativeNode) => numberOf(node, 'ID');
const fast = (node: NativeNode) => numberOf(node, 'FastID');
const groupName = (node: NativeNode) => nativeProperties(node).get('PERO_GROUP_ID');
const zero: Frame = { origin: [0, 0, 0], rotation: identity };

function clone(n: NativeNode, from: Tags, to: Tags): NativeNode {
  const result = { ...n, children: n.children.map(c => clone(c, from, to)) };
  to.set(result, from.get(n)!);
  return result;
}

function same(a: NativeNode, b: NativeNode, from: Tags, to: Tags) {
  ensure(a.name === b.name && from.get(a) === to.get(b) && a.children.length === b.children.length &&
    (Buffer.isBuffer(a.value) ? Buffer.isBuffer(b.value) && a.value.equals(b.value) : Object.is(a.value, b.value)));
  a.children.forEach((c, i) => same(c, b.children[i], from, to));
}

function origin(node: NativeNode, point: Vec3) {
  xyz.forEach((k, i) => { field(field(node, 'Trans'), k).value = point[i]; });
}

function prepare(input: RunnerAssemblyInput) {
  const { measurements, scene, ref, manifest } = input;
  const count = measurements.length;
  ensure(count > 0 && count === scene.motions.filter(m => m.kind === 'slide').length &&
    new Set(measurements.map(m => m.motionId)).size === count && count * ref.triangles <= 800_000);
  const sample = readRunnerSample(input);
  let sampleBytes = 0, nodes = 0;
  function size(n: NativeNode) {
    nodes++;
    if (Buffer.isBuffer(n.value)) sampleBytes += n.value.length;
    n.children.forEach(size);
  }
  size(sample.root);
  sample.entries.forEach(size);
  ensure(nodes * count < 200_000 && sampleBytes * count < 96 * 1024 * 1024);
  const bytes = fileView(input.base), base = readTree(bytes);
  const joint = readJointModel(bytes, count);
  fields(base.header, ['Version', 'Thumbnail', 'Article']);
  ensure(Buffer.isBuffer(nativeValue(base.header, 'Thumbnail')) && joint.catalog.size === new Set(joint.links.values()).size &&
    field(base.document, 'Model').children.length === 1 + joint.links.size);
  // Сопоставление PHOTO_PART, PHOTO_MOTION_JSON и фактических полей Anim
  // с составом и движениями утверждённой сцены, включая распашные группы.
  const rest = readTree(bytes);
  for (const group of slots(rest)) group.children = group.children.filter(c => c.name !== 'Anim');
  verifyApprovalMotions(bytes, encodeTree(rest), scene, 'assembly');
  checkRunnerFit(input, joint);
  let next = Math.max(255, ...joint.members.keys(), ...joint.catalog.keys());
  ensure(next + count * (ref.objects + ref.entries) <= 0x7fff_ffff);
  const pairs = measurements.map(m => {
    const index = slots(base).findIndex(n => groupName(n) === 'motion.' + m.motionId);
    ensure(index >= 0);
    const ids = new Map<number, number>(), keys = new Map<number, number>();
    for (const n of [...manifest.groups, ...ref.nodes]) ids.set(n.id, ++next);
    for (const id of sample.entries.keys()) keys.set(id, ++next);
    return { m, index, ids, keys };
  });
  return { input, base, joint, sample, pairs };
}

type Plan = ReturnType<typeof prepare>;

function write({ input: { manifest, ref }, base, sample, pairs }: Plan, pose: Pose) {
  const tags: Tags = new WeakMap();
  const tree = { header: clone(base.header, base.tags, tags), document: clone(base.document, base.tags, tags), tags };
  tree.header.children.splice(1, 1);
  for (const { m, index, ids, keys } of pairs) {
    const box = slots(tree)[index];
    const root = clone(sample.root, sample.tags, tags);
    const groups = new Map<string, NativeNode>();
    function install(node: NativeNode) {
      const id = uid(node), group = manifest.groups.find(g => g.id === id);
      field(node, 'ID').value = ids.get(id)!;
      if (group) {
        groups.set(group.role, node);
        if (group.role === 'root') origin(node, m.origin);
        if (group.role === 'middle' || group.role === 'drawer') {
          node.children.splice(-3, 1);
          const step = group.role === 'middle' ? ref.middleMm : ref.innerMm;
          origin(node, [0, 0, pose === 'open' ? step : 0]);
        }
        objects(node).forEach(install);
      } else {
        const leaf = ref.nodes.find(n => n.id === id)!;
        const point = nativeFrame(node).origin;
        if (leaf.side === 'right') point[0] += m.widthMm - manifest.frame.referenceWidthMm;
        if (manifest.application.adjustOnlyIds.includes(id)) point[2] += m.proposedClipOffsetZMm;
        origin(node, point);
        if (leaf.type === 3001) field(node, 'FastID').value = keys.get(fast(node))!;
      }
    }
    install(root);
    for (const [id, source] of sample.entries) {
      const entry = clone(source, sample.tags, tags), key = keys.get(id)!;
      entry.name = 'F' + key;
      field(entry, 'FastID').value = key;
      catalog(tree).push(entry);
    }
    box.children.splice(-3, 1);
    origin(box, m.origin.map(v => -v) as Vec3);
    objects(groups.get('drawer')!).push(box);
    slots(tree)[index] = root;
  }
  return encodeTree(tree);
}

function world(parent: Frame, node: NativeNode): Frame {
  const local = nativeFrame(node);
  return { origin: framePoint(parent, local.origin), rotation: multiplyRotation(parent.rotation, local.rotation) };
}

// Локальные поля не требуют допуска вычисления мировой матрицы.
// До восстановления сравниваем каждое заменяемое значение, включая знак нуля.
function checkOrigin(node: NativeNode, expected: Vec3) {
  ensure(nativeFrame(node).origin.every((v, k) => Object.is(v, expected[k])));
}

function checkFrame(actual: Frame, reference: Frame, delta: Vec3) {
  ensure(matches(actual.rotation, reference.rotation) && matches(actual.origin, reference.origin.map((v, k) => v + delta[k])));
}

// Из полученных байтов отдельно воспроизводим абсолютные положения. Возвращаем
// обе ветви к исходному виду, сравниваем даже негеометрические поля и коды типов.
function verify({ input: { ref, manifest }, base, joint, sample, pairs }: Plan, pose: Pose, data: Buffer) {
  ensure(pose === 'closed' || pose === 'open');
  const tree = readTree(fileView(data)), { tags } = tree;
  fields(tree.header, ['Version', 'Article']);
  tree.header.children.splice(1, 0, clone(field(base.header, 'Thumbnail'), base.tags, tags));
  const open = pose === 'open';
  const extra = catalog(tree).splice(catalog(base).length);
  ensure(extra.length === pairs.length * sample.entries.size);
  let at = 0;
  for (const { m, index, ids, keys } of pairs) {
    const entries = new Map<number, NativeNode>();
    for (const [id, source] of sample.entries) {
      const entry = extra[at++], key = keys.get(id)!;
      ensure(entry.name === 'F' + key && fast(entry) === key);
      entries.set(key, entry);
      entry.name = source.name;
      field(entry, 'FastID').value = id;
      same(source, entry, sample.tags, tags);
    }
    const original = slots(base)[index], root = slots(tree)[index];
    const visited = new Set<number>();
    function inspect(source: NativeNode, node: NativeNode, parent: Frame) {
      const id = uid(source), actual = world(parent, node);
      ensure(uid(node) === ids.get(id) && !visited.has(id) && !nativeChild(node, 'Anim'));
      visited.add(id);
      field(node, 'ID').value = id;
      const group = manifest.groups.find(g => g.id === id);
      if (group) {
        const travel = group.role === 'drawer' ? ref.travelMm : group.role === 'middle' ? ref.middleMm : 0;
        const step = group.role === 'drawer' ? ref.innerMm : ref.middleMm;
        checkOrigin(node, group.role === 'root' ? m.origin : group.role === 'fixed' ? nativeFrame(source).origin :
          [0, 0, open ? step : 0]);
        checkFrame(actual, zero, [m.origin[0], m.origin[1], m.origin[2] + (open ? travel : 0)]);
        if (group.role === 'drawer') {
          const box = objects(node).pop()!;
          const frame = world(actual, box), delta: Vec3 = [0, 0, open ? ref.travelMm : 0];
          ensure(uid(box) === uid(original) && !nativeChild(box, 'Anim'));
          checkOrigin(box, m.origin.map(v => -v) as Vec3);
          checkFrame(frame, zero, delta);
          for (const child of objects(box)) checkFrame(world(frame, child), joint.members.get(uid(child))!.world!, delta);
          origin(box, nativeFrame(original).origin);
          box.children.splice(5, 0, clone(field(original, 'Anim'), base.tags, tags));
          slots(tree)[index] = box;
        }
        const anim = nativeChild(source, 'Anim');
        if (anim) node.children.splice(5, 0, clone(anim, sample.tags, tags));
        ensure(objects(source).length === objects(node).length);
        objects(source).forEach((child, i) => inspect(child, objects(node)[i], actual));
      } else {
        const leaf = ref.nodes.find(n => n.id === id)!;
        const [x, y, z] = m.origin;
        const travel = leaf.stage === 'middle' ? ref.middleMm : leaf.stage === 'drawer' ? ref.travelMm : 0;
        const delta: Vec3 = [leaf.side === 'right' ? x + m.widthMm - manifest.frame.referenceWidthMm : x, y,
          z + (open ? travel : 0) + (leaf.role === 'clip' || leaf.role === 'rearAxis' ? m.proposedClipOffsetZMm : 0)];
        const local = nativeFrame(source).origin;
        if (leaf.side === 'right') local[0] += m.widthMm - manifest.frame.referenceWidthMm;
        if (leaf.role === 'clip' || leaf.role === 'rearAxis') local[2] += m.proposedClipOffsetZMm;
        checkOrigin(node, local);
        checkFrame(actual, leaf, delta);
        if (leaf.type === 3001) {
          const key = fast(node);
          ensure(key === keys.get(leaf.fastId));
          const axis = readMount(actual, entries.get(key)!);
          ensure(matches(axis.start, leaf.entry.map((v, k) => v + delta[k])) &&
            matches(axis.end, leaf.end.map((v, k) => v + delta[k])));
          field(node, 'FastID').value = leaf.fastId;
        }
      }
      origin(node, nativeFrame(source).origin);
    }
    inspect(sample.root, root, zero);
    ensure(visited.size === ref.objects);
    same(sample.root, root, sample.tags, tags);
  }
  same(base.header, tree.header, base.tags, tags);
  same(base.document, tree.document, base.tags, tags);
}

export function verifyRunnerAssembly(input: RunnerAssemblyInput, pose: Pose, data: Buffer): void {
  verify(prepare(input), pose, data);
}

export function installRunnerAssembly(input: RunnerAssemblyInput) {
  const plan = prepare(input);
  const closed = write(plan, 'closed');
  verify(plan, 'closed', closed);
  const open = write(plan, 'open');
  verify(plan, 'open', open);
  const drawers = plan.pairs.length;
  return { closed, open, drawers, meshes: drawers * 18, runnerAxes: drawers * 6, carcassAxes: plan.joint.projection.axes.length };
}
