import { createHash } from 'node:crypto';
import { readApprovalAnimations } from './b3d-approval-import.js';
import { framePoint, multiplyRotation, unitQuaternion } from './frames.js';
import { nativeChild, nativeContour, nativeFrame, nativeValue, readNativeApprovalModel, type NativeNode } from './native-artifact.js';
import type { Frame, Vec3 } from './spec.js';

export type Finding = { code: string; uid?: number; field?: string };
export const limit = 32;
type Axis = { start: Vec3; end: Vec3; projection?: { index: number; linked: boolean; hole: NativeNode } };
type Member = { node: NativeNode; parent?: number; world?: Frame; axes: Axis[] };
const children = (n: NativeNode, key: string) => n.children.filter(c => c.name === key);
const identifier = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
function number(n: NativeNode, key: string): number {
  const value = nativeValue(n, key);
  return typeof value === 'number' ? value : NaN;
}
const vector = (n: NativeNode, prefix: string) => ['X', 'Y', 'Z'].map(k => number(n, prefix + k)) as Vec3;
const transformKeys = ['X', 'Y', 'Z', 'Rx', 'Ry', 'Rz', 'Rw'];
// Положение физических деталей и их групп нельзя восстанавливать по умолчанию.
const positionedTypes = new Set([1004, 1005, 2001, 2004, 3001, 4001, 4002, 4004, 10000, 10001]);

function axis(hole: NativeNode, world: Frame | undefined, normalize: boolean): Axis | undefined {
  const start = vector(hole, ''), dir = vector(hole, 'Dir'), depth = nativeValue(hole, 'Depth');
  const length = Math.hypot(...dir);
  if (!world || !positive(depth) || !positive(nativeValue(hole, 'Radius')) ||
      ![...start, ...dir].every(Number.isFinite) || Math.abs(length - 1) > 1e-6) return;
  // В проекции длину задаёт Depth. Строгая сверка сохраняет исходные значения Dir.
  if (normalize) for (let i = 0; i < 3; i++) dir[i] /= length;
  const end: Vec3 = [start[0] + depth * dir[0], start[1] + depth * dir[1], start[2] + depth * dir[2]];
  const result = { start: framePoint(world, start), end: framePoint(world, end) };
  if ([...result.start, ...result.end].every(Number.isFinite)) return result;
}

// В списках штатно повторяются элементы. Вторая одноимённая секция или свойство
// неоднозначны, даже если просмотр смог использовать первое значение.
const repeatedItems = new Map([
  ['Model', 'Obj'], ['Objs', 'Obj'], ['Holes', 'Hole'], ['Butts', 'Butt'], ['Cuts', 'Cut'],
  ['Planes', 'Plane'], ['User', 'Var'], ['Plastics', 'Plastic'], ['Operations', ''], ['Opers', ''],
]);

// Одни и те же имена встречаются и у свойств, и у списков. Для дополнительных
// списков проверяем место и форму всех элементов, затем отдельно обходим их поля.
function knownList(path: string, node: NativeNode) {
  const items = node.children;
  if (node.value !== undefined) return false;
  if (path === 'Document/Undo/Operations//Props') {
    const ids = new Set(items.map(item => nativeValue(item, 'ID')));
    return ids.size === items.length && items.every(({ name, value, children: row }) =>
      name === 'Obj' && value === undefined && row.length === 2 && row[0].name === 'ID' && identifier(row[0].value) &&
      row[1].name === 'Val' && row.every(c => !c.children.length && !Buffer.isBuffer(c.value)));
  }
  if (path === 'Document/View/List') {
    const fields = ['Left', 'Right', 'Bottom', 'Top', 'DrawMode'];
    return items.every(({ name, value, children: row }) => name === 'View' && value === undefined &&
      (row.length === 6 || (row.length === 7 && row[5].name === 'Maximized' && typeof row[5].value === 'boolean')) &&
      fields.every((key, i) => row[i].name === key && Number.isFinite(row[i].value) && !row[i].children.length) &&
      row.at(-1)?.name === 'Camera' && row.at(-1)!.children.length > 0);
  }
  if (!items.every(item => item.name === '')) return false;
  if (/^Document\/FurnList\/F[1-9]\d*\/ParData\/Elements$/.test(path))
    return items.every(item => typeof item.value === 'string' && !item.children.length);
  if (/^(Header\/Article|Document\/Undo\/Operations\/\/(Opers\/\/)*Data)\/ExtraInfo\/Drawings\/Materials$/.test(path))
    return items.every(item => item.value === undefined && typeof nativeValue(item, 'Name') === 'string' &&
      item.children.every(c => !c.children.length &&
        (c.name === 'Name' || ((c.name === 'Drawing' || c.name === 'Specific') && typeof c.value === 'boolean'))));
  if (/^Document\/(Model\/Obj|Undo\/Operations\/\/(Opers\/\/)*Data)(\/Objs\/Obj)*\/ClipPlanes$/.test(path))
    return items.every(item => item.value === undefined && item.children.length === 4 &&
      item.children.every((c, i) => c.name === 'xyzd'[i] && Number.isFinite(c.value) && !c.children.length));
  return false;
}

export function readApproval(bytes: Buffer, purpose: 'comparison' | 'measurement' | 'projection' = 'comparison',
  groupFrames?: ReadonlyMap<number, Frame>, valueTypes?: WeakMap<NativeNode, number>) {
  let duplicates = 0, misplaced = 0, animationCount = 0;
  const tree = { valid: true, panels: 0 };
  function checkSection(node: NativeNode, parent = '') {
    if (node.name === 'Anim') animationCount++;
    if (purpose === 'projection' && node.name === 'Hole' && node.children.length > 64)
      throw new Error('Превышен предел числа полей одного отверстия B3D.');
    const path = parent + node.name.replaceAll('/', '%2F');
    // Считаем и панели без UID, которые не попадут в карту размещений.
    // Справка возможна только при однозначном составе дерева Model.
    if (purpose !== 'comparison' && (path === 'Document/Model' || parent.startsWith('Document/Model/'))) {
      if (node.name === 'Obj') {
        const type = nativeValue(node, 'Type');
        if (!/^Document\/Model\/(Obj\/Objs\/)*Obj$/.test(path) || !identifier(type) ||
            nativeChild(node, 'Type')?.children.length || node.value !== undefined) tree.valid = false;
        if (type === 4002) tree.panels++;
      }
      if ((node.name === 'Model' || node.name === 'Objs') &&
          (node.value !== undefined || node.children.some(child => child.name !== 'Obj'))) tree.valid = false;
    }
    if (!node.children.length) return;
    const seen = new Set<string>();
    let repeats = 0;
    for (const child of node.children) {
      if (seen.has(child.name) && repeatedItems.get(node.name) !== child.name) repeats++;
      seen.add(child.name);
      if (child.name === 'Document' || child.name === 'Header' ||
          ((child.name === 'Model' || child.name === 'FurnList') && node.name !== 'Document')) misplaced++;
      checkSection(child, path + '/');
    }
    if (repeats && !knownList(path, node)) duplicates += repeats;
  }
  const tags = valueTypes ?? new WeakMap<NativeNode, number>();
  const { model, profile, furnitureList, trailing } = readNativeApprovalModel(bytes, checkSection, false, tags);
  // В одиночном модуле эскиза 1005 проверяем и отсутствие обязательного Anim.
  // У старых статических сборок в корне дополнительно стоят установки 3001.
  const animations = profile === '10.13' && purpose !== 'comparison' && (animationCount || model.children.length === 1)
    ? readApprovalAnimations(model, tags)?.animations : undefined;
  if (animations && animations.size !== animationCount) tree.valid = false;
  const members = new Map<number, Member>(), catalog = new Map<number, NativeNode>();
  const drills = new Map<number, NativeNode[]>(), ambiguous = new Set<number>();
  const findings: Finding[] = [], rows: [number, ...unknown[]][] = [];
  const summary = { profile, objects: 0, panels: 0, butts: 0, cuts: 0, placements: 0, holes: 0, ownHoles: 0,
    holeOwners: 0, worldAxes: 0, catalogEntries: 0, catalogHoles: 0, unresolved: 0, emptyPlacements: 0,
    panelSegments: 0, cutSegments: 0, bodySegments: 0, zeroThicknessButts: 0,
    missingTransforms: 0, profiledHoles: 0, unknownModes: 0, issues: 0,
    duplicates, misplaced, trailingBytes: trailing?.length ?? 0, panelHolesConfirmed: false, physicalDrillingConfirmed: false };
  function incomplete(field: string, uid?: number) {
    summary.issues++;
    if (findings.length < limit) findings.push({ code: 'B3D_INCOMPLETE', field, uid });
  }
  function list(n: NativeNode, key: string, item: string, uid?: number) {
    const groups = children(n, key);
    if (groups.length > 1 || groups.some(g => g.value !== undefined || g.children.some(c => c.name !== item)))
      incomplete(key, uid);
    return groups.flatMap(g => children(g, item));
  }
  function validateMesh(n: NativeNode, uid?: number) {
    for (const key of ['TriData', 'Edges']) {
      const value = nativeValue(n, key);
      if (nativeChild(n, key) && (!Buffer.isBuffer(value) || value.length < 4)) incomplete(key, uid);
    }
  }
  function segmentCount(n: NativeNode, key: string, uid: number, allowEmpty = false) {
    const data = nativeValue(n, key);
    if (children(n, key).length === 1) {
      // Для некоторых обработок вторая кривая записана явным пустым списком.
      if (allowEmpty && Buffer.isBuffer(data) && data.length === 4 && !data.readUInt32LE()) return 0;
      try { return nativeContour(n, key, 100_000).length; } catch { /* Отмечаем неполноту ниже. */ }
    }
    incomplete(key, uid);
    return 0;
  }
  if (trailing) incomplete('TrailingBytes');
  if (duplicates) incomplete('DuplicateField');
  if (misplaced) incomplete('MisplacedSection');
  // Для габарита панели без крепежа каталог не требуется. Ссылку без каталога ниже отклоняет FastID.
  if ((!furnitureList && purpose === 'comparison') || furnitureList?.value !== undefined) incomplete('FurnList');
  for (const entry of furnitureList?.children ?? []) {
    summary.catalogEntries++;
    const id = nativeValue(entry, 'FastID');
    if (!identifier(id) || children(entry, 'FastID').length !== 1 || catalog.has(id) || entry.name !== 'F' + id) {
      incomplete('FastID');
      if (identifier(id)) ambiguous.add(id);
      continue;
    }
    const holes = list(entry, 'Holes', 'Hole');
    summary.catalogHoles += holes.length;
    validateMesh(entry);
    catalog.set(id, entry);
    drills.set(id, holes);
  }
  function visit(node: NativeNode, parent?: number) {
    const uid = nativeValue(node, 'ID'), type = nativeValue(node, 'Type');
    summary.objects++;
    if (identifier(uid) && members.has(uid)) tree.valid = false;
    if (!identifier(uid) || members.has(uid) || children(node, 'ID').length !== 1) return incomplete('ID');
    if (!identifier(type) || children(node, 'Type').length !== 1) incomplete('Type', uid);
    // Только для повторной проекции. Временная копия узла проходит те же проверки
    // положения и видимости, что и запись в файле. Исходное дерево не меняется.
    const added = purpose === 'projection' && groupFrames?.get(uid);
    if (added) {
      if (nativeChild(node, 'Trans') || typeof type !== 'number' || ![1004, 1005, 4001, 4004].includes(type))
        throw new Error('Недопустимая замена положения B3D.');
      const values = [...added.origin, ...added.rotation];
      const fields = transformKeys.map((name, i) => ({ name, value: values[i], children: [] }));
      node = { ...node, children: [...node.children, { name: 'Trans', value: undefined, children: fields }] };
    }
    const outer = parent === undefined ? undefined : members.get(parent)?.world;
    const trans = nativeChild(node, 'Trans');
    let world: Frame | undefined;
    if ((!trans && typeof type === 'number' && positionedTypes.has(type)) ||
        (trans && (children(node, 'Trans').length !== 1 || trans.value !== undefined ||
        trans.children.length !== transformKeys.length || trans.children.some(c => c.children.length) ||
        transformKeys.some(k => children(trans, k).length !== 1 || !Number.isFinite(nativeValue(trans, k)))))) {
      summary.missingTransforms++;
      incomplete('Trans', uid);
    } else if (nativeValue(node, 'Symmetrize') || nativeValue(node, 'Symmetrized')) incomplete('Symmetrize', uid);
    else {
      try {
        const local = nativeFrame(node);
        if (purpose === 'projection') local.rotation = unitQuaternion(local.rotation, 'Trans');
        if (parent === undefined) world = local;
        else if (outer) world = { origin: framePoint(outer, local.origin), rotation: multiplyRotation(outer.rotation, local.rotation) };
      } catch { incomplete('Trans', uid); }
    }
    const axes: Axis[] = [];
    members.set(uid, { node, parent, world, axes });
    validateMesh(node, uid);
    const panel = type === 4002;
    const edging = panel ? list(node, 'Butts', 'Butt', uid) : [], butts = edging.length;
    const operations = panel ? list(node, 'Cuts', 'Cut', uid) : [], cuts = operations.length;
    if (panel) {
      summary.panels++;
      summary.butts += butts;
      summary.cuts += cuts;
      const mat = nativeValue(node, 'Mat');
      if (typeof mat !== 'string' || !mat.trim() || children(node, 'Mat').length !== 1) incomplete('Mat', uid);
      if (!positive(nativeValue(node, 'Thick'))) incomplete('Thick', uid);
      summary.panelSegments += segmentCount(node, 'Contour', uid);
      if (nativeChild(node, 'BentContour')) summary.panelSegments += segmentCount(node, 'BentContour', uid);
      for (const edge of edging) {
        const name = nativeValue(edge, 'Mat'), thickness = nativeValue(edge, 'Thick');
        // Даже совпадение траектории выборки с торцом не устанавливает назначение такой записи.
        if (thickness === 0) {
          summary.zeroThicknessButts++;
          incomplete('ZeroThicknessButt', uid);
        } else if (!positive(thickness)) incomplete('Butts', uid);
        if (typeof name !== 'string' || !name.trim() || !Number.isInteger(nativeValue(edge, 'Elem'))) incomplete('Butts', uid);
      }
      for (const cut of operations) {
        const parts = segmentCount(cut, 'Contour', uid, true) + segmentCount(cut, 'Trajectory', uid, true);
        summary.cutSegments += parts;
        if (!parts) incomplete('Cuts', uid);
      }
    } else if (type === 2001 || type === 2004) {
      summary.bodySegments += segmentCount(node, 'Contour', uid);
      if (type === 2001) summary.bodySegments += segmentCount(node, 'Trajectory', uid);
    }
    const own = list(node, 'Holes', 'Hole', uid);
    summary.ownHoles += own.length;
    let linked: NativeNode[] = [];
    if (type === 3001) {
      summary.placements++;
      const id = nativeValue(node, 'FastID');
      if (!identifier(id) || children(node, 'FastID').length !== 1 || ambiguous.has(id) || !catalog.has(id)) {
        summary.unresolved++;
        incomplete('FastID', uid);
      } else {
        linked = drills.get(id)!;
        const mesh = nativeValue(catalog.get(id), 'TriData');
        if (!linked.length && !own.length && !(Buffer.isBuffer(mesh) && mesh.length >= 4 && mesh.readUInt32LE() > 0)) {
          summary.emptyPlacements++;
          incomplete('EmptyPlacement', uid);
        }
      }
    } else if (nativeChild(node, 'FastID')) incomplete('FastID', uid);
    if (own.length || linked.length) summary.holeOwners++;
    summary.holes += own.length + linked.length;
    // Ограничиваем и раскрытие повторных ссылок, которое не входит в бюджет чтения узлов.
    if (purpose === 'projection' && (summary.objects > 20_000 || summary.holes > 20_000))
      throw new Error('Превышен предел числа объектов или осей B3D.');
    if (summary.holes > 500_000) throw new Error('В B3D слишком много размещённых отверстий.');
    // Снимок хранит диаметр и локальную ось владельца. Текст материала остаётся только во входе хеша.
    const material = nativeValue(node, 'Mat');
    const definitions: number[][] = [];
    rows.push([uid, Number(panel), butts, cuts, own.length + linked.length, parent ?? null, panel ? number(node, 'Thick') : null,
      panel && typeof material === 'string' ? material : null, definitions]);
    for (const hole of [...own, ...linked]) {
      definitions.push([number(hole, 'Radius') * 2, number(hole, 'Depth'), number(hole, 'DrillMode'),
        ...vector(hole, ''), ...vector(hole, 'Dir')]);
      const mode = nativeValue(hole, 'DrillMode');
      if (mode !== 1 && mode !== 2) {
        summary.unknownModes++;
        incomplete('DrillMode', uid);
      }
      if (nativeChild(hole, 'Contour')) {
        summary.profiledHoles++;
        incomplete('HoleContour', uid);
      }
      const line = axis(hole, world, purpose === 'projection');
      if (!line || new Set(hole.children.map(x => x.name)).size !== hole.children.length) incomplete('Hole', uid);
      else {
        // Нумерацию задают все исходные определения, включая пропущенные.
        if (purpose === 'projection') line.projection = { index: definitions.length - 1, linked: definitions.length > own.length, hole };
        axes.push(line);
        summary.worldAxes++;
      }
    }
    for (const child of list(node, 'Objs', 'Obj', uid)) visit(child, uid);
  }
  if (model.value !== undefined || model.children.some(n => n.name !== 'Obj')) incomplete('Model');
  for (const root of children(model, 'Obj')) visit(root);
  if (!summary.panels) incomplete('Panels');
  if (purpose === 'comparison') {
    if (!summary.placements) incomplete('Placements');
    if (!summary.holes) incomplete('Holes');
  }
  const identity = createHash('sha256').update(JSON.stringify(rows.sort((a, b) => a[0] - b[0]))).digest('hex');
  return { members, catalog, summary, findings, identity, trailing, tree, animations };
}
