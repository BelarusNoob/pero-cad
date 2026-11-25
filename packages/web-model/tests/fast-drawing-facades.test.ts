import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { applyFastCabinetEdit } from '../src/fast-cabinet-edit.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { readDrawingFacadeEvidence, reconcileDrawingFacades, verifyDrawingFacades } from '../src/fast-drawing-facades.js';
import type { FastPerception } from '../src/fast-perception.js';
import type { FastSources } from '../src/fast-sources.js';
import type { WebTurnInput } from '../src/planner.js';
import type { SourceNote } from '../src/reference-context.js';
import { compileScene } from '../src/scene.js';

const brief = 'Спроектируй один шкаф. На чертеже видны распашные створки. Габариты шкафа 880 × 730 × 420 мм. Без внутренних перегородок.';
const roles: FastSources['roles'] = ['layout'];
const card: SourceNote = { image: 3, role: 'specification', subject: 'Материалы и наполнение', transcribed: true, layout: [], measured: [], uncertainty: [],
  requirements: ['Корпус: ЛДСП белый 16 мм.', 'Фасад: МДФ Антрацит 18 мм.', 'Спинка: Белая ХДФ 3 мм.', 'Внутреннее наполнение: 1 общая полка.'] };

async function sketch(weights: number[]) {
  const total = weights.reduce((sum, n) => sum + n, 0);
  let x = 105;
  const fields = weights.map(weight => {
    const length = 426 * weight / total;
    const rect = `<rect x="${x + 1.5}" y="52" width="${length - 3}" height="346" fill="#dfdfdd"/>`;
    x += length;
    return rect;
  });
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="630" height="450"><rect width="630" height="450" fill="#fcfaf5"/>` +
    `<rect x="101" y="48" width="434" height="354" fill="#535352"/>${fields.join('')}</svg>`)).png().toBuffer();
}

function input(images: Buffer[], text = brief): WebTurnInput {
  return { text, current: null, history: [], images: images.map((bytes, index) => ({ sourceImageNumber: index + 1,
    name: 'Источники ' + (index + 1) + '.png', mimeType: 'image/png', data: bytes.toString('base64') })) };
}

function annotation(image: number, count: number, knownImageCount = 1): FastPerception {
  return { visualImage: image, sources: Array.from({ length: knownImageCount }, (_, i) => ({ image: i + 1, role: i+1 === image ? 'appearance' : 'detail' })),
    blocks: [{ id: 'cabinet', name: 'Шкаф по эскизу', kind: 'cabinet', bbox: [160, 105, 850, 895],
      faces: [{ kind: 'door', count, repeat: 'x', bbox: [171, 116, 290, 883] }] }], accessories: [] };
}

describe('Фасады, доказанные отдельными полями технического вида', () => {
  it.each([2, 3, 6])('исправляет число %s и рамку одного повторного фасада перед строительством', async count => {
    const proof = await readDrawingFacadeEvidence(input([await sketch(Array.from({ length: count }, () => 1))]), { roles, views: [] });
    expect(proof?.leaves).toHaveLength(count);
    const model = annotation(1, 2);
    // Reproduces a genuine model annotation with a per-leaf box on a repeat group.
    const corrected = reconcileDrawingFacades(model, proof!, brief);
    expect(corrected.blocks[0].faces).toHaveLength(1);
    expect(corrected.blocks[0].faces[0]).toMatchObject({ kind: 'door', count, repeat: 'x' });
    const envelope = corrected.blocks[0].faces[0].bbox;
    expect(envelope[2] - envelope[0]).toBeGreaterThan(610);
    const { spec } = compileFastCasework({ layout: corrected, brief, notes: [card] });
    expect(spec.modules).toHaveLength(1);
    expect(spec.modules[0]).toMatchObject({ doors: count, shelves: 1 });
    const scene = compileScene(spec);
    expect(verifyDrawingFacades(scene, proof!, brief)).toMatchObject({ expected: count, actual: count, source: 'drawing' });
    expect(scene.panels.filter(panel => panel.role === 'partition')).toHaveLength(0);
    const edit = applyFastCabinetEdit({ text: 'Увеличь ширину этого же шкафа до 960 мм и добавь ещё одну общую полку. Высоту, глубину, число фасадов и материалы сохрани.',
      current: spec, images: [], history: [] });
    expect(edit?.spec.modules[0]).toMatchObject({ width: 960, shelves: 2, doors: count });
    expect(() => verifyDrawingFacades(compileScene(edit!.spec), proof!, brief)).not.toThrow();
  });

  it('использует назначенный чертёж, хотя модель выбрала образец отделки с другим числом прямоугольников', async () => {
    const request = input([await sketch([1, 1, 1, 1]), await sketch([1, 1, 1])]);
    const proof = await readDrawingFacadeEvidence(request, { roles: ['detail', 'layout'], views: [] });
    expect(proof).toMatchObject({ image: 2 });
    const corrected = reconcileDrawingFacades(annotation(1, 4, 2), proof!, brief);
    expect(corrected).toMatchObject({ visualImage: 2, blocks: [{ faces: [{ count: 3 }] }] });
    expect(await readDrawingFacadeEvidence(request, { roles: ['detail', 'appearance'], views: [] })).toBeUndefined();
    expect(await readDrawingFacadeEvidence(request, { roles: ['layout', 'layout'], views: [] })).toBeUndefined();
  });

  it('сохраняет разную ширину отдельных створок и блокирует противоречие тексту или собранной модели', async () => {
    const proof = await readDrawingFacadeEvidence(input([await sketch([1, 2, 3])]), { roles, views: [] });
    expect(proof?.leaves).toHaveLength(3);
    const corrected = reconcileDrawingFacades(annotation(1, 3), proof!, brief);
    const sizes = corrected.blocks[0].faces.map(face => face.bbox[2] - face.bbox[0]);
    expect(sizes).toHaveLength(3);
    expect(sizes[2]).toBeGreaterThan(sizes[1] * 1.4);
    expect(() => reconcileDrawingFacades(annotation(1, 3), proof!, brief + ' Нужны 4 распашные створки.')).toThrow(/в задании указано 4/u);
    const oneDoor = compileFastCasework({ layout: annotation(1, 1), brief, notes: [card] });
    expect(() => verifyDrawingFacades(compileScene(oneDoor.spec), proof!)).toThrow(/На чертеже №1 видно 3/u);
  });
});
