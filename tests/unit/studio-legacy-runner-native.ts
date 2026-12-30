import { encodeTree, fileView, readTree, requireAssembly as ensure, type Tags } from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import { field, transformKeys } from '../../packages/web-model/src/approval-b3d-assembly-layout.js';
import { matches, near, numberOf, readMount, readRunnerSample } from '../../packages/web-model/src/approval-b3d-runner-sample.js';
import type { Box, Leaf, RunnerAssemblyInput } from '../../packages/web-model/src/approval-b3d-runner-types.js';
import { framePoint, identity, multiplyRotation } from '../../packages/web-model/src/frames.js';
import { nativeChild, nativeContour, nativeFrame, nativeProperties, nativeValue, type NativeNode } from '../../packages/web-model/src/native-artifact.js';
import type { Frame, Vec3 } from '../../packages/web-model/src/spec.js';

export type StudioRunnerMount = {
  motionId: string;
  leftSupportId: string;
  rightSupportId: string;
  rearId: string;
};
type Input = Pick<RunnerAssemblyInput, 'base' | 'sample' | 'manifest' | 'ref'> & {
  maker: string;
  article: string;
  mounts: readonly StudioRunnerMount[];
};
const objects = (n: NativeNode) => field(n, 'Objs').children;
const uid = (n: NativeNode) => numberOf(n, 'ID');
const mirrored: Frame['rotation'] = [0, 1, 0, 0];
const axes = ['x', 'y', 'z'];

function copy(n: NativeNode, from: Tags, to: Tags): NativeNode {
  const dst = { ...n, children: n.children.map(c => copy(c, from, to)) };
  to.set(dst, from.get(n)!);
  return dst;
}

function box(n: NativeNode, normal: 0 | 2): Box {
  ensure(numberOf(n, 'Type') === 4002);
  const frame = nativeFrame(n);
  const t = numberOf(n, 'Thick');
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const segments = nativeContour(n, 'Contour', 4);
  ensure(t > 0 && segments.length === 4);
  for (const edge of segments) {
    ensure(edge.type === 'line');
    for (const p of [edge.start, edge.end]) for (const depth of [0, t]) {
      framePoint(frame, [...p, depth]).forEach((value, i) => {
        min[i] = Math.min(min[i], value);
        max[i] = Math.max(max[i], value);
      });
    }
  }
  ensure(near(max[normal] - min[normal], t));
  return { min, max };
}

function prepare(input: Input) {
  const { base, mounts, ref, manifest: { application: a } } = input;
  ensure(input.maker.trim() && input.article.trim() && input.maker.length <= 48 && input.article.length <= 48);
  ensure(mounts.length && mounts.length * ref.triangles <= 800_000 &&
    new Set(mounts.map(m => m.motionId)).size === mounts.length);
  const sample = readRunnerSample(input);
  let nodes = 0, bytes = 0;
  function size(n: NativeNode) {
    nodes++;
    if (Buffer.isBuffer(n.value)) bytes += n.value.length;
    n.children.forEach(size);
  }
  size(sample.root);
  sample.entries.forEach(size);
  ensure(nodes * mounts.length < 200_000 && bytes * mounts.length < 96 * 1024 * 1024);
  const tree = readTree(fileView(base));
  const root = field(tree.document, 'Model').children;
  const catalog = field(tree.document, 'FurnList').children;
  ensure(root.length && catalog.length === 0 && nativeValue(tree.document, 'VersionMajor') === 10);
  const groups = new Map<string, { drawer: NativeNode; host: NativeNode }>();
  const panels = new Map<string, { node: NativeNode; slide?: string }>();
  const ids = new Set<number>();
  let next = 255;
  function scan(node: NativeNode, host: NativeNode, slide?: string, moving = false) {
    const id = uid(node), type = numberOf(node, 'Type');
    ensure(Number.isSafeInteger(id) && id > 0 && !ids.has(id));
    ids.add(id);
    next = Math.max(id, next);
    const props = nativeProperties(node);
    const anim = nativeChild(node, 'Anim');
    ensure(!props.has('PERO_RUNNER_STAGE'));
    if (type === 1005 || type === 4001) {
      const frame = nativeFrame(node);
      ensure(matches(frame.origin, [0, 0, 0]) && matches(frame.rotation, identity));
      if (anim) {
        const key = props.get('PERO_GROUP_ID');
        ensure(key && !groups.has(key) && !moving);
        if (numberOf(anim, 'AnimType') === 2) {
          groups.set(key, { drawer: node, host });
          slide = key;
        }
      }
      objects(node).forEach(c => scan(c, host, slide, moving || !!anim));
    } else {
      ensure(!anim && (type === 4002 || type === 2001 || type === 2004));
      const key = props.get(type === 4002 ? 'PERO_PANEL_ID' : 'PERO_SOLID_ID');
      ensure(key && !panels.has(key));
      panels.set(key, {node, slide: moving ? slide ?? '' : undefined});
    }
  }
  root.forEach(node => scan(node, node));
  ensure(next + mounts.length * (ref.objects + ref.entries) <= 0x7fff_ffff);
  function panel(id: string, slide?: string) {
    const p = panels.get(id);
    ensure(p && p.slide === slide);
    return box(p.node, slide ? 2 : 0);
  }
  const plan = mounts.map(({ motionId, leftSupportId, rightSupportId, rearId }) => {
    const group = groups.get(motionId);
    ensure(group);
    const { drawer, host } = group;
    const anim = field(drawer, 'Anim');
    const start = field(anim, 'AxisStart'), end = field(anim, 'AxisEnd');
    ensure(matches(axes.map(k => numberOf(end, k) - numberOf(start, k)), [0, 0, -ref.travelMm]));
    const left = panel(leftSupportId), right = panel(rightSupportId), rear = panel(rearId, motionId);
    // В нативном файле студии X отражён, Z направлен внутрь. Для системы образца
    // это поворот на 180° вокруг Y. Растягивать сетки по ширине нельзя.
    const x = left.min[0], y = rear.min[1] - a.riseMm, z = left.min[2];
    const width = x - right.max[0];
    ensure(width > ref.minWidthExclusiveMm && near(right.min[2], z) &&
      near(rear.max[0], x - a.wallMm - a.gapMm) && near(rear.min[0], right.max[0] + a.wallMm + a.gapMm) &&
      near(rear.max[2], z + ref.boxDepthMm - a.facadeOffsetZMm) && near(rear.max[2] - rear.min[2], a.wallMm));
    const origin: Vec3 = [x, y, z];
    return { drawer, host, motionId, origin, width, left, right, rear };
  });
  return { tree, sample, plan, catalog, ids, allocate: () => ++next };
}

function locate(node: NativeNode, origin: Vec3) {
  const transform = field(node, 'Trans');
  [...origin, ...mirrored].forEach((v, i) => { field(transform, transformKeys[i]).value = v; });
}

const warning = 'Пробная сборка. Монтаж и присадка не подтверждены. В производство не передавать.';

function sideLabel(side: 'left' | 'right') {
  return side === 'left' ? 'слева' : 'справа';
}

// Сторона артикула задана в системе образца. Поворот вокруг Y переводит её
// в отражённые координаты БАЗИСа без перестановки левой и правой детали.
function partLabel(leaf: Leaf) {
  const names: Record<string, string> = {
    fixedRail: 'Неподвижный профиль', damper: 'Доводчик', aux1: 'Разметка профиля 1', aux2: 'Разметка профиля 2',
    supportNear: 'Передняя ось крепления к опоре', supportFar: 'Задняя ось крепления к опоре',
    middleRail: 'Промежуточный профиль', drawerRail: 'Профиль ящика', damperHook: 'Зацеп доводчика',
    insert: 'Вставка', adjuster: 'Регулятор', rearHook: 'Задний зацеп', clip: 'Передняя клипса',
    rearAxis: 'Ось заднего зацепа',
  };
  ensure(Object.hasOwn(names, leaf.role));
  return names[leaf.role] + ' ' + sideLabel(leaf.side);
}

function axisLabel(ref: Input['ref'], fastId: number) {
  const axis = ref.nodes.find(l => l.type === 3001 && l.fastId === fastId);
  ensure(axis && axis.type === 3001);
  const title = axis.target === 'rear' ? 'Ось заднего зацепа' : 'Ось крепления профиля к опоре';
  return title + ' ' + sideLabel(axis.side);
}

function runnerTags(node: NativeNode, tags: Tags, motionId: string, role: string, article: string) {
  function add(name: string, children: NativeNode[], value?: string): NativeNode {
    const n = { name, children, value };
    tags.set(n, value === undefined ? 0 : 6);
    return n;
  }
  const properties = { PERO_RUNNER_PARENT: motionId, PERO_RUNNER_STAGE: role, PERO_RUNNER_ARTICLE: article,
    PERO_RUNNER_STATUS: warning };
  field(node, 'Params').children.push(add('User', Object.entries(properties).map(([k, v]) =>
    add('Var', [add('Name', [], k), add('Value', [], v)]))));
}

type Plan = ReturnType<typeof prepare>;
function build(input: Input, {tree, sample, plan, catalog, allocate}: Plan) {
  const { manifest, ref, maker, article } = input;
  const clone = (n: NativeNode) => copy(n, sample.tags, tree.tags);
  const mappings = plan.map(({ drawer, host, motionId, origin, width }) => {
    const ids = new Map<number, number>();
    const keys = new Map<number, number>();
    for (const [k, original] of sample.entries) {
      const entry = clone(original), key = allocate();
      keys.set(k, key);
      entry.name = 'F' + key;
      field(entry, 'Name').value = axisLabel(ref, k);
      field(entry, 'FastID').value = key;
      catalog.push(entry);
    }
    const groupNodes = new Map<string, NativeNode>();
    function visit(n: NativeNode) {
      const id = uid(n), key = allocate();
      field(n, 'ID').value = key;
      ids.set(id, key);
      const group = manifest.groups.find(g => g.id === id);
      if (group) {
        groupNodes.set(group.role, n);
        runnerTags(n, tree.tags, motionId, group.role, article);
        objects(n).forEach(visit);
      } else {
        const leaf = ref.nodes.find(l => l.id === id)!;
        field(n, 'Name').value = partLabel(leaf);
        const t = field(n, 'Trans');
        if (leaf.side === 'right') field(t, 'X').value = leaf.origin[0] + width - manifest.frame.referenceWidthMm;
        if (manifest.application.adjustOnlyIds.includes(id))
          field(t, 'Z').value = leaf.origin[2] + manifest.application.clipAdjustmentZMm;
        if (leaf.type === 3001) field(n, 'FastID').value = keys.get(leaf.fastId)!;
      }
    }
    const assembly = clone(sample.root);
    visit(assembly);
    const inner = groupNodes.get('drawer')!, middle = groupNodes.get('middle')!;
    const label = maker + ' ' + article;
    field(assembly, 'Name').value = 'Пробная сборка ' + label;
    field(groupNodes.get('fixed')!, 'Name').value = 'Неподвижные профили';
    field(middle, 'Name').value = 'Промежуточные профили';
    field(inner, 'Name').value = label + ' (подвижные профили)';
    locate(assembly, origin);
    locate(inner, origin);
    // Переносим внутренние профили вместе с зацепами и клипсами в группу ящика.
    // Ящик получает полный ход от своего Anim, а не сумму двух независимых щелчков.
    objects(middle).splice(objects(middle).indexOf(inner), 1);
    inner.children = inner.children.filter(c => c.name !== 'Anim');
    // Суммарный ход промежуточного профиля равен полному ходу минус
    // относительное перемещение внутренней ступени. Относительная ось
    // в локальной системе образца имеет противоположный знак.
    objects(assembly).splice(objects(assembly).indexOf(middle), 1);
    field(field(field(middle, 'Anim'), 'AxisEnd'), 'z').value = -ref.innerMm;
    objects(inner).push(middle);
    objects(host).push(assembly);
    objects(drawer).push(inner);
    return { ids, keys };
  });
  return { mappings, b3d: encodeTree(tree) };
}

function same(a: NativeNode, b: NativeNode, from: Tags, to: Tags) {
  ensure(a.name === b.name && from.get(a) === to.get(b) && a.children.length === b.children.length &&
    (Buffer.isBuffer(a.value) ? Buffer.isBuffer(b.value) && a.value.equals(b.value) : Object.is(a.value, b.value)));
  a.children.forEach((c, i) => same(c, b.children[i], from, to));
}

type Mapping = ReturnType<typeof build>['mappings'][number];
type Anchor = Plan['plan'][number];

function checkHole(target: Box, side: 'leftSupport' | 'rightSupport' | 'rear', hole: ReturnType<typeof readMount>) {
  const {start, end, diameter, depth} = hole;
  const axis = side === 'rear' ? 2 : 0;
  const positive = side === 'leftSupport';
  const face = positive ? target.min[axis] : target.max[axis];
  ensure(near(start[axis], face) && near(end[axis], face + (positive ? depth : -depth)) &&
    depth < target.max[axis] - target.min[axis]);
  for (let k = 0; k < 3; k++) if (k !== axis) {
    ensure(near(start[k], end[k]) && start[k] - diameter / 2 >= target.min[k] &&
      start[k] + diameter / 2 <= target.max[k]);
  }
}

// Вычисления опираются на повторно разобранный файл. Результат сдвига
// каждой ступени проверяем в системе БАЗИСа независимо от вложенности.
function measure(input: Input, anchor: Anchor, mapping: Mapping, entries: Map<number, NativeNode>,
    stationary: NativeNode, sliding: NativeNode, slideVector: Vec3) {
  const {ref, manifest} = input;
  const {motionId, origin, width, left, right, rear, drawer} = anchor;
  const holder = {leftSupport: left, rightSupport: right, rear};
  const sourceIds = new Map(Array.from(mapping.ids, ([from, to]) => [to, from]));
  const leaves = {fixed: [] as number[], middle: [] as number[], drawer: [] as number[]};
  const axesFound: {id: number; target: string; start: Vec3; end: Vec3; depth: number; diameter: number}[] = [];
  let middleGroupId = 0;
  function walk(n: NativeNode, parent: Frame, offset: Vec3) {
    const id = uid(n), original = sourceIds.get(id);
    ensure(original !== undefined && sourceIds.delete(id));
    const local = nativeFrame(n);
    const world: Frame = {origin: framePoint(parent, local.origin), rotation: multiplyRotation(parent.rotation, local.rotation)};
    const anim = nativeChild(n, 'Anim');
    const group = manifest.groups.find(g => g.id === original);
    if (group) {
      const props = nativeProperties(n);
      ensure(props.get('PERO_RUNNER_PARENT') === motionId && props.get('PERO_RUNNER_STAGE') === group.role &&
        props.get('PERO_RUNNER_ARTICLE') === input.article && props.get('PERO_RUNNER_STATUS') === warning);
      if (group.role === 'middle') {
        ensure(anim && numberOf(anim, 'AnimType') === 2);
        middleGroupId = id;
        const point = (k: string) => framePoint(world, axes.map(a => numberOf(field(anim, k), a)) as Vec3);
        const first = point('AxisStart'), last = point('AxisEnd');
        offset = offset.map((d, k) => d + last[k] - first[k]) as Vec3;
      } else ensure(!anim);
      objects(n).forEach(c => walk(c, world, offset));
      return;
    }
    const leaf = ref.nodes.find(l => l.id === original);
    ensure(leaf && leaf.type === numberOf(n, 'Type') && !anim);
    leaves[leaf.stage].push(id);
    const travel = leaf.stage === 'middle' ? ref.middleMm : leaf.stage === 'drawer' ? ref.travelMm : 0;
    const dx = leaf.side === 'right' ? width - manifest.frame.referenceWidthMm : 0;
    const dz = leaf.role === 'clip' || leaf.role === 'rearAxis' ? manifest.application.clipAdjustmentZMm : 0;
    const target = ([x, y, z]: Vec3): Vec3 => [origin[0] - x - dx, origin[1] + y, origin[2] - z - dz];
    ensure(matches(world.origin, target(leaf.origin)) && matches(world.rotation, multiplyRotation(mirrored, leaf.rotation)) &&
      matches(offset, [0, 0, -travel]));
    if (leaf.type === 3001) {
      const key = numberOf(n, 'FastID'), entry = entries.get(key);
      ensure(entry && key === mapping.keys.get(leaf.fastId));
      const hole = readMount(world, entry);
      ensure(matches(hole.start, target(leaf.entry)) && matches(hole.end, target(leaf.end)) &&
        hole.depth === leaf.depth && hole.diameter === leaf.diameter);
      checkHole(holder[leaf.target], leaf.target, hole);
      axesFound.push({id, target: leaf.target, ...hole});
    }
  }
  const frame: Frame = {origin: [0, 0, 0], rotation: identity};
  walk(stationary, frame, [0, 0, 0]);
  walk(sliding, frame, slideVector);
  ensure(!sourceIds.size && middleGroupId > 0 && axesFound.length === 6);
  return {motionId, middleMm: ref.middleMm, travelMm: ref.travelMm, fixedIds: leaves.fixed,
    middleIds: leaves.middle, drawerIds: leaves.drawer, middleGroupId, drawerGroupId: uid(drawer), axes: axesFound};
}

function verify(input: Input, {tree, plan, sample, ids}: Plan, mappings: Mapping[], bytes: Buffer) {
  const output = readTree(fileView(bytes));
  same(tree.header, output.header, tree.tags, output.tags);
  same(tree.document, output.document, tree.tags, output.tags);
  const catalog = field(output.document, 'FurnList').children;
  const entries = new Map<number, NativeNode>();
  const fresh = (id: number) => {
    ensure(Number.isSafeInteger(id) && id > 0 && !ids.has(id));
    ids.add(id);
  };
  for (const entry of catalog) {
    const key = numberOf(entry, 'FastID');
    fresh(key);
    ensure(entry.name === 'F' + key);
    entries.set(key, entry);
  }
  ensure(entries.size === plan.length * sample.entries.size);
  const source = new Map<number, NativeNode>();
  function collect(node: NativeNode) {
    source.set(uid(node), node);
    nativeChild(node, 'Objs')?.children.forEach(collect);
  }
  collect(sample.root);
  const old = new Map<number, NativeNode>(), inserted = new Map<number, NativeNode>();
  const parents = new Map<number, number>();
  function detach(node: NativeNode) {
    old.set(uid(node), node);
    const list = nativeChild(node, 'Objs');
    if (!list) return;
    list.children = list.children.filter(child => {
      if (!nativeProperties(child).has('PERO_RUNNER_STAGE')) {
        detach(child);
        return true;
      }
      parents.set(uid(child), uid(node));
      const attach = (n: NativeNode) => {
        fresh(uid(n));
        inserted.set(uid(n), n);
        nativeChild(n, 'Objs')?.children.forEach(attach);
      };
      attach(child);
      return false;
    });
  }
  field(output.document, 'Model').children.forEach(detach);
  // Сопоставление на уровне полей и кодов типов. Сохранены даже цвет,
  // открывание распашных дверей, артикулы и исходный порядок деталей.
  catalog.length = 0;
  const base = readTree(fileView(input.base));
  same(base.header, output.header, base.tags, output.tags);
  same(base.document, output.document, base.tags, output.tags);
  const stages = plan.map((anchor, i) => {
    const mapping = mappings[i];
    for (const [k, original] of sample.entries) {
      const actual = entries.get(mapping.keys.get(k)!)!;
      const normalized = copy(actual, output.tags, output.tags);
      ensure(nativeValue(actual, 'Name') === axisLabel(input.ref, k));
      normalized.name = original.name;
      field(normalized, 'Name').value = nativeValue(original, 'Name');
      field(normalized, 'FastID').value = k;
      same(original, normalized, sample.tags, output.tags);
    }
    for (const leaf of input.ref.nodes) {
      const from = source.get(leaf.id)!, to = inserted.get(mapping.ids.get(leaf.id)!)!;
      const normalized = copy(to, output.tags, output.tags);
      ensure(nativeValue(to, 'Name') === partLabel(leaf));
      field(normalized, 'Name').value = nativeValue(from, 'Name');
      field(normalized, 'ID').value = leaf.id;
      if (leaf.type === 3001) field(normalized, 'FastID').value = leaf.fastId;
      for (const k of ['X', 'Z'])
        field(field(normalized, 'Trans'), k).value = numberOf(field(from, 'Trans'), k);
      same(from, normalized, sample.tags, output.tags);
    }
    const group = (role: 'root' | 'drawer') => inserted.get(mapping.ids.get(input.manifest.groups.find(g => g.role === role)!.id)!)!;
    ensure(parents.get(uid(group('root'))) === uid(anchor.host) &&
      parents.get(uid(group('drawer'))) === uid(anchor.drawer));
    const anim = field(old.get(uid(anchor.drawer))!, 'Anim');
    const delta = axes.map(k => numberOf(field(anim, 'AxisEnd'), k) - numberOf(field(anim, 'AxisStart'), k)) as Vec3;
    return measure(input, anchor, mapping, entries, group('root'), group('drawer'), delta);
  });
  const drawers = stages.length;
  return {bytes: bytes.length, drawers, meshes: drawers * 18, runnerAxes: drawers * 6, stages};
}

/** Для внутренней проверки файла до нативного сохранения. Для повторной
 * записи самим БАЗИСом нужен отдельный учёт нормализации полей. */
export function verifyStudioRunners(input: Input, b3d: Buffer) {
  const plan = prepare(input);
  const {mappings} = build(input, plan);
  return verify(input, plan, mappings, b3d);
}

/** Сервер вызывает после сверки геометрии и выбора пары в закрытом каталоге.
 * Примерка остаётся отдельной от редактируемой редакции и выпуска в цех. */
export function installStudioRunners(input: Input) {
  const plan = prepare(input);
  const {mappings, b3d} = build(input, plan);
  return {b3d, ...verify(input, plan, mappings, b3d)};
}
