import { readFileSync } from 'node:fs';
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { buildBazisPackage } from '../../apps/api/src/web/bazis-package.js';
import type { Scene } from '../../apps/api/src/web/types.js';

const jpeg = readFileSync(new URL('../../packages/web-model/assets/oak-veneer.jpg', import.meta.url));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN7kAAAAASUVORK5CYII=', 'base64');
const b3d = Buffer.from('BZ85 контрольный исходник', 'utf8');
const original: Scene['materials'][number] = {
  id: 'base-oak', name: 'Дуб', kind: 'front', color: '#806030', thickness: 18, unit: 'м²',
};
const appearance: Scene['materials'][number] = {
  ...original, id: 'appearance-control', baseMaterialId: original.id, color: '#514235',
  texture: { image: 'surface-test', rotationDeg: 37, scaleMm: 280 },
};
const scene: Scene = {
  name: 'Комплект', units: 'mm', modules: [{ id: 'body', name: 'Корпус' }],
  materials: [original, appearance],
  bounds: { min: [0, 0, 0], max: [100, 200, 18] },
  panels: [original, appearance].map((material, i) => ({
    id: 'panel-' + i, name: 'Панель ' + i, moduleId: 'body', materialId: material.id,
    role: 'front', plane: 'xy', min: [0, i * 100, 0], max: [100, (i + 1) * 100, 18], holes: [], edges: [],
  })),
};

function makeGlb(document: object, payload: Buffer): Buffer {
  const input = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, ...document }));
  const jsonSize = Math.ceil(input.length / 4) * 4;
  const binSize = Math.ceil(payload.length / 4) * 4;
  const result = Buffer.alloc(28 + jsonSize + binSize);
  result.write('glTF', 0, 4, 'ascii');
  result.writeUInt32LE(2, 4);
  result.writeUInt32LE(result.length, 8);
  result.writeUInt32LE(jsonSize, 12);
  result.write('JSON', 16, 4, 'ascii');
  result.fill(32, 20, 20 + jsonSize);
  input.copy(result, 20);
  result.writeUInt32LE(binSize, 20 + jsonSize);
  result.write('BIN\0', 24 + jsonSize, 4, 'ascii');
  payload.copy(result, 28 + jsonSize);
  return result;
}

function bundle(glb: Buffer, source: Scene = scene) {
  return unzipSync(buildBazisPackage({
    glb, scene: source, b3d, projectName: 'Шкаф', revision: 4,
    revisionId: 'f9a81b1c-7fb0-4f99-9d60-2ccbf2f0d672', createdAt: new Date('2026-02-06T15:00:00Z'),
  }));
}

describe('Архив B3D с сохранёнными текстурами', () => {
  const payload = Buffer.concat([png, jpeg]);
  const document = {
    buffers: [{ byteLength: payload.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: png.length },
      { buffer: 0, byteOffset: png.length, byteLength: jpeg.length },
      { buffer: 0, byteOffset: payload.length - 5, byteLength: 10 },
    ],
    images: [
      { name: 'surface-test', mimeType: 'image/png', bufferView: 0 },
      { name: 'oak-veneer', mimeType: 'image/jpeg', bufferView: 1 },
      { name: '../../bad', mimeType: 'image/png', bufferView: 0 },
      { name: 'foreign', mimeType: 'image/png', uri: 'https://invalid.example/path' },
      { name: 'outside-buffer', mimeType: 'image/jpeg', bufferView: 2 },
    ],
    textures: [{ source: 0 }, { source: 1 }],
    materials: [
      { pbrMetallicRoughness: { baseColorTexture: { index: 0 } } },
      { pbrMetallicRoughness: { baseColorTexture: { index: 1 } } },
    ],
    // glTF materials are intentionally ordered differently from the scene catalog.
    meshes: [{ primitives: [{ material: 1 }] }, { primitives: [{ material: 0 }] }],
    nodes: [
      { mesh: 0, extras: { partId: 'panel-0', materialId: original.id } },
      { mesh: 1, extras: { partId: 'panel-1', materialId: appearance.id } },
    ],
  };

  it('побайтно возвращает B3D и реальные JPEG/PNG, а назначения читаются через material index', () => {
    const files = bundle(makeGlb(document, payload));
    expect(Buffer.from(files['model.b3d'])).toEqual(b3d);
    expect(Object.keys(files).filter((name) => name.startsWith('textures/'))).toHaveLength(2);
    for (const name of Object.keys(files)) expect(name).not.toContain('..');
    const text = Buffer.from(files['manifest.json']).toString('utf8');
    const manifest = JSON.parse(text);
    expect(text).not.toContain('invalid.example');
    expect(text).not.toContain('../../bad');
    expect(manifest).toMatchObject({ format: 'pero-bazis-package', revision: 4, skippedImages: 2, nativeMaterialConflicts: [] });
    const [std, edited] = manifest.materials;
    expect(std).toMatchObject({ nativeMat: 'Дуб', textureId: 'oak-veneer', scaleMm: 390, partIds: ['panel-0'] });
    expect(edited).toMatchObject({
      nativeMat: 'Дуб [appearance-control]', baseMaterialId: 'base-oak', baseMaterialName: 'Дуб',
      color: '#514235', rotationDeg: 37, scaleMm: 280, partIds: ['panel-1'],
    });
    expect(Buffer.from(files[std.textureFile])).toEqual(jpeg);
    expect(Buffer.from(files[edited.textureFile])).toEqual(png);
  });

  it('выявляет неоднозначный Mat у двух различных назначений', () => {
    const oldScene: Scene = { ...scene, materials: [original, { ...appearance, baseMaterialId: undefined }] };
    const files = bundle(makeGlb(document, payload), oldScene);
    const manifest = JSON.parse(Buffer.from(files['manifest.json']).toString('utf8'));
    expect(manifest.nativeMaterialConflicts).toEqual(['Дуб']);
  });

  it('не смешивает текстуру кромки с Mat панели даже при одинаковом имени в БАЗИСе', () => {
    const edge: Scene['materials'][number] = { ...original, id: 'edge-oak', kind: 'edge', color: '#ab120d', unit: 'м' };
    const edged: Scene = {
      ...scene, materials: [...scene.materials, edge],
      panels: [
        { ...scene.panels[0], edges: [{ materialId: edge.id, contourIndex: 0, segmentIndex: 2, thickness: 1, width: 19 }] },
        scene.panels[1],
      ],
    };
    const glb = makeGlb({
      ...document,
      materials: [
        { ...document.materials[0], extras: { materialId: appearance.id } },
        { ...document.materials[1], extras: { materialId: original.id } },
        { pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, extras: { materialId: edge.id } },
      ],
      meshes: [
        { primitives: [{ material: 1 }, { material: 2, extras: { edgeMaterialId: edge.id } }] },
        document.meshes[1],
      ],
    }, payload);
    const files = bundle(glb, edged);
    const manifest = JSON.parse(Buffer.from(files['manifest.json']).toString('utf8'));
    expect(manifest.nativeMaterialConflicts).toEqual([]);
    const body = manifest.materials.find((value: { materialId: string }) => value.materialId === original.id);
    const band = manifest.materials.find((value: { materialId: string }) => value.materialId === edge.id);
    expect(body).toMatchObject({ nativeMat: 'Дуб', partIds: ['panel-0'], textureId: 'oak-veneer' });
    expect(Buffer.from(files[body.textureFile])).toEqual(jpeg);
    expect(band).toMatchObject({
      nativeMat: 'Дуб', partIds: [], edges: [{ partId: 'panel-0', contourIndex: 0, segmentIndex: 2 }],
    });
    expect(Buffer.from(files[band.textureFile])).toEqual(png);
  });

  it('отклоняет повреждённые границы контейнера GLB', () => {
    const glb = makeGlb(document, payload);
    glb.writeUInt32LE(0xffffffff, 12);
    expect(() => bundle(glb)).toThrow(/Сохранённый GLB повреждён/);
  });
});
