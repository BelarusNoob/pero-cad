import { deflateSync, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { checkApproval } from '../../apps/api/src/web/approval3d-ai.js';
import { exportApprovalSketch } from '../../apps/api/src/web/approval3d-sketch.js';
import { sketchGeometry } from '../../apps/api/src/web/approval3d-sketch-geometry.js';
import { verifySketch } from '../../apps/api/src/web/approval3d-sketch-verify.js';
import { readB3dCamera } from '../../packages/web-model/src/b3d-camera.js';
import { nativeChild, nativeValue, readNativePreviewModel } from '../../packages/web-model/src/native-artifact.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';

function revision(width = 520, view?: { azimuth: number; elevation: number }) {
  const size = [width, 400, 24];
  return checkApproval({
    name: 'Пробный фасад', size, ...(view && { view }),
    parts: [{ id: 'face', name: 'Фасад', material: 'oak', size, center: size.map(x => x / 2) }],
  });
}

describe.skipIf(!hasB3dExporter)('Камера эскиза из экспортёра B3D', () => {
  it.each([
    { name: 'порог широкого изделия', width: 700, azimuth: .55, elevation: .29 },
    { name: 'широкое изделие', width: 701, azimuth: .55, elevation: .39 },
    { name: 'с фасада', view: { azimuth: 0, elevation: 0 }, azimuth: 0, elevation: 0 },
    { name: 'слева и снизу', view: { azimuth: -.63, elevation: -.25 }, azimuth: -.63, elevation: -.25 },
    { name: 'сзади', view: { azimuth: Math.PI, elevation: .2 }, azimuth: Math.PI, elevation: .2 },
    { name: 'сверху', view: { azimuth: .5, elevation: Math.PI / 2 }, azimuth: .5, elevation: Math.PI / 2 - .01 },
    { name: 'снизу', view: { azimuth: -.5, elevation: -Math.PI / 2 }, azimuth: -.5, elevation: .01 - Math.PI / 2 },
  ])('сохраняет направление просмотра ($name)', async ({ width, view, azimuth, elevation }) => {
    const { bytes } = await exportApprovalSketch(revision(width, view), async scene => exportB3dBytesForTest(scene));
    const { camera } = readNativePreviewModel(bytes);
    expect(nativeValue(camera, 'AngleX')).toBeCloseTo(elevation * 180 / Math.PI, 11);
    expect(nativeValue(camera, 'AngleY')).toBeCloseTo(-azimuth * 180 / Math.PI, 11);
    expect(readB3dCamera(camera)?.direction).toEqual([
      expect.closeTo(Math.cos(elevation) * Math.sin(azimuth), 12),
      expect.closeTo(Math.sin(elevation), 12),
      expect.closeTo(Math.cos(elevation) * Math.cos(azimuth), 12),
    ]);
  });

  it('читает прежнюю камеру при импорте и блокирует её подстановку в новый эскиз', async () => {
    const input = revision();
    const { scene } = sketchGeometry(input.scene);
    const previous = { ...scene, sketchView: undefined };
    const legacy = exportB3dBytesForTest(previous);
    const { camera } = readNativePreviewModel(legacy);
    expect(nativeValue(camera, 'AngleY')).toBe(152);
    expect(readB3dCamera(camera)?.direction[2]).toBeLessThan(0);
    await expect(exportApprovalSketch(input, async () => legacy)).rejects.toMatchObject({ statusCode: 422 });
  });

  it('сверяет даже согласованную подмену камеры в служебной сцене и файле с исходной редакцией', () => {
    const { scene: source } = revision();
    const changed = { ...sketchGeometry(source).scene, sketchView: { azimuth: -.55, elevation: .29 } };
    const bytes = exportB3dBytesForTest(changed);
    expect(() => verifySketch(bytes, changed, source)).toThrow(/расходится/iu);
  });

  it('останавливает выдачу при подмене любого угла, компонента NavRot, центра, масштаба или структуры', async () => {
    const input = revision();
    const { bytes } = await exportApprovalSketch(input, async scene => exportB3dBytesForTest(scene));
    const { camera } = readNativePreviewModel(bytes);
    const offset = bytes.indexOf(Buffer.from([1, 0, 0, 255, 1])) + 5;
    const original = inflateSync(bytes.subarray(offset));
    async function reject(doc: Buffer, field: string) {
      const damaged = Buffer.concat([bytes.subarray(0, offset), deflateSync(doc)]);
      await expect(exportApprovalSketch(input, async () => damaged), field).rejects.toThrow(/обратную проверку/iu);
    }
    // Камера завершает документ, FixedPos и NavPos содержат одинаковый центр.
    for (const [node, keys] of [
      [camera, ['AngleX', 'AngleY', 'Scale']],
      [nativeChild(camera, 'NavRot'), ['x', 'y', 'z', 'q']],
      [nativeChild(camera, 'NavPos'), ['x', 'y', 'z']],
      [nativeChild(camera, 'FixedPos'), ['x', 'y', 'z']],
    ] as const) {
      for (const key of keys) {
        const doc = Buffer.from(original);
        const value = nativeValue(node, key) as number;
        const word = Buffer.alloc(8);
        word.writeDoubleLE(value);
        let index = doc.lastIndexOf(word);
        if (node?.name === 'FixedPos') index = doc.lastIndexOf(word, index - 1);
        expect(index).toBeGreaterThan(0);
        doc.writeDoubleLE(value + 1e-8, index);
        await reject(doc, node?.name + '.' + key);
      }
    }
    const duplicate = Buffer.from(original);
    duplicate.write('AngleY', duplicate.indexOf('AngleX'), 'latin1');
    await reject(duplicate, 'повтор AngleY');
  });
});
