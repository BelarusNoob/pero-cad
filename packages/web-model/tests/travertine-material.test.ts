import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { compileWebModel } from '../src/index.js';
import { materialOptions, webSpecSchema } from '../src/spec.js';
import { getTextureAsset } from '../src/texture-library.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const materialId = 'worktop-quartz-travertine-light-20';
const imageId = 'light-travertine-grain';
const tile = 1200;

function sample() {
  const dimensions = { thickness: 20, materialId };
  return compileWebModel(webSpecSchema.parse({ version: 1, name: 'Светлый травертин на трёх плоскостях', panels: [
    { ...dimensions, id: 'end-panel', name: 'Наружная щека', plane: 'yz', uSize: 1200, vSize: 420 },
    { ...dimensions, id: 'fascia', name: 'Вертикальная облицовка', plane: 'xy', uSize: 1600, vSize: 880, x: 500,
      rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
    { ...dimensions, id: 'counter', name: 'Столешница', plane: 'xz', uSize: 2400, vSize: 620, y: 1300, role: 'countertop' },
  ] }));
}

describe('Светлый травертин в каталоге и экспорте', () => {
  it('хранит цельную локальную плитку с направленным рисунком и мягким перепадом по стыкам', async () => {
    expect(materialOptions().find(m => m.id === materialId)).toMatchObject({ kind: 'board', thickness: 20, unit: 'м²',
      texture: { image: imageId, rotationDeg: 0, scaleMm: tile } });
    const asset = getTextureAsset(imageId)!;
    expect(asset.mimeType).toBe('image/jpeg');
    const { data, info: { width, height } } = await sharp(asset.bytes).greyscale().raw().toBuffer({ resolveWithObject: true });
    expect([width, height]).toEqual([1024, 1024]);
    const sampleStep = 32;
    let along = 0, across = 0;
    for (let y = 0; y < height - sampleStep; y += 4) for (let x = 0; x < width - sampleStep; x += 4) {
      const at = y * width + x;
      along += Math.abs(data[at] - data[at + width * sampleStep]);
      across += Math.abs(data[at] - data[at + sampleStep]);
    }
    expect(across).toBeGreaterThan(along * 1.6);
    let sideSeam = 0, endSeam = 0;
    for (let y = 0; y < height; y++) sideSeam += Math.abs(data[y * width] - data[(y + 1) * width - 1]);
    for (let x = 0; x < width; x++) endSeam += Math.abs(data[x] - data[(height - 1) * width + x]);
    expect(sideSeam / height).toBeLessThan(2);
    expect(endSeam / width).toBeLessThan(2);
  });

  it('вкладывает одну плитку в GLB и направляет её прожилки вверх или вдоль столешницы в масштабе 1200 мм', () => {
    const { glb } = sample();
    const end = 20 + glb.readUInt32LE(12);
    const doc = JSON.parse(glb.toString('utf8', 20, end));
    const bin = glb.subarray(end + 8);
    expect(doc.images.map((entry: { name: string }) => entry.name)).toEqual([imageId]);
    const image = doc.images[0];
    const view = doc.bufferViews[image.bufferView];
    expect(bin.subarray(view.byteOffset, view.byteOffset + view.byteLength)).toEqual(getTextureAsset(imageId)!.bytes);
    expect(doc.materials[0].pbrMetallicRoughness).toMatchObject({
      baseColorTexture: { index: 0 }, baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.6,
    });

    function measure(part: string, normalAxis: number, veinAxis: number) {
      const node = doc.nodes.find((item: { extras?: { partId?: string } }) => item.extras?.partId === part + '/panel');
      const primitive = doc.meshes[node.mesh].primitives[0];
      const read = (attr: string, size: number) => {
        const accessor = doc.accessors[primitive.attributes[attr]];
        const view = doc.bufferViews[accessor.bufferView];
        const offset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
        return Array.from({ length: accessor.count }, (_, i) => Array.from({ length: size }, (_, field) => bin.readFloatLE(offset + (i * size + field) * 4)));
      };
      const normals = read('NORMAL', 3), positions = read('POSITION', 3), uv = read('TEXCOORD_0', 2);
      const indices = normals.flatMap((normal, i) => normal[normalAxis] > 0.99 ? [i] : []);
      expect(indices).toHaveLength(6);
      const first = indices[0];
      for (const i of indices) expect(uv[i][1] - uv[first][1]).toBeCloseTo((positions[i][veinAxis] - positions[first][veinAxis]) * 1000 / tile, 6);
    }
    measure('end-panel', 0, 1);
    measure('fascia', 0, 1);
    measure('counter', 1, 0);
  });

  it.skipIf(!hasB3dExporter)('записывает штатный материал 20 мм и паспорт фактуры в B3D без фрезеровки поверхности', () => {
    const { scene } = sample();
    const panels = exportB3dForTest(scene).filter(object => child(object, 'Type')?.value === 4002);
    expect(panels).toHaveLength(3);
    for (const panel of panels) {
      expect(child(panel, 'Mat').value).toBe('Кварцевый агломерат «Светлый травертин» 20 мм');
      expect(child(panel, 'Thick').value).toBe(20);
      expect(child(panel, 'Cuts')?.children ?? []).toEqual([]);
      expect((child(panel, 'Contour').value as Buffer).readUInt32LE(0)).toBe(4);
      const fields = Object.fromEntries(child(child(panel, 'Params'), 'User').children.map(field => [child(field, 'Name').value, child(field, 'Value').value]));
      expect(fields).toMatchObject({ PERO_MATERIAL_ID: materialId, PERO_TEXTURE_IMAGE: imageId,
        PERO_TEXTURE_SCALE_MM: '1200', PERO_TEXTURE_ROTATION_DEG: '0' });
    }
  });
});
