import { Box3 } from 'three';
import { describe, expect, it } from 'vitest';
import { createPlacementOverlay } from '../../apps/web/src/planner-placement-overlay.js';
import type { PlacementHint } from '../../apps/web/src/planner-placement-editor-types.js';

const placed: PlacementHint = { target: { kind: 'window', id: 'win' }, valid: true, wallId: 'angled', offsetMm: 300,
  bottomMm: 850, topMm: 1910, outline: [{ xMm: 0, zMm: 0 }, { xMm: 600, zMm: 450 },
    { xMm: 480, zMm: 610 }, { xMm: -120, zMm: 160 }],
};

describe('Отображение чернового размещения в 3D', () => {
  it('рисует наклонный проём в нужной высоте, скрывает старый меш и возвращает черновик после отмены движения', () => {
    const overlay = createPlacementOverlay();
    try {
      overlay.setPending([placed, { target: { kind: 'door', id: 'removed' }, valid: true }]);
      const region = overlay.group.getObjectByName('window:win')!;
      const bounds = new Box3().setFromObject(region);
      expect(bounds.min.x).toBeCloseTo(-.12);
      expect(bounds.max.z).toBeCloseTo(.61);
      expect(bounds.min.y).toBeCloseTo(.85);
      expect(bounds.max.y).toBeCloseTo(1.91);
      expect(overlay.hiddenTargets()).toEqual(new Set(['window:win', 'door:removed']));
      expect(overlay.group.getObjectByName('door:removed')).toBeUndefined();
      overlay.setPreview({ ...placed, valid: false, reason: 'Пересечение.' });
      expect(region.visible).toBe(false);
      expect(overlay.group.getObjectByName('planner-placement-preview')?.visible).toBe(true);
      overlay.setPreview(undefined);
      expect(region.visible).toBe(true);
      overlay.setPending([]);
      expect(overlay.hiddenTargets().size).toBe(0);
    } finally { overlay.close(); }
  });
});
