import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { applyConstructionInstructions, readConstructionInstructions } from '../src/construction-evidence.js';
import { constructionPhotoDetails } from '../src/construction-photos.js';
import { applyConstructionReview, planConstructionReview } from '../src/construction-review.js';
import type { FastPerception } from '../src/fast-perception.js';
import { fastPerceptionSchema, readFastPerception } from '../src/fast-perception.js';
import type { StepContext } from '../src/model-steps.js';
import { asCaseworkPhotoObservation, perceivePhotoDimensions, photoDimensionRequest, readPhotoDimensions } from '../src/photo-dimension-perception.js';
import type { WebTurnInput } from '../src/planner.js';

const sizes = [{ width: 400, height: 500 }];
const original = (text = '', data = ''): WebTurnInput => ({ text, current: null, history: [],
  images: [{ name: 'Фото.png', mimeType: 'image/png', sourceImageNumber: 1, data }] });
const enclosure = { image: 1, framing: 'full', pose: 'front', quad: [[40, 30], [360, 30], [360, 465], [40, 465]] };

it('различает пользовательскую выборку, открытый край и переход в боковую поверхность', () => {
  expect(readConstructionInstructions('Ручки фрезерованные и без них (от нажатия).').pulls).toEqual([]);
  expect(readConstructionInstructions('Ручки фрезерованные и открывание от нажатия. Петли BLUM. Выдвижные ящики: 1.').pulls).toEqual([]);
  expect(readConstructionInstructions('У четырёх ящиков нет наружных накладных ручек. Захваты сделаны выборкой материала у верхнего края каждого фасада. ' +
    'По обоим передним углам нужен радиусный переход от фасада к боковым граням, радиус 28 мм.')).toEqual({
    pulls: [{ target: 'drawers', milling: 'edge-open', openEdge: 'top' }],
    frontCorners: { kind: 'front-to-side', radiusMm: 28, sides: ['left', 'right'] },
  });
  expect(readConstructionInstructions('На дверях фрезерованные ручки в виде лицевого паза, не доходящего до кромки. Скругли только углы фасада.')).toMatchObject({
    pulls: [{ target: 'doors', milling: 'face-groove' }], frontCorners: { kind: 'face-only' },
  });
});

function layout(): FastPerception {
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [{ id: 'one', kind: 'cabinet', bbox: [100, 60, 900, 930],
    mounting: { support: 'plinth', evidence: 'visual' }, faces: [
      { kind: 'door', bbox: [100, 60, 495, 930], pull: { kind: 'bar', form: 'seam', bbox: [477, 490, 488, 910] } },
      { kind: 'open', bbox: [500, 90, 890, 570] }, { kind: 'open', bbox: [500, 570, 890, 774] },
      { kind: 'drawer', bbox: [500, 790, 890, 930] },
    ] }], accessories: [
    { id: 'light', parentId: 'one', kind: 'light', bbox: [508, 578, 883, 590] },
    { id: 'seat', parentId: 'one', kind: 'seat', bbox: [505, 782, 888, 807], depthMm: 420, projection: 'projecting' },
    { id: 'wrong-shelf', parentId: 'one', kind: 'shelf', bbox: [505, 699, 885, 723], projection: 'projecting' },
    { id: 'other-shelf', parentId: 'one', kind: 'shelf', bbox: [504, 300, 885, 325], projection: 'projecting' },
  ] };
}

it('применяет точную команду к связанному проёму, сохраняя соседнюю полку, ящик и распознанную форму', () => {
  const before = layout();
  const brief = 'Шкаф подвесной, зазор от пола 130 мм. На дверях ручки образованы фрезеровкой у смежных краёв створок. ' +
    'У правой секции двойная стенка. В её толщине углублённая освещённая ниша. Убери выступающую полку. ' +
    'Сиденье заканчивается у передней плоскости двойной стенки.';
  const after = applyConstructionInstructions(before, brief, { strictProjection: true });
  expect(after.blocks[0].mounting).toMatchObject({ support: 'wall', floorElevationMm: 130, evidence: 'brief' });
  expect(after.blocks[0].faces[0].pull).toMatchObject({ kind: 'recessed', evidence: 'brief', milling: 'edge-open', openEdge: 'free' });
  expect(after.blocks[0].faces[0].pull?.bbox).toBeUndefined();
  expect(after.blocks[0].faces.at(-1)?.pull).toBeUndefined();
  expect(after.blocks[0].pockets).toMatchObject([{ opening: [500, 570, 890, 774], shape: 'inset', wallLayers: 2, evidence: 'brief' }]);
  expect(after.accessories.map(item => item.id)).toEqual(['light', 'seat', 'other-shelf']);
  expect(after.accessories.find(item => item.kind === 'seat')).toMatchObject({ projection: 'flush', pocketId: 'observed-pocket' });
  expect(after.accessories.find(item => item.kind === 'seat')?.depthMm).toBeUndefined();
  expect(before.blocks[0].mounting?.support).toBe('plinth');
  expect(applyConstructionInstructions(after, 'Сохрани согласованные детали.').blocks[0].mounting?.floorElevationMm).toBe(130);
  const measured = applyConstructionInstructions(before, brief + ' Глубина ниши 84 мм. Глубина сиденья 280 мм.');
  expect(measured.blocks[0].pockets?.[0].setbackMm).toBe(84);
  expect(measured.accessories.find(item => item.kind === 'seat')?.depthMm).toBe(280);
});

it('не подменяет целую открытую часть нишей, пока вход не найден однозначно', () => {
  const before = layout();
  before.accessories = before.accessories.filter(item => item.kind !== 'light');
  const corrected = applyConstructionInstructions(before, 'Двойная стенка, в её толщине находится ниша. Убери выступающую полку.');
  expect(corrected.blocks[0].pockets).toBeUndefined();
  expect(corrected.accessories).toEqual(before.accessories);
});

it('принимает только признаки наружной фурнитуры и осмысленные размеры из исходного текста', () => {
  const raw = { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [{ ...layout().blocks[0],
    frontCorners: { round: true, kind: 'face-only', radiusMm: 'примерно 30', evidence: 'visual', ignoredField: 'optional' },
    mounting: { support: 'wall', floorElevationMm: 90, evidence: 'brief' }, faces: [
      { kind: 'drawer', bbox: [90, 80, 900, 280], pull: { kind: 'bar', bbox: [120, 90, 700, 100] } },
      { kind: 'drawer', bbox: [90, 281, 900, 490], pull: { kind: 'bar', form: 'projecting', basis: 'Виден выступ и отдельная деталь.', bbox: [120, 290, 700, 300] } },
      { kind: 'drawer', bbox: [90, 491, 900, 680], pull: { kind: 'recessed', form: 'recess', openEdge: 'top', bbox: [120, 491, 700, 500] } },
      { kind: 'door', bbox: [90, 682, 900, 930], pull: { kind: 'recessed', form: 'recess', milling: 'edge-open', openEdge: 'bottom', bbox: [120, 720, 700, 730] } },
    ] }], accessories: [] };
  const dto = readFastPerception(original(), { role: 'assistant', content: JSON.stringify(raw) }, 'json', undefined, { strictProjection: true });
  expect(dto.blocks[0].frontCorners).toMatchObject({ kind: 'face-only', round: true });
  expect(dto.blocks[0].frontCorners?.radiusMm).toBeUndefined();
  expect(dto.blocks[0].mounting).toMatchObject({ support: 'unknown', evidence: 'visual' });
  expect(dto.blocks[0].faces[0].pull).toBeUndefined();
  expect(dto.blocks[0].faces[1].pull?.form).toBe('projecting');
  expect(dto.blocks[0].faces[2].pull).toMatchObject({ milling: 'edge-open', openEdge: 'top' });
  expect(dto.blocks[0].faces[3].pull).toMatchObject({ milling: 'uncertain', openEdge: undefined });
});

it('передаёт два фрагмента в одном запросе и нормализует обе плоскости кармана по исходному кадру', async () => {
  const bytes = await sharp({ create: { width: 400, height: 500, channels: 3, background: '#947964' } }).png().toBuffer();
  const input = original('Оцени вид шкафа на фото.', bytes.toString('base64'));
  const details = await constructionPhotoDetails(input, sizes);
  expect(details.map(item => item.image)).toEqual([1, 1]);
  expect(details[0].boundsPx).toEqual([24, 35, 384, 350]);
  const request = photoDimensionRequest(input, { session: 'qa', deadline: Infinity }, { imageSizes: sizes, constructionDetails: details, purpose: 'construction' });
  const wire = JSON.stringify(request.messages);
  expect(wire.match(/"type":"image_url"/gu)).toHaveLength(3);
  expect(wire).toContain('не новый источник');
  const model = { kind: 'cabinet', subject: 'Шкаф', overview: { ...enclosure, quad: [40, 30, 360, 465] }, cabinet: {
    faces: [{ kind: 'door', bbox: [40, 30, 230, 465] }, { kind: 'open', bbox: [238, 200, 350, 415] }],
    mounting: { support: 'floor' },
    pockets: [{ id: 'opening', shape: 'inset', opening: [240, 202, 350, 382], wallFront: [231, 193, 360, 419], back: [255, 214, 341, 392] }],
    accessories: [{ id: 'seat', kind: 'seat', bbox: [240, 397, 350, 410], projection: 'inset', pocketId: 'opening' }],
  } };
  const call = vi.fn<StepContext['call']>().mockResolvedValue({ role: 'assistant', content: JSON.stringify(model) });
  const result = await perceivePhotoDimensions(input, { session: 'qa', deadline: Infinity, call },
    { imageSizes: sizes, purpose: 'construction', responseFormat: 'json', retryInvalid: false, constructionDetails: details });
  expect(call).toHaveBeenCalledTimes(1);
  const mapped = asCaseworkPhotoObservation(result, sizes, input.text);
  expect(mapped?.blocks[0].pockets).toEqual([expect.objectContaining({ opening: [600, 404, 875, 764], back: [637, 428, 853, 784], shape: 'inset' })]);
  expect(mapped?.accessories[0]).toMatchObject({ pocketId: 'opening', projection: 'inset' });
});

it('одним повторным осмотром дополняет только спорные bbox и сохраняет исходный кадр, поля и размеры', async () => {
  const bytes = await sharp({ create: { width: 400, height: 500, channels: 3, background: '#b1a99b' } }).png().toBuffer();
  const input = original('Спроектируй комод по фото.', bytes.toString('base64'));
  const drawers = [{ kind: 'drawer', bbox: [48, 45, 352, 250] }, { kind: 'drawer', bbox: [48, 254, 352, 459] }];
  const initial = { kind: 'cabinet', overview: enclosure, cabinet: { faces: drawers } };
  const detail = { ...initial, subject: 'Расширенное наблюдение', cabinet: { mounting: { support: 'floor' },
    frontCorners: { round: true, kind: 'front-to-side', sides: ['left'] },
    faces: drawers.map(face => ({ ...face, pull: { kind: 'recessed', form: 'recess', milling: 'edge-open', openEdge: 'top',
      bbox: [55, face.bbox[1], 340, face.bbox[1] + 7] } })) } };
  const call = vi.fn<StepContext['call']>().mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(initial) })
    .mockResolvedValueOnce({ role: 'assistant', tool_calls: [{ type: 'function', id: 'checked', function: {
      name: 'furniture_perceive_photo_dimensions', arguments: JSON.stringify(detail) } }] });
  const observed = await perceivePhotoDimensions(input, { session: 'qa', deadline: Infinity, call },
    { imageSizes: sizes, responseFormat: 'json', purpose: 'construction', retryInvalid: false });
  expect(call).toHaveBeenCalledTimes(2);
  expect(observed).toMatchObject({ subject: 'Корпусное изделие', overview: enclosure, visualRecheckUsed: true,
    cabinet: { mounting: { support: 'floor' }, frontCorners: { kind: 'front-to-side' } } });
  if (observed.kind !== 'cabinet') throw Error('Неверный вид изделия');
  expect(observed.cabinet?.faces.map(face => face.bbox)).toEqual(drawers.map(face => face.bbox));
  expect(observed.cabinet?.faces.map(face => face.pull?.openEdge)).toEqual(['top', 'top']);
  expect(observed.constructionUncertainty).toBeUndefined();
  const inspection = JSON.stringify(call.mock.calls[1][0].messages);
  expect(inspection).toContain('перечисленные сомнения');
  expect(inspection).not.toContain('[24,35,384,350]');
  expect(inspection.match(/"type":"image_url"/gu)?.length).toBeGreaterThan(1);
});

it.each(['positive-hardware', 'explicit-edit', 'busy-budget'] as const)('пропускает визуальный повтор при %s', async mode => {
  const bytes = await sharp({ create: { width: 400, height: 500, channels: 3, background: '#dbe0de' } }).png().toBuffer();
  const input = original(mode === 'explicit-edit' ? 'Захваты ящиков фрезеруются по верхним кромкам.' : 'Опиши тумбу на фото.', bytes.toString('base64'));
  const raw = { kind: 'cabinet', subject: 'Тумба', overview: enclosure, cabinet: { mounting: { support: 'legs' }, faces: [
    { kind: 'drawer', bbox: [50, 40, 351, 448], count: 2, repeat: 'y',
      ...(mode === 'positive-hardware' && { pull: { kind: 'bar', form: 'projecting', bbox: [110, 90, 290, 108] } }) },
  ] } };
  const call = vi.fn<StepContext['call']>();
  if (mode === 'busy-budget') call.mockResolvedValueOnce({ role: 'assistant', content: '{}' }).mockResolvedValueOnce({ role: 'assistant',
    tool_calls: [{ type: 'function', id: 'repaired', function: { name: 'furniture_perceive_photo_dimensions', arguments: JSON.stringify(raw) } }] });
  else call.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(raw) });
  const result = await perceivePhotoDimensions(input, { session: 'qa', deadline: Infinity, call }, { imageSizes: sizes });
  expect(result.kind).toBe('cabinet');
  expect(call).toHaveBeenCalledTimes(mode === 'busy-budget' ? 2 : 1);
  expect(result.visualRecheckUsed).toBe(mode === 'busy-budget' ? true : undefined);
});

it('связывает наблюдение на общем шве с верхом следующего ящика, а недостающую верхнюю выборку помечает гипотезой', () => {
  const faces = [48, 170, 300].map((top, index) => ({ kind: 'drawer', bbox: [48, top, 352, [170, 300, 450][index]] }));
  const read = (cabinet: object) => readPhotoDimensions({ role: 'assistant', content: JSON.stringify({ kind: 'cabinet', subject: 'Комод', overview: enclosure, cabinet }) }, sizes, 'json');
  const first = read({ faces });
  const checked = read({ faces: faces.map(face => ({ ...face, pull: { kind: 'recessed', form: 'recess', milling: 'edge-open', openEdge: 'top',
    bbox: [55, face.bbox[3] - 7, 342, face.bbox[3]], evidence: 'visual' } })) });
  if (first.kind !== 'cabinet') throw Error('Неверный вид изделия');
  const plan = planConstructionReview(first, 'Комод на фото.', sizes)!;
  const result = applyConstructionReview(first, checked, plan, 'Комод на фото.');
  expect(result.cabinet?.faces.map(face => face.pull?.bbox?.[1])).toEqual([48, 170, 300]);
  expect(result.cabinet?.faces.map(face => face.pull?.evidence)).toEqual([undefined, 'visual', 'visual']);
  expect(result.constructionUncertainty?.some(note => /эскизному допущению/u.test(note))).toBe(true);
});

it('разрешает противоречие на стыке независимых дверец и исключает карман, занятый сиденьем', () => {
  const read = (cabinet: object) => readPhotoDimensions({ role: 'assistant', content: JSON.stringify({ kind: 'cabinet', subject: 'Шкаф', overview: enclosure, cabinet }) }, sizes, 'json');
  const doors = [{ kind: 'door', bbox: [48, 38, 137, 447], pull: { kind: 'recessed', milling: 'face-groove', openEdge: 'right' } },
    { kind: 'door', bbox: [137, 38, 225, 447], pull: { kind: 'recessed', milling: 'face-groove', openEdge: 'left' } }];
  const open = { kind: 'open', bbox: [225, 40, 350, 446], finish: 'Ниша со светом' };
  const first = read({ faces: [...doors, open], mounting: { support: 'plinth', gap: [45, 437, 350, 481] },
    pockets: [{ id: 'same', shape: 'inset', opening: open.bbox, wallFront: open.bbox, back: open.bbox }] });
  const checked = read({ faces: [...doors.map(face => ({ ...face, pull: { ...face.pull, kind: 'bar', form: 'projecting', milling: undefined, bbox: [130, 315, 144, 404] } })), open],
    accessories: [{ id: 'seat', kind: 'seat', projection: 'flush', pocketId: 'lower', bbox: [232, 392, 349, 430] }],
    mounting: { support: 'plinth', gap: [48, 463, 348, 483] },
    pockets: [{ id: 'inner', shape: 'inset', opening: [226, 270, 350, 340], back: [236, 275, 339, 332] },
      { id: 'lower', shape: 'inset', opening: [228, 383, 352, 436], back: [239, 386, 345, 430] }] });
  const brief = 'Ручки фрезерованные и открывание от нажатия.';
  if (first.kind !== 'cabinet') throw Error('Неверный вид изделия');
  const plan = planConstructionReview(first, brief, sizes)!;
  expect(plan.features).toEqual(['pulls', 'pocket', 'mount']);
  const result = applyConstructionReview(first, checked, plan, brief);
  expect(result.cabinet?.mounting).toMatchObject({ support: 'unknown', gap: [48, 465, 348, 481] });
  expect(result.cabinet?.pockets?.map(item => item.id)).toEqual(['inner']);
  expect(result.cabinet?.faces.slice(0, 2).map(face => [face.pull?.kind, face.pull?.openEdge])).toEqual([['recessed', 'free'], ['recessed', 'free']]);
  expect(result.cabinet?.accessories?.[0]).toMatchObject({ id: 'seat', pocketId: undefined, projection: 'flush' });
  expect(result.constructionUncertainty?.some(note => /для эскиза/u.test(note))).toBe(true);
});

it('сверяет недостающий подписанный ящик в том же полном ответе и сохраняет ранее прочитанные ряды крючков', () => {
  const raw = { kind: 'cabinet', subject: 'Корпус с сиденьем', overview: enclosure, cabinet: {
    faces: [{ kind: 'door', bbox: [40, 30, 205, 465] }, { kind: 'open', bbox: [211, 40, 360, 405] }],
    mounting: { support: 'floor' },
    pockets: [{ id: 'inset', shape: 'inset', opening: [221, 263, 345, 337], back: [227, 270, 338, 330] }],
    accessories: [{ id: 'hooks-1', kind: 'hooks', count: 3, bbox: [225, 125, 340, 145] },
      { id: 'hooks-2', kind: 'hooks', count: 2, bbox: [236, 187, 330, 205] },
      { id: 'seat', kind: 'seat', projection: 'flush', bbox: [213, 381, 356, 405] }],
  } };
  const first = readPhotoDimensions({ role: 'assistant', content: JSON.stringify(raw) }, sizes, 'json');
  if (first.kind !== 'cabinet') throw Error('Неверный вид изделия');
  const brief = 'Собери изделие по фотографии.';
  const notes = [{ image: 2, role: 'specification' as const, subject: 'Техническое задание', transcribed: true, layout: [], measured: [], uncertainty: [],
    requirements: ['Выдвижной ящик: один комплект, 1 выдвижной ящик.'] }];
  const plan = planConstructionReview(first, brief, sizes, notes)!;
  expect(plan.features).toEqual(['drawers']);
  expect(plan.signedDrawers).toBe(1);
  expect(plan.message).toContain('В задании 1');
  expect(plan.regions).toHaveLength(1);
  expect(plan.regions[0].boundsPx[1]).toBeGreaterThan(300);
  const drawer = { kind: 'drawer', bbox: [216, 406, 354, 450] };
  const partial = readPhotoDimensions({ role: 'assistant', content: JSON.stringify({ cabinet: { faces: [drawer] } }) }, sizes, 'json', first);
  const result = applyConstructionReview(first, partial, plan, brief);
  expect(result.cabinet?.accessories).toEqual(first.cabinet?.accessories);
  expect(result.cabinet?.faces).toMatchObject([...raw.cabinet.faces, drawer]);
  expect(result.constructionUncertainty).toBeUndefined();
  expect(applyConstructionReview(first, undefined, plan, brief).cabinet?.faces).toEqual(first.cabinet?.faces);
});

it('пропускает локальное предложение ящика через CAD-схему, сохраняя wire исключительно наблюдательным', () => {
  const before = layout();
  before.blocks[0].faces.at(-1)!.proposal = { kind: 'under-seat', seatId: 'seat' };
  expect(fastPerceptionSchema.parse(before).blocks[0].faces.at(-1)?.proposal).toEqual({ kind: 'under-seat', seatId: 'seat' });
  expect(() => readFastPerception(original(), { role: 'assistant', content: JSON.stringify(before) }, 'json')).toThrow(/разметку/u);
});
