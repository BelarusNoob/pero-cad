import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { DimensionGroup } from '../src/dimension-review-types.js';
import type { StepContext } from '../src/model-steps.js';
import {
  asCaseworkPhotoObservation, perceivePhotoDimensions, photoDimensionRequest, readPhotoDimensions,
  type PartitionPerception, type PhotoQuad,
} from '../src/photo-dimension-perception.js';
import { proposePhotoEnvelope, rectifyPhotoQuad } from '../src/photo-dimension-scale.js';
import { measurePartitionDetail, refinePartitionPhotoEvidence } from '../src/photo-partition-evidence.js';
import { observeMeasuredPartition } from '../src/measured-partition-observation.js';
import { cropPhotoScale } from '../src/photo-dimension-crop.js';
import type { WebTurnInput } from '../src/planner.js';
import type { SourceNote } from '../src/reference-context.js';
import { compileScene } from '../src/scene.js';
import { fastPerceptionSchema } from '../src/fast-perception.js';
import { compileSlatPartition, partitionLayoutIssue, proposeSlatPartitionDimensions } from '../src/slat-partition.js';
import { answerDimensionReview } from '../src/dimension-review.js';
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

async function repeatedCloseup(withRails = true,withBeads=true,count=9,profiled=false) {
  const width=count*50+30;
  const planks = withRails ? Array.from({ length: count }, (_, i) => profiled?
    `<rect x="${15+i*50}" y="22" width="29" height="778" fill="#554438"/><rect x="${27+i*50}" y="22" width="3" height="778" fill="#18120b"/><rect x="${30+i*50}" y="22" width="14" height="778" fill="#b59473"/>`:
    `<rect x="${22 + i * 50}" y="22" width="16" height="778" fill="#765848"/>`).join('') : '';
  const disks = (withBeads?[55,205,355]:[]).flatMap(x => Array.from({ length: 24 }, (_, i) => {
    const lamp = i === 4 || i === 14;
    if (!lamp && !withRails) return '';
    return `<circle cx="${x}" cy="${42 + i * 32}" r="11.5" fill="${lamp ? '#fff5d1' : '#594233'}"/>`;
  })).join('');
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="820">` +
    `<rect width="${width}" height="820" fill="#221812"/>${planks}${disks}</svg>`)).png().toBuffer();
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
  it('регистрирует полный повтор на пикселях до разметки, а блики и рейки без рельефа оставляет общему чтению',async()=>{
    const [detail,highlights,plain]=await Promise.all([repeatedCloseup(true,true,10,true),repeatedCloseup(false),repeatedCloseup(true,false)]);
    const measured=await measurePartitionDetail(detail,4);
    expect(measured?.pattern).toMatchObject({image:4,visibleSlats:10,visibleBeadColumns:3,visibleBeads:[24,24,24]});
    expect(measured?.woodColor).toBe('#b59473');
    expect(await measurePartitionDetail(highlights,4)).toBeUndefined();
    expect(await measurePartitionDetail(plain,4)).toBeUndefined();
  });

  it('доверяет измеренному орнаменту только с подтверждением общего вида и сохраняет любой названный ориентир для независимого чтения',async()=>{
    const overview=await sharp({create:{width:760,height:940,channels:3,background:'#d0c9bd'}}).png().toBuffer();
    const close=await repeatedCloseup(true,true,9,true), note=card(['Реечная перегородка в комнате','Корпус: шпон.']);
    const input=photoInput('Перегородка по фото и техкарте.');
    input.images=[overview,close,overview].map((bytes,i)=>({name:'Фото '+(i+1),source:'current',mimeType:'image/png',data:bytes.toString('base64')}));
    const src={notes:[note],roles:['appearance','detail','specification'] as (SourceNote['role']|undefined)[],views:[],
      sizes:[{width:760,height:940},{width:480,height:820},{width:760,height:940}],hints:[]};
    const call=vi.fn<StepContext['call']>(async req=>{
      expect(req.outputValidator?.operation).toBe('furniture_identify_partition_detail');
      const msg={role:'assistant' as const,content:JSON.stringify({status:'other'})};
      expect(req.outputValidator?.validate(msg)).toBe(true);return msg;
    });
    const ctx={session:'measured-partition',deadline:Infinity,call};
    expect(await observeMeasuredPartition(input,src,ctx)).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(1);
    for(const text of ['Оцени размеры по чайнику на фото.','Высота ботинка 27 см.','По маяку в кадре.'])
      expect(await observeMeasuredPartition({...input,text},src,ctx)).toBeUndefined();
    expect(await observeMeasuredPartition(input,{...src,notes:[{...note,needsOriginal:true}]},ctx)).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(1);
    const match={status:'match',overview:{image:1,quad:square(40,35,270,760),framing:'bottom-obscured',pose:'front'},
      mounting:'floor-ceiling',tone:'dark',wood:'Тёмный шпон с тонировкой под образец',color:'по образцу',scale:'unresolved',
      sources:[{image:2,role:'detail-closeup'},{image:3,role:'spec-card'}]};
    const identified={...ctx,call:vi.fn<StepContext['call']>(async request=>{
      const message={role:'assistant' as const,content:JSON.stringify(match)};expect(request.outputValidator?.validate(message)).toBe(true);return message;
    })};
    expect(await observeMeasuredPartition(input,src,identified)).toBeUndefined(); // The unrelated overview has no matching pattern.
    expect(JSON.stringify(identified.call.mock.calls[0][0].messages).match(/"type":"image_url"/g)).toHaveLength(1);
    const fourth={...input,images:[...input.images,input.images[0]]};
    const multi={...ctx,call:vi.fn<StepContext['call']>(async request=>{
      const message={role:'assistant' as const,content:JSON.stringify({...match,sources:[...match.sources,{image:4,role:'appearance'}]})};
      expect(request.outputValidator?.validate(message)).toBe(true);return message;
    })};
    const partial=await observeMeasuredPartition(fourth,{...src,roles:[...src.roles,'appearance'],sizes:[...src.sizes,src.sizes[0]]},multi);
    expect(partial).toMatchObject({kind:'partition',sceneScaleReviewed:true,scaleUnresolved:true,partition:{
      finish:{tone:'dark',description:match.wood,color:'#b59473'},pixelPattern:{visibleSlats:9,visibleBeadColumns:3,widthEvidence:'fragment'}}});
    expect(JSON.stringify(multi.call.mock.calls[0][0].messages).match(/"type":"image_url"/g)).toHaveLength(4);
  });

  it('повтор общими словами использует осмотр общего вида, а новый ориентир или новый кадр требует распознавания',async()=>{
    const input=photoInput();input.images=input.images.map((image,i)=>({...image,source:'project',data:Buffer.from('Фото '+i).toString('base64')}));
    const perception={...observed(),scaleUnresolved:true as const,sceneScaleReviewed:true as const};
    const draft={groups:proposeSlatPartitionDimensions(perception,solveOptions()),snapshot:{kind:'partition' as const,
      brief:'Перегородка',perception,imageSizes:sizes,notes:[]},
      sourceHashes:input.images.map(image=>createHash('sha256').update(image.data,'base64').digest('hex'))};
    const correction={action:'revise' as const,draft};
    const read=vi.fn(async()=>{throw Error('Новый ориентир требует отдельного чтения');});
    const generic='У меня нет размеров, поэтому оцени габариты исходя из размерности остальных элементов в кадре.';
    const result=await answerDimensionReview({...input,text:generic,dimensionReview:correction},read);
    expect(result).toMatchObject({kind:'clarify',execution:'local-parameters',dimensionReview:{groups:draft.groups}});
    expect(read).not.toHaveBeenCalled();
    for(const text of ['Ориентируйся на чайник в кадре.','Оцени по остальным объектам на фото, особенно по молотку.'])
      await expect(answerDimensionReview({...input,text,dimensionReview:correction},read)).rejects.toThrow('Новый ориентир');
    await expect(answerDimensionReview({...input,text:generic,images:input.images.map(im=>({...im,source:'current'})),dimensionReview:correction},read)).rejects.toThrow('Новый ориентир');
  });

  it('использует отрицательную проверку масштаба из широкой разметки только на привязанных исходниках',async()=>{
    const input=photoInput();
    input.images=input.images.map((image,i)=>({...image,source:'project',data:Buffer.from('Источник '+i).toString('base64')}));
    const perception=observed();
    perception.anchors=[{...perception.anchors![0], kind:'sofa', label:'Диван', size:undefined, relation:'adjacent'}];
    perception.partition.pixelPattern={image:2,pitchPx:70,heightPx:1039,beadPeriodPx:38,beadDiameterPx:42,
      visibleSlats:3,visibleBeadColumns:2,visibleBeads:[18,18],completeHeight:true,clippedWidth:false,widthEvidence:'overview'};
    const sourceHashes=input.images.map(image=>createHash('sha256').update(image.data,'base64').digest('hex'));
    const draft={groups:proposeSlatPartitionDimensions(perception,solveOptions()),snapshot:{kind:'partition' as const,
      brief:'Декоративная перегородка из реек.',perception,imageSizes:sizes,notes:[]},sourceHashes};
    const dimensionReview={action:'revise' as const,draft};
    const read=vi.fn(async()=>{throw Error('Требуются новые наблюдения');});
    const generic='У меня нет размеров, поэтому оцени габариты исходя из размерности остальных элементов в кадре.';
    const result=await answerDimensionReview({...input,text:generic,dimensionReview},read);
    expect(result).toMatchObject({kind:'clarify',execution:'local-parameters',dimensionReview:{groups:draft.groups,sourceHashes}});
    expect(read).not.toHaveBeenCalled();

    const dimensions=await answerDimensionReview({...input,text:'Высота перегородки 2800 мм.',dimensionReview},read);
    expect(dimensions).toMatchObject({kind:'clarify',execution:'local-parameters'});
    if(dimensions.kind!=='clarify'||!dimensions.dimensionReview)throw Error(dimensions.text);
    expect(fields(dimensions.dimensionReview.groups).get('height')).toMatchObject({source:'user',valueMm:2800});
    expect(read).not.toHaveBeenCalled();

    for(const text of ['Оцени по стеклянному октаэдру.', 'Оцени по размеру предметов в кадре — они в плоскости перегородки.',
      'Оцени по октаэдру. Расстояние между его отметками 80 мм.'])
      await expect(answerDimensionReview({...input,text,dimensionReview},read)).rejects.toThrow('Требуются новые наблюдения');
    await expect(answerDimensionReview({...input,text:generic,images:[input.images[1],input.images[0],input.images[2]],dimensionReview},read))
      .rejects.toThrow('Требуются новые наблюдения');

    const unresolved=structuredClone(draft);
    unresolved.snapshot.perception.anchors![0].plane='unknown';
    await expect(answerDimensionReview({...input,text:generic,dimensionReview:{action:'revise',draft:unresolved}},read)).rejects.toThrow('Требуются новые наблюдения');
  });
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

  it('приводит координаты целой рамки и образца из долей холста к исходным пикселям', () => {
    const p = observed();
    const raw={...p,overview:{...p.overview,quad:[[.42,.05],[.72,.05],[.72,.87],[.42,.87]]},
      partition:{...p.partition,samples:[
        {kind:'slatWidth',image:2,from:[.3,.5],to:[.35,.5]},
        {kind:'slatPitch',image:2,from:[12,340],to:[72,340]},
      ]}};
    const result=readPhotoDimensions({role:'assistant',content:JSON.stringify(raw)},sizes,'json');
    expect(result).toMatchObject({kind:'partition',overview:{quad:[[420,60],[720,60],[720,1044],[420,1044]]},
      partition:{samples:[{from:[150,550],to:[175,550]},{from:[12,340],to:[72,340]}]}});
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
    const missingRole = readPhotoDimensions({ role: 'assistant', content: JSON.stringify({ ...observed(), sources: [roles[1]] }) }, sizes, 'json');
    expect(missingRole.sources).toEqual([{ image: 1, role: 'appearance' }, roles[1], { image: 3, role: 'other' }]);
    expect(() => readPhotoDimensions({ role: 'assistant', content: JSON.stringify({ ...observed(), kind: 'unrecognized' }) }, sizes,
      'json')).toThrow(/наблюдение по фотографии/u);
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

  it.each(['different', 'coplanar', 'parallel-offset'] as const)('не переносит масштаб соседнего предмета на скрытый низ (%s)', plane => {
    const p = observed();
    p.overview.pose = 'front';
    p.productEdges = [{ image: 1, axis: 'height', from: [432, 60], to: [432, 1040], projection: 'front-parallel' }];
    const unknown = fields(proposeSlatPartitionDimensions(p, solveOptions()));
    p.anchors = [{ id: 'adjacent-ruler', label: 'Дверь', kind: 'door', plane, image: 1, relation: 'adjacent',
      basis: 'Видимый проём на соседней стене.', quad: square(65, 154, 130, 760),
      size: { source: 'typical', widthMm: 800 },
      span: { from: [65, 520], to: [195, 520], axis: 'width', projection: 'front-parallel', source: 'typical', valueMm: 800 } }];
    const after = fields(proposeSlatPartitionDimensions(p, solveOptions()));
    expect(after.get('height')).toEqual(unknown.get('height'));
    expect(after.get('height')?.scale).toBeUndefined();
    expect(after.get('anchorDoorWidth')?.basis).toContain('Масштаб на плоскости перегородки не подтверждён.');
  });

  it('использует произвольный измеренный отрезок, если он явно привязан к самой плоскости', () => {
    const p = observed();
    p.overview = { image: 1, pose: 'front', framing: 'full', quad: square(420, 60, 300, 1000) };
    delete p.detail;
    p.anchors = [{ id: 'registration-tape', label: 'Контрольная лента', kind: 'other', image: 1, plane: 'unknown', relation: 'on-product',
      basis: 'Видимая вертикальная лента.', span: { from: [480, 120], to: [480, 320], axis: 'length',
        valueMm: 1000, quote: 'Длина контрольной ленты 1000 мм', source: 'user', projection: 'front-parallel' } }];
    const brief = 'Контрольная лента лежит в плоскости перегородки. Длина контрольной ленты 1000 мм.';
    const values = fields(proposeSlatPartitionDimensions(p, solveOptions(brief)));
    expect(values.get('height')).toMatchObject({ valueMm: 5000, source: 'estimated', scale: { anchorId: 'anchor-registration-tape-length' } });
    expect(values.get('width')).toMatchObject({ valueMm: 1500, source: 'estimated' });
    const different = fields(proposeSlatPartitionDimensions(p, solveOptions(brief.replace('лежит', 'не лежит'))));
    expect(different.get('height')).toMatchObject({ source: 'assumed' });
  });

  it('оценивает высокую перегородку по подписанной рейке и сохраняет явно заданный общий размер', () => {
    const p = observed();
    p.partition.pixelPattern = { image: 2, visibleSlats: 3, visibleBeadColumns: 2, visibleBeads: [18, 18],
      heightPx: 1000, pitchPx: 52, slatWidthPx: 15, beadDiameterPx: 24, completeHeight: true, clippedWidth: false,
      bandCentresPx: [30, 66, 118, 154, 182] };
    const technical = [card(['Ширина рейки 75 мм.'])];
    const estimated = fields(proposeSlatPartitionDimensions(p, solveOptions('', technical)));
    expect(estimated.get('height')).toMatchObject({ valueMm: 5000, source: 'estimated', scale: { anchorId: 'slatWidth', factor: 5000 / 75 } });
    expect(estimated.get('slatWidth')).toMatchObject({ valueMm: 75, source: 'measured' });
    const exact = fields(proposeSlatPartitionDimensions(p, solveOptions('Высота перегородки 5200 мм.', technical)));
    expect(exact.get('height')).toMatchObject({ valueMm: 5200, source: 'user' });
    p.partition.pixelPattern.completeHeight = false;
    p.detail = { ...p.detail!, framing: 'side-cropped' };
    const fragment = fields(proposeSlatPartitionDimensions(p, solveOptions('', technical)));
    expect(fragment.get('height')).toMatchObject({ source: 'assumed' });
    expect(fragment.get('height')?.scale).toBeUndefined();
  });

  it('передаёт наблюдение шкафа с гранями в рабочем кадре', () => {
    const p = { kind: 'cabinet' as const, subject: 'Шкаф', sources: [...roles],
      overview: { image: 1, quad: square(100, 120, 300, 600), framing: 'full' as const, pose: 'front' as const },
      cabinet: { faces: [{ kind: 'door' as const, bbox: [100, 120, 400, 720] as [number, number, number, number], count: 2,
        repeat: 'x' as const }] } };
    expect(asCaseworkPhotoObservation(p, sizes)?.blocks[0]).toMatchObject({ bbox: [100, 100, 400, 600], faces: [{ count: 2, repeat: 'x' }] });
  });

  it('переносит длинные пояснения целиком без потери видимых деталей, отделки и числовых сведений', () => {
    const detail = 'Верхняя граница видна на общем плане и при отдельном увеличении снимка. ' +
      'Слева поверхность частично перекрыта соседним предметом, виден только узкий зазор. ' +
      'За полосой может быть открытый отсек или панель, глубина по фото не читается.';
    const finish = 'Поверхность матовая. ' + 'Фактура различима в боковом свете. '.repeat(4) + 'На карточке указан EGGER U702 ST9.';
    expect(detail.length).toBeGreaterThan(160);
    expect(finish.length).toBeGreaterThan(160);
    const raw = { kind: 'cabinet', subject: 'Шкаф с открытой секцией: ' + detail.slice(0, 195), sources: roles,
      overview: { image: 1, quad: square(100, 100, 630, 960), framing: 'full', pose: 'front' },
      productEdges: [{ image: 1, axis: 'height', from: [100, 100], to: [100, 1060], projection: 'front-parallel',
        valueMm: 2350, quote: 'Высота 2350 мм' }],
      cabinet: { faces: [{ kind: 'door', bbox: [100, 100, 500, 1060], count: 2, repeat: 'x', basis: detail, finish },
        { kind: 'open', bbox: [500, 100, 730, 850] }],
      accessories: [{ kind: 'seat', id: 'saddle-01', bbox: [510, 850, 715, 905], depthMm: 382.5,
        depthQuote: 'Глубина сиденья 382,5 мм', basis: detail, finish }] } };
    const perception = readPhotoDimensions({ role: 'assistant', content: JSON.stringify(raw) }, sizes, 'json');
    expect(perception).toMatchObject({ sources: roles, productEdges: raw.productEdges });
    const layout = fastPerceptionSchema.parse(asCaseworkPhotoObservation(perception, sizes, 'Глубина сиденья 382,5 мм.'));
    expect(layout.sources).toEqual(roles);
    expect(layout.blocks[0]).toMatchObject({ name: 'Шкаф с открытой секцией', faces: [
      { kind: 'door', bbox: [100, 83, 500, 884], count: 2, repeat: 'x', basis: detail, finish }, { kind: 'open' },
    ] });
    expect(layout.accessories).toMatchObject([{ id: 'saddle-01', parentId: 'photo-cabinet', kind: 'seat', bbox: [510, 708, 715, 755],
      depthMm: 382.5, depthQuote: 'Глубина сиденья 382,5 мм', basis: detail, finish }]);
  });

  it('сохраняет корпус, ниши, фрезерованные захваты и реальные привязки без масштаба', async () => {
    const raw = { kind: 'cabinet', subject: 'Шкаф с открытой секцией',
      overview: { image: '№1', quad: [[450, 100], [450, 900], [100.2, 900], ['100', '100']], framing: 'full', pose: 'front' },
      detail: { image: 2, quad: [[0, 0], [490, 1000], [0, 1000], [0, 0]], framing: 'partial' },
      cabinet: { faces: [{ kind: 'door', bbox: [100, 100, 330, 900], count: '2', repeat: 'horizontal',
        pull: { kind: 'recessed', bbox: [210, 480, 215, 800] }, finish: 'эмаль' },
      { kind: 'open', bbox: [330, 100, 450, 780], finish: 'шпон' },
      { kind: 'drawer', bbox: [330, 780, 450, 900], pull: { kind: 'push' } }],
      accessories: [{ id: 'niche_hooks', kind: 'hooks', bbox: [340, 310, 440, 350], count: '3', finish: 'дуб' },
        { id: 'niche-light', kind: 'light', bbox: [330, 550, 450, 552] },
        { id: 'niche-seat', kind: 'seat', bbox: [330, 766, 450, 780], finish: 'серая ткань' }] },
      anchors: [{ id: 'a', kind: 'door', image: 8, quad: square(1, 1, 30, 30), plane: 'coplanar' }] };
    const call = vi.fn<StepContext['call']>().mockResolvedValue({ role: 'assistant', content: JSON.stringify(raw) });
    const result = await perceivePhotoDimensions(photoInput(), { session: 'qa', deadline: Infinity, call }, { imageSizes: sizes });
    expect(call).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ kind: 'cabinet', overview: { image: 1, quad: square(100, 100, 350, 800) }, anchors: [] });
    expect(result.detail).toBeUndefined();
    const layout = asCaseworkPhotoObservation(result, sizes, 'Ящик открывается от нажатия.');
    expect(layout?.blocks[0].faces).toMatchObject([{ kind: 'door', count: 2, repeat: 'x', pull: { kind: 'recessed' } },
      { kind: 'open', finish: 'шпон' }, { kind: 'drawer', pull: { kind: 'push' } }]);
    expect(layout?.accessories).toMatchObject([{ kind: 'hooks', count: 3, parentId: 'photo-cabinet' }, { kind: 'light' }, { kind: 'seat' }]);
  });

  it('принимает точный масштабный предмет на указанном кадре, не объявляя его соплоскостным', () => {
    const raw = { observation: { kind: 'cabinet', subject: 'Тумба', coordinateSpace: 'normalized-1000',
      overview: { bbox: [200, 400, 800, 950], framing: 'full', pose: 'front' },
      anchors: [{ id: 'kettle_1', kind: 'other', label: 'Чайник', quad: square(315, 270, 120, 130),
        plane: 'different', relation: 'on-product', basis: 'Стоит сверху, ручка видна.',
        size: { widthMm: '150', heightMm: '300.0', source: 'signed' } }],
      cabinet: { faces: Array.from({ length: 4 }, (_, index) => ({ kind: 'drawer', bbox: [210, 420 + 130 * index, 790, 550 + 130 * index] })) } } };
    const result = readPhotoDimensions({ role: 'assistant', content: '```json ' + JSON.stringify(raw) + ' ```' }, [{ width: 650, height: 680 }], 'json');
    expect(result).toMatchObject({ kind: 'cabinet', overview: { image: 1, quad: square(130, 272, 390, 374) },
      anchors: [{ label: 'Чайник', relation: 'on-product', plane: 'different', size: { widthMm: 150, heightMm: 300, source: 'signed' } }] });
    expect(asCaseworkPhotoObservation(result, [{ width: 650, height: 680 }])?.blocks[0].faces).toHaveLength(4);
  });

  it('сохраняет произвольный именованный отрезок, цитату и реальное ребро даже для другой мебели', () => {
    const raw = { kind: 'other', subject: 'Письменный стол',
      overview: { image: 1, bbox: [100, 270, 800, 800], framing: 'full', pose: 'oblique' },
      anchors: [{ image: 1, label: 'Лист бумаги', relation: 'on-product', plane: 'coplanar', basis: 'На рабочей поверхности.',
        span: { from: { x: '410.0', y: '285' }, to: [530, 288], axis: 'width', projection: 'front-parallel',
          source: 'user', valueMm: '210', quote: 'лист А4' } },
      { id: 'tile-seam', kind: 'other', image: 2, label: 'Квадратная облицовочная плитка', relation: 'adjacent',
        basis: 'Соседние видимые швы.', span: { from: [100, 200], to: [200, 201], axis: 'width', projection: 'uncertain',
          source: 'typical', valueMm: 300, basis: 'Эскизный номинал плитки видимого формата.' } },
      { id: 'bad-span', kind: 'other', image: 3, span: { from: [700, 200], to: [900, 200], axis: 'length' } }],
      productEdges: [{ image: 1, axis: 'depth', from: [110, 310], to: [220, 255], projection: 'foreshortened',
        valueMm: '725', quote: '0,725 м', axisInferred: true },
        { image: 4, axis: 'width', from: [110, 310], to: [220, 310], projection: 'front-parallel' },
        { image: 1, axis: 'height', from: [110, 310], to: [110, 310], projection: 'front-parallel' }] };
    const result = readPhotoDimensions({ role: 'assistant', content: JSON.stringify(raw) }, sizes, 'json');
    expect(result).toMatchObject({ kind: 'other', overview: { image: 1 }, anchors: [
      { id: 'photo-anchor-1', kind: 'other', label: 'Лист бумаги', relation: 'on-product', plane: 'unknown',
        span: { from: [410, 285], axis: 'width', source: 'user', valueMm: 210, quote: 'лист А4' } },
      { image: 2, span: { source: 'typical', valueMm: 300, projection: 'uncertain' } },
    ], productEdges: [{ image: 1, axis: 'depth', projection: 'foreshortened', valueMm: 725, quote: '0,725 м', axisInferred: true }] });
    expect(result.anchors?.[0].quad).toBeUndefined();
    expect(result.anchors).toHaveLength(2);
    expect(result.productEdges).toHaveLength(1);
    expect(asCaseworkPhotoObservation(result, sizes)).toBeUndefined();
  });

  it('не нормализует закадровую разметку без явных координат и возвращает честное недостающее наблюдение', async () => {
    const bad = { kind: 'cabinet', subject: 'Шкаф', overview: { image: 1, quad: square(350, 200, 450, 380) },
      cabinet: { faces: [{ kind: 'door', bbox: [350, 200, 800, 580], count: 2 }] } };
    const imageSizes = [{ width: 600, height: 650 }];
    const input = { ...photoInput(), images: photoInput().images.slice(0, 1) };
    const reread = modelError('MODEL_INVALID', 'Unverified response');
    const call = vi.fn<StepContext['call']>().mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(bad) }).mockRejectedValueOnce(reread);
    const result = await perceivePhotoDimensions(input, { session: 'qa', deadline: Infinity, call }, { imageSizes });
    expect(result).toMatchObject({ kind: 'other', subject: 'Шкаф', recognizedKind: 'cabinet', unresolved: 'overview' });
    expect(result.overview).toBeUndefined();
    expect(asCaseworkPhotoObservation(result, imageSizes)).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1][0].forceTool).toBe(recognizer);
    expect(JSON.stringify(call.mock.calls[1][0].messages)).toContain('Сверь исходный номер и углы');
  });

  it.each(['found', 'unavailable', 'known-product'] as const)('проверяет названный ориентир, сохраняя уже прочитанную форму: %s', async mode => {
    const text = (mode === 'known-product' ? 'Высота шкафа 2100 мм. ' : '') +
      'Оцени размеры шкафа. Возьми кружку в кадре как ориентир.';
    const base = { kind: 'cabinet', subject: 'Шкаф', overview: { image: 1, quad: square(100, 300, 530, 600),
      pose: 'front', framing: 'full' }, cabinet: { faces: [{ kind: 'door', bbox: [100, 300, 630, 900] }] },
    anchors: [{ id: 'cup', label: 'Кружка', image: 1, kind: 'other', relation: 'on-product', plane: 'different',
      quad: square(325, 250, 60, 50), basis: 'Предмет стоит сверху.' }] };
    const call = vi.fn<StepContext['call']>().mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(base) });
    const fallback = { kind: 'other', subject: 'Читается видимый край кружки', anchors: [{ ...base.anchors[0],
      span: { from: [345, 252], to: [346, 297], axis: 'height', projection: 'front-parallel', valueMm: 95, source: 'typical',
        basis: 'Принята высота типовой питьевой кружки для эскиза.' } }] };
    if (mode === 'found') call.mockResolvedValueOnce({ role: 'assistant', tool_calls: [{ id: 'scale', type: 'function',
      function: { name: recognizer, arguments: JSON.stringify(fallback) } }] });
    else call.mockRejectedValueOnce(modelError('PROVIDER_TIMEOUT', 'Модель не успела ответить.'));
    const result = await perceivePhotoDimensions(photoInput(text), { session: 'qa', deadline: Infinity, call }, { imageSizes: sizes });
    expect(result).toMatchObject({ kind: 'cabinet', overview: base.overview, cabinet: { faces: base.cabinet.faces } });
    expect(call).toHaveBeenCalledTimes(mode === 'known-product' ? 1 : 2);
    if (mode !== 'known-product') {
      expect(JSON.stringify(call.mock.calls[1][0].messages)).toContain('Пересмотри только названный ориентир');
      expect(JSON.stringify(call.mock.calls[1][0].messages).match(/"type":"image_url"/g)).toHaveLength(3);
    }
    if (mode === 'found') expect(result.anchors?.[0].span).toMatchObject({ valueMm: 95, source: 'typical' });
    expect(result.scaleUnresolved).toBe(mode === 'unavailable' ? true : undefined);
  });

  it('снимает предположительный размах группы и увеличивает исходный участок с обратной привязкой пикселей', async () => {
    const group = { id: 'cups', kind: 'other', image: 2, label: 'Кружки', relation: 'adjacent', plane: 'different',
      basis: 'Три кружки по 80 мм каждая, с промежутками.',
      span: { from: [100, 110], to: [250, 110], axis: 'width', projection: 'front-parallel', valueMm: 240, source: 'typical' },
      size: { widthMm: 240, source: 'typical' } };
    const result = readPhotoDimensions({ role: 'assistant', content: JSON.stringify({ kind: 'other', subject: 'Стол', anchors: [group] }) }, sizes, 'json');
    const sample = result.anchors?.[0];
    expect(sample?.span).toMatchObject({ from: [100, 110], to: [250, 110] });
    expect(sample?.span?.valueMm).toBeUndefined();
    expect(sample?.size).toBeUndefined();
    const input = photoInput();
    input.images[1].data = (await sharp({ create: { width: 500, height: 1100, channels: 3, background: '#e9a676' } })
      .png().toBuffer()).toString('base64');
    const crop = await cropPhotoScale(input, sample!, sizes[1]);
    expect(crop?.sourceImage).toBe(2);
    expect(crop?.size).toEqual({ width: 744, height: 216 });
    expect(crop?.restore({ ...sample!, image: 1, span: { ...sample!.span!, from: [72, 108], to: [672, 108] } }))
      .toMatchObject({ image: 2, relation: 'adjacent', span: { from: [100, 110], to: [250, 110] } });
  });

  it('оставляет продольный размер соседнего предмета неопределённым до фактической меры', () => {
    const adjacent = { id: 'bottle', kind: 'other', image: 1, label: 'Бутылка', relation: 'adjacent', plane: 'different',
      basis: 'Предмет находится рядом с корпусом.', span: { from: [300, 350], to: [365, 353], axis: 'length',
        projection: 'front-parallel', source: 'typical', valueMm: 280 } };
    const explicit = { ...adjacent, id: 'length', span: { ...adjacent.span, source: 'user', quote: '28 см вдоль линейки' } };
    const raw = { kind: 'other', subject: 'Стол', anchors: [adjacent, explicit] };
    const result = readPhotoDimensions({ role: 'assistant', content: JSON.stringify(raw) }, sizes, 'json');
    expect(result.anchors?.map(item => item.span?.projection)).toEqual(['uncertain', 'front-parallel']);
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

  it('восстанавливает крупный план по роли исходника и сверяет полный ряд после смены названия',async()=>{
    const close=await repeatedCloseup();
    const overview=(detail:Buffer)=>sharp({create:{width:620,height:980,channels:3,background:'#b4a794'}})
      .composite([{input:detail,left:64,top:45}]).png().toBuffer();
    const input=photoInput();
    input.images[1].data=close.toString('base64');
    input.images[0].data=(await overview(close)).toString('base64');
    const draft=repeatedHint(64,20);
    draft.overview={image:1,pose:'front',framing:'full',quad:square(64,45,480,820)};
    delete draft.detail;
    draft.partition.bands.push({kind:'slat'},{kind:'slat'},{kind:'slat'},{kind:'slat'});
    const names=['Деревянный экран у входа','Декоративная секция с точёным заполнением'];
    const scanned=await Promise.all(names.map(subject=>refinePartitionPhotoEvidence(input,{...draft,subject})));
    expect(scanned[0].partition.pixelPattern).toMatchObject({image:2,visibleSlats:9,visibleBeadColumns:3,
      widthEvidence:'overview'});
    expect(scanned[1].partition.bands).toEqual(scanned[0].partition.bands);
    expect(partitionLayoutIssue(scanned[0],{brief:'Установить пять прямых реек.',notes:[]})).toMatch(/указано реек — 5/iu);

    const approved=confirmed();
    const stale=await answerDimensionReview({...input,text:'Подтверждаю размеры.',
      images:input.images.map(image=>({...image,source:'project'})),
      dimensionReview:{action:'confirm',draft:{groups:approved,snapshot:{kind:'partition',perception:draft,brief:'',
        notes:[],imageSizes:sizes}}}});
    expect(stale).toMatchObject({kind:'clarify',execution:'local-parameters',dimensionReview:{
      snapshot:{perception:{partition:{pixelPattern:{visibleSlats:9,widthEvidence:'overview'}}}},
    }});
    if(stale.kind==='clarify'&&stale.dimensionReview){
      expect(fields(stale.dimensionReview.groups).get('width')?.valueMm).toBe(400);
      expect(fields(stale.dimensionReview.groups).get('slatPitch')?.valueMm).toBe(80);
    }

    input.images[0].data=(await overview(await repeatedCloseup(true,false))).toString('base64');
    const different=await refinePartitionPhotoEvidence(input,draft);
    expect(different.partition.pixelPattern?.widthEvidence).toBe('fragment');
    expect(different.partition.bands.filter(band=>band.kind==='slat')).toHaveLength(9);
    const groups=proposeSlatPartitionDimensions(different,solveOptions());
    expect(()=>compileSlatPartition(different,groups,{brief:'',notes:[]})).toThrow(/полный порядок/iu);

    input.images[0].data=(await overview(await repeatedCloseup(true,true,10))).toString('base64');
    const wider=await refinePartitionPhotoEvidence(input,{...draft,
      overview:{...draft.overview,quad:square(64,45,530,820)}});
    expect(wider.partition.pixelPattern?.widthEvidence).toBe('fragment');
  });

  it('уточняет заниженную боковую границу из полного рисунка и отвергает чужой, обрезанный или продолжающийся ряд',async()=>{
    const close=await repeatedCloseup(true,true,9,true);
    const measured=await measurePartitionDetail(close,2);
    if(!measured)throw Error('Крупный план не измерен');
    const frame=async(panel:Buffer,skew=0)=>{
      const appearance=skew?await sharp(panel).affine([[1,0],[skew,1]],{background:'#221812'}).png().toBuffer():panel;
      return sharp({create:{width:700,height:1000,channels:3,background:'#b4a794'}})
        .composite([{input:appearance,left:64,top:45}]).png().toBuffer();
    };
    const input=photoInput(), p=repeatedHint(64,20);
    input.images[1].data=close.toString('base64');
    for(const skew of [0,.075]){
      input.images[0].data=(await frame(close,skew)).toString('base64');
      const dy=Math.round(skew*480), overview={image:1,pose:skew?'oblique' as const:'front' as const,
        framing:'bottom-obscured' as const,quad:[[64,45],[473,45+dy],[473,865+dy],[64,865]] as PhotoQuad};
      const resolved=await refinePartitionPhotoEvidence(input,{...p,overview},structuredClone(measured));
      expect(resolved.partition.pixelPattern,'skew '+skew).toMatchObject({widthEvidence:'overview',visibleSlats:9});
      const [[left],[right]]=resolved.overview.quad;
      expect(left).toBeCloseTo(64,-1);expect(right).toBeCloseTo(544,-1);
      expect(resolved.overview.quad.map(point=>point[1])).toEqual(overview.quad.map(point=>point[1]));
    }
    const cropped=await sharp(close).extract({left:0,top:0,width:410,height:820}).png().toBuffer();
    for(const [kind,panel] of [['cropped',cropped],['different',await repeatedCloseup(true,false,9,true)],
      ['continues',await repeatedCloseup(true,true,10,true)]] as const){
      input.images[0].data=(await frame(panel)).toString('base64');
      const overview={image:1,pose:'front' as const,framing:'bottom-obscured' as const,quad:square(64,45,409,820)};
      const unresolved=await refinePartitionPhotoEvidence(input,{...p,overview},structuredClone(measured));
      expect(unresolved.partition.pixelPattern?.widthEvidence,kind+': '+JSON.stringify(unresolved.overview.quad)).toBe('fragment');
      expect(unresolved.overview).toEqual(overview);
    }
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

  it('берёт ширину реальной лицевой пласти и оставляет буквальную ширину приоритетной', () => {
    const p=observed();
    p.partition.samples=[{kind:'slatWidth',image:2,from:[120,400],to:[182,400]}];
    p.partition.pixelPattern={image:2,visibleSlats:3,visibleBeadColumns:2,visibleBeads:[18,18],
      heightPx:1000,pitchPx:52,slatWidthPx:16,beadDiameterPx:24,completeHeight:true,clippedWidth:true};
    const measured=fields(proposeSlatPartitionDimensions(p,solveOptions('Высота 2500 мм.')));
    expect(measured.get('slatWidth')).toMatchObject({valueMm:40,source:'estimated'});
    const signed=fields(proposeSlatPartitionDimensions(p,solveOptions('Высота 2500 мм. Рейки по 45 мм.')));
    expect(signed.get('slatWidth')).toMatchObject({valueMm:45,source:'user'});
  });

  it('связывает ширину и шаг с масштабом того же полного крупного плана', () => {
    const p=observed();
    p.overview={...p.overview,pose:'front',framing:'full'};
    p.anchors=[{...p.anchors![0],plane:'coplanar',relation:'adjacent',basis:'Нижняя часть дверного полотна за диваном.',
      span:{from:[180,240],to:[180,950],axis:'height',projection:'front-parallel',source:'typical',valueMm:2100}}];
    p.anchors.push({id:'self-height',kind:'panel',image:1,plane:'coplanar',relation:'on-product',label:'Высота перегородки',
      basis:'Предположение по двери на заднем плане.',
      span:{from:[510,70],to:[510,1030],axis:'height',projection:'front-parallel',source:'typical',valueMm:3300}});
    p.partition.pixelPattern={image:2,visibleSlats:3,visibleBeadColumns:2,visibleBeads:[18,18],
      heightPx:1000,pitchPx:70,slatWidthPx:15,beadDiameterPx:20,bandCentresPx:[30,66,136,170,206],
      completeHeight:true,clippedWidth:true};
    const preliminary=fields(proposeSlatPartitionDimensions(p,solveOptions()));
    expect(preliminary.get('height')).toMatchObject({valueMm:2600,source:'assumed'});
    expect(preliminary.get('width')).toMatchObject({valueMm:505,scale:{anchorId:'height'}});
    expect(preliminary.get('slatPitch')?.valueMm).toBeCloseTo(183,0);
    const exact=fields(proposeSlatPartitionDimensions(p,solveOptions('Ширина 640 мм. Высота 3000 мм.')));
    expect(exact.get('width')).toMatchObject({valueMm:640,source:'user'});
    expect(exact.get('height')).toMatchObject({valueMm:3000,source:'user'});
  });

  it('отклоняет несовместимые подтверждённые размеры до экспорта вместо подгонки', () => {
    const group = confirmed();
    group[0].dimensions.find(item => item.id === 'depth')!.valueMm = 30;
    expect(() => compileSlatPartition(observed(), group, { brief: '', notes: [] })).toThrow(/поперечник/iu);
  });
});
