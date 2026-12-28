import assert from 'node:assert/strict';
import { it } from 'vitest';
import { makeCatalogMeshB3dFixture } from '../../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { jointJob, makeJointFixture } from '../../../scripts/acceptance/fixtures/approval-joints.mjs';
import { compareApprovalJoints } from '../src/approval-b3d-joints.js';
import { roundoff } from '../src/approval-b3d-axes-clip.js';
import { projectApprovalAxes } from '../src/approval-b3d-axes.js';
import { projectJointGeometry } from '../src/approval-b3d-joint-projection.js';
import { readApproval } from '../src/approval-b3d-model.js';
import { nativeChild, type NativeNode } from '../src/native-artifact.js';

const prop = (n: NativeNode, k: string) => nativeChild(n, k)!;
const field = (name: string, value?: NativeNode['value'], ...children: NativeNode[]): NativeNode => ({ name, value, children });
const set = (n: NativeNode, key: string, value: NativeNode['value']) => { prop(n, key).value = value; };
const project = (bytes: Buffer) => projectJointGeometry(readApproval(bytes, 'projection'));

function curve(...segments: number[][]) {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(segments.length);
  return Buffer.concat([size, ...segments.map(([kind, ...points]) => {
    const arc = kind === 18;
    const bin = Buffer.alloc(1 + points.length * 8 + Number(arc));
    bin[0] = kind;
    points.forEach((v, i) => bin.writeDoubleLE(v, 1 + 8 * i));
    if (arc) bin[bin.length - 1] = 1;
    return bin;
  })]);
}

const rounded = () => [
  [16, -8, 2, 60, 2], [18, 60, 5, 60, 2, 63, 5],
  [16, 63, 5, 63, 39], [18, 60, 39, 63, 39, 60, 42],
  [16, 60, 42, -8, 42], [18, -8, 39, -8, 42, -11, 39],
  [16, -11, 39, -11, 5], [18, -8, 5, -11, 5, -8, 2],
];
const pose = (x = 0, y = 0, z = 0) => field('Trans', undefined, field('X', x), field('Y', y), field('Z', z),
  field('Rx', 0), field('Ry', 0), field('Rz', 0), field('Rw', 1));
const body = (id: number, type: number, ...fields: NativeNode[]) => field('Obj', undefined,
  field('Type', type), field('ID', id), field('Name', 'Тело'), field('Mat', 'Материал'), pose(1, 2, 3), ...fields);
const box = () => body(82, 2004, field('Contour', curve(...rounded())), field('Thickness', 9), field('ClipPlanes'));
const profile = () => body(83, 2001, field('Trajectory', curve([17, 0, 0, 6])), field('Contour', curve(
  [16, 0, 0, 6, 0], [16, 6, 0, 6, 9], [16, 6, 9, 0, 9], [16, 0, 9, 0, 0])));
const fixture = (edit: (m: NativeNode, entry: NativeNode) => void) => makeCatalogMeshB3dFixture({
  legacy: true, rectangular: true, edit(model: NativeNode, catalog: NativeNode) {
    catalog.children.pop();
    const [entry] = catalog.children;
    entry.children.push(field('Holes', undefined, field('Hole', undefined, field('X', 12), field('Y', 12), field('Z', 20),
      field('DirX', 0), field('DirY', 0), field('DirZ', -1), field('Depth', 12), field('Radius', 3), field('DrillMode', 2))));
    edit(model, entry);
  },
});

it('сохраняет локальные координаты и касательные скруглений отдельно от прежней карты', () => {
  const bytes = fixture(({ children: [panel] }) => set(panel, 'Contour', curve(...rounded())));
  const old = projectApprovalAxes(bytes);
  const p = project(bytes);
  assert.equal(old.counts.usedPanels, 0);
  assert.deepEqual(projectApprovalAxes(bytes), old);
  assert.equal(p.coverage, 'complete');
  assert.equal(p.corners.get(400), 3);
  assert.deepEqual(p.panels[0].min, [-11, 2, 0]);
  assert.deepEqual(p.panels[0].max, [63, 42, 18]);
  assert.deepEqual(p.hits[0].entry, [12, 12, 18]);
  assert.deepEqual(p.frames.get(703)?.origin, [150, 0, 0]);
});

it('читает тела как препятствия в мировой системе даже без установок', () => {
  const bytes = fixture(model => {
    const group = field('Obj', undefined, field('Type', 1005), field('ID', 84), pose(10), field('Objs', undefined, box(), profile()));
    model.children = [model.children[0], group];
  });
  const result = project(bytes);
  assert.equal(result.coverage, 'partial');
  assert.equal(result.corners.get(400), 0);
  assert.deepEqual(result.obstacles, [
    { uid: 82, min: [0, 4, 3], max: [74, 44, 12] },
    { uid: 83, min: [5, -4, 3], max: [17, 8, 12] },
  ]);
});

it('объединяет местные границы каталога с сеткой и радиусом оси для повторных установок', () => {
  const p = project(fixture((_, entry) => {
    set(entry, 'MinX', 12); set(entry, 'MaxY', 12); set(entry, 'MinZ', -4);
    set(prop(entry, 'Holes').children[0], 'X', 100);
  }));
  const expected = { min: [0, 0, -4], max: [103, 60, 20] };
  assert.deepEqual(p.envelopes.get(702), expected);
  assert.deepEqual(p.envelopes.get(703), expected);
});

it('распознаёт запись без сетки и не удлиняет ось на радиус', () => {
  const p = project(fixture((_, entry) => {
    entry.children = entry.children.filter(n => !['Edges', 'TriData', 'RotEdgeIndex', 'RotTriIndex'].includes(n.name));
    set(entry, 'MinX', 12); set(entry, 'MinY', 12); set(entry, 'MinZ', 8);
  }));
  assert.deepEqual(p.envelopes.get(702), { min: [9, 9, 8], max: [100, 60, 20] });
});

it('отклоняет чужую дугу, излом, разрыв, разворот и фиктивное скругление', () => {
  for (const change of [
    (s: number[][]) => { s[1][1] += .00001; },
    (s: number[][]) => { s[0][4] += .05; },
    (s: number[][]) => { s[3][6] = 46; },
    (s: number[][]) => { s[2] = s[0]; },
    (s: number[][]) => { s[1] = [16, 60, 2, 63, 5]; },
  ]) assert.throws(() => project(fixture(({ children: [panel] }) => {
    const s = rounded(); change(s); set(panel, 'Contour', curve(...s));
  })));
  assert.throws(() => project(fixture(({ children: [panel] }) => {
    const data = curve(...rounded()); data[86] = 0; set(panel, 'Contour', data);
  })));
});

it('отклоняет неподтверждённое тело, обработку, скрытый объект, повреждение сетки и рёбер', () => {
  for (const part of [box(), profile()]) {
    part.children.push(field('Cuts'));
    assert.throws(() => project(fixture(m => m.children.push(part))));
  }
  assert.throws(() => project(fixture(m => {
    const b = box(); prop(b, 'ClipPlanes').children.push(field('Plane')); m.children.push(b);
  })));
  assert.throws(() => project(fixture(m => m.children.push(body(81, 2002)))));
  assert.throws(() => project(fixture(m => m.children.push(body(81, 2004, field('Vis', false))))));
  for (const key of ['Edges', 'TriData']) assert.throws(() => project(fixture((_, e) => set(e, key, Buffer.alloc(7)))));
});

it('оставляет спорное пересечение для поштучной проверки без полного покрытия', () => {
  const result = project(fixture((_, entry) => set(prop(entry, 'Holes').children[0], 'X', 1)));
  assert.equal(result.coverage, 'partial');
  assert.equal(result.counts.uncertain, 1);
  assert.equal(result.axes.length, 2);
  assert.equal(result.frames.size, 2);
});

it('при единственном слове Edges требует полноценную сетку, без неё отказывает', () => {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(13);
  const bytes = fixture((_, entry) => {
    set(entry, 'Edges', count);
    set(entry, 'MaxY', 40);
  });
  assert.equal(project(bytes).envelopes.get(702)?.max[1], 60);
  assert.throws(() => project(fixture((_, entry) => {
    set(entry, 'Edges', count);
    entry.children = entry.children.filter(n => n.name !== 'TriData');
  })));
});

it('учитывает круговое сечение наклонной оси в системе владельца', () => {
  const result = project(fixture((_, entry) => {
    entry.children = entry.children.filter(n => !['Edges', 'TriData', 'RotEdgeIndex', 'RotTriIndex'].includes(n.name));
    const h = prop(entry, 'Holes').children[0];
    set(h, 'DirX', .6); set(h, 'DirZ', -.8); set(h, 'Depth', 10);
    set(entry, 'MaxX', 18); set(entry, 'MaxY', 12);
  }));
  assert.deepEqual(result.envelopes.get(702), { min: [0, 0, 0], max: [20.4, 15, 21.8] });
});

it('сохраняет форму при полном реверсе и циклическом сдвиге обхода', () => {
  const reversed = rounded().reverse().map(([kind, ...p]) =>
    kind === 16 ? [16, ...p.slice(2), ...p.slice(0, 2)] : [18, ...p.slice(0, 2), ...p.slice(4), ...p.slice(2, 4)]);
  reversed.push(reversed.shift()!);
  const data = curve(...reversed);
  let at = 4;
  for (const [kind] of reversed) {
    if (kind === 18) data[at + 49] = 0;
    at += kind === 18 ? 50 : 33;
  }
  const p = project(fixture(model => set(model.children[0], 'Contour', data)));
  assert.equal(p.corners.get(400), 3);
  assert.deepEqual(p.panels[0].min, [-11, 2, 0]);
});

it('не принимает неизвестные дополнения к контуру и обработку скруглённой панели', () => {
  assert.throws(() => project(fixture(model => {
    set(model.children[0], 'Contour', Buffer.concat([curve(...rounded()), Buffer.alloc(32, 1)]));
  })));
  assert.throws(() => project(fixture(model => {
    const panel = model.children[0];
    set(panel, 'Contour', curve(...rounded()));
    panel.children.push(field('Plastics', undefined, field('Plastic')));
  })));
});

it('отклоняет посторонние байты и малый зазор в сечении тела', () => {
  for (const [part, key] of [[box(), 'Contour'], [profile(), 'Trajectory']] as const) {
    const data = prop(part, key).value as Buffer;
    set(part, key, Buffer.concat([data, Buffer.alloc(data.readUInt32LE() * 4)]));
    assert.throws(() => project(fixture(m => m.children.push(part))));
  }
  const b = box();
  const segments = rounded();
  segments[0][1] += .00001;
  set(b, 'Contour', curve(...segments));
  assert.throws(() => project(fixture(m => m.children.push(b))));
});

it('проверяет концы обеих осей по исходным границам до расширения на сетку и радиусы', () => {
  for (const mesh of [true, false]) for (const secondaryStart of ['face', 'edge'] as const) {
    for (const [key, limit] of [['MaxZ', -.0005], ['MinZ', -39.9995]] as const) {
      const bytes = makeJointFixture({ mesh, secondaryStart, edit(_, catalog) {
        set(catalog.children[0], key, limit);
      } });
      assert.equal(compareApprovalJoints(bytes, bytes, jointJob(bytes)).status, 'incomplete');
      assert.throws(() => project(bytes));
    }
    const bytes = makeJointFixture({ mesh, secondaryStart, edit(_, catalog) {
      set(catalog.children[0], 'MaxZ', -roundoff / 2);
      set(catalog.children[0], 'MinZ', -40 + roundoff / 2);
    } });
    assert.equal(compareApprovalJoints(bytes, bytes, jointJob(bytes)).status, 'matched');
  }
});

it('не позволяет предыдущему каналу расширить границы каталога для следующей оси', () => {
  const bytes = makeJointFixture({ edit(_, catalog) {
    const entry = catalog.children[0];
    set(entry, 'MinX', 0);
    set(prop(entry, 'Holes').children[1], 'X', -.0005);
  } });
  assert.throws(() => project(bytes));
});

it('не принимает радиус на уровне вычислительной погрешности и меньше', () => {
  for (const radius of [1e-12, roundoff]) for (const index of [0, 1]) {
    const bytes = makeJointFixture({ edit(_, catalog) {
      set(prop(catalog.children[0], 'Holes').children[index], 'Radius', radius);
    } });
    assert.equal(compareApprovalJoints(bytes, bytes, jointJob(bytes)).status, 'incomplete');
    assert.throws(() => project(bytes));
  }
});
