import { supported } from './approval-b3d-bounds.js';
import { projectJointGeometry } from './approval-b3d-joint-projection.js';
import { readApproval } from './approval-b3d-model.js';
import { readFastenerCatalogEntry, readFastenerCatalogReference } from './b3d-fastener-catalog.js';
import { nativeChild, nativeValue, type NativeNode } from './native-artifact.js';

export class JointModelError extends Error {}

function requireIntegerCodes(node: NativeNode, types: WeakMap<NativeNode, number>) {
  for (const field of node.children) {
    if (field.name !== 'ID' && field.name !== 'Type' && field.name !== 'FastID') continue;
    const type = types.get(field);
    if (type !== 3 && type !== 4)
      throw new JointModelError('Коды объектов и идентификаторы крепежа должны быть записаны целыми числами.');
  }
}

// В сохранённой оператором сборке бывают текстовые поля User. Убеждаемся,
// что в них нет вложенной геометрии и повторов. Для штатной проверки ссылки
// передаём отдельное представление без этих строк, сохраняя исходное дерево.
function referenceFields(node: NativeNode): NativeNode {
  const params = nativeChild(node, 'Params'), user = nativeChild(params, 'User');
  if (!params || !user?.children.length) return node;
  if (!supported(node, 3001)) throw new Error();
  const names = new Set<string>();
  for (const row of user.children) {
    const name = nativeValue(row, 'Name');
    if (typeof name !== 'string' || !name.trim() || names.has(name)) throw new Error();
    names.add(name);
  }
  const clean = { ...params, children: params.children.filter(field => field !== user) };
  return { ...node, children: node.children.map(field => field === params ? clean : field) };
}

export function readJointModel(bytes: Buffer, placements: number) {
  const types = new WeakMap<NativeNode, number>();
  const model = readApproval(bytes, 'projection', undefined, types);
  const { summary, members, catalog } = model;
  if (summary.profile !== '10.13') throw new JointModelError('Для стыков поддержан профиль B3D 10.13.');
  if (summary.issues || !model.tree.valid || members.size !== summary.objects || summary.ownHoles)
    throw new JointModelError('Нарушена структура сборки, привязка к каталогу или определения отверстий.');

  const links = new Map<number, number>();
  const meshes = new Set<number>();
  const materials = new Map<number, string>();
  for (const [id, entry] of catalog) {
    requireIntegerCodes(entry, types);
    try {
      if (id > 0x7fff_ffff) throw new Error();
      if (readFastenerCatalogEntry(entry, id).hasMesh) meshes.add(id);
    } catch {
      throw new JointModelError('Не подтверждены свойства записи каталога крепежа.');
    }
  }
  for (const [uid, { node, parent, axes }] of members) {
    requireIntegerCodes(node, types);
    const name = nativeValue(node, 'Mat');
    if (typeof name === 'string') {
      if (name.length > 4096) throw new JointModelError('Название материала превышает 4096 кодовых единиц UTF-16.');
      if (name.trim()) materials.set(uid, name);
    }
    if (nativeValue(node, 'Type') !== 3001) continue;
    try {
      const parentType = parent === undefined ? undefined : nativeValue(members.get(parent)?.node, 'Type');
      const id = readFastenerCatalogReference(referenceFields(node), parentType);
      const holes = nativeChild(catalog.get(id), 'Holes')?.children;
      if (holes?.length !== 2 || axes.length !== 2 ||
          !axes.every(({ projection: p }, i) => p?.linked && p.index === i && p.hole === holes[i])) throw new Error();
      links.set(uid, id);
    } catch {
      throw new JointModelError('Не подтверждены свойства крепежа ' + uid + ' или его две каталожные оси.');
    }
  }

  let projection;
  try {
    projection = projectJointGeometry(model);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/^Геометрия объекта [1-9]\d{0,9} не подтверждена\.$/u.test(message)) throw new JointModelError(message);
    throw new JointModelError('Не подтверждены контуры, положение, сетка или состав сборки.');
  }
  const { panels, axes, obstacles, counts } = projection;
  if (links.size !== summary.placements || 2 * links.size !== axes.length ||
      counts.usedPanels !== summary.panels || counts.usedAxes !== summary.holes)
    throw new JointModelError('Не все панели или оси крепежа вошли в расчёт.');
  if (placements * (panels.length + axes.length + obstacles.length) > 1_000_000 ||
      panels.length * (panels.length - 1) / 2 > 1_000_000)
    throw new JointModelError('Превышен предел числа проверок крепежа и пар панелей.');
  return { projection, links, meshes, catalog, types, materials, members };
}

export type JointModel = ReturnType<typeof readJointModel>;

// По каждому общему FastID сравниваем ровно одну пару полных деревьев.
// Сохраняем порядок, исходный код типа и все байты сетки и рёбер.
export function sameJointEntries(a: JointModel, b: JointModel) {
  function same(x: NativeNode, y: NativeNode): boolean {
    const type = a.types.get(x);
    return type !== undefined && type === b.types.get(y) && x.name === y.name &&
      (Buffer.isBuffer(x.value) ? Buffer.isBuffer(y.value) && x.value.equals(y.value) : Object.is(x.value, y.value)) &&
      x.children.length === y.children.length && x.children.every((child, i) => same(child, y.children[i]));
  }
  const matches = new Set<number>();
  for (const id of new Set(b.links.values())) {
    const x = a.catalog.get(id), y = b.catalog.get(id);
    if (x && y && same(x, y)) matches.add(id);
  }
  return matches;
}
