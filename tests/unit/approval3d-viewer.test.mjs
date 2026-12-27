import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { makeHtml } from '../../scripts/approval3d/viewer.mjs';
import { sizeLabels } from '../../scripts/approval3d/viewer-dimensions.mjs';
import { inspect } from '../../scripts/approval3d/geometry.mjs';

const scene = {
  name: 'Тумба </script><script>alert("текст задания")</script>',
  size: [800, 700, 500],
  materials: { oak: { color: '#b8976c', texture: 'wood' } },
  parts: [{ id: 'front', name: 'Фасад', center: [400, 350, 491], size: [796, 696, 18], material: 'oak', motion: 'drawer' }],
  motions: [{ id: 'drawer', name: 'Ящик', kind: 'slide', delta: [0, 0, 320] }],
  assumptions: ['Высота < 710 мм'],
  questions: ['Уточнить размер? <img src="https://invalid.example/">'],
};

function withHandle(depth, changes = {}) {
  return {
    ...scene,
    size: [800, 700, 322],
    dimensionSources: { width: 'confirmed', height: 'confirmed', depth },
    parts: [
      { ...scene.parts[0], center: [400, 350, 161], size: [800, 700, 322] },
      { ...scene.parts[0], role: 'handle', id: 'grip', name: 'Ручка', center: [400, 350, 331],
        size: [18, 60, 10], rotation: [0, Math.PI / 2, 0], ...changes },
    ],
  };
}

test('габарит и концы размерной линии учитывают повёрнутую ручку в закрытом виде', () => {
  const model = withHandle('calculated');
  const before = structuredClone(model);
  const report = inspect(model);
  assert.equal(report.ok, true);
  assert.deepEqual(report.overallSize, [800, 700, 340]);
  const labels = sizeLabels(model);
  assert.equal([0, 2, 1].map(i => labels[i].value).join(' × '), '800 × 340 × 700');
  assert.equal(labels[2].label, 'Глубина с ручками 340 мм');
  assert.equal(labels[2].note, 'Глубина без ручек 322 мм, с ручками 340 мм');
  assert.deepEqual([labels[2].start, labels[2].end], [0, 340]);
  assert.deepEqual(model, before);
});

test('подтверждённая глубина остаётся размером без ручек, полный размер виден в пояснении', () => {
  const [,, depth] = sizeLabels(withHandle('confirmed'));
  assert.equal(depth.value, '322');
  assert.equal(depth.label, 'Глубина без ручек 322 мм');
  assert.equal(depth.note, 'Глубина без ручек 322 мм, с ручками 340 мм');
  assert.deepEqual([depth.start, depth.end], [0, 322]);
});

test('оценка глубины по повёрнутому контуру сохраняет знак и точность до сотых', () => {
  const model = withHandle('assumed', {
    shape: 'prism', outline: [[-9, -5], [9, -5], [9, 5]],
    center: [400, 350, 331.9], rotation: [0, Math.PI / 4, 0],
  });
  const [,, depth] = sizeLabels(model);
  assert.equal(depth.value, '≈334,73');
  assert.equal(depth.note, 'Глубина без ручек ≈322 мм, с ручками ≈334,73 мм');
  assert.equal(depth.end - depth.start, inspect(model).overallSize[2]);
});

test('ручка в границах корпуса или вылет в пределах 0,01 мм не требуют пояснения', () => {
  for (const z of [290, 313, 313.01]) {
    const [,, depth] = sizeLabels(withHandle('calculated', { center: [400, 350, z] }));
    assert.equal(depth.label, 'Глубина 322 мм');
    assert.equal(depth.note, undefined);
  }
});

test('файл просмотра содержит назначение эскиза и предупреждение о проверке перед изготовлением', async () => {
  const html = await makeHtml(scene);
  assert.ok(html.includes('Эскиз для согласования'), 'В автономном файле не указано назначение эскиза');
  assert.ok(html.includes('Перед изготовлением отдельно проверьте конструкцию, детали и фурнитуру.'));
});

test('файл просмотра автономен и сохраняет задание как данные, включая опасный для HTML текст', async () => {
  const html = await makeHtml(scene);
  assert.ok(/^<!doctype html>/i.test(html));
  assert.ok(!/<script[^>]+\bsrc=|<link[^>]+\bhref=|<img[^>]+\bsrc=|<iframe\b|\beval\s*\(/i.test(html));
  assert.equal(html.match(/<script\b/gi)?.length, 2);
  assert.equal(html.match(/<\/script\s*>/gi)?.length, 2);
  const data = html.match(/<script[^>]+type="application\/json"[^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(data, 'Не удалось прочитать встроенную сцену');
  assert.deepEqual(JSON.parse(data[1]), scene);
});

test('при генерации второй модели браузер разрешает только встроенный код, задания не смешиваются', async () => {
  const [first, second] = await Promise.all([makeHtml(scene), makeHtml({ ...scene, name: 'Шкаф' })]);
  assert.ok(!second.includes('текст задания'));
  assert.ok(!first.includes('Шкаф'));
  for (const html of [first, second]) {
    const js = html.match(/<script>([\s\S]+?)<\/script>/)?.[1];
    assert.ok(js);
    const hash = createHash('sha256').update(js).digest('base64');
    assert.ok(html.includes(`script-src 'sha256-${hash}';`));
    assert.ok(html.includes("default-src 'none'"));
    assert.ok(html.includes('Permission is hereby granted'), 'Условия распространения Three.js входят в автономный файл');
  }
});
