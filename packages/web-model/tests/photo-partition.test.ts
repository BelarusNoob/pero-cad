import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import type { DimensionGroup } from '../src/dimension-review-types.js';
import type { StepContext } from '../src/model-steps.js';
import {
  asCaseworkPhotoObservation, perceivePhotoDimensions, photoDimensionRequest, readPhotoDimensions,
  type PartitionPerception, type PhotoQuad,
} from '../src/photo-dimension-perception.js';
import { proposePhotoEnvelope, rectifyPhotoQuad } from '../src/photo-dimension-scale.js';
import { refinePartitionPhotoEvidence } from '../src/photo-partition-evidence.js';
import type { WebTurnInput } from '../src/planner.js';
import type { SourceNote } from '../src/reference-context.js';
import { compileScene } from '../src/scene.js';
import { compileSlatPartition, proposeSlatPartitionDimensions } from '../src/slat-partition.js';
import { modelError } from '../src/spec.js';

const sizes = [{ width: 1000, height: 1200 }, { width: 500, height: 1100 }, { width: 400, height: 220 }];
const roles = [{ image: 1, role: 'appearance' }, { image: 2, role: 'detail' }, { image: 3, role: 'specification' }] as const;
const photoInput = (text = 'Предложи размеры перегородки по фото.'): WebTurnInput => ({ text, current: null, history: [],
  images: sizes.map((_, i) => ({ name: 'Кадр ' + (i + 1), mimeType: 'image/png', data: '', sourceImageNumber: i + 1 })) });
const recognizer = 'furniture_perceive_photo_dimensions';
const square = (left: number, top: number, width: number, height: number): PhotoQuad =>
  [[left, top], [left + width, top], [left + width, top + height], [left, top + height]];

function observed(): PartitionPerception {
  return { kind: 'partition', subject: 'Самостоятельная реечная перегородка', sources: [...roles],
    overview: { image: 1, quad: square(420, 60, 300, 980), framing: 'bottom-obscured', pose: 'oblique' },
    detail: { image: 2, quad: square(80, 20, 320, 1040), framing: 'full', pose: 'front' },
    anchors: [{ id: 'door-through-gap', kind: 'door', image: 1, quad: square(130, 130, 170, 860), plane: 'different',
      basis: 'Дверь за проёмами перегородки, на дальней стене.', size: { heightMm: 2000, source: 'typical' } }],
    partition: { image: 2, mounting: 'floor-ceiling', finish: { wood: 'veneer', tone: 'dark' },
      bands: [{ kind: 'beads', beadCount: 18, lightLevels: [.2, .85] }, { kind: 'slat' }, { kind: 'slat' },
        { kind: 'beads', beadCount: 18, lightLevels: [.35] }, { kind: 'slat' }],
      samples: [{ kind: 'slatPitch', image: 2, from: [155, 400], to: [190, 400] }],
      cardLines: ['Ширина рейки 67 мм', 'LED 4200 K'], ledKelvin: 4200 } };
}
const solveOptions = (brief = '', notes: readonly SourceNote[] = []) => ({ brief, notes, imageSizes: sizes });
const fields = (groups: readonly DimensionGroup[]) => new Map(groups.flatMap(group => group.dimensions).map(item => [item.id, item]));
function confirmed(): DimensionGroup[] {
  return [{ id: 'product', label: 'Перегородка', dimensions: Object.entries({ width: 400, height: 1600, depth: 80,
    slatWidth: 40, slatPitch: 80, insertWidth: 60 }).map(([id, valueMm]) => ({ id, valueMm, label: id, source: 'user', basis: 'Явный размер' })) }];
}
const card = (requirements: string[]): SourceNote => ({ image: 3, role: 'specification', subject: 'Карточка',
  requirements, layout: [], measured: [], uncertainty: [], transcribed: true });

async function repeatedCloseup(withRails = true) {
  const planks = withRails ? Array.from({ length: 9 }, (_, i) =>
    `<rect x="${22 + i * 50}" y="22" width="16" height="778" fill="#765848"/>`).join('') : '';
  const disks = [55, 205, 355].flatMap(x => Array.from({ length: 24 }, (_, i) => {
    const lamp = i === 4 || i === 14;
    if (!lamp && !withRails) return '';
    return `<circle cx="${x}" cy="${42 + i * 32}" r="11.5" fill="${lamp ? '#fff5d1' : '#594233'}"/>`;
  })).join('');
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="820">` +
    `<rect width="480" height="820" fill="#221812"/>${planks}${disks}</svg>`)).png().toBuffer();
}

function repeatedHint(pitch: number, count: number, crop = square(0, 0, 480, 820)) {
  const p = observed();
  p.sources[2].role = 'other';
  p.detail = { image: 2, pose: 'front', framing: 'full', quad: crop };
  p.partition.bands = Array.from({ length: 3 }, () => [{ kind: 'beads' as const, beadCount: count },
    { kind: 'slat' as const }, { kind: 'slat' as const }]).flat();
  p.partition.samples = [{ kind: 'slatPitch', image: 2, from: [55, 310], to: [55 + pitch, 310] }];
  return p;
}

describe('Фото и ориентиры согласования размеров', () => {
  it('подаёт все три оригинала и OCR одним коротким запросом с верифицируемой операцией', () => {
    const request = photoDimensionRequest(photoInput(), { session: 'private', deadline: Infinity },
      { imageSizes: sizes, ocr: [{ image: 3, text: 'Светодиод 3500 K' }] });
    expect(request.retryConnection).toBe(false);
    expect(request.outputValidator?.operation).toBe(recognizer);
    expect(JSON.stringify(request.messages)).toContain('3500 K');
    expect(JSON.stringify(request.messages).match(/"type":"image_url"/g)).toHaveLength(3);
  });

  it('принимает основной вид при ошибочном образце или обрезанном вторичном ориентире', () => {
    const p = observed();
    p.partition.samples!.push({ kind: 'slatWidth', image: 2, from: [160, 350], to: [900, 350] });
    p.anchors!.push({ ...p.anchors![0], id: 'outlier', image: 9 });
    const result = readPhotoDimensions({ role: 'assistant', content: '```json\n' + JSON.stringify(p) + '\n```' }, sizes, 'json');
    expect(result.kind).toBe('partition');
    if (result.kind !== 'partition') throw Error('Expected partition');
    expect(result.partition.samples).toHaveLength(1);
    expect(result.anchors?.map(anchor => anchor.image)).toEqual([1]);
  });

  it('сохраняет основной контур и серию деталей при неполной метаинформации', () => {
    const p = observed();
    const raw = { ...p, cameraNote: 'Фронтальный ракурс', overview: { ...p.overview, frameConfidence: .8 },
      detail: { ...p.detail, pose: 'unknown', framing: null },
      anchors: [{ ...p.anchors![0], basis: null, size: { heightMm: 'примерно 2000', source: 'unknown' } }],
      partition: { ...p.partition, shapeNote: 'Рейки и вставки', mounting: null, ledKelvin: '3500 K',
        samples: [{ ...p.partition.samples![0], comment: 'Между центрами' }] } };
    const result = readPhotoDimensions({ role: 'assistant', content: JSON.stringify(raw) }, sizes, 'json');
    expect(result).toMatchObject({ kind: 'partition', overview: p.overview, detail: { pose: 'uncertain', framing: 'partial' },
      anchors: [{ kind: 'door', plane: 'unknown' }], partition: { mounting: 'unknown', bands: p.partition.bands,
        samples: p.partition.samples } });
    expect(result.anchors?.[0].size).toBeUndefined();
  });

  it('делает ровно один повтор при невалидной структуре и валидирует границы источников', async () => {
    const call = vi.fn<StepContext['call']>()
      .mockResolvedValueOnce({ role: 'assistant', content: '{broken' })
      .mockResolvedValueOnce({ role: 'assistant', tool_calls: [{ id: 'qa', type: 'function',
        function: { name: recognizer, arguments: JSON.stringify(observed()) } }] });
    const result = await perceivePhotoDimensions(photoInput(), { session: 'qa', deadline: Infinity, call }, { imageSizes: sizes });
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1][0].forceTool).toBe(recognizer);
    expect(result.kind).toBe('partition');
    expect(() => readPhotoDimensions({ role: 'assistant', content: JSON.stringify({ ...observed(), sources: roles.slice(1) }) }, sizes,
      'json')).toThrow(/ориентиры/);
  });

  it('однократно использует инструмент после MODEL_INVALID без полей от транспорта', async () => {
    const rejected = modelError('MODEL_INVALID', 'Модель не вернула полную проверяемую разметку исходных изображений.');
    expect(rejected).not.toHaveProperty('invalidFields');
    const call = vi.fn<StepContext['call']>().mockRejectedValueOnce(rejected)
      .mockResolvedValueOnce({ role: 'assistant', tool_calls: [{ id: 'fallback', type: 'function',
        function: { name: recognizer, arguments: JSON.stringify(observed()) } }] });
    const context = { session: 'qa', deadline: Infinity, call };
    const result = await perceivePhotoDimensions(photoInput(), context, { imageSizes: sizes });
    expect(result.kind).toBe('partition');
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[0][0].outputValidator?.operation).toBe(recognizer);
    expect(call.mock.calls[1][0]).toMatchObject({ forceTool: recognizer, retryConnection: false });
  });

  it.each(['PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT', 'PROVIDER_CONTEXT_LIMIT'] as const)('не повторяет %s', async code => {
    const rejected = modelError(code, 'Ошибка провайдера');
    const call = vi.fn<StepContext['call']>().mockRejectedValue(rejected);
    await expect(perceivePhotoDimensions(photoInput(), { session: 'qa', deadline: Infinity, call }, { imageSizes: sizes })).rejects.toBe(rejected);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('останавливается после ошибки инструмента, даже если следующий формат снова отклонён', async () => {
    const invalid = modelError('MODEL_INVALID', 'Ошибка структуры');
    const call = vi.fn<StepContext['call']>().mockRejectedValue(invalid);
    const context = { session: 'qa', deadline: Infinity, call };
    await expect(perceivePhotoDimensions(photoInput(), context, { imageSizes: sizes, responseFormat: 'tool' })).rejects.toBe(invalid);
    expect(call).toHaveBeenCalledTimes(1);
    call.mockClear();
    await expect(perceivePhotoDimensions(photoInput(), context, { imageSizes: sizes })).rejects.toBe(invalid);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('хранит высоту двери за перегородкой без связи масштаба и принимает локальную ширину реек', () => {
    const p = observed();
    p.partition.samples!.push({ kind: 'slatWidth', image: 2, from: [155, 400], to: [178, 400] });
    const initial = fields(proposeSlatPartitionDimensions(p, solveOptions()));
    const changed = fields(proposeSlatPartitionDimensions(p, solveOptions('Дверь на фото высотой 2100 мм, а рейки по 40 мм.')));
    expect(initial.get('anchorDoorHeight')).toMatchObject({ valueMm: 2000, source: 'assumed' });
    expect(initial.get('width')?.scale?.anchorId).toBe('height');
    expect(initial.get('slatWidth')?.scale?.anchorId).toBe('width');
    expect(changed.get('anchorDoorHeight')).toMatchObject({ valueMm: 2100, source: 'user' });
    expect(changed.get('slatWidth')).toMatchObject({ valueMm: 40, source: 'user' });
    expect(changed.get('width')).toEqual(initial.get('width'));
    expect(changed.get('height')).toEqual(initial.get('height'));
    expect(changed.get('height')?.scale).toBeUndefined();
  });

  it('переносит масштаб проверяемой общей плоскости и поддерживает геометрию перспективы', () => {
    const subject = { ...observed(), overview: { image: 1, quad: square(300, 200, 150, 400), framing: 'full', pose: 'front' },
      anchors: [{ id: 'door', image: 1, kind: 'door', plane: 'coplanar', basis: 'Рама и фасад лежат в плоскости одной стены.',
        quad: square(50, 180, 200, 500), size: { heightMm: 2000, widthMm: 800, source: 'typical' } }] } satisfies PartitionPerception;
    const values = fields(proposePhotoEnvelope(subject, solveOptions()));
    expect(values.get('width')).toMatchObject({ valueMm: 600, source: 'estimated', scale: { anchorId: 'anchorDoorWidth', factor: .75 } });
    expect(values.get('height')).toMatchObject({ valueMm: 1600, scale: { anchorId: 'anchorDoorHeight', factor: .8 } });
    const map = rectifyPhotoQuad([[40, 20], [210, 39], [196, 414], [58, 392]])!;
    expect(map([40, 20])).toEqual([0, 0]);
    expect(map([196, 414])?.[0]).toBeCloseTo(1, 6);
    expect(map([196, 414])?.[1]).toBeCloseTo(1, 6);
  });

  it('передаёт наблюдение шкафа с гранями в рабочем кадре', () => {
    const p = { kind: 'cabinet' as const, subject: 'Шкаф', sources: [...roles],
      overview: { image: 1, quad: square(100, 120, 300, 600), framing: 'full' as const, pose: 'front' as const },
      cabinet: { faces: [{ kind: 'door' as const, bbox: [100, 120, 400, 720] as [number, number, number, number], count: 2,
        repeat: 'x' as const }] } };
    expect(asCaseworkPhotoObservation(p, sizes)?.blocks[0]).toMatchObject({ bbox: [100, 100, 400, 600], faces: [{ count: 2, repeat: 'x' }] });
  });

  it('по световым пятнам совмещает сферы с колонками из вставок', async () => {
    const p = observed();
    p.detail = { image: 2, quad: square(0, 0, 600, 800), pose: 'front', framing: 'full' };
    p.sources[2].role = 'other';
    p.partition.bands = [{ kind: 'beads', beadCount: 12 }, { kind: 'slat' }, { kind: 'led', lightLevels: [.4] },
      { kind: 'slat' }, { kind: 'beads', beadCount: 12 }, { kind: 'slat' }];
    p.partition.samples = [{ kind: 'slatPitch', image: 2, from: [60, 340], to: [120, 340] }];
    const planks = Array.from({ length: 9 }, (_, i) => `<rect x="${50 + i * 60}" width="20" height="800" fill="#6a5143"/>`).join('');
    const lights = [90, 330].flatMap(x => [130, 320, 610].map(y => `<circle cx="${x}" cy="${y}" r="16" fill="#fff5d1"/>`)).join('');
    const bytes = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800"><rect width="600" height="800" fill="#28201c"/>${planks}${lights}</svg>`)).png().toBuffer();
    const input = photoInput();
    input.images[1].data = bytes.toString('base64');
    const refined = await refinePartitionPhotoEvidence(input, p);
    expect(refined.partition.bands.some(band => band.kind === 'led')).toBe(false);
    const columns = refined.partition.bands.filter(band => band.kind === 'beads');
    expect(columns.map(band => band.lightLevels?.length)).toEqual([3, 3]);
    expect(columns[0].lightLevels?.[0]).toBeCloseTo(1 - 610 / 800, 2);
  });

  it('восстанавливает одинаковый период и видимое число элементов из разных приблизительных подсказок', async () => {
    const input = photoInput();
    input.images[1].data = (await repeatedCloseup()).toString('base64');
    const partial = repeatedHint(81, 17, square(10, 15, 465, 793));
    partial.detail!.framing = 'partial';
    const [a, b, c] = await Promise.all([
      refinePartitionPhotoEvidence(input, repeatedHint(38, 14)),
      refinePartitionPhotoEvidence(input, repeatedHint(67, 20, square(8, 0, 472, 820))),
      refinePartitionPhotoEvidence(input, partial),
    ]);
    expect(a.partition.pixelPattern).toMatchObject({ visibleSlats: 9, pitchPx: 50, visibleBeadColumns: 3,
      beadPeriodPx: 32, visibleBeads: [24, 24, 24], completeHeight: true });
    expect(b.partition.bands).toEqual(a.partition.bands);
    expect(c.partition.bands).toEqual(a.partition.bands);
    expect(b.partition.bands.filter(item => item.kind === 'beads').map(item => item.beadCount)).toEqual([24, 24, 24]);
  });

  it('различает обрезанный по высоте профиль и неподтверждённую последовательность на фото без ритма', async () => {
    const input = photoInput();
    input.images[1].data = (await repeatedCloseup()).toString('base64');
    const cropped = await refinePartitionPhotoEvidence(input, repeatedHint(40, 19, square(0, 110, 480, 710)));
    expect(cropped.partition.pixelPattern?.completeHeight).not.toBe(true);
    expect(cropped.partition.bands.filter(item => item.kind === 'beads').map(item => item.beadCount)).toEqual([19, 19, 19]);
    input.images[1].data = (await repeatedCloseup(false)).toString('base64');
    const flat = await refinePartitionPhotoEvidence(input, repeatedHint(38, 13));
    expect(flat.partition.pixelPattern).toBeUndefined();
    expect(flat.partition.bands.map(item => [item.kind, item.beadCount])).toEqual(
      repeatedHint(38, 13).partition.bands.map(item => [item.kind, item.beadCount]));
  });
});

describe('Реечная перегородка из подтверждённых размеров', () => {
  it('сохраняет полный габарит, последовательность, шаг, натуральный шпон и отдельные LED 3500 K', () => {
    const notes = [card(['Корпус — натуральный шпон с тонировкой под образец.', 'Подсветка LED 3500 K'])];
    const built = compileSlatPartition(observed(), confirmed(), { brief: '', notes });
    expect(built.spec.modules).toEqual([]);
    const scene = compileScene(built.spec);
    expect(scene.bounds.max).toEqual([400, 1600, 80]);
    expect(scene.panels.map(part => [part.min[0], part.max[0]])).toEqual([[100, 140], [180, 220], [360, 400]]);
    expect(scene.solids?.filter(part => part.role === 'hardware')).toHaveLength(2);
    const diffusers = scene.solids?.filter(part => part.role === 'lighting') ?? [];
    expect(diffusers).toHaveLength(3);
    expect(diffusers.every(part => part.name.includes('3500 K') && part.geometry.kind === 'turned')).toBe(true);
    const natural = scene.materials.find(m => m.baseMaterialId === 'profile-veneered-custom');
    expect(natural?.texture).toMatchObject({ image: 'pale-oak-grain', rotationDeg: 0 });
    expect(built.spec.panels.every(part => part.materialId === 'profile-veneered-custom')).toBe(true);
    expect(built.spec.solids?.filter(part => part.role === 'decor').every(part => part.materialId === 'turned-wood-custom')).toBe(true);
    expect(built.text).toContain('Основа уточняется.');
    const wood = built.spec.solids?.find(part => part.role === 'decor');
    expect(wood?.geometry.kind).toBe('turned');
    if (wood?.geometry.kind === 'turned') expect(wood.geometry.profile.at(-1)).toMatchObject({ type: 'line' });
  });

  it('сохраняет явно указанный массив и ламинированную отделку как разные профили', () => {
    const array = compileSlatPartition(observed(), confirmed(), { brief: 'Рейки из массива ясеня.', notes: [] });
    const laminate = compileSlatPartition(observed(), confirmed(), { brief: 'Рейки с отделкой ламинатом.', notes: [] });
    expect(array.spec.panels.every(part => part.materialId === 'profile-solid-wood-custom')).toBe(true);
    expect(array.text).toContain('из массива');
    expect(laminate.spec.panels.every(part => part.materialId === 'profile-laminated-custom')).toBe(true);
    expect(array.spec.solids?.filter(part => part.role === 'decor').every(part => part.materialId === 'turned-wood-custom')).toBe(true);
  });

  it('не объявляет замером выдуманный размер из ответа модели или его температуру LED', () => {
    const p = observed();
    const profile = fields(proposeSlatPartitionDimensions(p, solveOptions()));
    expect(profile.get('slatWidth')?.source).not.toBe('measured');
    expect(profile.get('slatWidth')?.valueMm).not.toBe(67);
    const signed = fields(proposeSlatPartitionDimensions(p, solveOptions('', [card(['Ширина рейки 33 мм.'])])));
    expect(signed.get('slatWidth')).toMatchObject({ source: 'measured', valueMm: 33 });
    const unverified = { ...card(['Ширина рейки 71 мм.', 'LED 4100 K']), transcribed: undefined,
      measured: [{ label: 'Ширина перегородки', mm: 1777 }] };
    const suspect = fields(proposeSlatPartitionDimensions(p, solveOptions('', [unverified])));
    expect(suspect.get('slatWidth')).toEqual(profile.get('slatWidth'));
    expect(suspect.get('width')).toEqual(profile.get('width'));
    const spec = compileSlatPartition(p, confirmed(), { brief: '', notes: [] }).spec;
    expect(spec.solids?.filter(part => part.role === 'lighting').some(part => part.name.includes('4200'))).toBe(false);
  });

  it('отклоняет несовместимые подтверждённые размеры до экспорта вместо подгонки', () => {
    const group = confirmed();
    group[0].dimensions.find(item => item.id === 'depth')!.valueMm = 30;
    expect(() => compileSlatPartition(observed(), group, { brief: '', notes: [] })).toThrow(/поперечник/iu);
  });
});
