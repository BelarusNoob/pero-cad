import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { makeHtml } from '../../scripts/approval3d/viewer.mjs';

const scene = {
  name: 'Тумба </script><script>alert("текст задания")</script>',
  size: [800, 700, 500],
  materials: { oak: { color: '#b8976c', texture: 'wood' } },
  parts: [{ id: 'front', name: 'Фасад', center: [400, 350, 491], size: [796, 696, 18], material: 'oak', motion: 'drawer' }],
  motions: [{ id: 'drawer', name: 'Ящик', kind: 'slide', delta: [0, 0, 320] }],
  assumptions: ['Высота < 710 мм'],
  questions: ['Уточнить размер? <img src="https://invalid.example/">'],
};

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
