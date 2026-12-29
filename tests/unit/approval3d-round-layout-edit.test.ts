import assert from 'node:assert/strict';
import { test } from 'vitest';
import { changeMaterials, exactTint, finishTargets } from '../../apps/api/src/web/approval3d-ai-edit.js';
import { revisionChanges } from '../../apps/api/src/web/approval3d-requirements.js';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { measureLayout } from '../../scripts/approval3d/geometry-layout.mjs';
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs';

test('Точная перекраска верхнего и нижнего фасада по отдельности сохраняет древесину, кнопки и открывание', () => {
  const spec = recipeSpec({ kind: 'round', name: 'Стенд', size: [475, 814, 475], drawerCount: 3,
    frontAngle: 144, gap: 4, wood: true, base: 'plinth', rim: true, handle: 'knob' });
  const scene = compile(spec);
  assert.deepEqual(measureLayout(scene), { diameter: 475, drawerRows: [1, 1, 1], doorRows: [], handles: 3,
    openCells: 0, openColumns: [] });
  for (const [command, id] of [
    ['Перекрась верхний фасад в #345652', 'drawer.1.face'],
    ['Перекрась нижний ящик тумбы в #345652', 'drawer.3.face'],
  ]) {
    const targets = finishTargets(scene, command, true);
    assert.deepEqual(targets?.map(p => p.id), [id]);
    const patch = exactTint(scene, targets!, command);
    const changed = compile(changeMaterials({ spec, scene }, patch, {
      targets, strict: true, recolor: true, includeDecor: false,
    }));
    assert.deepEqual(revisionChanges(scene, changed), { added: 0, removed: 0, geometry: 0, finish: 1, motions: 0 });
    const target = changed.parts.find(p => p.id === id)!;
    assert.deepEqual(changed.materials[target.material], { texture: 'wood', color: '#345652' });
    assert.deepEqual(measureLayout(changed), measureLayout(scene));
  }
});