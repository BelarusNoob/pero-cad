import assert from 'node:assert/strict';
import { it } from 'vitest';
import {
  makeAuthoredDimensionB3dFixture, makeBendReferenceB3dFixture, makeCatalogMeshB3dFixture, makeEdgeTreatmentB3dFixture,
  makeSignedExtrusionB3dFixture, makeWorkshopB3dFixture,
} from '../../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { compareApprovalB3d, measureApprovalB3d, measureApprovalGeometry, measureApprovalPanels } from '../src/approval-b3d.js';
import { nativeChild, type NativeNode } from '../src/native-artifact.js';

type Edit = (model: NativeNode, fitting: NativeNode) => void;
const fixture = (edit?: Edit, legacy = false) => makeCatalogMeshB3dFixture({
  rectangular: true, root: true, legacy,
  edit: (model: NativeNode, catalog: NativeNode) => edit?.(model, catalog.children[0]),
});
const field = (node: NativeNode, key: string) => nativeChild(node, key)!;
const item = (name: string, value?: NativeNode['value'], children: NativeNode[] = []): NativeNode => ({ name, value, children });
const getMesh = (entry: NativeNode) => field(entry, 'TriData').value as Buffer;

it('измеряет только поверхности всех установок, даже когда ось сверления длиннее фурнитуры', () => {
  const bytes = fixture((model, entry) => {
    const hole = field(entry, 'Holes').children[0];
    field(hole, 'Depth').value = 95;
    field(entry, 'MinZ').value = -75;
    field(field(model.children[1], 'Trans'), 'Z').value = 18.125;
  });
  const saved = Buffer.from(bytes);
  assert.equal(compareApprovalB3d({ reference: bytes, candidate: bytes }).issues, 0);
  assert.deepEqual(measureApprovalB3d(bytes), { width: 250, height: 80, depth: 38.125 });
  assert.deepEqual(bytes, saved);
});

it('вложенные повороты преобразуют сами вершины фурнитуры и обе плоскости панели', () => {
  const bytes = fixture(model => {
    const [panel, first, second] = model.children;
    const turn = (part: NativeNode, axis: string, angle: number) => {
      field(field(part, 'Trans'), axis).value = Math.sin(angle / 2);
      field(field(part, 'Trans'), 'Rw').value = Math.cos(angle / 2);
    };
    const group = item('Obj', undefined, [item('ID', 20), item('Type', 1005),
      field(first, 'Trans'), item('Objs', undefined, [panel, second])]);
    turn(group, 'Rz', Math.PI / 2);
    turn(panel, 'Rx', Math.PI / 2);
    turn(second, 'Rz', Math.PI / 4);
    model.children = [group];
  });
  const result = measureApprovalB3d(bytes);
  assert.ok(result);
  assert.ok(Math.abs(result.width - (18 + 100 * Math.SQRT1_2)) < 1e-9);
  assert.ok(Math.abs(result.height - (150 + 100 * Math.SQRT1_2)) < 1e-9);
  assert.ok(Math.abs(result.depth - 80) < 1e-9);
});

it('измеряет прямоугольную панель без фурнитуры, исключает размерные линии', () => {
  const bytes = fixture(({ children: parts }) => {
    const dimension = item('Obj', undefined, [item('ID', 99), item('Type', 9000), field(parts[2], 'Trans'),
      item('Length', 800), item('Size', 800), item('Value', 800)]);
    parts.splice(1, 2, dimension);
  });
  assert.deepEqual(measureApprovalB3d(bytes), { width: 140, height: 80, depth: 18 });
});

it('требует явное положение каждой поверхности и всех групп по пути к ней', () => {
  const withoutPosition = (node: NativeNode) => {
    node.children = node.children.filter(child => child.name !== 'Trans');
  };
  const group = (type: number, parts: NativeNode[]) => item('Obj', undefined,
    [item('ID', 90), item('Type', type), item('Objs', undefined, parts)]);
  const faults: Edit[] = [
    ({ children: [panel] }) => withoutPosition(panel),
    ({ children: [, fitting] }) => withoutPosition(fitting),
    model => { model.children = [group(1005, model.children)]; },
    ...[1004, 1005, 4001, 4004].map(type => (model: NativeNode) => {
      model.children.push(group(type, model.children.splice(1)));
    }),
  ];
  for (const edit of faults) {
    const bytes = fixture(edit);
    assert.equal(measureApprovalGeometry(bytes).physical, undefined, edit.toString());
    const check = compareApprovalB3d({ reference: bytes, candidate: bytes });
    assert.equal(check.differences, 0);
    assert.ok(check.before.missingTransforms > 0 && check.issues > 0, edit.toString());
  }
  assert.deepEqual(measureApprovalGeometry(makeAuthoredDimensionB3dFixture()), {});
});

it('определяет прямоугольник по углам при обратном направлении одного отрезка', () => {
  const bytes = fixture(({ children: [p] }) => {
    const data = field(p, 'Contour').value as Buffer;
    const from = Buffer.from(data.subarray(5, 21));
    data.copy(data, 5, 21, 37);
    from.copy(data, 21);
  });
  assert.deepEqual(measureApprovalB3d(bytes), { width: 250, height: 80, depth: 20 });
});

it('не добавляет в габарит счётчик Edges 10.13 и сохраняет его строгое сравнение', () => {
  const bytes = (count: number) => fixture((_, entry) => {
    field(entry, 'Edges').value = Buffer.of(count, 0, 0, 0);
  }, true);
  const reference = bytes(8), candidate = bytes(12);
  for (const b of [reference, candidate])
    assert.deepEqual(measureApprovalB3d(b), { width: 250, height: 80, depth: 20 });
  assert.ok(compareApprovalB3d({ reference, candidate }).findings.some(x => x.field === 'Edges'));
});

it('не подменяет неопределённую форму габаритом видимой части', () => {
  for (const bytes of [Buffer.of(1), makeEdgeTreatmentB3dFixture(), makeBendReferenceB3dFixture(),
    makeCatalogMeshB3dFixture({ root: true }), makeSignedExtrusionB3dFixture(), makeWorkshopB3dFixture(),
    Buffer.concat([fixture(), Buffer.of(0)])]) assert.equal(measureApprovalB3d(bytes), undefined);
});

it('отклоняет посторонние операции, разрыв прямоугольника, неполное размещение и геометрию в параметрах', () => {
  const faults: Edit[] = [
    ({ children: [p] }) => p.children.push(item('Plastics', undefined, [item('Plastic')])),
    ({ children: [p] }) => p.children.push(item('Cuts', undefined, [item('Cut')])),
    ({ children: [p] }) => (field(p, 'Contour').value as Buffer).writeDoubleLE(1, 5),
    ({ children: [p] }) => field(p, 'Thick').value = NaN,
    ({ children: [p] }) => field(p, 'Type').value = 9090,
    ({ children: [p] }) => p.children.push(item('Vis', false)),
    ({ children: [p] }) => p.children.push(item('UnknownSolid', Buffer.of(1))),
    ({ children: [, p] }) => field(p, 'ID').value = 400,
    ({ children: [, p] }) => field(p, 'FastID').value = 777,
    ({ children: [, p] }) => field(p, 'FastID').value = 1122,
    ({ children: [, p] }) => field(p, 'Trans').children.pop(),
    ({ children: [, p] }) => field(p, 'Params').children.push(item('TriData', Buffer.alloc(10))),
    ({ children: [, p] }, f) => p.children.push(field(f, 'TriData')),
  ];
  for (const fault of faults) assert.equal(measureApprovalB3d(fixture(fault)), undefined, fault.toString());
});

it('отклоняет потерю толщины в мировых координатах и плоскую имитацию объёма под углом', () => {
  const lost = fixture(({ children: [p] }) => {
    field(p, 'Thick').value = 1e-20;
    field(field(p, 'Trans'), 'Z').value = 100;
  });
  const flat = fixture((_, entry) => {
    const data = getMesh(entry);
    let at = 4;
    for (let i = 0; i < data.readUInt32LE(); i++) {
      at += 4 + 2 * data.readUInt32LE(at) + 129;
      const count = data.readUInt32LE(at);
      at += 4;
      for (let j = 0; j < count; j++, at += 112) {
        for (let k = at; k < at + 36; k += 12) {
          // Все четыре вершины точно на плоскости z = x + y даже после записи float32.
          const [x, y] = data.readFloatLE(k) ? [0, 3.8] : data.readFloatLE(k + 4) ? [5.3, 0] :
            data.readFloatLE(k + 8) ? [0, 20] : [.1, 0];
          data.writeFloatLE(x, k);
          data.writeFloatLE(y, k + 4);
          data.writeFloatLE(x + y, k + 8);
        }
      }
    }
  });
  for (const bytes of [flat, lost]) assert.equal(measureApprovalB3d(bytes), undefined);
});

it('не принимает усечённый, пустой, повреждённый или неоднозначный TriData', () => {
  const faults: Edit[] = [
    (_, f) => field(f, 'TriData').value = getMesh(f).subarray(0, -1),
    (_, f) => field(f, 'TriData').value = Buffer.alloc(4),
    (_, f) => field(f, 'TriData').value = Buffer.concat([getMesh(f), Buffer.of(0)]),
    (_, f) => getMesh(f).writeFloatLE(NaN, getMesh(f).length - 112),
    (_, f) => getMesh(f).fill(0, getMesh(f).length - 112, getMesh(f).length - 76),
    (_, f) => f.children.push(field(f, 'TriData')),
  ];
  for (const fault of faults) assert.equal(measureApprovalB3d(fixture(fault)), undefined, fault.toString());
});

it('не принимает за объём одиночную дробную грань, её копии и половину тетраэдра', () => {
  for (const count of [1, 2, 4]) {
    const bytes = fixture((_, entry) => {
      const data = getMesh(entry);
      const at = 8 + 2 * data.readUInt32LE(4) + 129;
      data.writeUInt32LE(1);
      data.writeUInt32LE(count, at);
      const head = data.subarray(0, at + 4);
      const faces = data.subarray(at + 4, at + 4 + 224);
      if (count !== 2) {
        [0, 0, 0, 100, 1, .1, .1, 60, 20].forEach((value, i) => faces.writeFloatLE(value, 4 * i));
      }
      field(entry, 'TriData').value = count === 4 ? Buffer.concat([head, faces, faces]) :
        Buffer.concat([head, faces.subarray(0, count * 112)]);
      field(entry, 'RotTriIndex').value = 1;
    });
    assert.equal(measureApprovalB3d(bytes), undefined, String(count));
    assert.equal(measureApprovalPanels(bytes)?.measured, 1);
  }
});

it('показывает габарит контура до обработки отдельно от полного габарита с фурнитурой', () => {
  const panels = { width: 140, height: 80, depth: 18, measured: 1, total: 1 };
  assert.deepEqual(measureApprovalGeometry(fixture()), { panels, physical: { width: 250, height: 80, depth: 20 } });
  for (const bytes of [makeCatalogMeshB3dFixture({ root: true }), makeWorkshopB3dFixture(),
    fixture((_, entry) => { field(entry, 'TriData').value = Buffer.alloc(4); })]) {
    assert.deepEqual(measureApprovalGeometry(bytes), { panels });
    assert.equal(measureApprovalB3d(bytes), undefined);
  }
  assert.deepEqual(measureApprovalPanels(makeEdgeTreatmentB3dFixture()),
    { width: 500, height: 300, depth: 18, measured: 1, total: 1 });
});

it('считает все панели, учитывает только видимые с идентификатором, формой и положением', () => {
  const edits: Edit[] = [
    ({ children: [p] }) => p.children.push(item('Vis', false)),
    ({ children: [p] }) => p.children.push(item('Bent', true)),
    ({ children: [p] }) => field(p, 'ID').value = 0,
    ({ children: [p] }) => field(p, 'Contour').value = Buffer.alloc(4),
    ({ children: [p] }) => field(p, 'Thick').value = 0,
    ({ children: [p] }) => field(p, 'Trans').children.pop(),
    ({ children: [p] }) => field(p, 'Trans').name = 'Invalid',
  ];
  for (const edit of edits) {
    const bytes = fixture((model, entry) => {
      const [p] = model.children;
      const extra = item('Obj', undefined, p.children.map(c => ({ ...c, children: c.children.slice() })));
      field(extra, 'ID').value = 401;
      field(extra, 'Thick').value = 8;
      model.children.push(extra);
      edit(model, entry);
    });
    assert.deepEqual(measureApprovalPanels(bytes),
      { width: 140, height: 80, depth: 8, measured: 1, total: 2 }, edit.toString());
    assert.equal(measureApprovalPanels(fixture(edit)), undefined, edit.toString());
  }
});

it('справочный замер учитывает поворот родителя и отклоняет неоднозначное дерево', () => {
  const group = (invalid?: string) => fixture(({ children: parts }) => {
    const [panel, instance] = parts;
    const trans = field(instance, 'Trans');
    field(trans, 'Ry').value = Math.SQRT1_2;
    field(trans, 'Rw').value = Math.SQRT1_2;
    const owner = item('Obj', undefined, [item('ID', 21), item('Type', 1005), trans, item('Objs', undefined, [panel])]);
    if (invalid === 'hidden') owner.children.push(item('Vis', false));
    if (invalid === 'transform') trans.children.pop();
    if (invalid === 'missing') trans.name = 'Invalid';
    if (invalid === 'ambiguous') owner.children.push(trans);
    parts.splice(0, 2, owner);
  });
  const result = measureApprovalPanels(group());
  assert.ok(result && Math.abs(result.width - 18) < 1e-9 &&
    Math.abs(result.depth - 140) < 1e-9 && result.height === 80);
  for (const reason of ['hidden', 'transform', 'missing', 'ambiguous']) assert.equal(measureApprovalPanels(group(reason)), undefined);
  const repeated = fixture(({ children: parts }) => parts.push(parts[0]));
  const nested = fixture(({ children: [p, instance] }) => field(instance, 'Params').children.push(item('Objs', undefined, [p])));
  const broken = fixture(({ children: parts }) => parts.push(item('NotObj')));
  for (const bytes of [repeated, nested, broken, makeBendReferenceB3dFixture(), Buffer.of(1),
    Buffer.concat([makeWorkshopB3dFixture(), Buffer.of(7)])])
    assert.deepEqual(measureApprovalGeometry(bytes), {});
});
