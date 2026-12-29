import { test } from 'vitest';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { checkFeatures } from '../../apps/api/src/web/approval3d-ai-compact.js';
import { b3dExport } from '../../apps/api/src/web/export.js';
import { exportApprovalSketch } from '../../apps/api/src/web/approval3d-sketch.js';
import { recipeSections, recipeSpec } from '../../scripts/approval3d/recipe.mjs';
import { normalizeRoundCase, roundCaseSpec } from '../../scripts/approval3d/round-case.mjs';
import { compile, inspect } from '../../scripts/approval3d/geometry.mjs';
import { checkImportLimits, checkSceneLimits } from '../../apps/api/src/web/approval3d-ai-limits.js';

const sample = {
  kind: 'round', name: 'Стойка', size: [488, 705, 488], drawerCount: 3,
  handle: 'knob', pullProjection: 23, frontAngle: 104, gap: 3, rim: true,
  base: 'legs', baseHeight: 103, tips: true, wood: true, bodyColor: '#603015',
  frontColor: '#853525', topColor: '#A87166', hardwareColor: '#989697',
  dimensionSources: { width: 'confirmed', height: 'confirmed' },
};

test('Глубина круга и кнопок, независимые материалы и проверка полного хода', () => {
  const { spec, members, rows } = recipeSections(sample);
  assert.deepEqual(members, []);
  assert.deepEqual(rows, []);
  checkImportLimits(spec);
  const scene = compile(spec);
  checkSceneLimits(scene);
  const report = inspect(scene);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.bodySize, sample.size);
  assert.deepEqual(report.overallSize, [488, 705, 511]);
  assert.equal(scene.dimensionSources.depth, 'calculated');
  assert.equal(scene.motions.length, sample.drawerCount);
  const part = (id: string) => scene.parts.find(p => p.id === id)!;
  assert.equal(scene.materials[part('back.0').material].color, sample.bodyColor);
  assert.equal(scene.materials[part('cap').material].color, sample.topColor);
  assert.equal(scene.materials[part('drawer.1.face').material].color, sample.frontColor);
  assert.equal(scene.materials[part('drawer.1.handle').material].color, sample.hardwareColor);
  assert.equal(scene.parts.filter(p => p.id.endsWith('.toe')).length, 4);
  checkFeatures(scene, 'Четыре ножки, три кнопки.');
  assert.equal(scene.parts.filter(p => p.id.startsWith('upper.rim.')).length, 2);
  for (const [i, motion] of scene.motions.entries()) {
    assert.equal(motion.kind, 'slide');
    assert.deepEqual(motion.delta.slice(0, 2), [0, 0]);
    const fixed = part(motion.id + '.rail.1');
    assert.equal(fixed.motion, undefined);
    assert.ok(motion.delta[2] > fixed.size[2] * 0.6 && motion.delta[2] < fixed.size[2]);
    assert.equal(part(motion.id + '.slide.1').motion, motion.id);
    assert.equal(scene.parts.filter(p => p.motion === motion.id && p.role === 'handle').length, 3);
    const face = part(motion.id + '.face');
    assert.equal(face.motion, motion.id);
    assert.equal(face.shape, 'prism');
    assert.equal(face.center[1], part(motion.id + '.handle').center[1]);
    if (i) {
      const prior = part(scene.motions[i - 1].id + '.face');
      assert.ok(Math.abs(prior.center[1] - face.center[1] - face.size[1] - sample.gap) < 1e-8);
    }
    const arc = face.outline!.slice(0, face.outline!.length / 2);
    for (const [x, z] of arc) {
      assert.ok(Math.abs(Math.hypot(x, face.center[2] + z - 244) - 244) < 1e-8);
    }
    const angularWidth = 2 * Math.asin(arc.at(-1)![0] / 244);
    assert.ok(Math.abs(angularWidth - (sample.frontAngle * Math.PI / 180 - sample.gap / 244)) < 1e-8);
  }
});

test('Разный сектор, диаметр, число ящиков, цоколь и плоская крышка без ручек', () => {
  for (const [D, H, drawerCount, frontAngle] of [[300, 240, 1, 80], [736, 940, 4, 160]]) {
    const spec = recipeSpec({ kind: 'round', name: 'Круг', size: [D, H, D], drawerCount, frontAngle,
      base: drawerCount === 1 ? 'none' : 'plinth', rim: drawerCount > 1, handle: 'none', wood: false });
    const scene = compile(spec);
    checkSceneLimits(scene);
    assert.equal(scene.motions.length, drawerCount);
    assert.equal(scene.parts.some(p => p.role === 'handle'), false);
    assert.equal(scene.parts.some(p => p.id.startsWith('upper.rim.')), drawerCount > 1);
    assert.equal(scene.parts.some(p => p.id === 'plinth'), drawerCount > 1);
    assert.equal(scene.materials[scene.parts.find(p => p.id === 'drawer.1.face')!.material].texture, 'plain');
    const report = inspect(scene);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.warnings, []);
    assert.deepEqual(report.overallSize, [D, H, D]);
  }
});

test('Вместо произвольной геометрии, несовместимых замеров и тесного короба возвращается ошибка', () => {
  for (const patch of [
    { size: [495, 705, 491] }, { size: [488, 245, 488] }, { confirmedBodyDepth: 512 },
    { confirmedOverallDepth: 530 }, { confirmedFrontDepth: 521 }, { handle: 'none' },
    { frontAngle: 180 }, { gap: -1 }, { drawerCount: 0 }, { drawerCount: 5 }, { drawerCount: 1.5 },
    { parts: [] }, { bodyColor: 'url(file)' }, { base: 'plinth' }, { drawerBox: {} },
  ]) assert.throws(() => recipeSpec({ ...sample, ...patch }), Error, JSON.stringify(patch));
});

test('После замены диаметра и высоты сохраняются идентификаторы и отделка верхнего фасада', () => {
  const recipe = normalizeRoundCase(sample);
  assert.equal(recipe.depthToBody, true);
  assert.deepEqual(normalizeRoundCase(JSON.parse(JSON.stringify(recipe))), recipe);
  const spec = roundCaseSpec({ ...recipe, size: [520, 811, 520], drawerCount: 2 });
  spec.overrides = { 'drawer.1.face': { material: 'white' } };
  const scene = compile(spec);
  assert.deepEqual(scene.size, [520, 811, 520]);
  assert.equal(scene.motions.length, 2);
  assert.deepEqual(scene.parts.filter(p => p.material === 'white').map(p => p.id), ['drawer.1.face']);
  assert.equal(scene.materials[scene.parts.find(p => p.id === 'drawer.2.face')!.material].color, sample.frontColor);
});

test('Для недопустимых размеров указаны границы, для черновика видны расчётные допущения', () => {
  assert.throws(() => normalizeRoundCase({ ...sample, size: [220, 485, 220] }), /диаметр.*300.*1200/iu);
  assert.throws(() => normalizeRoundCase({ ...sample, drawerCount: 6 }), /1.*4.*ящик/iu);
  assert.throws(() => normalizeRoundCase({ ...sample, frontAngle: 180 }), /80.*160/iu);
  const assumptions = roundCaseSpec(sample).assumptions!.join(' ');
  assert.match(assumptions, /стенок 18 мм/iu);
  assert.match(assumptions, /103 мм/u);
  assert.match(assumptions, /зазор.*3 мм/iu);
  assert.match(assumptions, /выступ.*23 мм/iu);
});

test('На предельных углах короб сопряжён с фасадом и проходит сквозь проём при любом выдвижении', () => {
  for (const [d, frontAngle, gap] of [[300, 80, 6], [1200, 160, 1], [415, 134, 2]]) {
    const scene = compile(recipeSpec({ ...sample, size: [d, 815, d], drawerCount: 4, frontAngle, gap }));
    checkSceneLimits(scene);
    const r = d / 2;
    const part = (id: string) => scene.parts.find(p => p.id === id)!;
    const polygon = (id: string) => {
      const { center, outline } = part(id);
      return outline!.map(([x, z]) => [center[0] + x - r, center[2] + z - r]);
    };
    const wall = polygon('back.0').at(-1)!;
    const face = polygon('drawer.1.face');
    const inside = face.slice(face.length / 2);
    // При сдвиге к +Z угол точек фасада относительно оси только уменьшается.
    const angle = Math.atan2(wall[0], wall[1]);
    for (const [x, z] of face) assert.ok(z > 0 && Math.atan2(Math.abs(x), z) < angle);
    for (const id of ['bottom', 'side.1', 'side.-1']) {
      const outline = polygon('drawer.1.' + id);
      for (const [x, z] of outline.slice(1, -1)) {
        assert.ok(inside.some(([u, v]) => Math.hypot(u - x, v - z) < 1e-8));
      }
    }
    // Задние углы находятся внутри стенки с запасом на хорду. После прохода
    // середины корпуса весь короб и обе направляющие уже узкой части проёма.
    const support = part('support.1');
    const edge = support.center[0] - r + support.size[0] / 2;
    const back = support.center[2] - r - support.size[2] / 2;
    assert.ok(edge < wall[0] && Math.hypot(edge, back) < Math.hypot(wall[0], wall[1]) - 1);
    for (const p of scene.parts.filter(p => p.motion && !p.role && !p.id.endsWith('.face'))) {
      assert.ok(Math.abs(p.center[0] - r) + p.size[0] / 2 < edge);
      assert.ok(p.center[2] - r - p.size[2] / 2 >= back - 1e-8);
    }
    for (const id of ['back.0', 'back.1', 'back.2', 'back.3', 'drawer.1.face']) {
      const points = polygon(id);
      const outer = points.slice(0, points.length / 2);
      for (let i = 1; i < outer.length; i++) {
        const [u, v] = outer[i - 1], [x, z] = outer[i];
        assert.ok(r - Math.hypot((u + x) / 2, (v + z) / 2) < 0.05);
      }
    }
  }
});

const exporter = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url,
));

test('Обратная проверка эскиза B3D учитывает выступ ручек и группы движения', { skip: !existsSync(exporter) }, async () => {
  const spec = recipeSpec(sample);
  const scene = compile(spec);
  const { report } = await exportApprovalSketch({ spec, scene, recipe: sample }, b3dExport(exporter));
  assert.equal(report.releaseAllowed, false);
  assert.equal(report.parts, scene.parts.length);
  assert.equal(report.motions, sample.drawerCount);
  assert.equal(report.dimensions.depth, sample.size[2] + sample.pullProjection);
});
