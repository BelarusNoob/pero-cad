import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, expect, it, vi } from 'vitest';
import { compileWebModel, webSpecSchema } from '../src/index.js';
import { listTextureAssets } from '../src/texture-library.js';

afterEach(() => vi.unstubAllEnvs());

it('назначает материал кромки только треугольникам выбранного торца, сохраняя один узел полки', () => {
  const { glb } = compileWebModel(
    webSpecSchema.parse({
      version: 1,
      name: 'Полка с окромлённым торцом',
      panels: [
        {
          id: 'shelf',
          name: 'Полка',
          plane: 'xz',
          uSize: 440,
          vSize: 320,
          thickness: 18,
          materialId: 'board-oak',
        },
      ],
      objectEdits: [
        {
          action: 'treatCorners',
          target: { kind: 'part', id: 'shelf/panel' },
          corners: ['bottom-left', 'bottom-right'],
          treatment: 'round',
          size: 18,
        },
        {
          action: 'setEdge',
          target: { kind: 'part', id: 'shelf/panel' },
          selector: { kind: 'side', side: 'bottom' },
          edge: { materialId: 'edge-white', thickness: 2 },
        },
      ],
    }),
  );
  const end = 20 + glb.readUInt32LE(12),
    doc = JSON.parse(glb.toString('utf8', 20, end));
  const node = doc.nodes.find((n: { extras?: { partId?: string } }) => n.extras?.partId === 'shelf/panel');
  const [body, edge] = doc.meshes[node.mesh].primitives;
  expect(doc.materials[body.material].extras.materialId).toBe('board-oak');
  expect(doc.materials[edge.material].extras.materialId).toBe('edge-white-2');
  const points = doc.accessors[edge.attributes.POSITION];
  expect(points.count).toBe(6);
  expect(points.min[0]).toBeCloseTo(0.018, 6);
  expect(points.max[0]).toBeCloseTo(0.422, 6);
  expect(points.min[1]).toBe(0);
  expect(points.max[1]).toBeCloseTo(0.018, 6);
  expect(points.min[2]).toBe(0);
  expect(points.max[2]).toBe(0);
});

it('вкладывает исходный PNG в GLB и поворачивает рисунок только выбранной панели', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pero-uv-'));
  try {
    vi.stubEnv('PERO_TEXTURE_DIR', dir);
    const bytes = await sharp({ create: { width: 8, height: 5, channels: 3, background: '#a461b8' } })
      .png()
      .toBuffer();
    await writeFile(join(dir, 'Сирень.png'), bytes);
    const texture = listTextureAssets().find((t) => t.name === 'Сирень')!.id;
    const source = { uSize: 240, vSize: 150, thickness: 16, plane: 'xy', materialId: 'board-oak' };
    const spec = {
      version: 1,
      name: 'Проба отделки',
      panels: [
        { id: 'face', name: 'Полка', ...source },
        { id: 'peer', name: 'Соседняя', x: 310, ...source },
      ],
    };
    function inspect(image: string, rotationDeg: number, scaleMm: number) {
      const { glb } = compileWebModel(
        webSpecSchema.parse({
          ...spec,
          objectEdits: [
            {
              action: 'setAppearance',
              target: { kind: 'part', id: 'face/panel' },
              texture: { image, rotationDeg, scaleMm },
            },
          ],
        }),
      );
      const end = 20 + glb.readUInt32LE(12),
        doc = JSON.parse(glb.toString('utf8', 20, end));
      const primitive =
        doc.meshes[
          doc.nodes.find((p: { extras?: { partId?: string } }) => p.extras?.partId === 'face/panel').mesh
        ].primitives[0];
      const bin = glb.subarray(end + 8);
      return {
        doc,
        bin,
        primitive,
        uv() {
          const accessor = doc.accessors[primitive.attributes.TEXCOORD_0],
            view = doc.bufferViews[accessor.bufferView];
          return Array.from({ length: accessor.count * 2 }, (_, i) =>
            bin.readFloatLE((view.byteOffset ?? 0) + (accessor.byteOffset ?? 0) + i * 4),
          );
        },
      };
    }
    const plain = inspect(texture, 0, 100),
      rotated = inspect(texture, 90, 200);
    const img = plain.doc.images.find((i: { name: string }) => i.name === texture),
      view = plain.doc.bufferViews[img.bufferView];
    expect(img.mimeType).toBe('image/png');
    expect(plain.bin.subarray(view.byteOffset, view.byteOffset + view.byteLength)).toEqual(bytes);
    const uvs = plain.uv(),
      next = rotated.uv();
    for (let i = 0; i < uvs.length; i += 2) {
      expect(next[i]).toBeCloseTo(uvs[i + 1] / 2, 6);
      expect(next[i + 1]).toBeCloseTo(-uvs[i] / 2, 6);
    }
    const cleared = inspect('none', 0, 100);
    expect(cleared.primitive.attributes.TEXCOORD_0).toBeUndefined();
    expect(cleared.doc.images.map((i: { name: string }) => i.name)).toContain('oak-veneer');
    expect(
      cleared.doc.materials[cleared.primitive.material].pbrMetallicRoughness.baseColorTexture,
    ).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
