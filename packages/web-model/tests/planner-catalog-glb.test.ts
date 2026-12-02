import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { glbParts, glbTriangles, readGlbArtifact } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { appendPlannerCatalogGlb, appendPlannerCatalogScene, catalogPlacementGroupId, catalogPlacementPartId } from '../src/planner-catalog-glb.js';
import { plannerFurnitureScene } from '../src/planner-export.js';
import { material, type Scene, type Vec3 } from '../src/spec.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const dimensionsMm: Vec3 = [600, 400, 800];

function parseJson(bytes: Buffer) {
  return JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12))) as Record<string, unknown>;
}

function fixtureGlb(document: object, bytes: Buffer) {
  const json = Buffer.from(JSON.stringify(document));
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const binaryLength = Math.ceil(bytes.length / 4) * 4;
  const glb = Buffer.alloc(28 + jsonLength + binaryLength);
  glb.write('glTF');
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(jsonLength, 12);
  glb.write('JSON', 16);
  glb.fill(32, 20, 20 + jsonLength);
  json.copy(glb, 20);
  glb.writeUInt32LE(binaryLength, 20 + jsonLength);
  glb.write('BIN\0', 24 + jsonLength);
  bytes.copy(glb, 28 + jsonLength);
  return glb;
}

async function catalogFixture() {
  const image = await sharp({ create: { width: 3, height: 2, channels: 4, background: '#782fa573' } }).png().toBuffer();
  const chunks: Buffer[] = [];
  const views: { buffer: 0; byteOffset: number; byteLength: number; target?: number }[] = [];
  let end = 0;
  function view(bytes: Buffer, target?: number) {
    views.push({ buffer: 0, byteOffset: end, byteLength: bytes.length, target });
    const pad = (4 - bytes.length % 4) % 4;
    chunks.push(bytes, Buffer.alloc(pad));
    end += bytes.length + pad;
    return views.length - 1;
  }
  function floats(values: number[]) {
    return view(Buffer.from(Float32Array.from(values).buffer), 34962);
  }
  function indices(values: number[]) {
    return view(Buffer.from(Uint32Array.from(values).buffer), 34963);
  }
  const accessors = [
    { type: 'VEC3', count: 4, componentType: 5126, bufferView: floats([0, 0, 0, .6, 0, 0, 0, .4, .8, .6, .4, .8]),
      min: [0, 0, 0], max: [.6, .4, .8] },
    { type: 'VEC3', count: 4, componentType: 5126, bufferView: floats([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]) },
    { type: 'VEC2', count: 4, componentType: 5126, bufferView: floats([0, 0, 1, 0, 0, 1, 1, 1]) },
    { type: 'SCALAR', count: 3, componentType: 5125, bufferView: indices([0, 1, 2]) },
    { type: 'SCALAR', count: 3, componentType: 5125, bufferView: indices([1, 3, 2]) },
  ];
  const imageView = view(image);
  const binary = Buffer.concat(chunks);
  const source = fixtureGlb({
    asset: { version: '2.0', generator: 'Контрольный конвертер' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }], meshes: [{ primitives: [
      { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 },
      { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 4, material: 1 },
    ] }],
    samplers: [{ wrapS: 10497, wrapT: 33071 }], textures: [{ source: 0, sampler: 0 }],
    images: [{ name: 'oak-veneer', mimeType: 'image/png', bufferView: imageView }],
    materials: [
      { name: 'Цветная ткань', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 } },
      { name: 'Полупрозрачная часть', alphaMode: 'BLEND', doubleSided: true,
        pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, .45], baseColorTexture: { index: 0 } },
        normalTexture: { index: 0, scale: .75 } },
    ],
    accessors, bufferViews: views, buffers: [{ byteLength: binary.length }],
  }, binary);
  return { source, image, binary };
}

function placement(glb: Buffer, id: string, originMm: Vec3, yawDegrees = 0, scale?: Vec3) {
  return { id, name: 'Два материала', glb, dimensionsMm, originMm, yawDegrees, scale,
    sha256: createHash('sha256').update(glb).digest('hex') };
}

function baseScene(): Scene {
  return {
    name: 'Кухня', units: 'mm', bounds: { min: [0, 0, 0], max: [1000, 2200, 900] },
    modules: [{ id: 'cabinet', name: 'Шкаф' }], groups: [], materials: [material('board-oak'), material('component-light-diffuser')],
    panels: [
      { id: 'cabinet/top', moduleId: 'cabinet', name: 'Крышка', materialId: 'board-oak', role: 'top', plane: 'xz',
        min: [0, 900, 0], max: [600, 916, 900], holes: [], edges: [] },
      { id: 'cabinet/light', moduleId: 'cabinet', name: 'Подсветка', materialId: 'component-light-diffuser', role: 'lighting', plane: 'xz',
        min: [0, 1800, 0], max: [600, 1810, 80], holes: [], edges: [] },
    ],
  };
}

describe('GLB каталожных моделей в планировке', () => {
  it('добавляет два экземпляра модели с одним набором текстур и сохраняет шкаф со светом', async () => {
    const { source, image, binary } = await catalogFixture();
    const placements = [placement(source, 'chair-a', [0, 0, 1000]), placement(source, 'chair-b', [1200, 0, 1000], 90, [2, 1, .5])];
    const originalScene = baseScene(), base = makeGlb(originalScene);
    const combined = appendPlannerCatalogGlb(base, placements);
    const asset = readGlbArtifact(combined), original = readGlbArtifact(base);
    const parts = [...glbParts(asset)];
    expect(parts.map(part => part.id)).toEqual(expect.arrayContaining([
      'cabinet/top', 'cabinet/light', ...placements.map(item => catalogPlacementPartId(item.id)),
    ]));
    const first = parts.find(part => part.id === catalogPlacementPartId('chair-a'))!;
    const second = parts.find(part => part.id === catalogPlacementPartId('chair-b'))!;
    expect(first.primitives).toBe(second.primitives);
    expect(first.primitives.map(primitive => primitive.attributes)).toEqual([
      { POSITION: original.doc.accessors.length, NORMAL: original.doc.accessors.length + 1, TEXCOORD_0: original.doc.accessors.length + 2 },
      { POSITION: original.doc.accessors.length, NORMAL: original.doc.accessors.length + 1, TEXCOORD_0: original.doc.accessors.length + 2 },
    ]);
    expect(asset.doc.meshes).toHaveLength(original.doc.meshes.length + 1);
    expect(asset.doc.nodes.slice(0, original.doc.nodes.length)).toEqual(original.doc.nodes);
    expect(asset.doc.materials.slice(0, original.doc.materials.length)).toEqual(original.doc.materials);
    expect(asset.doc.materials.at(-1)).toMatchObject({ alphaMode: 'BLEND', doubleSided: true,
      pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, .45], baseColorTexture: { index: 1 } },
      normalTexture: { index: 1, scale: .75 },
    });
    expect(parseJson(combined).extensions).toEqual(parseJson(base).extensions);
    expect(parseJson(combined).extensionsUsed).toEqual(parseJson(base).extensionsUsed);
    expect(parseJson(combined).images).toMatchObject([{ name: 'oak-veneer' }, { mimeType: 'image/png' }]);
    expect((parseJson(combined).images as object[])[1]).not.toHaveProperty('name');
    const imageView = asset.doc.bufferViews.at(-1)!;
    const imageAt = asset.start + imageView.byteOffset!;
    expect(combined.subarray(imageAt, imageAt + imageView.byteLength)).toEqual(image);
    const oldBin = original.doc.buffers[0].byteLength;
    expect(asset.doc.buffers[0].byteLength).toBe(oldBin + binary.length);
    expect(combined.subarray(asset.start, asset.start + oldBin)).toEqual(base.subarray(original.start, original.start + oldBin));
    const ready = appendPlannerCatalogScene(originalScene, placements);
    const positioned = ready.previewParts?.find(part => part.id === second.id)!;
    expect(positioned).toMatchObject({ moduleId: 'room-context', groupId: catalogPlacementGroupId('chair-b'),
      appearanceEditable: false, name: 'Два материала', materialId: second.materialId });
    const points = [...glbTriangles(asset, second)].flat();
    for (const axis of [0, 1, 2]) {
      expect(positioned.min[axis]).toBeCloseTo(Math.min(...points.map(point => point[axis])), 3);
      expect(positioned.max[axis]).toBeCloseTo(Math.max(...points.map(point => point[axis])), 3);
    }
    expect(plannerFurnitureScene(ready)).toEqual(plannerFurnitureScene(originalScene));
  });

  it('поддерживает пустую комнату и сохраняет байты при отсутствии моделей каталога', async () => {
    const empty = { ...baseScene(), panels: [], modules: [], materials: [] };
    const blank = makeGlb(empty);
    expect(appendPlannerCatalogGlb(blank, [])).toBe(blank);
    expect(appendPlannerCatalogScene(empty, [])).toBe(empty);
    const { source } = await catalogFixture();
    const item = placement(source, 'chair', [1600, 0, 900]);
    const scene = appendPlannerCatalogScene(empty, [item]);
    expect(scene.bounds.max[0]).toBeCloseTo(2200);
    expect(scene.modules).toEqual([{ id: 'room-context', name: 'Помещение' }]);
    expect([...glbParts(readGlbArtifact(appendPlannerCatalogGlb(blank, [item])))].map(part => part.id)).toEqual([catalogPlacementPartId(item.id)]);
    expect(() => plannerFurnitureScene(scene)).toThrow(/нет мебели для выгрузки/iu);
  });

  it.skipIf(!hasB3dExporter)('сохраняет байты выгрузки БАЗИС при добавлении каталожной модели', async () => {
    const { source } = await catalogFixture();
    const original = baseScene();
    const furnished = appendPlannerCatalogScene(original, [placement(source, 'chair', [1600, 0, 900])]);
    expect(exportB3dBytesForTest(plannerFurnitureScene(furnished)))
      .toEqual(exportB3dBytesForTest(plannerFurnitureScene(original)));
  });

  it('отклоняет чужую версию, внешний ресурс и неподтверждённые габариты', async () => {
    const { source, binary } = await catalogFixture();
    const base = makeGlb(baseScene());
    const item = placement(source, 'chair', [0, 0, 0]);
    const external = fixtureGlb({ ...parseJson(source), images: [{ uri: 'https://example.com/image.png' }] }, binary);
    expect(() => appendPlannerCatalogGlb(base, [{ ...item, sha256: '0'.repeat(64) }])).toThrow(/верси/iu);
    expect(() => appendPlannerCatalogGlb(base, [placement(external, 'chair', [0, 0, 0])])).toThrow(/структура/iu);
    expect(() => appendPlannerCatalogGlb(base, [{ ...item, dimensionsMm: [610, 400, 800] }])).toThrow(/габариты/iu);
    const raw = parseJson(source), accessors = raw.accessors as object[];
    accessors[0] = { ...accessors[0], max: [.61, .4, .8] };
    expect(() => appendPlannerCatalogGlb(base, [placement(fixtureGlb(raw, binary), 'wrong', [0, 0, 0])]))
      .toThrow(/границы координат/iu);
    expect(() => appendPlannerCatalogGlb(base, [item, item])).toThrow(/идентификатор/iu);
    expect(() => appendPlannerCatalogGlb(base, [item, { ...item, id: 'second', glb: external }])).toThrow(/разные данные/iu);
    expect(() => appendPlannerCatalogScene(baseScene(), [{ ...item, scale: [1, -1, 1] }])).toThrow(/масштаб/iu);
  });
});
