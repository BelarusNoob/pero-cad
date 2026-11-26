import { describe, expect, it } from 'vitest';
import { buildProfiledCabinet } from '../src/casework-profile-construction.js';
import type { ProfiledFront } from '../src/casework-front-relief.js';
import { makeGlb } from '../src/glb.js';
import { nativeChild, nativeValue, readNativeArtifact } from '../src/native-artifact.js';
import { compileScene } from '../src/scene.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const body = { id: 'cabinet', name: 'Консоль', width: 800, height: 300, depth: 400, x: 0, y: 0, z: 0, yaw: 0 } as const;
const stock = { board: 'board-enamel-ivory', front: 'front-enamel-ivory' };
const profile: ProfiledFront = { kind: 'drawers', count: 2, arrangement: 'x',
  relief: { rings: 3, corners: 'square', style: 'stepped' }, basis: 'Видны две деревянные кнопки на самостоятельных фасадах.',
  pull: { kind: 'knob', section: 'round', orientation: 'horizontal', lengthRatio: .11, finish: 'wood' } };
const cabinet = (brief = '') => buildProfiledCabinet(body, profile, stock, brief, false, 0, new Set());

describe('Деревянная ручка-кнопка на профилированном фасаде', () => {
  it('изготавливает по одному точёному зацепу и отверстию на ящик, сохраняя видимую древесную отделку', () => {
    const spec = cabinet('Длина ручки 36 мм.');
    expect(spec.modules[0].frontHandle).toMatchObject({ kind: 'knob', centers: 0, length: 36, materialId: 'component-wood-pull' });
    const scene = compileScene(spec), knobs = scene.solids!.filter(part => part.role === 'handle');
    expect(knobs).toHaveLength(2);
    expect(new Set(knobs.map(part => part.groupId)).size).toBe(2);
    for (const knob of knobs) {
      expect(knob).toMatchObject({ role: 'handle', materialId: 'component-wood-pull', geometry: { kind: 'turned' } });
      expect(knob.sku).toBeUndefined();
      expect(knob.max[0] - knob.min[0]).toBeCloseTo(36, 5);
      expect(knob.max[1] - knob.min[1]).toBeCloseTo(36, 5);
      expect(scene.motions?.filter(motion => motion.tracks.some(track => track.partIds.includes(knob.id)))).toHaveLength(1);
    }
    for (const front of scene.panels.filter(part => part.role === 'drawer-front')) {
      expect(front.holes).toEqual([{ face: 'max', diameter: 4.5, depth: front.max[2] - front.min[2],
        center: [(front.max[0] - front.min[0]) / 2, (front.max[1] - front.min[1]) / 2] }]);
      expect(front.milling).toHaveLength(3);
    }
    expect(() => verifyGlbParts(makeGlb(scene), scene)).not.toThrow();
  });

  it('оставляет явно гладкий фасад без крепежа и отвергает два посадочных центра у кнопки', () => {
    const without = compileScene(cabinet('Сделай без ручек.'));
    expect(without.solids?.filter(part => part.role === 'handle') ?? []).toHaveLength(0);
    expect(without.panels.filter(part => part.role === 'drawer-front').every(part => part.holes.length === 0)).toBe(true);
    const forged = cabinet();
    forged.modules[0].frontHandle!.centers = 20;
    expect(() => compileScene(forged)).toThrow(/кнопки/u);
    expect(() => cabinet('Длина ручки 300 мм.')).toThrow(/не помещается/u);
  });

  it.skipIf(!hasB3dExporter)('считывает в нативном файле одно тело вращения и один сверлёный центр на фасад', () => {
    const scene = compileScene(cabinet());
    const bytes = exportB3dBytesForTest(scene), parts = readNativeArtifact(bytes);
    expect(() => verifyB3dParts(bytes, scene)).not.toThrow();
    for (const knob of scene.solids!.filter(part => part.role === 'handle')) {
      expect(nativeValue(parts.get(knob.id)?.node, 'Type')).toBe(2001);
      expect(parts.get(knob.id)?.properties.get('PERO_MATERIAL_ID')).toBe('component-wood-pull');
    }
    for (const face of scene.panels.filter(part => part.role === 'drawer-front')) {
      const cuts = nativeChild(parts.get(face.id)?.node, 'Cuts')?.children ?? [];
      expect(cuts.filter(cut => nativeValue(cut, 'Sign') === 'BAZIS_AUTO_CIRCULAR_MILLING_V1')).toHaveLength(1);
    }
  });
});
