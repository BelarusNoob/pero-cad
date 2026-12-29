import assert from 'node:assert/strict';
import { it } from 'vitest';
import { sketchGeometry } from '../../apps/api/src/web/approval3d-sketch-geometry.js';
import { attachApprovalMotions } from '../../packages/web-model/src/approval-b3d-motion.js';
import { importB3d } from '../../packages/web-model/src/b3d-import.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import type { DrawerBox } from '../../scripts/approval3d/drawer-box.mjs';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs';

const inset: DrawerBox = {
  bottom: 'insetRear', wallMm: 15, bottomMm: 10, gapMm: 9, depthMm: 25, travelMm: 0.01, riseMm: 8,
};
const profiles: DrawerBox[] = [
  inset,
  { ...inset, depthMm: 420, travelMm: 350, bottomMm: 1.25 },
  { ...inset, bottom: 'overlay', riseMm: 0, depthMm: 30.25, travelMm: 30.25 },
];

it.skipIf(!hasB3dExporter)('B3D сохраняет толщину коротких деталей, весь состав ящика и точный ход при повторном импорте', () => {
  for (const drawerBox of profiles) {
    const source = compile(recipeSpec({
      name: 'Тумба', kind: 'case', size: [720, 612, 522], handle: 'knob', drawerBox,
      bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
    }));
    const bytes = exportB3dBytesForTest(sketchGeometry(source).scene);
    const loaded = importB3d(attachApprovalMotions(bytes, source, 'sketch'), source.name);
    assert.equal(loaded.estimatedMotionIds, undefined);
    assert.equal(loaded.motions?.length, 2);
    const parts = [...loaded.panels, ...(loaded.solids ?? [])];
    for (const { id } of source.motions) {
      const members = source.parts.filter(p => p.motion === id);
      const face = loaded.panels.find(p => p.sourcePartId === id + '.face');
      assert.ok(face);
      const track = loaded.motions?.flatMap(m => m.tracks).find(t => t.partIds.includes(face.id));
      assert.ok(track?.type === 'slide');
      assert.deepEqual(track.offset, [0, 0, drawerBox.travelMm]);
      assert.deepEqual(track.partIds.map(key => parts.find(p => p.id === key)?.sourcePartId).sort(),
        members.map(p => p.id).sort());
      for (const panel of members.filter(p => p.material === 'inside')) {
        const plate = loaded.panels.find(p => p.sourcePartId === panel.id);
        assert.ok(plate?.frame);
        assert.equal(plate.frame.thickness, panel.id.endsWith('.bottom') ? drawerBox.bottomMm : drawerBox.wallMm);
        for (const axis of [0, 1, 2]) {
          assert.ok(Math.abs(plate.min[axis] - (panel.center[axis] - panel.size[axis] / 2)) < 1e-6);
          assert.ok(Math.abs(plate.max[axis] - (panel.center[axis] + panel.size[axis] / 2)) < 1e-6);
        }
      }
    }
  }
});
