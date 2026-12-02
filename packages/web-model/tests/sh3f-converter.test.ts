import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { createCatalogGlb, createCatalogThumbnail, packCatalogGlb, parseLegacyPalette } from '../../../scripts/convert-sh3f-catalog.mjs';
import { readGlbArtifact } from '../src/glb-artifact.js';

const dimensions = { widthMm: 700, heightMm: 900, depthMm: 450 };
const fixture = [
  'mtllib object.mtl',
  'v -4 5 6', 'v 4 5 6', 'v 4 5 12', 'v -4 9 12',
  'vt 0 0', 'vt 1 0', 'vt 1 1', 'vt 0 1',
  'vn 0 1 0', 'usemtl board', 'f 1/1/1 2/2/1 3/3/1',
  'usemtl glasstransparent', 'f 1/1/1 3/3/1 4/4/1',
  'l 1 2',
].join('\r');

function family(files: Record<string, Buffer>) {
  return {
    modelPath: 'objects/object.obj',
    dimensions,
    rotation: [0, 0, 1, 0, 1, 0, -1, 0, 0],
    files: Object.fromEntries(Object.keys(files).map(path => [path, {}])),
    readFile: async (path: string) => {
      const file = files[path];
      if (!file) throw new Error(`Missing fixture ${path}`);
      return file;
    },
  };
}

function floatAttribute(glb: ReturnType<typeof readGlbArtifact>, accessor: number): number[] {
  const entry = glb.doc.accessors[accessor];
  const view = glb.doc.bufferViews[entry.bufferView];
  const count = (entry.type === 'VEC2' ? 2 : 3) * entry.count;
  return Array.from({ length: count }, (_, i) => glb.bytes.readFloatLE(glb.start + (view.byteOffset ?? 0) + (entry.byteOffset ?? 0) + i * 4));
}

function readCatalogGlb(bytes: Buffer) {
  const artifact = readGlbArtifact(bytes);
  const doc = artifact.doc as typeof artifact.doc & {
    images: { bufferView: number; mimeType: string }[];
    meshes: { primitives: { material: number; indices: number; attributes: { POSITION: number; NORMAL: number; TEXCOORD_0: number } }[] }[];
  };
  return { ...artifact, doc };
}

describe('Конвертация SH3F для каталога', () => {
  it('выпекает поворот, нормали и координаты текстуры в одном GLB с габаритами в метрах', async () => {
    const color = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#774422' } }).jpeg().toBuffer();
    const input = family({ 'objects/object.obj': Buffer.from(fixture),
      'objects/object.mtl': Buffer.from('newmtl board\rKd 1 1 1\rmap_Kd grain.jpg'), 'objects/grain.jpg': color });
    const legacy = parseLegacyPalette('static final String JAVA_3D_MATERIALS =\n"newmtl glasstransparent\\n" +\n"Kd .1 .6 .8\\n" +\n"d 0.25\\n";');
    const raw = await createCatalogGlb({ ...input, legacy });
    const glb = readCatalogGlb(raw);
    expect(glb.doc.nodes).toEqual([{ mesh: 0 }]);
    expect(glb.doc.meshes[0].primitives).toHaveLength(2);
    expect(glb.doc.images).toEqual([{ bufferView: expect.any(Number), mimeType: 'image/jpeg' }]);
    const [opaque, glass] = glb.doc.meshes[0].primitives;
    expect(glb.doc.materials[opaque.material].pbrMetallicRoughness.baseColorTexture.index).toBe(0);
    expect(glb.doc.materials[glass.material]).toMatchObject({ alphaMode: 'BLEND',
      pbrMetallicRoughness: { baseColorFactor: [expect.any(Number), expect.any(Number), expect.any(Number), .25] } });
    const positions = [opaque, glass].flatMap(piece => floatAttribute(glb, piece.attributes.POSITION));
    const axes = [0, 1, 2].map(axis => positions.filter((_, n) => n % 3 === axis));
    expect(axes.map(axis => Math.min(...axis))).toEqual([0, 0, 0]);
    for (const [i, expected] of [.7, .9, .45].entries()) expect(Math.max(...axes[i])).toBeCloseTo(expected, 6);
    expect(floatAttribute(glb, opaque.attributes.NORMAL)).toEqual([0, 1, 0, 0, 1, 0, 0, 1, 0]);
    expect(floatAttribute(glb, opaque.attributes.TEXCOORD_0)).toEqual([0, 1, 1, 1, 1, 0]);
    const packed = packCatalogGlb(raw);
    expect(gunzipSync(packed.bytes)).toEqual(raw);
    expect(packed.sha256).toBe(createHash('sha256').update(raw).digest('hex'));
    expect(packed.bytes.readUInt32LE(4)).toBe(0);
    expect(packed.bytes[9]).toBe(255);
  });

  it('сохраняет отдельную карту прозрачности в встроенном PNG и создаёт превью WebP', async () => {
    const alpha = await sharp(Buffer.from([0, 255]), { raw: { width: 2, height: 1, channels: 1 } }).png().toBuffer();
    const input = family({ 'objects/object.obj': Buffer.from(fixture),
      'objects/object.mtl': Buffer.from('newmtl board\nKd 0.4 0.6 1\nmap_d cutout.png'), 'objects/cutout.png': alpha });
    const glb = readCatalogGlb(await createCatalogGlb(input));
    const [image] = glb.doc.images;
    expect(image.mimeType).toBe('image/png');
    const view = glb.doc.bufferViews[image.bufferView];
    const offset = glb.start + (view.byteOffset ?? 0);
    const bytes = glb.bytes.subarray(offset, offset + view.byteLength);
    const pixels = await sharp(bytes).raw().toBuffer();
    expect(pixels).toEqual(Buffer.from([255, 255, 255, 0, 255, 255, 255, 255]));
    expect(await sharp(await createCatalogThumbnail(alpha)).metadata()).toMatchObject({ format: 'webp' });
  });

  it('не включает ссылку на удалённый или отсутствующий файл материалов', async () => {
    const input = family({ 'objects/object.obj': Buffer.from(fixture),
      'objects/object.mtl': Buffer.from('newmtl board\nmap_Kd https://example.com/image.jpg') });
    await expect(createCatalogGlb(input)).rejects.toThrow(/недоступ/u);
  });

  it('триангулирует вогнутую грань OBJ и сохраняет пустоту контура', async () => {
    const body = ['v 2 0 1', 'v 2 0 0', 'v 0 0 0', 'v 0 0 2', 'v 1 0 2', 'v 1 0 1', 'v 0 2 0',
      'f -7 -6 -5 -4 -3 -2', 'f 2 3 7'].join('\n');
    const input = family({ 'objects/object.obj': Buffer.from(body) });
    const glb = readCatalogGlb(await createCatalogGlb({ ...input, rotation: undefined }));
    const [primitive] = glb.doc.meshes[0].primitives;
    const position = floatAttribute(glb, primitive.attributes.POSITION);
    const indices = glb.doc.accessors[primitive.indices];
    const view = glb.doc.bufferViews[indices.bufferView];
    const base = glb.start + (view.byteOffset ?? 0) + (indices.byteOffset ?? 0);
    let horizontalArea = 0;
    for (let i = 0; i < indices.count; i += 3) {
      const points = [0, 1, 2].map(j => glb.bytes.readUInt16LE(base + 2 * (i + j)) * 3)
        .map(start => position.slice(start, start + 3));
      const [[a, y1, b], [c, y2, d], [e, y3, f]] = points;
      if (y1 || y2 || y3) continue;
      horizontalArea += Math.abs((c - a) * (f - b) - (d - b) * (e - a)) / 2;
    }
    expect(horizontalArea).toBeCloseTo(.7 * .45 * .75, 6);
  });
});
