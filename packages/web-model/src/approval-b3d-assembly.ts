import { encodeTree, fileView, readTree, requireAssembly as ensure, type Tags } from './approval-b3d-assembly-codec.js';
import { checkEnvelopeMounts, parseEnvelopeSelection, type EnvelopeSelection } from './approval-b3d-assembly-envelope.js';
import { copyCatalogTags, copyEnvelopeTags, field, fields, sketchLayout, transformKeys } from './approval-b3d-assembly-layout.js';
import { roundoff } from './approval-b3d-axes-clip.js';
import { coordinate } from './approval-b3d-bounds.js';
import { projectEnvelopeGeometry } from './approval-b3d-joint-envelope.js';
import { readJointModel } from './approval-b3d-joint-model.js';
import { checkNativeLegacyHeader, nativeValue, type NativeNode } from './native-artifact.js';
import type { Frame } from './spec.js';

export type JointMount = { ownerUid: number; fastId: number; frame: Frame };
const title = 'ПРОВЕРКА. Заданные соединения. До производства нужна проверка';
const label = (uid: number) => 'Крепёж ' + uid;
const nameKey = (name: string) => name.trim().replace(/\s+/gu, ' ').toLowerCase().replaceAll('ё', 'е');
const integerTag = (v: number) => v <= 255 ? 3 : 4;

function inputs(sketch: Buffer, reference: Buffer, mounts: readonly JointMount[], selection?: EnvelopeSelection) {
  if (selection !== undefined) checkEnvelopeMounts(mounts);
  else ensure(Array.isArray(mounts) && mounts.length > 0 && mounts.length <= 512);
  const tree = readTree(fileView(sketch)), layout = sketchLayout(tree);
  const owners = new Set<number>(), ids = new Set<number>();
  for (const { ownerUid, fastId, frame } of mounts) {
    ensure(Number.isInteger(ownerUid) && ownerUid > layout.max && ownerUid <= 0x7fff_ffff &&
      !owners.has(ownerUid) && Number.isInteger(fastId));
    owners.add(ownerUid);
    ids.add(fastId);
    ensure(frame.origin.length === 3 && frame.rotation.length === 4 &&
      [...frame.origin, ...frame.rotation].every(coordinate) && Math.abs(Math.hypot(...frame.rotation) - 1) <= roundoff);
  }

  const bytes = fileView(reference);
  checkNativeLegacyHeader(bytes);
  const sample = readJointModel(bytes, mounts.length);
  const used = new Set(sample.links.values());
  if (selection !== undefined) {
    const checked = parseEnvelopeSelection(selection);
    const id = sample.links.get(checked.sample.ownerUid);
    ensure(id !== undefined && ids.size === 1 && ids.has(id) && !sample.meshes.has(id));
    // Заново проверяем выбранную тройку, типы записи и увеличенный
    // габарит исходной установки и при записи, и при независимой сверке.
    projectEnvelopeGeometry(sample, checked);
  }
  const entries = Array.from(ids, id => {
    const entry = sample.catalog.get(id);
    ensure(used.has(id) && entry);
    if (selection === undefined) {
      ensure(sample.meshes.has(id));
      copyCatalogTags(entry, sample.types, tree.tags);
    } else copyEnvelopeTags(entry, sample.types, tree.tags);
    return entry;
  });
  // При сохранении БАЗИС 10 подставляет имя первой установки в запись
  // каталога. Сразу задаём ей проверенное обозначение того же FastID.
  const first = new Set<number>();
  const taken = new Set([...layout.names, title].map(nameKey));
  const names = mounts.map(({ ownerUid, fastId }) => {
    const name = first.has(fastId) ? label(ownerUid) : nativeValue(sample.catalog.get(fastId), 'Name');
    ensure(typeof name === 'string' && !taken.has(nameKey(name)));
    taken.add(nameKey(name));
    first.add(fastId);
    return name;
  });
  return { tree, layout, entries, names };
}

function add(tags: Tags, name: string, value: NativeNode['value'], tag: number, children: NativeNode[] = []) {
  const node = { name, value, children };
  tags.set(node, tag);
  return node;
}

// Положение уже вычислено относительно начала экземпляра, а не отверстия.
// Ни одно поле исходного владельца, включая Params.User, не переносится.
function instance(tags: Tags, { ownerUid, fastId, frame }: JointMount, name: string) {
  const pose = [...frame.origin, ...frame.rotation];
  return add(tags, 'Obj', undefined, 0, [
    add(tags, 'Type', 3001, 4), add(tags, 'Name', name, 6), add(tags, 'ID', ownerUid, integerTag(ownerUid)),
    add(tags, 'Trans', undefined, 0, transformKeys.map((key, i) => add(tags, key, pose[i], 5))),
    add(tags, 'Params', undefined, 0), add(tags, 'FastID', fastId, integerTag(fastId)), add(tags, 'SalonType', 0, 3),
  ]);
}

export function writeJointAssembly(sketch: Buffer, reference: Buffer, mounts: readonly JointMount[],
  selection?: EnvelopeSelection): Buffer {
  try {
    const { tree, layout, entries, names } = inputs(sketch, reference, mounts, selection);
    field(layout.article, 'Name').value = title;
    field(layout.groups[0], 'Name').value = title;
    for (const group of layout.groups) {
      field(group, 'Type').value = 1005;
      // При сохранении блока 1005 БАЗИС 10 оставляет Objs последним.
      group.children.splice(-1, 0, add(tree.tags, 'JointLength', 0, 5));
    }
    layout.catalog.children.push(...entries);
    mounts.forEach((mount, i) => layout.model.children.push(instance(tree.tags, mount, names[i])));
    return encodeTree(tree);
  } catch {
    if (selection !== undefined)
      throw new Error('Проверьте эскиз, выбранную установку, оси крепежа и подтверждённый габарит.');
    throw new Error('Проверьте эскиз, установки, обозначения каталога и объёмную сетку выбранного крепежа.');
  }
}

// Повторно читаем три файла. Отдельно проверяем добавления, затем снимаем
// только разрешённую разницу и сверяем оба дерева с исходными по каждому тегу.
export function verifyJointAssembly(sketch: Buffer, reference: Buffer, mounts: readonly JointMount[], candidate: Buffer,
  selection?: EnvelopeSelection): void {
  try {
    const { tree, layout, entries } = inputs(sketch, reference, mounts, selection);
    const copy = readTree(fileView(candidate));
    function same(a: NativeNode, b: NativeNode) {
      ensure(a.name === b.name && tree.tags.get(a) === copy.tags.get(b) && a.children.length === b.children.length &&
        (Buffer.isBuffer(a.value) ? Buffer.isBuffer(b.value) && a.value.equals(b.value) : Object.is(a.value, b.value)));
      a.children.forEach((child, i) => same(child, b.children[i]));
    }
    const model = field(copy.document, 'Model'), catalog = field(copy.document, 'FurnList');
    ensure(catalog.children.length === entries.length && model.children.length === 1 + mounts.length);
    entries.forEach((entry, i) => same(entry, catalog.children[i]));
    const firstNames = new Map(catalog.children.map(n => [nativeValue(n, 'FastID'), nativeValue(n, 'Name')]));
    catalog.children.length = 0;
    mounts.forEach(({ ownerUid, fastId, frame }, i) => {
      const obj = model.children[i + 1], trans = field(obj, 'Trans');
      fields(obj, ['Type', 'Name', 'ID', 'Trans', 'Params', 'FastID', 'SalonType']);
      fields(trans, transformKeys);
      fields(field(obj, 'Params'), []);
      ensure(obj.name === 'Obj' && copy.tags.get(obj) === 0);
      const tags = [4, 6, integerTag(ownerUid), 0, 0, integerTag(fastId), 3];
      const name = firstNames.get(fastId) ?? label(ownerUid);
      firstNames.delete(fastId);
      const values = [3001, name, ownerUid, undefined, undefined, fastId, 0];
      obj.children.forEach((n, k) => ensure(copy.tags.get(n) === tags[k] && n.value === values[k] &&
        (!n.children.length || n === trans)));
      const pose = [...frame.origin, ...frame.rotation];
      trans.children.forEach((n, k) => ensure(!n.children.length && copy.tags.get(n) === 5 && Object.is(n.value, pose[k])));
    });
    ensure(firstNames.size === 0);
    model.children.length = 1;
    const root = model.children[0];
    for (const node of [field(copy.header, 'Article'), root]) {
      ensure(nativeValue(node, 'Name') === title);
      field(node, 'Name').value = nativeValue(layout.article, 'Name');
    }
    const groups = [root, ...field(root, 'Objs').children];
    ensure(groups.length === layout.groups.length);
    for (const group of groups) {
      fields(group, ['Type', 'Name', 'ID', 'Trans', 'Params', 'JointLength', 'Objs']);
      const [length] = group.children.splice(-2, 1);
      ensure(length.name === 'JointLength' && copy.tags.get(length) === 5 && Object.is(length.value, 0) &&
        !length.children.length && nativeValue(group, 'Type') === 1005);
      field(group, 'Type').value = 4001;
    }
    same(tree.header, copy.header);
    same(tree.document, copy.document);
  } catch {
    throw new Error('Содержимое проверочной сборки расходится с эскизом, образцом или заданными установками.');
  }
}
