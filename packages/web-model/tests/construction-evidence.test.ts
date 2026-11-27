import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { applyConstructionInstructions, applyObservedDrawerSketch, bodyReturnSketchNote, bodyReturnUnknownNote, drawerTopSketchNote,
  readConstructionInstructions } from '../src/construction-evidence.js';
import { constructionDetailContent, constructionPhotoDetails, markConstructionReview, type ConstructionPhotoDetail } from '../src/construction-photos.js';
import { applyConstructionReview, planConstructionReview, retainObservedConstruction } from '../src/construction-review.js';
import { buildReviewedCasework, emptyDimensionSources, prepareCaseworkDimensions } from '../src/dimension-casework.js';
import { compileScene } from '../src/scene.js';
import { modelError } from '../src/spec.js';
import type { FastPerception } from '../src/fast-perception.js';
import { fastPerceptionSchema, readFastPerception } from '../src/fast-perception.js';
import { createStepContext, type StepContext } from '../src/model-steps.js';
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
  expect(readConstructionInstructions('Фасадная и торцевая дуги отдельными деталями, радиус 33 мм.').frontCorners)
    .toEqual({ kind: 'front-to-side', radiusMm: 33, separateStock: true });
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

it('рисует номера поверх копии общего вида и оставляет исходные фото для независимой проверки рамок',async()=>{
  const raster=await sharp({create:{width:400,height:500,channels:3,background:'#303030'}}).png().toBuffer();
  const input=original('Проверь нишу и сиденье.',raster.toString('base64'));
  const photo=readPhotoDimensions({role:'assistant',content:JSON.stringify({kind:'cabinet',overview:enclosure,cabinet:{
    faces:[{kind:'open',bbox:[80,80,320,445]}],accessories:[{id:'pad',kind:'seat',bbox:[80,360,320,390]}]}})},sizes,'json');
  if(photo.kind!=='cabinet')throw Error('Не распознан корпус');
  const details:ConstructionPhotoDetail[]=[];
  await markConstructionReview(input,sizes,photo,details);
  expect(details).toHaveLength(1);
  expect(details[0].markLegend).toBe('1=open, 2=seat');
  expect(details[0].boundsPx).toEqual([0,0,400,500]);
  expect(input.images[0].data).toBe(raster.toString('base64'));
  const bytes=await sharp(Buffer.from(details[0].file.data,'base64')).raw().toBuffer();
  const at=(x:number,y:number)=>bytes.subarray((y*400+x)*3,(y*400+x)*3+3);
  expect(Math.max(...at(80,220))).toBeGreaterThan(80);
  expect(Math.max(...at(160,220))).toBeLessThan(60);
  expect(JSON.stringify(constructionDetailContent(details,[1]))).toContain('координаты чистого исходника 400×500');
  const mismatched:ConstructionPhotoDetail[]=[];
  await markConstructionReview(input,[{width:500,height:400}],photo,mismatched);
  expect(mismatched).toEqual([]);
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

it('уточняет неподвижную на вид накладку под сиденьем как один видимый ящик на том же месте', () => {
  const old = { kind: 'fixed', bbox: [213, 405, 356, 436], finish: 'Шпон' };
  const door = { kind: 'door', bbox: [40, 30, 205, 465] };
  const raw = { kind: 'cabinet', subject: 'Корпус с сиденьем', overview: enclosure, cabinet: {
    faces: [door, { kind: 'open', bbox: [211, 40, 360, 405] }, old],
    accessories: [{ id: 'seat', kind: 'seat', projection: 'flush', bbox: [213, 381, 356, 405] }],
  } };
  const read = (value: unknown) => readPhotoDimensions({role:'assistant',content:JSON.stringify(value)},sizes,'json');
  const first = read(raw);
  if (first.kind !== 'cabinet') throw Error('Expected cabinet');
  const brief = 'Выдвижной ящик 1 шт. в изделии.';
  const drawer = { kind: 'drawer', bbox: [216, 406, 354, 450] };
  const verified = read({...raw,cabinet:{...raw.cabinet,faces:[door,drawer]}});
  const plan = planConstructionReview(first,brief,sizes)!;
  expect(plan.signedDrawers).toBe(1);
  expect(applyConstructionReview(first,verified,plan,brief).cabinet?.faces).toMatchObject(raw.cabinet.faces.slice(0,2).concat(drawer));
  const kept=applyConstructionReview(first,verified,plan,brief+' Под сиденьем глухая панель.').cabinet?.faces;
  expect(kept).toMatchObject(raw.cabinet.faces);
  const misplaced=read({...raw,cabinet:{...raw.cabinet,faces:[{...drawer,bbox:[66,406,203,450]}]}});
  expect(applyConstructionReview(first,misplaced,plan,brief).cabinet?.faces).toMatchObject(raw.cabinet.faces);
});

it('передаёт исходные привязки и ищет границы второго кармана в том же запросе', () => {
  const cabinet={faces:[{kind:'open',bbox:[40,35,360,440]}],mounting:{support:'floor'},
    pockets:[{id:'known',shape:'inset',opening:[60,70,180,140],back:[70,75,173,138]}],
    accessories:[{id:'lower-sill',kind:'shelf',projection:'flush',pocketId:'second',bbox:[210,290,350,303]}]};
  const photo=readPhotoDimensions({role:'assistant',content:JSON.stringify({kind:'cabinet',subject:'Витрина',overview:enclosure,cabinet})},sizes,'json');
  const plan=planConstructionReview(photo,'Собери витрину по фото.',sizes)!;
  expect(plan.features).toEqual(['pocket']);
  expect(plan.message).toContain('"pocketId":"second"');
  expect(plan.message).toContain('"projection":"flush"');
  expect(plan.message).toContain('от верхней до нижней кромки');
  expect(plan.regions[0].boundsPx[1]).toBeGreaterThan(200);
  if(photo.kind!=='cabinet')throw Error('Не распознан корпус');
  const update=readPhotoDimensions({role:'assistant',content:JSON.stringify({cabinet:{faces:cabinet.faces,
    pockets:[{id:'second',shape:'inset',opening:[210,200,350,299],back:[215,205,344,294]}]}})},sizes,'json',photo);
  const result=applyConstructionReview(photo,update,plan,'Собери витрину по фото.');
  expect(result.cabinet?.pockets?.map(p=>p.id)).toEqual(['known','second']);
});

it('пропускает локальное предложение ящика через CAD-схему, сохраняя wire исключительно наблюдательным', () => {
  const before = layout();
  before.blocks[0].faces.at(-1)!.proposal = { kind: 'under-seat', seatId: 'seat' };
  expect(fastPerceptionSchema.parse(before).blocks[0].faces.at(-1)?.proposal).toEqual({ kind: 'under-seat', seatId: 'seat' });
  expect(() => readFastPerception(original(), { role: 'assistant', content: JSON.stringify(before) }, 'json')).toThrow(/разметку/u);
});

const scaleOverview = { ...enclosure, quad: [[50, 170], [350, 170], [350, 465], [50, 465]] };
const scaleFaces = [{ kind: 'drawer', bbox: [60, 174, 340, 313] }, { kind: 'drawer', bbox: [60, 318, 340, 456] }];
const kettle = { id: 'sample', image: 1, kind: 'other', label: 'Чайник', plane: 'different', relation: 'on-product',
  basis: 'На поверхности корпуса.', quad: [[75, 98], [118, 98], [118, 168], [75, 168]] };
const ambiguousCabinet = { faces: scaleFaces, frontCorners: { round: true, kind: 'face-only' },
  mounting: { support: 'plinth', basis: 'Внизу видна деревянная полоса.' } };
const resolvedCabinet = { mounting: { support: 'floor' }, frontCorners: { round: true, kind: 'front-to-side' },
  faces: scaleFaces.map(face => ({ ...face, pull: { kind: 'recessed', form: 'recess', milling: 'edge-open', openEdge: 'top',
    bbox: [65, face.bbox[1], 335, face.bbox[1] + 6] } })) };
function answer(payload: object) {
  return { role: 'assistant' as const, tool_calls: [{ id: 'follow-up', type: 'function', function: {
    name: 'furniture_perceive_photo_dimensions', arguments: JSON.stringify(payload),
  } }] };
}

it.each([true, false])('оставляет один повтор для конструкции и совмещает масштаб только при недостающей мере: %s', async stated => {
  const image = await sharp({ create: { width: 400, height: 500, channels: 3, background: '#ac9d91' } }).png().toBuffer();
  const input = original(stated ? 'Чайник на тумбе — 30 см в высоту и 15 в ширину, это ориентир масштаба.' :
    'Возьми чайник как ориентир для примерных габаритов.', image.toString('base64'));
  const reading = { kind: 'cabinet', subject: 'Тумба', overview: scaleOverview, anchors: [kettle], cabinet: {
    ...ambiguousCabinet, ...(stated && { faces: scaleFaces.map(face => ({ ...face,
      pull: { kind: 'recessed', form: 'recess', milling: 'face-groove', basis: 'Верхняя кромка; контур выборки не локализован.' } })) }),
  } };
  const call = vi.fn<StepContext['call']>().mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(reading) })
    .mockResolvedValueOnce(answer({ cabinet: resolvedCabinet, ...(!stated && { anchors: [{ ...kettle,
      span: { from: [98, 99], to: [98, 167], axis: 'height', projection: 'front-parallel', source: 'typical', valueMm: 230,
        basis: 'Высота прибора принята по силуэту.' } }] }) }));
  const result = await perceivePhotoDimensions(input, { session: 'qa', deadline: Infinity, call }, { imageSizes: sizes });
  expect(call).toHaveBeenCalledTimes(2);
  expect(call.mock.calls[0][0].deadline).toBe(Infinity);
  const [inspection] = call.mock.calls[1];
  const tool = inspection.tools[0] as { function: { parameters: { properties: Record<string, unknown> } } };
  expect(Object.keys(tool.function.parameters.properties)).toEqual(stated ? ['cabinet'] : ['cabinet', 'anchors']);
  expect(JSON.stringify(inspection.messages)).toContain('Изображение №1');
  expect(inspection.deadline).toBe(Infinity);
  expect(result.scaleUnresolved).toBeUndefined();
  expect(result).toMatchObject({ overview: scaleOverview, visualRecheckUsed: true, cabinet: { mounting: { support: 'floor' },
    frontCorners: { kind: 'front-to-side' } } });
  if (result.kind !== 'cabinet') throw Error('Неверный вид изделия');
  expect(result.cabinet?.faces.map(face => face.pull?.openEdge)).toEqual(['top', 'top']);
  expect(result.anchors?.[0].quad).toEqual(kettle.quad);
});

it.each(['timeout', 'format', 'auth', 'quota'] as const)('сохраняет честное состояние после исчерпания второго шага: %s', async mode => {
  const image = await sharp({ create: { width: 400, height: 500, channels: 3, background: '#ac9d91' } }).png().toBuffer();
  const input = original('Распознай тумбу на фотографии.', image.toString('base64'));
  const reading = { kind: 'cabinet', subject: 'Тумба', overview: scaleOverview, cabinet: { ...ambiguousCabinet,
    mounting: { ...ambiguousCabinet.mounting, gap: [52, 465, 348, 477] } } };
  const call = vi.fn<StepContext['call']>();
  if (mode === 'format') call.mockResolvedValueOnce({ role: 'assistant', content: '{' }).mockResolvedValueOnce(answer(reading));
  else call.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(reading) })
    .mockRejectedValueOnce(modelError({ timeout: 'PROVIDER_TIMEOUT', auth: 'PROVIDER_AUTH', quota: 'PROVIDER_RATE_LIMIT' }[mode], 'Проверочный ответ провайдера.'));
  const result = perceivePhotoDimensions(input, { session: 'qa', deadline: Infinity, call }, { imageSizes: sizes });
  if (mode === 'auth' || mode === 'quota') await expect(result).rejects.toMatchObject({ code: mode === 'auth' ? 'PROVIDER_AUTH' : 'PROVIDER_RATE_LIMIT' });
  else {
    const observed = await result;
    expect(observed).toMatchObject({ visualRecheckUsed: true, cabinet: { mounting: { support: 'unknown', gap: [52, 465, 348, 477] } } });
    expect(observed.constructionUncertainty?.join(' ')).toMatch(/захватов.*Переход.*полоса пола/u);
  }
  expect(call).toHaveBeenCalledTimes(2);
});

it('сохраняет раздельные фасады без overview только в однозначном кадре и отмечает частичную рамку', () => {
  const raw = { kind: 'cabinet', subject: 'Шкаф', sources: [{ image: 1, role: 'appearance' }], cabinet: { faces: scaleFaces },
    productEdges: [{ image: 1, axis: 'height', from: [305, 170], to: [305, 465], projection: 'front-parallel' }] };
  const read = (payload: object, frames = sizes) => readPhotoDimensions({ role: 'assistant', content: JSON.stringify(payload) }, frames, 'json');
  const observed = read(raw);
  expect(observed).toMatchObject({ kind: 'cabinet', overview: { image: 1, framing: 'partial',
    quad: [[60, 170], [340, 170], [340, 465], [60, 465]] }, cabinet: { faces: scaleFaces } });
  expect(observed.constructionUncertainty?.[0]).toMatch(/Наружная граница оценена/u);
  expect(read({ ...raw, overview: { image: 2 } })).toMatchObject({ kind: 'other', unresolved: 'overview' });
  expect(read({ ...raw, sources: [{ image: 1, role: 'appearance' }, { image: 2, role: 'appearance' }] }, [sizes[0], sizes[0]])).toMatchObject({
    kind: 'other', unresolved: 'overview',
  });
  expect(read({ ...raw, cabinet: { faces: [scaleFaces[0], scaleFaces[0]] } })).toMatchObject({ kind: 'other', unresolved: 'overview' });
});

it.each(['caller', 'free'] as const)('сохраняет первую форму, если для дополнительного осмотра истекло окно %s', async mode => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const began = Date.now();
  try {
    const image = await sharp({ create: { width: 400, height: 500, channels: 3, background: '#b19e83' } }).png().toBuffer();
    const call = vi.fn<StepContext['call']>().mockImplementationOnce(async () => {
      vi.setSystemTime(began + 100_001);
      return { role: 'assistant', content: JSON.stringify({ kind: 'cabinet', subject: 'Комод', overview: scaleOverview, cabinet: ambiguousCabinet }) };
    });
    const deadline = mode === 'caller' ? began + 100_000 : Infinity;
    const input = { ...original('Опиши тумбу.', image.toString('base64')),
      modelId: mode === 'free' ? 'opencode/mock-vision' : undefined };
    const result = await perceivePhotoDimensions(input, { session: 'qa', deadline, call }, { imageSizes: sizes });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0].deadline).toBe(deadline);
    expect(result.visualRecheckUsed).toBeUndefined();
    expect(result.constructionUncertainty?.length).toBeGreaterThan(1);
    expect(result).toMatchObject({ kind: 'cabinet', overview: scaleOverview, cabinet: { faces: scaleFaces, mounting: { support: 'unknown' } } });
  } finally {
    vi.useRealTimers();
  }
});

it.each(['resolved', 'deadline', 'already-known'] as const)('читает активный Go max после длинного обзора: %s', async mode => {
  const image = await sharp({ create: { width: 400, height: 500, channels: 3, background: '#b19e83' } }).png().toBuffer();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  try {
    type Stream = { signal: AbortSignal; send: (choice: object) => void; close: () => void };
    const waiting = [0, 1].map(() => {
      let started!: (stream: Stream) => void;
      const ready = new Promise<Stream>(resolve => { started = resolve; });
      return { ready, started };
    });
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { signal } = init;
      const arrival = waiting[fetchMock.mock.calls.length - 1];
      if (!signal || !arrival) throw Error('Неожиданный запрос распознавания');
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        const abort = () => controller.error(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        arrival.started({ signal, send(choice) { controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n')); },
          close() { signal.removeEventListener('abort', abort); controller.close(); } });
      } });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const began = Date.now(), deadline = mode === 'deadline' ? began + 520_000 : Infinity;
    const ctx = createStepContext(undefined, 'photo-review-deadlines', deadline);
    const result = perceivePhotoDimensions(original('Распознай тумбу на фотографии.', image.toString('base64')), ctx, { imageSizes: sizes });
    const finished = result.then(() => undefined);
    const active = async (stream: Stream, chunks: number) => {
      for (let i = 0; i < chunks; i++) {
        await vi.advanceTimersByTimeAsync(120_000);
        expect(stream.signal.aborted).toBe(false);
        stream.send({ delta: { reasoning_content: 'active' } });
        await vi.advanceTimersByTimeAsync(0);
      }
    };
    const first = await Promise.race([waiting[0].ready, finished]);
    expect(first).toBeDefined();
    await active(first!, 3);
    first!.send({ delta: { content: JSON.stringify({ kind: 'cabinet', subject: 'Тумба', overview: scaleOverview,
      cabinet: mode === 'already-known' ? resolvedCabinet : ambiguousCabinet }) }, finish_reason: 'stop' });
    first!.close();
    const second = await Promise.race([waiting[1].ready, finished]);
    if (mode === 'already-known') {
      expect(second).toBeUndefined();
    } else {
      expect(second).toBeDefined();
      if (mode === 'deadline') {
        await active(second!, 1);
        await vi.advanceTimersByTimeAsync(39_999);
        expect(second!.signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(second!.signal.aborted).toBe(true);
      } else {
        await active(second!, 3);
        second!.send({ delta: { tool_calls: answer({ cabinet: resolvedCabinet }).tool_calls }, finish_reason: 'tool_calls' });
        second!.close();
      }
    }
    const observed = await result;
    expect(fetchMock).toHaveBeenCalledTimes(mode === 'already-known' ? 1 : 2);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).reasoning_effort)).toEqual(
      mode === 'already-known' ? ['max'] : ['max', 'max']);
    expect(observed.visualRecheckUsed).toBe(mode === 'already-known' ? undefined : true);
    if (mode === 'deadline') {
      expect(Date.now()).toBe(deadline);
      expect(observed).toMatchObject({ kind: 'cabinet', overview: scaleOverview, cabinet: { faces: scaleFaces, mounting: { support: 'unknown' } } });
      expect(observed.constructionUncertainty?.length).toBeGreaterThan(1);
    } else {
      expect(observed).toMatchObject({ kind: 'cabinet', overview: scaleOverview, cabinet: resolvedCabinet });
      expect(observed.constructionUncertainty).toBeUndefined();
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});

function drawerPhoto(pulls?: (object | undefined)[], observations: string[] = [], finish?: string) {
  const faces = scaleFaces.map((face, i) => ({ ...face,
    pull: pulls ? pulls[i] : { kind: 'recessed', form: 'recess', milling: 'uncertain' }, finish }));
  const result = readPhotoDimensions({ role: 'assistant', content: JSON.stringify({ kind: 'cabinet', subject: 'Комод', overview: scaleOverview,
    observations, cabinet: { faces } }) }, sizes, 'json');
  if (result.kind !== 'cabinet') throw Error('Разметка комода не принята');
  return result;
}

it('строит эскизные захваты у распознанного ряда даже без текстовых наблюдений и сохраняет габарит', () => {
  const photo = drawerPhoto();
  const source = asCaseworkPhotoObservation(photo, sizes, 'Ящики без фрезеровки.')!;
  source.blocks[0].dimensions = { widthMm: 935, heightMm: 790, depthMm: 435 };
  const layout = applyObservedDrawerSketch(source, photo);
  expect(layout.blocks[0].dimensions).toEqual(source.blocks[0].dimensions);
  expect(layout.blocks[0].faces.map(face => face.bbox)).toEqual(source.blocks[0].faces.map(face => face.bbox));
  expect(layout.blocks[0].faces.map(face => face.pull)).toEqual([0, 1].map(() => ({ kind: 'recessed', form: 'recess',
    milling: 'edge-open', openEdge: 'top', basis: drawerTopSketchNote })));
  expect(source.blocks[0].faces.map(face => face.pull?.milling)).toEqual(['uncertain', 'uncertain']);
  const draft = prepareCaseworkDimensions(layout, 'Габариты изделия 935 × 790 × 435 мм.', emptyDimensionSources());
  const result = buildReviewedCasework(draft);
  expect(result.text).toContain(drawerTopSketchNote);
  expect(result.spec.assumptions).toContain(drawerTopSketchNote);
  const scene = compileScene(result.spec);
  expect(scene.panels.filter(part => part.role === 'drawer-front').map(part =>
    part.milling?.find(operation => operation.id === 'finger-pull')?.boundary)).toEqual(['edge-open', 'edge-open']);
});

it('использует видимый участок верхней кромки и переносит видимый шов только на смежный ящик', () => {
  const uncertain = { kind: 'recessed', form: 'recess', milling: 'uncertain' };
  const photo = drawerPhoto([{ ...uncertain, bbox: [80, 307, 290, 317] }, uncertain]);
  expect(asCaseworkPhotoObservation(photo, sizes)?.blocks[0].faces.map(face => [face.pull?.openEdge, face.pull?.bbox])).toEqual([
    ['top', undefined], ['top', [200, 636, 725, 656]],
  ]);
  const withBoxes = drawerPhoto(scaleFaces.map(face => ({ ...uncertain, bbox: [65, face.bbox[1], 335, face.bbox[1] + 8] })));
  expect(asCaseworkPhotoObservation(withBoxes, sizes)?.blocks[0].faces.map(face => face.pull?.bbox)).toEqual([
    [162, 348, 838, 364], [162, 636, 838, 652],
  ]);
});

it('оставляет гладкие стеклянные фасады, открывание нажатием и накладные скобы как задано', () => {
  const prompts = ['Ящики открываются от нажатия.', 'Для ящиков нужна накладная ручка.', 'Ящики без фрезеровки.'];
  for (const brief of prompts) {
    expect(asCaseworkPhotoObservation(drawerPhoto(), sizes, brief)?.blocks[0].faces.every(face => face.pull?.milling === 'uncertain')).toBe(true);
  }
  const caption = 'На фото сделай фрезерованный захват по верхнему краю фасадов.';
  const flat = drawerPhoto([undefined, { kind: 'recessed', form: 'seam' }], [caption], 'Стекло');
  expect(asCaseworkPhotoObservation(flat, sizes)?.blocks[0].faces.map(face => face.pull)).toEqual([undefined, undefined]);
  const bar = { kind: 'bar', form: 'projecting', bbox: [140, 215, 260, 226] };
  const uncertain = { kind: 'recessed', form: 'recess', milling: 'uncertain' };
  const mixed = asCaseworkPhotoObservation(drawerPhoto([bar, uncertain]), sizes)!;
  expect(mixed.blocks[0].faces.map(face => [face.pull?.kind, face.pull?.milling])).toEqual([['bar', undefined], ['recessed', 'uncertain']]);
  const push = asCaseworkPhotoObservation(drawerPhoto([{ kind: 'push' }, { kind: 'push' }]), sizes, prompts[0])!;
  expect(push.blocks[0].faces.map(face => face.pull?.kind)).toEqual(['push', 'push']);
  const sources = emptyDimensionSources();
  sources.notes.push({ image: 2, role: 'specification', transcribed: true, subject: 'Техзадание', requirements: [prompts[2]],
    measured: [], layout: [], appearance: [], uncertainty: [] });
  expect(asCaseworkPhotoObservation(drawerPhoto(), sizes, '', sources.notes)?.blocks[0].faces.map(face => face.pull?.milling)).toEqual(['uncertain', 'uncertain']);
});

it('строит замкнутую выборку по видимому контуру или по ясному заданию на лицевой паз', () => {
  const closed = { kind: 'recessed', form: 'recess', milling: 'face-groove' };
  const observed = drawerPhoto(scaleFaces.map(face => ({ ...closed, bbox: [110, face.bbox[1] + 40, 270, face.bbox[1] + 47] })));
  const explicit = 'Габариты изделия 935 × 790 × 435 мм. У ящиков ручки фрезерованные в виде лицевого паза внутри плоскости.';
  for (const [photo, brief] of [[observed, 'Габариты изделия 935 × 790 × 435 мм.'], [drawerPhoto(), explicit]] as const) {
    const layout = asCaseworkPhotoObservation(photo, sizes, brief)!;
    expect(layout.blocks[0].faces.every(face => face.pull?.milling === 'face-groove' && !face.pull.openEdge)).toBe(true);
    const draft = prepareCaseworkDimensions(layout, brief, emptyDimensionSources());
    const scene = compileScene(buildReviewedCasework(draft).spec);
    const cuts = scene.panels.filter(part => part.role === 'drawer-front').map(part => part.milling?.find(operation => operation.id === 'finger-pull'));
    expect(cuts).toHaveLength(2);
    expect(cuts.every(cut => cut && cut.boundary !== 'edge-open')).toBe(true);
  }
});

function framedDrawerPhoto(observations: string[], withFixedSides = true) {
  const photo = drawerPhoto(undefined, observations);
  const faces = photo.cabinet!.faces.map(face => ({ ...face,
    bbox: [withFixedSides ? 79 : 50, face.bbox[1], withFixedSides ? 322 : 350, face.bbox[3]] as typeof face.bbox }));
  return { ...photo, cabinet: { faces, frontCorners: { round: true, kind: 'face-only' } as const } };
}

it('применяет видимый поворот к неподвижной обвязке при новом чтении, повторной сверке и открытии старой карточки', () => {
  const photo = framedDrawerPhoto(['Передние торцы корпуса закруглены. Непрерывная обвязка идёт вдоль отдельных ящиков.']);
  const expected = { round: true, kind: 'front-to-side', sides: ['left', 'right'], basis: bodyReturnSketchNote };
  expect(asCaseworkPhotoObservation(photo, sizes)?.blocks[0].frontCorners).toEqual(expected);
  const sideOnly=framedDrawerPhoto(['Шпонированный фасад дуба, скруглённые боковины.']);
  expect(asCaseworkPhotoObservation(sideOnly,sizes)?.blocks[0].frontCorners).toEqual(expected);
  const topOnly=framedDrawerPhoto(['Скруглены только верхние кромки боковин.']);
  expect(asCaseworkPhotoObservation(topOnly,sizes)?.blocks[0].frontCorners?.kind).not.toBe('front-to-side');
  const retained = retainObservedConstruction({ ...photo, constructionUncertainty: [bodyReturnUnknownNote] }, '');
  expect(retained).toMatchObject({ cabinet: { frontCorners: expected } });
  expect(retained.constructionUncertainty).toContain(bodyReturnSketchNote);
  expect(retained.constructionUncertainty).not.toContain(bodyReturnUnknownNote);
  const plan = { features: ['returns' as const], regions: [], message: '' };
  expect(applyConstructionReview(photo, framedDrawerPhoto([]), plan, '').cabinet?.frontCorners).toEqual(expected);
  const first = framedDrawerPhoto([]);
  const detail = { ...first, cabinet: { ...first.cabinet, frontCorners: { round: true, kind: 'uncertain',
    basis: 'Передние кромки неподвижной обвязки плавно поворачивают в округлые боковины.' } as const } };
  expect(applyConstructionReview(first, detail, plan, '').cabinet?.frontCorners).toEqual(expected);
  const checked = framedDrawerPhoto([]);
  Object.assign(checked.cabinet.frontCorners, { basis: 'У корпуса хорошо виден прямой стык, скруглены только углы накладок.' });
  expect(applyConstructionReview(photo, checked, plan, '').cabinet?.frontCorners?.kind).toBe('face-only');

  const brief = 'Габариты изделия 935 × 790 × 435 мм.';
  const saved = asCaseworkPhotoObservation(framedDrawerPhoto([]), sizes, brief)!;
  const draft = prepareCaseworkDimensions(saved, brief, { ...emptyDimensionSources(), sizes }, photo);
  const built = buildReviewedCasework(draft);
  const scene = compileScene(built.spec);
  const fixed = scene.solids?.filter(part => part.role === 'front-corner') ?? [];
  expect(fixed.filter(part => part.id.endsWith('/round-cheek/round-left'))).toHaveLength(1);
  expect(fixed.filter(part => part.id.endsWith('/round-cheek/round-right'))).toHaveLength(1);
  expect(fixed).toHaveLength(2);
  expect(fixed.every(part => part.geometry.kind === 'extrusion' && part.geometry.contours.flat().some(segment => segment.type === 'arc'))).toBe(true);
  const moving = scene.motions?.filter(motion => motion.kind === 'drawer') ?? [];
  expect(moving).toHaveLength(2);
  expect(moving.every(motion => motion.tracks.every(track => !fixed.some(part => track.partIds.includes(part.id))))).toBe(true);
  expect(built.text).toContain(bodyReturnSketchNote);
});

it('не принимает обычную обвязку или радиус накладки за поворот корпуса', () => {
  const positive = 'Округлён передний профиль наружной обвязки, переходящий в боковины.';
  for (const photo of [framedDrawerPhoto([]), framedDrawerPhoto([positive], false),
    framedDrawerPhoto([positive, 'У корпуса прямой угол с боковиной.']),
    framedDrawerPhoto([positive, 'Скруглены лишь кромки отдельных накладок.'])]) {
    expect(asCaseworkPhotoObservation(photo, sizes)?.blocks[0].frontCorners?.kind).toBe('face-only');
  }
  for (const brief of ['Боковины корпуса без скругления.', 'Скругли только углы фасада, радиус 12 мм.']) {
    const photo = framedDrawerPhoto([positive]);
    expect(asCaseworkPhotoObservation(photo, sizes, brief)?.blocks[0].frontCorners?.kind).toBe('face-only');
  }
  const signed = emptyDimensionSources();
  signed.notes.push({ image: 2, role: 'specification', transcribed: true, subject: 'Чертёж', requirements: ['Стык с боковиной корпуса под 90°'],
    measured: [], layout: [], appearance: [], uncertainty: [] });
  expect(asCaseworkPhotoObservation(framedDrawerPhoto([positive]), sizes, '', signed.notes)?.blocks[0].frontCorners?.kind).toBe('face-only');
});

it('предлагает верхний захват пропущенному ящику только при подтверждённых проёмах и совместимом механизме', () => {
  const pull = { kind: 'recessed', form: 'recess', milling: 'uncertain' };
  const photo = drawerPhoto([pull, undefined]);
  const source = asCaseworkPhotoObservation(photo, sizes)!;
  const block = source.blocks[0];
  expect(block.faces.map(face => face.pull?.milling)).toEqual(['uncertain', undefined]);
  block.frontCorners = { round: true, kind: 'front-to-side', photoProfile: { image: 1, widthPx: 400, columns: [40, 58, 343, 360] } };
  block.drawerPhotoDatums = { widthPx: 320, aboveBottomPx: [403, 219], elevation: { topPx: 30, bottomPx: 465, imageHeightPx: 500 } };
  expect(applyObservedDrawerSketch(source, photo).blocks[0].faces.map(face => face.pull?.basis)).toEqual([drawerTopSketchNote, drawerTopSketchNote]);
  expect(applyObservedDrawerSketch(source, photo, 'Ящики открывать нажатием.')).toBe(source);
  expect(applyObservedDrawerSketch(source, drawerPhoto([pull, { kind: 'push' }]))).toBe(source);
  delete block.drawerPhotoDatums.elevation;
  expect(applyObservedDrawerSketch(source, photo)).toBe(source);
});
it('привязывает повторно прочитанную ручку к высоте её створки, даже если рядом есть вложенный верхний фасад',()=>{
  const sizes=[{width:1200,height:1600}];
  const base={kind:'cabinet',subject:'Шкаф',sources:[{image:1,role:'appearance'}],
    overview:{image:1,pose:'front',framing:'full',quad:[[100,50],[920,50],[920,1500],[100,1500]]},
    cabinet:{faces:[{kind:'door',bbox:[105,55,480,1500],finish:'front-white'},
      {kind:'door',bbox:[105,55,480,400],finish:'front-graphite'},
      {kind:'door',bbox:[484,55,915,400],finish:'front-white'}]}};
  const photo=readPhotoDimensions({role:'assistant',content:JSON.stringify(base)},sizes,'json');
  if(photo.kind!=='cabinet'||!photo.cabinet)throw Error('Отклонён исходный вид.');
  const bar={kind:'bar' as const,form:'projecting' as const,bbox:[110,900,126,1300] as [number,number,number,number]};
  const confirmed=structuredClone(photo);
  if(!confirmed.cabinet)throw Error('Отклонены детали вида.');
  confirmed.cabinet.faces=[{...confirmed.cabinet.faces[0],pull:bar}];
  const checked=applyConstructionReview(photo,confirmed,{features:['pulls'],message:'Проверить ручку',regions:[]},'Шкаф по фото.');
  expect(checked.cabinet?.faces.map(face=>face.pull)).toEqual([bar,undefined,undefined]);
  expect(checked.cabinet?.faces.map(face=>face.finish)).toEqual(['front-white','front-graphite','front-white']);
});
