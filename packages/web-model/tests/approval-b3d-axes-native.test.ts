import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'vitest';
import { makeCatalogMeshB3dFixture } from '../../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { projectApprovalAxes, projectNativeApprovalAxes as project } from '../src/approval-b3d-axes.js';
import { assertNativeFramesRightHanded } from '../src/approval-b3d-axes-native.js';
import { readApproval } from '../src/approval-b3d-model.js';
import { nativeChild, type NativeNode } from '../src/native-artifact.js';

const node = (name: string, value?: NativeNode['value'], ...children: NativeNode[]): NativeNode => ({ name, value, children });
const point = (X: number, Y: number, Z: number, Rx: number, Rz: number) => node('Trans', undefined,
  ...Object.entries({ X, Y, Z, Rx, Ry: 0, Rz, Rw: Math.SQRT1_2 }).map(([key, n]) => node(key, n)));

function example(explicit = false, change?: (part: NativeNode, fitting: NativeNode, nested: NativeNode, entry: NativeNode) => void) {
  const bytes: Buffer = makeCatalogMeshB3dFixture({
    root: true, rectangular: true,
    edit(model: NativeNode, catalog: NativeNode) {
      const [part, fitting] = model.children;
      const nested = node('Obj', undefined, node('ID', 2), node('Type', 1005), node('Objs', undefined, part, fitting));
      if (explicit) nested.children.push(point(20, 10, 5, Math.SQRT1_2, 0));
      change?.(part, fitting, nested, catalog.children[0]);
      model.children = [node('Obj', undefined, node('ID', 1), node('Type', 4001),
        point(100, 200, 300, 0, Math.SQRT1_2), node('Objs', undefined, nested))];
    },
  });
  const frame = () => ({ origin_global: [90, 220, 305], x_global: [0, 1, 0], y_global: [0, 0, 1], z_global: [1, 0, 0] });
  const common = { issues: [] as string[][], holes: [] as unknown[], bounds: { min: [0, 0, 0], max: [140, 80, 18] } };
  const group = { ...common, uid: 1, path: '0', parent_uid: null, parent_path: null, is_list: true, type: 'list',
    child_count: 1, is_fastener: false, position: [100, 200, 300],
    frame: { ...frame(), origin_global: [100, 200, 300], y_global: [-1, 0, 0], z_global: [0, 0, 1] } };
  const nested = { ...group, uid: 2, path: '0/0', parent_path: '0', parent_uid: 1, native_parent_uid: 1,
    child_count: 2, position: [20, 10, 5], frame: frame() };
  const part = { ...common, is_list: false, position: [0, 0, 0], parent_uid: 2, native_parent_uid: 2, parent_path: '0/0' };
  const corners = [[0, 0], [140, 0], [140, 80], [0, 80]];
  const panel = { ...part, uid: 400, path: '0/0/0', type: 'panel', frame: frame(), thickness: 18, material: 'Контрольная плита',
    cuts: [], butts: [], bent: false, holes: null, issues: [['Holes', 'unavailable']],
    contour: { min: [0, 0], max: [140, 80], width: 140, height: 80, elements: corners.map((start, index) =>
      ({ index, kind: 'line', start, end: corners[(index + 1) % 4], length: index % 2 ? 80 : 140 })) } };
  const hole = { index: 0, owner_uid: 702, owner_path: '0/0/1', diameter: 4, depth: 4, drill_mode_code: 2,
    position_local: [12, 8, 20], direction_local: [0, 0, -1], position_global: [110, 232, 313], direction_global: [-1, 0, 0] };
  const fitting = { ...part, uid: 702, path: '0/0/1', type: 'hole_owner', frame: frame(), holes: [hole] };
  const snapshot = { schema: 2, ok: true, units: 'mm', tree_complete: true, uid_complete: true, issues: [],
    capture: { sha256: createHash('sha256').update(bytes).digest('hex') }, objects: [group, nested, panel, fitting],
    root_count: 1, object_count: 4, panel_count: 1, cut_count: 0, butt_count: 0, hole_count: 1, hole_owner_count: 1,
    compound_fastener_count: 0 };
  return { bytes, snapshot, identity: readApproval(bytes).identity, group, nested, panel, fitting, hole };
}

it('добавляет положение группы в повёрнутой системе родителя без изменения исходной карты и байтов', () => {
  const { bytes, snapshot, identity } = example();
  const saved = Buffer.from(bytes), before = projectApprovalAxes(bytes);
  const { confirmedGroups, original, projection } = project(bytes, snapshot, identity);
  assert.equal(confirmedGroups, 1);
  assert.deepEqual(original, { usedPanels: 0, usedAxes: 0, crossings: 0, touches: 0, uncertain: 0, missed: 0 });
  assert.equal(projection.coverage, 'partial');
  assert.equal(projection.counts.crossings, 1);
  assert.deepEqual(projection.axes[0].start.map(Math.round), [110, 232, 313]);
  assert.deepEqual(projection.axes[0].end.map(Math.round), [106, 232, 313]);
  assert.deepEqual(projection.hits[0].entry.map(Math.round), [12, 8, 18]);
  assert.deepEqual(projection.hits[0].exit.map(Math.round), [12, 8, 16]);
  assert.deepEqual(bytes, saved);
  assert.deepEqual(projectApprovalAxes(bytes), before);
});

it('подтверждает ноль добавленных групп, не меняет ни одну записанную позу и не ставит полный охват', () => {
  const { bytes, snapshot, identity, nested } = example(true);
  const direct = projectApprovalAxes(bytes);
  nested.frame.origin_global[0] += 1e-8;
  const { projection, confirmedGroups } = project(bytes, snapshot, identity);
  assert.equal(confirmedGroups, 0);
  assert.deepEqual(projection, { ...direct, coverage: 'partial' });
});

const failures: Record<string, (sample: ReturnType<typeof example>) => void> = {
  'чужая копия': ({ snapshot }) => snapshot.capture.sha256 = 'f'.repeat(64),
  'другая идентичность': sample => sample.identity = '0'.repeat(64),
  'неполный снимок': ({ snapshot }) => snapshot.tree_complete = false,
  'неверный итог': ({ snapshot }) => snapshot.hole_count++,
  'подмена UID': ({ panel }) => panel.uid++,
  'неверный путь': ({ panel }) => panel.path = '0/0/1',
  'неверный владелец': ({ panel }) => panel.native_parent_uid++,
  'число потомков': ({ nested }) => nested.child_count--,
  'подмена класса': ({ panel }) => panel.type = 'object',
  'сдвиг вложенного узла': ({ nested }) => nested.frame.origin_global[0] += 0.000002,
  'неполная матрица': ({ panel }) => panel.frame.z_global.pop(),
  'зеркальное отражение': ({ nested }) => nested.frame.z_global[0] = -1,
  'вырождение': ({ fitting }) => fitting.frame.x_global = fitting.frame.y_global,
  'разворот записанной группы': ({ group }) => {
    group.frame.x_global[1] = -1;
    group.frame.y_global[0] = 1;
  },
  'ошибка чтения оси': ({ fitting }) => fitting.issues = [['Holes[0].Position', 'read_error']],
  'нет отверстия': ({ fitting }) => fitting.holes = [],
  'подмена толщины': ({ panel }) => panel.thickness += 1,
  'подмена материала': ({ panel }) => panel.material += '!',
  'изменённый контур': ({ panel }) => panel.contour.elements[0].start[0] += 0.001,
  'скрытая кривая': ({ panel }) => panel.contour.elements[1].kind = 'arc',
  'чужой владелец оси': ({ hole }) => hole.owner_uid++,
  'чужой путь оси': ({ hole }) => hole.owner_path = '0/0/0',
  'неверный индекс оси': ({ hole }) => hole.index++,
  'подмена диаметра': ({ hole }) => hole.diameter += 1e-9,
  'подмена глубины': ({ hole }) => hole.depth += 1,
  'подмена режима': ({ hole }) => hole.drill_mode_code--,
  'подмена локальной точки': ({ hole }) => hole.position_local[0] += 1e-8,
  'подмена локального направления': ({ hole }) => hole.direction_local[2] = 1,
  'подмена мировой точки': ({ hole }) => hole.position_global[1] += 0.01,
  'подмена мирового направления': ({ hole }) => hole.direction_global[0] = 1,
};
for (const [label, alter] of Object.entries(failures)) it('блокирует карту при нарушении — ' + label, () => {
  const sample = example();
  alter(sample);
  assert.throws(() => project(sample.bytes, sample.snapshot, sample.identity));
});

it('не восстанавливает частичный Trans, положения физических деталей и неподтверждённые определения', () => {
  const omit = (part: NativeNode) => { part.children = part.children.filter(c => c.name !== 'Trans'); };
  for (const edit of [
    omit, (_: NativeNode, fitting: NativeNode) => omit(fitting),
    (_: NativeNode, _f: NativeNode, group: NativeNode) => group.children.push(node('Trans', undefined, node('X', 20))),
    (part: NativeNode) => nativeChild(part, 'Trans')!.children.pop(),
    (part: NativeNode) => part.children.push(node('Symmetrize', true)),
    (part: NativeNode) => part.children.push(node('Vis', false)),
    (_: NativeNode, _f: NativeNode, _g: NativeNode, entry: NativeNode) =>
      nativeChild(entry, 'Holes')!.children[0].children.push(node('Contour', Buffer.alloc(4))),
  ]) {
    const { bytes, snapshot, identity } = example(false, edit);
    assert.throws(() => project(bytes, snapshot, identity));
  }
});

it('не добавляет служебной рамке положение и отказывает при недоказанном отсутствии геометрии', () => {
  for (const data of [undefined, node('Objs'), node('Holes'), node('TriData', Buffer.alloc(4)), node('Contour', Buffer.alloc(4))]) {
    const { bytes, snapshot, identity, nested } = example(false, (_part, _fitting, inner) => {
      const auxiliary = node('Obj', undefined, node('ID', 3), node('Type', 1001), node('Width', 100));
      if (data) auxiliary.children.push(data);
      nativeChild(inner, 'Objs')!.children.push(auxiliary);
    });
    nested.child_count++;
    snapshot.object_count++;
    const auxiliary = { ...snapshot.objects[3], uid: 3, type: 'object', path: '0/0/2', holes: [] };
    const complete = { ...snapshot, objects: [...snapshot.objects, auxiliary] };
    if (data) assert.throws(() => project(bytes, complete, identity));
    else assert.equal(project(bytes, complete, identity).confirmedGroups, 1);
  }
});

it('отказывает, если допуск координат скрывает смену категории пересечения по мировой оси снимка', () => {
  const { bytes, snapshot, identity, hole } = example();
  hole.direction_global[1] = 1e-7;
  assert.throws(() => project(bytes, snapshot, identity));
});

it('сохраняет прежние пары, обработанные панели, неопределённые участки и предупреждения', () => {
  const explicit = example(true, (part, _fitting, inner, entry) => {
    part.children.push(node('Plastics', undefined, node('Plastic')));
    nativeChild(nativeChild(entry, 'Holes')!.children[0], 'X')!.value = 1;
    nativeChild(inner, 'Objs')!.children.push(node('Obj', undefined, node('ID', 7), node('Type', 4004), node('Objs')));
  });
  const { snapshot, hole, nested } = explicit;
  hole.position_local[0] = 1;
  hole.position_global[1] = 221;
  nested.child_count++;
  const empty = { ...nested, uid: 7, path: '0/0/2', parent_path: '0/0', native_parent_uid: 2, parent_uid: 2,
    child_count: 0, position: [0, 0, 0] };
  const full = { ...snapshot, capture: explicit.snapshot.capture, object_count: 5, objects: [...snapshot.objects, empty] };
  const before = projectApprovalAxes(explicit.bytes);
  const { projection, confirmedGroups } = project(explicit.bytes, full, explicit.identity);
  assert.equal(confirmedGroups, 1);
  assert.equal(before.counts.uncertain, 1);
  assert.equal(before.panels[0].processed, true);
  assert.deepEqual(projection.panels, before.panels);
  assert.deepEqual(projection.axes, before.axes);
  assert.deepEqual(projection.hits, before.hits);
  assert.ok(before.warnings.every(warning => projection.warnings.some(w => w.includes(warning))));
});

it('отказывает при признаке ошибки, противоречии или некорректном признаке усечения снимка', () => {
  const { bytes, snapshot, identity } = example();
  for (const flags of [{ error: 'model_changed' }, { error: null }, { truncated: 1 }, { truncated: 'false' },
    { truncated: true }, { consistent_snapshot: false }]) {
    assert.throws(() => project(bytes, { ...snapshot, ...flags }, identity));
  }
  assert.equal(project(bytes, { ...snapshot, truncated: false, consistent_snapshot: true }, identity).confirmedGroups, 1);
});

it('на второй стороне требует правую ортонормальную систему каждого объекта с ограниченными координатами', () => {
  const { snapshot, fitting } = example();
  assertNativeFramesRightHanded(snapshot);
  const { frame } = fitting;
  for (const change of [{ x_global: [0, -1, 0] }, { x_global: [0, 0, 1] }, { z_global: [1, 0] },
    { origin_global: [1_000_001, 0, 0] }, { origin_global: [0, 0, NaN] }]) {
    fitting.frame = { ...frame, ...change };
    assert.throws(() => assertNativeFramesRightHanded(snapshot));
  }
});

const hidden: Record<string, NonNullable<Parameters<typeof example>[1]>> = {
  'вложенное положение группы': (_p, _f, g) => g.children.push(node('Params', undefined, node('Trans', undefined, node('X', 900)))),
  'отверстия в параметрах группы': (_p, _f, g) => g.children.push(node('Params', undefined, node('Holes', undefined, node('Hole')))),
  'положение внутри длины': (_p, _f, g) => g.children.push(node('JointLength', 0, node('Trans'))),
  'сетка вместо группы': (_p, _f, g) => g.children.push(node('TriData', Buffer.alloc(10))),
  'контур вместо группы': (_p, _f, g) => g.children.push(node('Contour', Buffer.alloc(10))),
  'неизвестное поле группы': (_p, _f, g) => g.children.push(node('UnknownGeometry', Buffer.alloc(10))),
  'неизвестное поле узла упругости': (_p, _f, g) =>
    g.children.push(node('Params', undefined, node('Elastic', undefined, node('UnknownGeometry', 0)))),
  'отверстия внутри параметров панели': p => nativeChild(p, 'Params')!.children.push(node('Holes', undefined, node('Hole'))),
  'положение в служебных записях': p => nativeChild(p, 'Params')!.children[0].children.push(node('Trans')),
  'положение внутри имени': (_p, f) => nativeChild(f, 'Name')!.children.push(node('Trans')),
  'неучтённое определение в каталоге': (_p, _f, _g, entry) =>
    entry.children.push(node('Params', undefined, node('Holes', undefined, node('Hole')))),
};
for (const [label, change] of Object.entries(hidden)) it('блокирует скрытую геометрию — ' + label, () => {
  for (const explicit of [true, false]) {
    const { bytes, snapshot, identity } = example(explicit, change);
    assert.throws(() => project(bytes, snapshot, identity));
  }
});

it('сохраняет параметры упругости и чертежей вне геометрии, проверяя каждое вложенное поле', () => {
  const { bytes, snapshot, identity } = example(false, (_p, _f, group) => {
    const xyz = (name: string) => node(name, undefined, node('x', 1), node('y', 2), node('z', 3));
    group.children.push(node('FurnType', 'Группа'), node('DatumMode', 1), node('Symmetrize', false), node('JointLength', 0),
      node('Params', undefined, node('CreateDrawings', undefined, node('MakeAssembly', true), node('MakeSchemeAssembly', false)),
        node('Elastic', undefined, xyz('AreaMin'), xyz('AreaMax'), xyz('AreaStep'), node('Planes', undefined,
          node('Plane', undefined, node('Pos', 2), node('Weight', 5), node('Axis', 1)))),
        node('Mtr', undefined, node('Scheme', 0)), node('CutSections')));
  });
  assert.equal(project(bytes, snapshot, identity).projection.counts.crossings, 1);
});
