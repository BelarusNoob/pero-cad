import { strict as assert } from 'node:assert';
import { Box3, DataTexture, Mesh, MeshStandardMaterial, Raycaster, Vector3 } from 'three';
import { test } from 'vitest';
import { createCabinet, selectablePart, slide } from '../../apps/frontend/src/scene/cabinet.js';
import { decorate } from '../../apps/frontend/src/scene/studioLight.js';
import { partNames, type ViewProps } from '../../apps/frontend/src/types.js';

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

test('Открытый ящик позволяет выбрать и перекрасить перегородку отдельно от дна', () => {
  const model = createCabinet();
  slide(model.getObjectByName('drawer-2')!, 1);
  model.updateMatrixWorld();
  const origin = new Vector3(2000, 1500, 3650);
  const ray = new Raycaster(origin, new Vector3(10, 749, 142).sub(origin).normalize());
  const divider = ray.intersectObject(model)[0].object;
  assert.equal(selectablePart(divider), 'divider');
  assert.equal(partNames.divider, 'Центральная перегородка');
  const base = model.getObjectByName('base')!.getObjectByName('panel');
  assert.ok(divider instanceof Mesh && base instanceof Mesh);
  const texture = new DataTexture();
  const state: ViewProps = {
    finish: 'oak', accents: { divider: 'sage' },
    grid: false, dimensions: false, dark: false, xray: false,
    camera: { mode: 'home', seq: 0 }, opened: ['drawer-2'], selected: [], onSelect() {},
  };
  decorate(base, texture, state);
  decorate(divider, texture, state);
  assert.equal(divider.material.map, null);
  assert.equal(base.material.map, texture);
  decorate(divider, texture, { ...state, xray: true });
  assert.equal(selectablePart(ray.intersectObject(model)[0].object), 'divider');
});

test('При выборе отделки ручка и короб не подменяют фасад, опоры доступны', () => {
  const model = createCabinet();
  slide(model.getObjectByName('drawer-2')!, 1);
  model.updateMatrixWorld();
  const hit = (origin: Vector3, direction = new Vector3(0, 0, -1)) =>
    selectablePart(new Raycaster(origin, direction).intersectObject(model)[0].object);
  assert.equal(hit(new Vector3(343.5, 677, 1000)), null);
  assert.equal(hit(new Vector3(343.5, 1000, 320), new Vector3(0, -1, 0)), null);
  assert.equal(hit(new Vector3(343.5, 730, 1000)), 'drawer-2');
  assert.equal(hit(new Vector3(604, 80, 1000)), 'legs');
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
