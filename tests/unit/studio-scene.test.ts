import { strict as assert } from 'node:assert';
import { Box3, DataTexture, Mesh, MeshStandardMaterial, Vector3 } from 'three';
import { test } from 'vitest';
import { createCabinet, slide } from '../../studio/src/scene/cabinet.js';
import { decorate } from '../../studio/src/scene/studioLight.js';
import { partNames, type ViewProps } from '../../studio/src/types.js';

test('В закрытый габарит комода входят свесы, опоры и рейлинги', () => {
  const model = createCabinet();
  const bounds = new Box3().setFromObject(model, true);
  assert.deepEqual(bounds.getSize(new Vector3()).toArray(), [1400, 800, 450]);
  assert.equal(bounds.min.y, 0);
  const lid = new Box3().setFromObject(model.getObjectByName('top')!, true);
  assert.equal(lid.min.z, bounds.min.z);
  assert.equal(lid.max.z, bounds.max.z - 24);
});

test('Каждая деталь доступна для выбора, ящики нумеруются слева направо по рядам', () => {
  const model = createCabinet();
  assert.deepEqual(model.children.map(p => p.name).sort(), Object.keys(partNames).sort());
  const boxes = Array.from({ length: 6 }, (_, index) =>
    new Box3().setFromObject(model.getObjectByName(`drawer-${index + 1}`)!, true));
  for (const [i, box] of boxes.entries()) {
    if (i % 2) {
      assert.ok(box.min.x > boxes[i - 1].max.x);
      assert.equal(box.min.y, boxes[i - 1].min.y);
    }
    if (i >= 2) {
      assert.ok(box.max.y < boxes[i - 2].min.y);
      assert.equal(box.min.x, boxes[i - 2].min.x);
    }
  }
});

test('Ручка, короб и рифлёный фасад выдвигаются вместе и точно возвращаются на место', () => {
  const model = createCabinet();
  const drawer = model.getObjectByName('drawer-4');
  assert.ok(drawer);
  const neighbor = model.getObjectByName('drawer-3')!;
  const bounds = () => {
    model.updateMatrixWorld();
    return drawer.children.map(p => new Box3().setFromObject(p, true));
  };
  const closed = bounds();
  const fixed = new Box3().setFromObject(neighbor, true);
  assert.equal(closed.length, 3);
  slide(drawer, 1);
  const opened = bounds();
  const stroke = opened[0].min.z - closed[0].min.z;
  assert.ok(stroke > 250 && stroke < 360);
  for (const [i, box] of opened.entries()) {
    assert.deepEqual(box, closed[i].clone().translate(new Vector3(0, 0, stroke)));
  }
  assert.deepEqual(new Box3().setFromObject(neighbor, true), fixed);
  slide(drawer, 0);
  assert.deepEqual(bounds(), closed);
});

test('Рентген убирает текстуру и запечённые тени, выключение возвращает отделку каждого фасада', () => {
  const model = createCabinet();
  const panel = (id: string) => {
    const face = model.getObjectByName(id)?.getObjectByName('panel');
    assert.ok(face instanceof Mesh && face.material instanceof MeshStandardMaterial);
    return face;
  };
  const texture = new DataTexture();
  const state: ViewProps = {
    finish: 'walnut', accents: { 'drawer-1': 'sage' },
    grid: false, dimensions: false, dark: false, xray: false,
    camera: { mode: 'home', seq: 0 }, opened: [], selected: [], onSelect() {},
  };
  const one = panel('drawer-1'), two = panel('drawer-2');
  for (const face of [one, two]) decorate(face, texture, state);
  const color = one.material.color.getHex();
  assert.notEqual(color, two.material.color.getHex());
  for (const face of [one, two]) {
    decorate(face, texture, { ...state, xray: true });
    assert.equal(face.material.map, null);
    assert.equal(face.material.vertexColors, false);
    assert.equal(face.material.transparent, true);
    decorate(face, texture, state);
    assert.equal(face.material.transparent, false);
  }
  assert.equal(one.material.color.getHex(), color);
  assert.equal(one.material.map, null);
  assert.equal(two.material.map, texture);
  assert.equal(two.material.vertexColors, true);
});
