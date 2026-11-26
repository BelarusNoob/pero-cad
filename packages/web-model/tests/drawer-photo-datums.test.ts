import { describe, expect, it } from 'vitest';
import { locateRearGripRows, measureDrawerPhotoDatums } from '../src/drawer-photo-datums.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { compileScene } from '../src/scene.js';

function image(lines: readonly number[]) {
  const width = 500, height = 540, data = Buffer.alloc(width * height * 3, 180);
  for (let y = 57; y < 456; y++) for (let x = 91; x < 412; x++) {
    const groove = x > 112 && x < 391 && lines.some(line => Math.abs(line - y) <= 2);
    data.set(groove ? [35, 26, 18] : [119, 84, 60], 3 * (y * width + x));
  }
  return { width, height, data };
}

describe('Передние межфасадные проёмы по исходному фото', () => {
  it('находит все совместимые тёмные горизонтали, отклоняет лишнюю или недостающую', () => {
    const frame = [88, 53, 415, 452] as const, limbs = [91, 112, 390, 411] as const;
    const read = (lines: number[]) => measureDrawerPhotoDatums(image(lines), [...frame], [...limbs], 4);
    expect(read([76, 154, 254, 351])).toMatchObject({ widthPx: 320 });
    expect(read([76, 154, 351])).toBeUndefined();
    expect(read([76, 154, 212, 254, 351])).toBeUndefined();
  });

  it('выставляет центры реальных проёмов и сохраняет заводские J-зазоры', () => {
    const width = 960, height = 1200, imageHeight = 420;
    const gaps = { widthPx: 320, aboveBottomPx: [379, 299, 199, 104] };
    const blocks: FastPerception['blocks'] = [{ id: 'cabinet', name: 'Комод', kind: 'cabinet', bbox: [0, 30, 1000, 984],
      dimensions: { widthMm: width, heightMm: height, depthMm: 430 }, drawerPhotoDatums: gaps,
      frontCorners: { round: true, kind: 'front-to-side', photoProfile: { image: 1, widthPx: 500, columns: [91, 112, 390, 411] } },
      faces: [70, 152, 250, 334].map((top, index, ys) => ({ kind: 'drawer', count: 1,
        bbox: [66, Math.round(top / imageHeight * 1000), 934, Math.round((ys[index + 1] ?? 412) / imageHeight * 1000)],
        pull: { kind: 'recessed', milling: 'edge-open', openEdge: 'top', form: 'recess' } })),
    }];
    const seen: FastPerception = { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks, accessories: [] };
    const { spec } = compileFastCasework({ layout: seen, brief: 'Размеры 960 × 1200 × 430 мм. Четыре ящика.' });
    const scene = compileScene(spec), fronts = scene.panels.filter(panel => panel.role === 'drawer-front').sort((a, b) => b.max[1] - a.max[1]);
    expect(fronts).toHaveLength(4);
    expect(scene.solids?.filter(part => part.role === 'front-corner')).toHaveLength(2);
    const rail = scene.panels.find(panel => panel.role === 'fixed-fascia' && panel.name.includes('сверху'))!;
    for (const [i, panel] of fronts.entries()) {
      const ceiling = i === 0 ? rail.min[1] : fronts[i - 1].min[1];
      expect((ceiling + panel.max[1]) / 2).toBeCloseTo(gaps.aboveBottomPx[i] * width / gaps.widthPx, 2);
      expect(ceiling - panel.max[1]).toBeGreaterThanOrEqual(21.99);
      expect(panel.milling?.[0]).toMatchObject({ boundary: 'edge-open', face: 'max' });
    }
    expect(locateRearGripRows({ ...gaps, aboveBottomPx: [400, 299, 199, 104] }, width, height, 16, 2)).toBeUndefined();
  });
});
