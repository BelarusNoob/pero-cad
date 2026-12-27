import assert from 'node:assert/strict';
import test from 'node:test';
import { OrthographicCamera } from 'three';
import { measureControlDimensions } from '../../scripts/approval3d/geometry-controls.mjs';
import { drawControlDimension } from '../../scripts/approval3d/viewer-control-lines.mjs';

function surface() {
  const element = tag => ({
    tag, style: {}, attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
  });
  return {
    ...element('svg'), nodes: [],
    ownerDocument: { createElementNS: (_, tag) => element(tag) },
    replaceChildren() { this.nodes.length = 0; },
    append(node) { this.nodes.push(node); },
    all(tag) { return this.nodes.filter(n => n.tag === tag); },
  };
}

function view(x, y, z) {
  const camera = new OrthographicCamera(-300, 300, 200, -200, 1, 2000);
  camera.position.set(x, y, z);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  return camera;
}

function measured() {
  const part = (id, center) => ({ id, name: id, center, size: [10, 10, 10], material: 'oak' });
  return measureControlDimensions({
    name: 'Панели', size: [140, 140, 120], materials: { oak: { color: '#b8976c' } }, motions: [],
    parts: [part('a', [5, -40, 0]), part('b', [95.125, 70, 100])],
    controlDimensions: [{
      id: 'dx', label: 'Ширина', source: 'drawing', axis: 'x', mm: 100.1255,
      from: { part: 'a', edge: 'min' }, to: { part: 'b', edge: 'max' },
    }],
  })[0];
}

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `Ожидалось ${b}, получено ${a}`);

test('точки относятся к разным граням, стрелки показывают проекцию размера только вдоль X', () => {
  const svg = surface();
  const dimension = measured();
  const before = structuredClone(dimension);
  // При таком азимуте 1 мм по X занимает 0,8 пикселя, 1 мм по Z сдвигает точку на −0,6.
  drawControlDimension(svg, view(600, 0, 800), dimension, 600, 400);
  const [a, b] = svg.all('circle').map(n => n.attrs);
  near(a.cx, 300);
  near(a.cy, 240);
  near(b.cx, 320.1);
  near(b.cy, 130);
  const axis = svg.all('line').find(n => n.attrs.class === 'p3d-control-axis').attrs;
  near(axis.x2 - axis.x1, 80.1);
  near(axis.y2 - axis.y1, 0);
  const extensions = svg.all('line').filter(n => n.attrs.class === 'p3d-control-extension');
  assert.equal(extensions.length, 2);
  for (const [i, node] of extensions.entries()) {
    near(node.attrs.x1, [a, b][i].cx);
    near(node.attrs.y1, [a, b][i].cy);
    near(node.attrs.x2, axis['x' + (i + 1)]);
    near(node.attrs.y2, axis['y' + (i + 1)]);
  }
  assert.equal(svg.all('polygon').length, 2);
  assert.equal(svg.all('text')[0].textContent, '100,125 мм');
  assert.equal(svg.attrs['data-control-id'], 'dx');
  assert.deepEqual(dimension, before);
});

test('вдоль X даже при разнесённых точках скрывает стрелки, при выходе точек за экран предлагает вписать', () => {
  const svg = surface();
  const dimension = measured();
  const camera = view(0, 0, 1000);
  const draw = c => drawControlDimension(svg, c, dimension, 600, 400);
  draw(camera);
  assert.equal(svg.attrs['data-control-id'], 'dx');
  draw(view(1000, 0, 0));
  assert.equal(svg.all('line').length, 0);
  assert.equal(svg.all('circle').length, 0);
  assert.equal(svg.attrs['data-control-id'], undefined);
  assert.equal(svg.all('text')[0].textContent, 'Поверните модель для замера');
  camera.zoom = 4;
  camera.updateProjectionMatrix();
  draw(camera);
  assert.equal(svg.all('polygon').length, 0);
  assert.equal(svg.attrs['data-control-id'], undefined);
  assert.match(svg.all('text')[0].textContent, /впишите/i);
  camera.zoom = 2;
  camera.updateProjectionMatrix();
  draw(camera);
  assert.equal(svg.attrs['data-control-id'], 'dx');
  near(svg.all('circle')[1].attrs.cx, 500.25);
});

test('на коротком замере глубины маркеры не закрывают друг друга, стрелки вынесены наружу', () => {
  const svg = surface();
  const depth = measureControlDimensions({
    name: 'Задняя стенка', size: [400, 300, 4], materials: { oak: { color: '#b8976c' } }, motions: [],
    parts: [{ id: 'back', name: 'Стенка', center: [0, 0, 2], size: [400, 300, 4], material: 'oak' }],
    controlDimensions: [{
      id: 'depth', label: 'Толщина', source: 'confirmed', axis: 'z', mm: 4,
      from: { part: 'back', edge: 'min' }, to: { part: 'back', edge: 'max' },
    }],
  })[0];
  drawControlDimension(svg, view(1000, 0, 0), depth, 600, 400);
  const [a, b] = svg.all('circle').map(n => n.attrs);
  near(a.cx, 300);
  near(b.cx, 296);
  assert.ok(+a.r + +b.r < 4);
  const [first, second] = svg.all('polygon').map(n => n.attrs.points.split(' ').map(pair => parseFloat(pair)));
  near(first[0], 300);
  near(second[0], 296);
  assert.ok(first[1] > 300 && second[1] < 296);
});

function panelHeight(width) {
  const size = [width, 700 / 3, 18];
  const center = [width / 2, 350 / 3, 9];
  const [dimension] = measureControlDimensions({
    name: 'Панель', size, materials: { oak: { color: '#b8976c' } }, motions: [],
    parts: [{ id: 'a', name: 'Панель', center, size, material: 'oak' }],
    controlDimensions: [{
      id: 'third', label: 'Высота панели', source: 'calculated', axis: 'y', mm: 700 / 3,
      from: { part: 'a', edge: 'min' }, to: { part: 'a', edge: 'max' },
    }],
  });
  return dimension;
}

test('длинная дробь по высоте не скрывает замер на узком холсте', () => {
  const dimension = panelHeight(500);
  for (const [width, height] of [[320, 420], [320, 236], [230, 156]]) {
    const svg = surface();
    const camera = new OrthographicCamera(-width / 2, width / 2, height / 2, -height / 2, 1, 2000);
    camera.position.set(250, 350 / 3, 1000);
    camera.zoom = (width - 68) / 500;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    drawControlDimension(svg, camera, dimension, width, height);
    assert.equal(svg.attrs['data-control-id'], 'third', `Холст ${width} × ${height}`);
    const axis = svg.all('line').find(n => n.attrs.class === 'p3d-control-axis').attrs;
    near(axis.y1 - axis.y2, camera.zoom * 700 / 3);
    assert.equal(svg.all('text')[0].textContent, '233,33333333333 мм');
    const box = svg.all('rect')[0].attrs;
    assert.ok(+box.x >= 0 && +box.x + +box.width <= width);
    assert.ok(+box.y >= 0 && +box.y + +box.height <= height);
    assert.ok(+axis.x1 < +box.x || +axis.x1 > +box.x + +box.width);
    for (const { attrs } of svg.all('circle')) {
      assert.ok(+attrs.cy - +attrs.r > +box.y + +box.height || +attrs.cy + +attrs.r < +box.y);
    }
  }
});

test('короткая проекция сохраняет дробь, при нехватке места подсказывает приблизить модель', () => {
  const dimension = panelHeight(2000);
  const svg = surface();
  for (const width of [230, 320]) {
    const camera = new OrthographicCamera(-width / 2, width / 2, 78, -78, 1, 2000);
    camera.position.set(1000, 350 / 3, 1000);
    camera.zoom = (width - 68) / 2000;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    drawControlDimension(svg, camera, dimension, width, 156);
    if (width === 230) {
      assert.equal(svg.all('text')[0].textContent, 'Приблизьте или поверните');
      assert.equal(svg.all('line').length, 0);
    } else {
      assert.equal(svg.all('text')[0].textContent, '233,33333333333 мм');
      const axis = svg.all('line').find(n => n.attrs.class === 'p3d-control-axis').attrs;
      near(axis.y1 - axis.y2, 29.4);
      const box = svg.all('rect')[0].attrs;
      assert.ok(+box.x >= 0 && +box.x + +box.width <= width);
    }
  }
});
