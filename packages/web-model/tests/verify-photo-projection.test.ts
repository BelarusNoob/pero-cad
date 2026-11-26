import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { readGlbTriangles } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { photoCreaselines } from '../src/photo-creaselines.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema, type Vec2, type Vec3 } from '../src/spec.js';
import { verifyArtifactReference } from '../src/verify-artifact-reference.js';
import { fitPhotoCamera, verifyPhotoProjection, type CameraMatrix, type FrozenPhotoReference } from '../src/verify-photo-projection.js';

const boxSpec = (width = 600) => webSpecSchema.parse({ version: 1, name: 'Шкаф',
  modules: [{ id: 'case', name: 'Шкаф', width, height: 400, depth: 300, doors: 1 }], panels: [] });

function drawing(camera: CameraMatrix, p: Vec3): Vec2 {
  const values = camera.map(row => row.slice(0, 3).reduce((sum, x, i) => sum + x * p[i], row[3]));
  return [values[0] / values[2], values[1] / values[2]];
}

describe('Проверка изображения с зафиксированной камерой', () => {
  it('восстанавливает перспективу из независимых 3D ориентиров', () => {
    const camera: CameraMatrix = [[.7, .15, .12, 180], [.05, -.6, .18, 500], [0, .00014, .0003, 1]];
    const points = [0, 600].flatMap(x => [0, 400].flatMap(y => [0, 300].map((z): Vec3 => [x, y, z])));
    const marks = points.map((pointMm, i) => ({ id: 'corner-' + i, pointMm, imagePx: drawing(camera, pointMm) }));
    const fit = fitPhotoCamera(marks, {width: 800, height: 600});
    expect(fit?.rmsPx).toBeLessThan(1e-6);
    expect(drawing(fit!.matrix, [315, 370, 145])[1]).toBeCloseTo(drawing(camera, [315, 370, 145])[1], 6);
    expect(fitPhotoCamera([...marks, ...marks], {width: 800, height: 600})).toBeUndefined();
  });

  it('проверяет и силуэт, и границу, отклоняя изменённую ширину', () => {
    const photograph = Buffer.from('исходная разметка');
    const reference: FrozenPhotoReference = {
      imageSha256: createHash('sha256').update(photograph).digest('hex'), imageSize: { width: 800, height: 600 },
      fitLongSide: 320, checkLongSide: 800, camera: [[1, 0, 0, 100], [0, -1, 0, 500], [0, 0, 0, 1]],
      fitLandmarkIds: ['fit-a'], contours: [[[100, 100], [700, 100], [700, 500], [100, 500]]],
      heldOut: [{ id: 'control-edge', imagePx: [700, 330] }],
    };
    const correct = verifyPhotoProjection(makeGlb(compileScene(boxSpec())), reference, photograph);
    expect(correct.silhouetteIoU).toBeGreaterThan(.99);
    expect(correct.pass).toBeTruthy();
    const changed = verifyPhotoProjection(makeGlb(compileScene(boxSpec(640))), reference, photograph);
    expect(changed.pass).toBeFalsy();
    expect(changed.boundaryFraction).toBeGreaterThan(.01);
    expect(() => verifyPhotoProjection(makeGlb(compileScene(boxSpec())), reference, Buffer.from('other'))).toThrow(/исходные байты/u);
    const scene = compileScene(boxSpec());
    const missing = verifyPhotoProjection(makeGlb(scene), { ...reference, heldOut: [
      { id: 'handle', imagePx: [331, 341], partRole: 'nonexistent-hardware' },
    ] }, photograph, scene);
    expect(missing).toMatchObject({ pass: false, silhouetteIoU: 1, heldOut: [{ missing: true }] });
  });

  it('одинаково применяет допуск 1% в исходном и уменьшенном растре', () => {
    const photo = Buffer.from('одни и те же исходные точки');
    const reference: FrozenPhotoReference = {
      imageSha256: createHash('sha256').update(photo).digest('hex'), imageSize: { width: 1200, height: 850 },
      fitLongSide: 850, checkLongSide: 1200, camera: [[1, 0, 0, 100], [0, -1, 0, 550], [0, 0, 0, 1]],
      fitLandmarkIds: ['fit'], contours: [[[100, 150], [700, 150], [700, 550], [100, 550]]],
      heldOut: [{ id: 'right', imagePx: [700, 350] }],
    };
    const exact = makeGlb(compileScene(boxSpec()));
    const shifted = makeGlb(compileScene(boxSpec(608)));
    for (const checkLongSide of [1200, 600, 400]) {
      const sampled = { ...reference, checkLongSide };
      expect(verifyPhotoProjection(exact, sampled, photo).pass).toBe(true);
      const mismatch = verifyPhotoProjection(shifted, sampled, photo);
      expect(mismatch.silhouetteIoU).toBeGreaterThan(.95);
      expect(mismatch.boundaryFraction).toBeGreaterThan(.014);
      expect(mismatch.boundaryFraction).toBeLessThan(.027);
      expect(mismatch.pass).toBe(false);
    }
  });

  it('считывает видимый перегиб реальных плоскостей и исключает перекрытое ребро', () => {
    const camera: CameraMatrix = [[1, 0, .2, 100], [0, -1, .1, 500], [0, 0, .0005, 1]];
    const cap = { id: 'cap', name: 'Крышка', plane: 'xz', x: 0, y: 380, z: 0,
      uSize: 600, vSize: 300, thickness: 20, materialId: 'board-oak' };
    const blocking = { id: 'barrier', name: 'Передняя панель', role: 'side', plane: 'xy',
      x: 273, y: 385, z: -30, uSize: 52, vSize: 37, thickness: 12, materialId: 'board-oak' };
    const near = (panels: object[]) => {
      const model = compileScene(webSpecSchema.parse({ version: 1, name: 'Проверка перегиба', modules: [], panels }));
      const evaluator = photoCreaselines(camera, new Set(['loose']));
      for (const { partId, triangle } of readGlbTriangles(makeGlb(model))) {
        evaluator.add(triangle, model.panels.find(panel => panel.id === partId)?.role);
      }
      return evaluator.nearest('loose', drawing(camera, [300, 400, 0]))?.distance ?? Infinity;
    };
    expect(near([cap])).toBeLessThan(.001);
    expect(near([cap, blocking])).toBeGreaterThan(10);
  });

  it('автоматически получает отдельную маску обычного светлого фона с точными размерами из задания', async () => {
    const bytes = await sharp(Buffer.from('<svg width="800" height="600"><rect width="800" height="600" fill="white"/><rect x="100" y="100" width="600" height="400" fill="#644c40"/></svg>')).png().toBuffer();
    const spec = boxSpec(), scene = compileScene(spec), glb = makeGlb(scene);
    const caseworkSource = {
      brief: 'Сделай шкаф размером 600 × 400 × 300 мм.',
      layout: { visualImage: 1, sources: [{ image: 1, role: 'appearance' as const }], accessories: [],
        blocks: [{ id: 'case', kind: 'cabinet' as const, bbox: [125, 167, 875, 833] as [number, number, number, number], faces: [] }] },
    };
    const input = { spec, scene, glb, caseworkSource, images: new Map([[1, bytes]]) };
    expect(await verifyArtifactReference(input)).toMatchObject({ kind: 'compared', method: 'front-silhouette', pass: true });
    const wrong = compileScene(boxSpec(650));
    expect(await verifyArtifactReference({ ...input, scene: wrong, glb: makeGlb(wrong) })).toMatchObject({ kind: 'compared', pass: false });
    expect(await verifyArtifactReference({ ...input, caseworkSource: { ...caseworkSource, brief: 'Сделай по фото' } }))
      .toEqual({ kind: 'insufficient-evidence', review: 'furniture_compare_geometry' });
  });

  it('проверяет два размерных вида по отдельным деталям и оставляет открытой неоднозначную привязку', async () => {
    const drawing = await sharp({ create: { width: 1000, height: 650, channels: 3, background: '#fff' } }).png().toBuffer();
    const spec = webSpecSchema.parse({ version: 1, name: 'Два независимых корпуса', panels: [], modules: [
      { id: 'left-b1', name: 'Левый', x: 0, width: 400, height: 400, depth: 240 },
      { id: 'right', name: 'Правый', x: 2300, width: 300, height: 400, depth: 240 },
    ] });
    const blocks = [
      { id: 'left', kind: 'cabinet' as const, bbox: [60, 100, 460, 500] as [number, number, number, number], faces: [],
        dimensions: { sourceImage: 1, widthMm: 400, heightMm: 400 } },
      { id: 'right', kind: 'cabinet' as const, bbox: [610, 150, 910, 550] as [number, number, number, number], faces: [],
        dimensions: { sourceImage: 1, widthMm: 300, heightMm: 400 } },
    ];
    const view = (left: number, top: number, widthMm: number) => ({ image: 1, widthMm, heightMm: 400,
      bounds: { left, top, right: left + widthMm, bottom: top + 400 },
      shells: [{ leftMm: 0, rightMm: widthMm, widthMm, topMm: 400 }] });
    const source = { brief: 'Два корпуса по чертежу.', layout: { visualImage: 1, blocks, accessories: [],
      sources: [{ image: 1, role: 'drawing' as const }] }, views: [view(610, 150, 300), view(60, 100, 400)] };
    const scene = compileScene(spec), input = { spec, scene, glb: makeGlb(scene), caseworkSource: source, images: new Map([[1, drawing]]) };
    expect(await verifyArtifactReference(input)).toMatchObject({ method: 'bounded-drawing', pass: true,
      views: [{ blockId: 'left', pass: true }, { blockId: 'right', pass: true }] });
    const changed = structuredClone(spec);
    changed.modules[1].width += 19;
    const wrong = compileScene(changed);
    expect(await verifyArtifactReference({ ...input, spec: changed, scene: wrong, glb: makeGlb(wrong) })).toMatchObject({
      method: 'bounded-drawing', pass: false, blockId: 'right', views: [{ pass: true }, { pass: false }],
    });
    const ambiguous = { ...source, layout: { ...source.layout, blocks: blocks.map(block =>
      ({ ...block, dimensions: { sourceImage: 1, heightMm: 400 } })) } };
    expect(await verifyArtifactReference({ ...input, caseworkSource: ambiguous })).toEqual({
      kind: 'insufficient-evidence', review: 'furniture_compare_geometry',
    });
  });

  it('измеряет реальную полосу штриха и отличает её от приблизительного конца горизонтали', async () => {
    const svg = '<svg width="1000" height="700"><rect width="1000" height="700" fill="#fff"/>' +
      '<path d="M100 500 V100 H300 V300 H700 V500 Z" fill="none" stroke="#242424" stroke-width="2"/></svg>';
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    const cabinet = (seam: number) => webSpecSchema.parse({ version: 1, name: 'Два корпуса', panels: [], modules: [
      { id: 'case-b1', name: 'Высокий', height: 400, width: seam, depth: 270 },
      { id: 'case-b2', name: 'Низкий', x: seam, height: 200, width: 600 - seam, depth: 270 },
    ] });
    const caseworkSource = { brief: 'Габарит на чертеже.', layout: { visualImage: 1, accessories: [],
      sources: [{ image: 1, role: 'drawing' as const }], blocks: [{ id: 'case', kind: 'cabinet' as const,
        bbox: [100, 140, 700, 715] as [number, number, number, number], faces: [] }] },
      views: [{ image: 1, widthMm: 600, heightMm: 400, bounds: { left: 100, top: 100, right: 700, bottom: 500 },
        profile: { aspect: 1.5, steps: [{ from: 0, to: .34, height: 1 }, { from: .34, to: 1, height: .5 }] },
        unresolved: ['Глубина внутренней полки не подписана.'],
        shells: [{ leftMm: 0, rightMm: 200, widthMm: 200, topMm: 400 },
          { leftMm: 200, rightMm: 600, widthMm: 400, topMm: 200 }] }], };
    const inspect = (seam: number) => {
      const spec = cabinet(seam), scene = compileScene(spec);
      return verifyArtifactReference({ spec, scene, glb: makeGlb(scene), caseworkSource, images: new Map([[1, png]]) });
    };
    expect(await inspect(200)).toMatchObject({ pass: true, drawingStrokes: [{ minPx: 299, maxPx: 301,
      insideInk: true, boundaryFraction: 0 }] });
    expect(await inspect(214)).toMatchObject({ pass: false, drawingStrokes: [{ insideInk: false,
      boundaryFraction: expect.closeTo(.0325, 3) }] });
  });
});
