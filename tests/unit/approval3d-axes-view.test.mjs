import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { makeAxesHtml } from '../../scripts/approval3d/axes-viewer.mjs';

const projection = {
  profile: '23.15',
  coverage: 'partial',
  counts: { panels: 2, usedPanels: 1, axes: 1, usedAxes: 1, crossings: 1, touches: 0, uncertain: 0, missed: 0 },
  panels: [{ uid: 81, min: [-40, 0, 0], max: [80, 120, 16], origin: [0, 0, 0], rotation: [0, 0, 0, 1], processed: true }],
  axes: [{ ownerUid: 92, index: 0, diameter: 6, mode: 0, start: [-10, 30, -1], end: [-10, 30, 8] }],
  hits: [{ panelUid: 81, ownerUid: 92, index: 0, kind: 'crossing', entry: [-10, 30, 0], exit: [-10, 30, 8],
    length: 8, through: false }],
  warnings: ['Пропуск </script><script>void 0</script>'],
};
const sha256 = 'a0'.repeat(32);

test('карта сохраняет исходные числа, охват и SHA файла в данных, отдельно от лицензированного кода', async () => {
  const html = await makeAxesHtml({ sha256, projection, path: 'тайный путь' });
  assert.ok(/^<!doctype html>/i.test(html));
  assert.ok(!/<script[^>]+\bsrc=|<link[^>]+\bhref=|<iframe\b|\beval\s*\(|тайный путь/i.test(html));
  assert.equal(html.match(/<script\b/gi)?.length, 2);
  assert.equal(html.match(/<\/script\s*>/gi)?.length, 2);
  const scene = html.match(/<script[^>]+type="application\/json"[^>]*>([\s\S]*?)<\/script>/i);
  assert.deepEqual(JSON.parse(scene[1]), { sha256, projection });
  const js = html.match(/<script>([\s\S]+?)<\/script>/)[1];
  const css = html.match(/<style>([\s\S]+?)<\/style>/)[1];
  assert.ok(html.includes(`script-src 'sha256-${createHash('sha256').update(js).digest('base64')}';`));
  assert.ok(html.includes(`style-src 'sha256-${createHash('sha256').update(css).digest('base64')}';`));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes('Permission is hereby granted'));
});

test('карта отказывает явно при превышении бюджета и неверном SHA', async () => {
  for (const excess of [
    { panels: Array(20001).fill(projection.panels[0]) },
    { axes: Array(20001).fill(projection.axes[0]) },
    { hits: Array(25001).fill(projection.hits[0]) },
    { warnings: ['Я'.repeat(4 * 1024 * 1024)] },
  ]) {
    await assert.rejects(makeAxesHtml({ sha256, projection: { ...projection, ...excess } }), /Превышен предел/);
  }
  await assert.rejects(makeAxesHtml({ sha256: '..', projection }), /SHA-256/);
});
