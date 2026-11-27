import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { designWebFurniture } from '../src/design-web-furniture.js';
import { buildReviewedCasework, reviewedCaseworkInput } from '../src/dimension-casework.js';
import { checkedMeasuredPlacement, measuredHandleDraft, measuredHandleReply, prepareMeasuredHandleReview } from '../src/measured-handle-review.js';
import { compileScene } from '../src/scene.js';
import type { WebTurnInput } from '../src/planner.js';
import { handleReferencePng, measuredHandleFixture } from './measured-handle-fixture.js';

const message = (text: string, images: WebTurnInput['images'] = []): WebTurnInput => ({ text, images, history: [], current: null });
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const image = (bytes: Buffer, source: 'project' | 'current') => ({ mimeType: 'image/png' as const, data: bytes.toString('base64'), source });

describe('Уточнение одной ручки в измеренной конструкции', () => {
  it('привязывает два доказанных варианта к подписанным створкам и сохраняет всю прочую геометрию', async () => {
    const { input, sources, pending } = measuredHandleFixture(true);
    // The optical refiner can legally reverse the order of stored fronts.
    input.layout.blocks[0].faces.reverse();
    const draft = prepareMeasuredHandleReview(input, sources, pending)!;
    expect(draft.snapshot).toMatchObject({ closurePlacement: 'measured-slots', measuredHandle: { choices: [
      { side: 'left', faceIndex: 1 }, { side: 'right', faceIndex: 0 },
    ] } });
    for (const text of ['Да', 'Обе', 'На левой створке и увеличь высоту на 50 мм', 'На правой или левой створке']) {
      expect(measuredHandleReply(draft, text)).toBeUndefined();
      const result = await designWebFurniture({ ...message(text), dimensionReview: { action: 'revise', draft } });
      expect(result.kind).toBe('answer');
    }
    const refused = await designWebFurniture({ ...message('Нет.'), dimensionReview: { action: 'revise', draft } });
    expect(refused).toMatchObject({ kind: 'answer', text: expect.stringContaining('в черновике') });
    const chosen = measuredHandleReply(draft, 'На правой дверце.')!;
    const source = reviewedCaseworkInput(chosen);
    expect(source.closurePlacement).toBe('measured-slots');
    const restored = structuredClone(source.layout);
    expect(restored.blocks[0].faces[0].pull?.bbox).toEqual([328, 331, 335, 534]);
    delete restored.blocks[0].faces[0].pull;
    expect(restored).toEqual(reviewedCaseworkInput(draft).layout);
    const result = await designWebFurniture({ ...message('На правой дверце.'), dimensionReview: { action: 'confirm', draft: chosen } });
    expect(result).toMatchObject({ kind: 'propose', execution: 'local-parameters' });
    if (result.kind !== 'propose') throw Error(result.text);
    const scene = compileScene(result.spec);
    expect(scene.motions).toHaveLength(3);
    expect(scene.motions?.filter(motion => motion.tracks.some(track =>
      track.partIds.some(id => scene.solids?.some(part => part.id === id && part.role === 'handle'))))).toHaveLength(2);
  });

  it('оставляет только запрос крупного плана при недоказанном или физически невозможном варианте', async () => {
    const { input, sources, pending } = measuredHandleFixture(true);
    pending.items[0].choices[1].bbox = [610, 260, 618, 420];
    const draft = prepareMeasuredHandleReview(input, sources, pending)!;
    expect(draft.snapshot).toMatchObject({ measuredHandle: { choices: [] } });
    expect(measuredHandleReply(draft, 'На левой створке')).toBeUndefined();
    const result = await designWebFurniture({ ...message('Да'), dimensionReview: { action: 'revise', draft } });
    expect(result).toMatchObject({ kind: 'answer', text: expect.stringContaining('крупный план') });
    expect(result.text).not.toContain('На правой');
    pending.items[0].nearby[1].bbox = [650, 120, 940, 680];
    expect(prepareMeasuredHandleReview(input, sources, pending)).toBeUndefined();
  });

  it('сохраняет тип ручек из карточки и не заполняет неизвестное положение торцевой ручки зеркала', () => {
    const { input, sources, pending } = measuredHandleFixture();
    input.notes = [{ image: 1, role: 'specification', subject: 'Комплектование', layout: [], measured: [], uncertainty: [], transcribed: true,
      requirements: ['Две зеркальные двери с торцевыми ручками.'] }];
    const faces = input.layout.blocks[0].faces;
    faces.forEach(face => { face.kind = 'mirror'; });
    expect(prepareMeasuredHandleReview(input, sources, pending)).toBeUndefined();
    faces[1].pull = { kind: 'edge', evidence: 'visual', form: 'projecting', bbox: [328, 331, 335, 534] };
    const draft = prepareMeasuredHandleReview(input, sources, pending);
    if (!measuredHandleDraft(draft)) throw Error('Не сохранилась проверенная конструкция с одной неизвестной ручкой.');
    expect(draft.snapshot.measuredHandle).toMatchObject({ kind: 'edge', choices: [] });
    expect(() => buildReviewedCasework(draft)).toThrow('Сначала определите');
    const resolved = checkedMeasuredPlacement(draft, { side: 'left', faceIndex: 0, bbox: [309, 265, 316, 427] }, 'closeup', 3);
    if (!resolved) throw Error('Доказанное положение не прошло проверку конструкции.');
    const scene = compileScene(buildReviewedCasework(resolved).spec);
    expect(scene.solids?.filter(part => part.role === 'handle')).toHaveLength(3);
    expect(scene.motions).toHaveLength(3);
  });

  it('регистрирует новый снимок на общем фото и не принимает схожий посторонний корпус или подменённый исходник', async () => {
    const { input, sources, pending } = measuredHandleFixture();
    const [original, revealed, other] = await Promise.all([
      handleReferencePng('none', 27), handleReferencePng('left', 27), handleReferencePng('right', 42),
    ]);
    const crop = (bytes: Buffer) => sharp(bytes).extract({ left: 110, top: 120, width: 410, height: 470 })
      .resize({ width: 650 }).png().toBuffer();
    const [detail, foreign] = await Promise.all([crop(revealed), crop(other)]);
    const draft = { ...prepareMeasuredHandleReview(input, sources, pending)!, sourceHashes: [hash(original), hash(original)] };
    const decide = (overview: Buffer, attachment: Buffer) => designWebFurniture({
      ...message('Вот крупный план.', [image(original, 'project'), image(overview, 'project'), image(attachment, 'current')]),
      dimensionReview: { action: 'revise', draft },
    });
    const unrelated = await decide(original, foreign);
    expect(unrelated).toMatchObject({ kind: 'answer', text: expect.stringContaining('не удалось совместить') });
    const changed = await decide(other, detail);
    expect(changed).toMatchObject({ kind: 'answer', text: expect.stringContaining('исходные вложения') });
    const result = await decide(original, detail);
    expect(result).toMatchObject({ kind: 'clarify', dimensionReview: { sourceHashes: [...draft.sourceHashes, hash(detail)],
      snapshot: { closurePlacement: 'measured-slots', measuredHandle: { resolution: { method: 'closeup', side: 'left', image: 3 } } } } });
    if (result.kind !== 'clarify' || !result.dimensionReview) throw Error(result.text);
    const approved = await designWebFurniture({ ...message('Да'), dimensionReview: { action: 'confirm', draft: result.dimensionReview } });
    expect(approved).toMatchObject({ kind: 'propose', text: expect.stringContaining('на левой створке') });
  }, 20000);
});
