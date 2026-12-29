import assert from 'node:assert/strict';
import { test } from 'vitest';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs';
import { defaultDrawerOrder, remapDrawerOverrides } from '../../apps/api/src/web/approval3d-ai-member-map.js';
import { editTransaction } from '../../apps/api/src/web/approval3d-ai-transaction.js';

const recipe = { name: 'Тумба', kind: 'round', size: [510, 650, 510], drawerCount: 2, handle: 'knob' };
function build(drawerCount: number, handle = 'knob') {
  return recipeSpec({ ...recipe, drawerCount, handle });
}

function painted() {
  const spec = build(2);
  spec.materials = { ...spec.materials, blue: { color: '#143FC7' }, red: { color: '#BE2210' } };
  spec.overrides = {
    cap: { material: 'black' },
    'drawer.1.face': { material: 'blue' },
    'drawer.2.face': { material: 'red' },
    'drawer.2.bottom': { grain: 'y' },
    'drawer.2.side.-1': { material: 'white' },
    'drawer.2.handle.stem': { material: 'black' },
    'drawer.2.rail.1': { material: 'white' },
  };
  return { spec, scene: compile(spec) };
}

test('При удалении верхнего ящика нижний сохраняет все назначения, включая неподвижную направляющую', () => {
  const current = painted();
  const saved = structuredClone(current);
  const next = build(1);
  next.materials = current.spec.materials;
  next.overrides = remapDrawerOverrides(current, compile(next), ['drawer.2']);
  assert.deepEqual(next.overrides, {
    cap: { material: 'black' },
    'drawer.1.face': { material: 'red' },
    'drawer.1.bottom': { grain: 'y' },
    'drawer.1.side.-1': { material: 'white' },
    'drawer.1.handle.stem': { material: 'black' },
    'drawer.1.rail.1': { material: 'white' },
  });
  const scene = compile(next);
  const face = scene.parts.find(p => p.id === 'drawer.1.face')!;
  assert.equal(scene.materials[face.material].color, '#BE2210');
  assert.deepEqual(current, saved);
});

test('Вставка в середину и перестановка ящиков не смешивают индивидуальные отделки', () => {
  const current = painted();
  const inserted = remapDrawerOverrides(current, compile(build(3)), ['drawer.1', null, 'drawer.2']);
  assert.equal(inserted['drawer.1.face'].material, 'blue');
  assert.equal(inserted['drawer.3.face'].material, 'red');
  assert.ok(!Object.keys(inserted).some(id => id.startsWith('drawer.2.')));
  const swapped = remapDrawerOverrides(current, compile(build(2)), ['drawer.2', 'drawer.1']);
  assert.equal(swapped['drawer.1.face'].material, 'red');
  assert.equal(swapped['drawer.2.face'].material, 'blue');
  assert.equal(swapped['drawer.1.bottom'].grain, 'y');
  assert.equal(swapped['drawer.2.bottom'], undefined);
});

test('Отделка в том же ответе ИИ относится к новой позиции оставшегося ящика', () => {
  const result = editTransaction(painted(), recipe, {
    kind: 'edit', operations: [
      { op: 'recipe', patch: { drawerCount: 1, drawerOrder: ['drawer.2'] } },
      { op: 'finish', ids: ['drawer.1.face'], set: { texture: 'wood' } },
    ],
  }, { instruction: 'Убери верхний ящик. На оставшемся фасаде покажи шпон.' });
  assert.equal(result.kind, 'edit');
  const scene = compile(result.spec);
  const face = scene.parts.find(p => p.id === 'drawer.1.face')!;
  assert.equal(scene.materials[face.material].color, '#BE2210');
  assert.equal(scene.materials[face.material].texture, 'wood');
  assert.equal(scene.motions.length, 1);
});

test('Локальное изменение количества сохраняет ящики сверху вниз. Удалённые детали не получают назначений', () => {
  const current = painted();
  assert.deepEqual(defaultDrawerOrder(current.scene, 3), ['drawer.1', 'drawer.2', null]);
  const order = defaultDrawerOrder(current.scene, 1);
  assert.deepEqual(remapDrawerOverrides(current, compile(build(1)), order), {
    cap: { material: 'black' }, 'drawer.1.face': { material: 'blue' },
  });
  const unchanged = remapDrawerOverrides(current, current.scene);
  assert.deepEqual(unchanged, current.spec.overrides);
  const noHandles = remapDrawerOverrides(current, compile(build(2, 'none')));
  assert.equal(noHandles['drawer.2.handle.stem'], undefined);
  assert.equal(noHandles['drawer.2.face'].material, 'red');
});

test('Отказ при неизвестном, повторном или потерянном ящике, а также при неполном порядке', () => {
  const current = painted();
  const three = compile(build(3));
  for (const order of [undefined, ['drawer.1', 'drawer.2'], ['drawer.1', 'drawer.1', null],
    ['drawer.2', null, null], ['drawer.3', 'drawer.2', null], ['drawer.1.face', null, 'drawer.2']]) {
    assert.throws(() => remapDrawerOverrides(current, three, order), { statusCode: 422 });
  }
  assert.throws(() => remapDrawerOverrides(current, compile(build(1)), [null]), { statusCode: 422 });
  assert.throws(() => remapDrawerOverrides(current, current.scene, [null, 'drawer.2']), { statusCode: 422 });
});
