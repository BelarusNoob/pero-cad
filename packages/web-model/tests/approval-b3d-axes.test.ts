import assert from 'node:assert/strict';
import { it } from 'vitest';
import { makeCatalogMeshB3dFixture } from '../../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { nativeChild, type NativeNode } from '../src/native-artifact.js';
import { projectApprovalAxes as project } from '../src/approval-b3d-axes.js';
import { measureApprovalB3d } from '../src/approval-b3d-bounds.js';
import { readApproval } from '../src/approval-b3d-model.js';

type Edit = (model: NativeNode, fitting: NativeNode) => void;
const fixture = (edit?: Edit) => makeCatalogMeshB3dFixture({
  rectangular: true, root: true,
  edit: (model: NativeNode, catalog: NativeNode) => edit?.(model, catalog.children[0]),
});
const field = (node: NativeNode, key: string) => nativeChild(node, key)!;
const item = (name: string, value?: NativeNode['value'], children: NativeNode[] = []): NativeNode => ({ name, value, children });
function set(node: NativeNode, fields: Record<string, number>) {
  for (const [k, value] of Object.entries(fields)) field(node, k).value = value;
}

it('сохраняет номер каталожной оси после пропущенной собственной оси владельца', () => {
  const bytes = fixture(({ children: [, first] }, fitting) => {
    const own = structuredClone(field(fitting, 'Holes'));
    set(own.children[0], { DirZ: 0 });
    first.children.push(own);
  });
  const result = readApproval(bytes, 'projection');
  const axes = result.members.get(702)!.axes;
  assert.equal(axes.length, 1);
  assert.equal(axes[0].projection?.index, 1);
  assert.equal(axes[0].projection?.linked, true);
});
const strip = (node: NativeNode, ...names: string[]) => { node.children = node.children.filter(n => !names.includes(n.name)); };
const hole = (entry: NativeNode) => field(entry, 'Holes').children[0];
function group(id: number, trans: NativeNode, ...parts: NativeNode[]) {
  return item('Obj', undefined, [item('ID', id), item('Type', 1005), trans, item('Objs', undefined, parts)]);
}

it('связывает отрезок 3001 без сетки с двумя панелями, оставляет соосные определения раздельными', () => {
  const bytes = fixture((model, entry) => {
    const [panel, first, second] = model.children;
    strip(entry, 'TriData', 'Edges', 'RotTriIndex', 'RotEdgeIndex');
    set(hole(entry), { Depth: 28 });
    first.children.push(field(entry, 'Holes'));
    set(field(second, 'Trans'), { X: 0 });
    model.children = [panel, first, item('Obj', undefined, panel.children.map(c =>
      c.name === 'ID' ? item('ID', 401) : c.name === 'Trans' ? field(second, 'Trans') : c))];
    set(field(model.children[2], 'Trans'), { Z: -18 });
  });
  const saved = Buffer.from(bytes);
  const projection = project(bytes);
  assert.deepEqual(bytes, saved);
  assert.equal(projection.coverage, 'complete');
  assert.deepEqual(projection.counts, { panels: 2, usedPanels: 2, axes: 2, usedAxes: 2,
    crossings: 4, touches: 0, uncertain: 0, missed: 0 });
  for (const index of [0, 1]) {
    assert.deepEqual(projection.axes[index], { ownerUid: 702, index, mode: 2, diameter: 4, start: [12, 8, 20], end: [12, 8, -8] });
    assert.deepEqual(projection.hits.filter(h => h.index === index), [
      { panelUid: 400, ownerUid: 702, index, kind: 'crossing', entry: [12, 8, 18], exit: [12, 8, 0], length: 18, through: true },
      { panelUid: 401, ownerUid: 702, index, kind: 'crossing', entry: [12, 8, 18], exit: [12, 8, 10], length: 8, through: false },
    ]);
  }
  assert.doesNotMatch(JSON.stringify(projection), /Контрольн/);
});

it('вложенные группы разворачивают и переносят панель и ось, сохраняя отрицательные v панели', () => {
  const bytes = fixture((model, entry) => {
    const [panel, first, other] = model.children;
    const trans = field(other, 'Trans');
    set(trans, { X: 100, Y: 200, Z: 300, Rz: Math.SQRT1_2, Rw: Math.SQRT1_2 });
    const nested = structuredClone(trans);
    set(nested, { X: 20, Y: 10, Z: 5, Rz: 0, Rx: Math.SQRT1_2 });
    const contour = field(panel, 'Contour').value as Buffer;
    for (let i = 0; i < 4; i++) for (const offset of [13, 29]) {
      const at = i * 33 + offset;
      contour.writeDoubleLE(contour.readDoubleLE(at) - 80, at);
    }
    set(hole(entry), { Y: -8 });
    model.children = [group(1, trans, group(2, nested, panel, first))];
  });
  const { panels, axes, hits, coverage } = project(bytes);
  assert.equal(coverage, 'complete');
  assert.deepEqual(panels[0].min, [0, -80, 0]);
  assert.deepEqual(panels[0].max, [140, 0, 18]);
  const near = (a: number[], b: number[]) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-8, String(a)));
  near(panels[0].origin, [90, 220, 305]);
  near(axes[0].start, [110, 232, 297]);
  near(axes[0].end, [106, 232, 297]);
  near(hits[0].entry, [12, -8, 18]);
  near(hits[0].exit, [12, -8, 16]);
  assert.equal(hits[0].through, false);
});

it('ограничивает ось её длиной, отличает торец, касание, скольжение, наклон и риск выхода за край', () => {
  const fromEnd = { X: -10, Z: 9, DirX: 1, DirZ: 0, Depth: 20 };
  const lines = [
    { ...fromEnd, Depth: 9.99999 }, { ...fromEnd, Depth: 10 }, fromEnd, { ...fromEnd, Depth: 150 },
    { ...fromEnd, Z: 0 }, { ...fromEnd, Z: 1 }, { ...fromEnd, Depth: 10.00001 },
    { X: 20, DirX: 0.6, DirZ: -0.8, Depth: 10 }, { Z: 18 }, { Z: 0 },
    { ...fromEnd, Y: 10, DirX: Math.SQRT1_2, DirY: -Math.SQRT1_2 },
  ];
  const result = project(fixture((model, catalog) => {
    model.children.pop();
    const h = hole(catalog);
    field(catalog, 'Holes').children = lines.map(params => {
      const row = structuredClone(h);
      set(row, params);
      return row;
    });
  }));
  assert.equal(result.coverage, 'partial');
  assert.equal(result.counts.missed, 1);
  assert.deepEqual(result.hits.map(h => [h.index, h.kind, h.through]), [
    [1, 'touch', undefined], [2, 'crossing', false], [3, 'crossing', true],
    [4, 'uncertain', undefined], [5, 'uncertain', undefined], [6, 'uncertain', undefined], [7, 'uncertain', undefined],
    [8, 'crossing', false], [9, 'touch', undefined], [10, 'touch', undefined],
  ]);
  assert.deepEqual(result.hits[1].entry, [0, 8, 9]);
  assert.deepEqual(result.hits[1].exit, [10, 8, 9]);
  for (const hit of result.hits.filter(h => h.kind === 'touch')) {
    assert.deepEqual(hit.entry, hit.exit);
    assert.equal(hit.length, 0);
  }
  assert.ok(Math.abs(result.hits[6].length - 7.5) < 1e-8);
});

it('пропускает неизвестные, профилированные и вырожденные определения, сохраняет номер следующей оси', () => {
  const projection = project(fixture((model, entry) => {
    model.children.pop();
    const h = hole(entry);
    for (const fields of [{ DrillMode: 4 }, { Radius: 0 }, { Depth: 0 }, { DirX: 10 }, { X: NaN }]) {
      const clone = structuredClone(h);
      set(clone, fields);
      field(entry, 'Holes').children.unshift(clone);
    }
    const contour = structuredClone(h);
    contour.children.push(item('Contour', Buffer.alloc(4)));
    field(entry, 'Holes').children.unshift(contour);
  }));
  assert.equal(projection.coverage, 'partial');
  assert.equal(projection.counts.axes, 7);
  assert.deepEqual(projection.axes.map(a => a.index), [6]);
  assert.deepEqual(projection.hits.map(h => h.index), [6]);
});

it('недостоверная группа исключает всё вложение, недостоверная ссылка исключает каталожные оси', () => {
  for (const alter of [
    (node: NativeNode) => strip(node, 'Trans'),
    (node: NativeNode) => node.children.push(item('Vis', false)),
    (node: NativeNode) => node.children.push(item('Symmetrize', true)),
    (node: NativeNode) => set(node, { Type: 9999 }),
    (node: NativeNode) => set(field(node, 'Trans'), { Rw: 0 }),
  ]) {
    const result = project(fixture(model => {
      const [panel, first, other] = model.children;
      const owner = group(1, structuredClone(field(other, 'Trans')), panel, first);
      alter(owner);
      model.children = [owner, other];
    }));
    assert.equal(result.coverage, 'partial');
    assert.ok(result.warnings.length);
    assert.equal(result.counts.panels, 1);
    assert.equal(result.counts.axes, 2);
    assert.equal(result.panels.length, 0);
    assert.deepEqual(result.axes.map(a => a.ownerUid), [703]);
    assert.deepEqual(result.hits, []);
  }
  for (const edit of [
    (model: NativeNode) => set(model.children[1], { FastID: 999 }),
    (_: NativeNode, entry: NativeNode) => entry.children.push(item('Symmetrize', true)),
    (model: NativeNode) => model.children[1].children.push(item('Symmetrized', true)),
  ]) {
    const result = project(fixture(edit));
    assert.equal(result.coverage, 'partial');
    assert.deepEqual(result.hits, []);
  }
});

it('исключает непрямоугольную и гнутую панель, отмечает обработку и неполноту без потери исходной проекции', () => {
  for (const edit of [
    (panel: NativeNode) => set(panel, { Thick: 0 }),
    (panel: NativeNode) => (field(panel, 'Contour').value as Buffer).writeDoubleLE(1, 5),
    (panel: NativeNode) => panel.children.push(item('BentContour', Buffer.of(1))),
    (panel: NativeNode) => panel.children.push(item('Vis', false)),
  ]) {
    const result = project(fixture(model => edit(model.children[0])));
    assert.equal(result.coverage, 'partial');
    assert.equal(result.panels.length, 0);
    assert.equal(result.counts.missed, 2);
  }
  for (const list of ['Butts', 'Cuts', 'Plastics']) {
    const result = project(fixture(model => model.children[0].children.push(item(list, undefined, [item(list.slice(0, -1))]))));
    assert.equal(result.coverage, 'partial');
    assert.equal(result.panels[0].processed, true);
    assert.equal(result.hits.length, 1);
  }
  assert.equal(project(fixture(model => { model.children.length = 1; })).coverage, 'partial');
  assert.throws(() => project(fixture(model => set(model.children[1], { ID: 400 }))));
});

it('останавливается до выдачи усечённого отчёта при превышении бюджета перебора и количества попаданий', () => {
  function many(panels: number, axes: number) {
    return fixture((model, entry) => {
      const [p, first] = model.children;
      model.children = [first, ...Array.from({ length: panels }, (_, i) =>
        item('Obj', undefined, p.children.map(c => c.name === 'ID' ? item('ID', 5000 + i) : c)))];
      field(entry, 'Holes').children = Array(axes).fill(hole(entry));
    });
  }
  assert.throws(() => project(many(200, 126)), /предел.*попаданий/iu);
  assert.throws(() => project(many(200, 10_001)), /предел.*пар/iu);
});

it('скрытые каталожные определения исключаются, неизвестные коды и поля не дают полного покрытия', () => {
  const hidden = project(fixture((_, entry) => entry.children.push(item('Vis', false))));
  assert.equal(hidden.coverage, 'partial');
  assert.equal(hidden.counts.usedAxes, 0);
  for (const edit of [
    (entry: NativeNode) => set(entry, { DatumMode: 333 }),
    (entry: NativeNode) => entry.children.push(item('ExtraShape', true)),
    (entry: NativeNode) => entry.children.push(item('ParamType', 9999)),
    (entry: NativeNode) => entry.children.push(item('SalonType', -1)),
  ]) {
    const projection = project(fixture((_, entry) => edit(entry)));
    assert.equal(projection.coverage, 'partial', String(edit));
    assert.ok(projection.warnings.length);
  }
});

it('не раскрывает аномально широкую запись через все ссылки на неё', () => {
  const bytes = fixture((_, entry) => {
    hole(entry).children.push(...Array.from({ length: 100 }, (_, i) => item('Other' + i, 0)));
  });
  assert.throws(() => project(bytes), /предел.*полей/iu);
});

it('принимает только четыре разные стороны с ошибкой угла до 1e-8 мм, не меняет строгие габариты', () => {
  function shifted(amount: number, mutate?: (data: Buffer) => void) {
    return fixture(({ children: [p] }) => {
      const c = field(p, 'Contour').value as Buffer;
      c.writeDoubleLE(amount, 5);
      c.writeDoubleLE(80 - amount, 5 + 2 * 33 + 8);
      mutate?.(c);
    });
  }
  for (const gap of [1e-13, 5e-9, 1e-8]) {
    const bytes = shifted(gap);
    assert.equal(measureApprovalB3d(bytes), undefined);
    const result = project(bytes);
    assert.equal(result.coverage, 'complete');
    assert.equal(result.counts.crossings, 1);
    assert.deepEqual(result.panels[0].min, [0, 0, 0]);
    assert.deepEqual(result.panels[0].max, [140, 80, 18]);
  }
  for (const invalid of [
    shifted(1.01e-8), shifted(1e-5), shifted(4),
    shifted(1e-12, c => c.writeDoubleLE(80, 29)),
    shifted(1e-12, c => c.writeDoubleLE(0, 21)),
    shifted(1e-12, c => c.copy(c, 4 + 3 * 33, 4, 4 + 33)),
    shifted(1e-12, c => c.writeDoubleLE(140 - 1e-5, 5 + 33)),
  ]) {
    const result = project(invalid);
    assert.equal(result.coverage, 'partial');
    assert.equal(result.counts.usedPanels, 0);
  }
});

it('сомнительное касание сдвинутого угла и проход вровень с поправленным торцом требуют проверки', () => {
  for (const x of [-10, 0]) {
    const bytes = fixture(({ children: [p] }, entry) => {
      (field(p, 'Contour').value as Buffer).writeDoubleLE(4e-9, 5);
      set(hole(entry), { X: x, Z: 9, DirX: 1, DirZ: 0, Depth: 10 });
    });
    const result = project(bytes);
    assert.equal(result.counts.usedPanels, 1);
    assert.equal(result.hits[0].kind, 'uncertain');
    assert.equal(result.hits[0].through, undefined);
  }
});

it('использует длину Depth при допустимой погрешности направления, сохраняя исходные оси строгой сверки', () => {
  function directed(DirZ: number, Depth: number) {
    return fixture((model, entry) => {
      model.children.pop();
      set(hole(entry), { DirZ, Depth });
    });
  }
  const bytes = directed(-1.0000009, 19.99999);
  const close = project(bytes);
  assert.equal(close.coverage, 'partial');
  assert.equal(close.hits[0].kind, 'uncertain');
  assert.equal(close.hits[0].through, undefined);
  assert.ok(Math.abs(close.axes[0].end[2] - 0.00001) < 1e-12);
  assert.equal(readApproval(bytes).members.get(702)!.axes[0].end[2], 20 - 19.99999 * 1.0000009);
  const tangent = project(directed(-0.9999991, 2));
  assert.deepEqual(tangent.axes[0].end, [12, 8, 18]);
  assert.equal(tangent.hits[0].kind, 'touch');
  assert.equal(tangent.counts.missed, 0);
});

it('ошибки границ и индексов каталога, кодов текстуры и размера материала ограничивают охват', () => {
  const cases: Edit[] = [
    (_, entry) => set(entry, { RotHoleIndex: 999 }),
    (_, entry) => set(entry, { RotTriIndex: 999 }),
    (_, entry) => set(entry, { RotEdgeIndex: -2 }),
    (_, entry) => strip(entry, 'TriData', 'Edges'),
    (_, entry) => set(entry, { MaxX: -100 }),
    (_, entry) => set(entry, { MinY: 61 }),
    (_, entry) => set(entry, { MinZ: -10_000_000 }),
    model => set(model.children[0], { TexDir: 0.1 }),
    model => set(model.children[0], { TexDir: -1 }),
    model => model.children[0].children.push(item('TexAngle', 10_000_000)),
    model => model.children[0].children.push(item('MtWidth', -1)),
  ];
  for (const edit of cases) {
    const result = project(fixture((model, entry) => {
      model.children.pop();
      edit(model, entry);
    }));
    assert.equal(result.coverage, 'partial', String(edit));
    assert.ok(result.warnings.length);
    assert.deepEqual(result.hits.map(h => h.index), [0]);
    assert.equal(result.hits[0].length, 2);
  }
});
