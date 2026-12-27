import assert from 'node:assert/strict';
import test from 'node:test';
import { makeHtml } from '../../scripts/approval3d/viewer.mjs';
import { controlOptions } from '../../scripts/approval3d/viewer-control-panel.mjs';

const scene = {
  name: 'Шкаф', size: [400, 200, 18],
  materials: { oak: { color: '#b8976c' } }, motions: [],
  parts: [
    { id: 'a', name: 'Нижняя', center: [200, 49, 9], size: [400, 98, 18], material: 'oak' },
    { id: 'b', name: 'Верхняя', center: [200, 150, 9], size: [400, 100, 18], material: 'oak' },
  ],
  controlDimensions: [{
    id: 'to-seam', label: 'До шва </script><img src=x>', source: 'drawing', axis: 'y', mm: 99.0005,
    from: { part: 'a', edge: 'min' }, to: { seam: ['a', 'b'] },
  }],
};

test('автономный просмотр включает замеры, а текст из задания остаётся только в данных', async () => {
  const html = await makeHtml(scene);
  assert.ok(html.includes('Контрольные размеры'), 'В автономном файле нет инструмента замеров');
  assert.ok(html.includes('Выберите замер'), 'Недоступен выбор отрезка');
  assert.equal(html.match(/<\/script\s*>/gi)?.length, 2);
  assert.ok(!html.includes('<img src=x>'));
});

test('до середины шва показана длина по модели, даже если исходный размер отличается в пределах допуска', () => {
  const [item] = controlOptions(scene);
  assert.equal(item.value, '99 мм');
  assert.equal(item.source, 'С чертежа');
  assert.equal(item.start, 'Нижняя грань «Нижняя»');
  assert.equal(item.end, 'Середина шва между «Нижняя» и «Верхняя»');
  assert.deepEqual(item.dimension.start, [200, 0, 9]);
  assert.deepEqual(item.dimension.end, [200, 99, 9]);
});

test('привязки следуют осям модели, а источник берётся только из самого замера', () => {
  const size = (axis, mm, source) => ({
    id: axis, label: axis, axis, mm, source,
    from: { part: 'a', edge: 'min' }, to: { part: 'a', edge: 'max' },
  });
  const [width, depth] = controlOptions({
    ...scene, dimensionSources: { width: 'confirmed', depth: 'assumed' },
    controlDimensions: [size('x', 400, 'calculated'), size('z', 18, 'confirmed')],
  });
  assert.equal(width.source, 'Расчёт');
  assert.equal(depth.source, 'Подтверждено');
  assert.match(width.start, /^Левая грань/);
  assert.match(width.end, /^Правая грань/);
  assert.match(depth.start, /^Задняя грань/);
  assert.match(depth.end, /^Передняя грань/);
});

test('нет предложений для старой модели, а неверный отрезок отклоняется вместе со всем списком', () => {
  assert.deepEqual(controlOptions({ ...scene, controlDimensions: undefined }), []);
  const incorrect = { ...scene.controlDimensions[0], id: 'bad', to: { part: 'a', edge: 'max' } };
  assert.throws(() => controlOptions({ ...scene, controlDimensions: [...scene.controlDimensions, incorrect] }), /получилось 98 мм/);
});

test('для одноимённых фасадов панель уточняет обе стороны шва', () => {
  const [item] = controlOptions({ ...scene, parts: scene.parts.map(p => ({ ...p, name: 'Фасад' })) });
  assert.equal(item.end, 'Середина шва между «Фасад» (a) и «Фасад» (b)');
});
