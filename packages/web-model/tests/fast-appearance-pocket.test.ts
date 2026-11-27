import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { editCaseworkConstruction } from '../src/casework-construction-edit.js';
import { refineConstructionDetails, refineFacadeLayout } from '../src/fast-appearance.js';
import { refineOrphanPhotoPockets } from '../src/fast-appearance-pocket.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { compileScene } from '../src/scene.js';

type Box = FastPerception['blocks'][number]['bbox'];
const width = 500, height = 640;
const normalized = (box: Box) => box.map((value, axis) => Math.round(value * 1000 / (axis % 2 ? height : width))) as Box;

async function photograph(kind: 'rim' | 'light-only' | 'obscured' | 'two' | 'paint' | 'joint' | 'shelf-toe') {
  const raw = Buffer.alloc(width * height * 3, 222);
  function fill([left, top, right, bottom]: Box, tone: number) {
    for (let y = top; y < bottom; y++) raw.fill(tone, (y * width + left) * 3, (y * width + right) * 3);
  }
  fill([42, 26, 307, 590], 173);
  fill([308, 48, 447, 515], 58);
  for (let y = 350; y < 515; y++) {
    const value = Math.max(60, Math.round(132 - (y - 350) * .83));
    fill([308, y, 447, y + 1], value);
    if (kind === 'paint' && y < 420) for (let x = 308; x < 447; x++)
      raw.set([value + 52, value - 9, Math.max(0, value - 50)], 3 * (y * width + x));
  }
  if (kind !== 'light-only') {
    fill([308, 420, kind === 'obscured' ? 360 : 447, 424], 113);
    fill([308, 424, 447, 515], 52);
  }
  if (kind === 'two') {
    for (let y = 145; y < 215; y++) fill([308, y, 447, y + 1], Math.round(133 - (y - 145) * .86));
    fill([308, 215, 447, 219], 112);
    fill([308, 219, 447, 310], 52);
  }
  if (kind === 'joint') fill([308, 380, 447, 386], 19);
  if (kind === 'shelf-toe') fill([308, 435, 447, 438], 100);
  fill([309, 515, 448, 537], 137);
  fill([309, 537, 448, 590], 82);
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

function observation(): FastPerception {
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [{ id: 'hall', kind: 'cabinet',
    bbox: normalized([42, 26, 448, 590]), faces: [{ kind: 'door', bbox: normalized([42, 26, 307, 590]) },
      { kind: 'open', bbox: normalized([308, 48, 447, 537]) },
      { kind: 'drawer', bbox: normalized([308, 537, 447, 590]) }],
  }], accessories: [
    { id: 'rim-hint', parentId: 'hall', kind: 'shelf', projection: 'flush', pocketId: 'lit-bay', bbox: normalized([308, 345, 447, 368]) },
    { id: 'light', parentId: 'hall', kind: 'light', pocketId: 'lit-bay', bbox: normalized([308, 345, 447, 368]) },
    { id: 'seat', parentId: 'hall', kind: 'seat', projection: 'flush', pocketId: 'drawer-seat', bbox: normalized([308, 515, 447, 537]) },
  ] };
}

it('находит пропущенную границу небольшого кармана между подсветкой и сиденьем', async () => {
  const source = observation();
  const result = await refineFacadeLayout(source, await photograph('rim'), [], []);
  const [pocket] = result.blocks[0].pockets!;
  expect(pocket).toMatchObject({ id: 'lit-bay', shape: 'inset', evidence: 'visual' });
  expect(pocket.setbackMm).toBeUndefined();
  expect(result.blocks[0].mounting).toBeUndefined();
  const [, top, , bottom] = pocket.opening.map((coordinate, i) => coordinate * (i % 2 ? height : width) / 1000);
  expect(Math.abs(top - 350)).toBeLessThan(3);
  expect(Math.abs(bottom - 424)).toBeLessThan(3);
  expect(result.blocks[0].faces.find(face => face.kind === 'open')?.bbox).toEqual(source.blocks[0].faces[1].bbox);
  expect(result.accessories.find(part => part.kind === 'seat')?.pocketId).toBe('drawer-seat');
  expect(source.blocks[0].pockets).toBeUndefined();
});

it('объединяет верхнюю и нижнюю метки одного проёма по свету и двум видимым кромкам', async () => {
  const source = observation(), [body] = source.blocks, [upper, light] = source.accessories;
  delete upper.projection;
  body.pockets = [
    { id: 'main-bay', shape: 'uncertain', opening: normalized([310, 49, 445, 343]) },
    { id: 'lit-bay', shape: 'uncertain', opening: normalized([310, 355, 445, 422]) },
    { id: 'below-bay', shape: 'uncertain', opening: normalized([310, 441, 445, 509]) },
  ];
  const lower = { ...upper, id: 'lower-mark', bbox: normalized([308, 418, 447, 441]) };
  source.accessories.push(lower);
  const photo = await photograph('rim');
  const result = await refineFacadeLayout(source, photo, [], []);
  const reversed = await refineFacadeLayout({ ...source, accessories: [...source.accessories].reverse() }, photo, [], []);
  expect(reversed.blocks[0].pockets).toEqual(result.blocks[0].pockets);
  const [pocket] = result.blocks[0].pockets!.filter(part => part.verifiedOpening);
  expect(pocket).toMatchObject({ id: 'lit-bay', shape: 'inset' });
  const [, top, , bottom] = pocket.opening;
  expect(Math.abs(top * height / 1000 - 350)).toBeLessThan(3);
  expect(Math.abs(bottom * height / 1000 - 424)).toBeLessThan(3);
  expect(result.blocks[0].pockets!.filter(p => p !== pocket)).toEqual([body.pockets[0], body.pockets[2]]);
  for (const alias of [upper, lower]) expect(result.accessories.find(part => part.id === alias.id)).toMatchObject({
    projection: 'flush', pocketId: pocket.id,
  });
  expect(result.accessories.find(part => part.id === upper.id)?.bbox).toEqual(result.accessories.find(part => part.id === light.id)?.bbox);
  expect(result.accessories.find(part => part.id === lower.id)?.bbox[3]).toBe(pocket.opening[3]);

  const scene = compileScene(compileFastCasework({ layout: result, brief: 'Габариты корпуса 1110 × 1740 × 470 мм.' }).spec);
  expect(scene.panels.filter(part => part.name === 'Нижний откос кармана')).toHaveLength(1);
  expect(scene.panels.filter(part => part.role === 'shelf')).toHaveLength(0);
  expect(scene.solids.filter(part => part.role === 'lighting')).toHaveLength(1);
  const facing = scene.panels.find(part => part.name === 'Передняя стенка кармана')!;
  expect(scene.solids.find(part => part.role === 'seat')!.max[2]).toBeCloseTo(facing.min[2], 3);

  for (const [picture, brief] of [[await photograph('shelf-toe'), ''], [photo, 'Нужна отдельная полка внутри ниши.']] as const) {
    const independent = await refineFacadeLayout(source, picture, [], [], brief);
    expect(independent.accessories.find(part => part.id === lower.id)).toEqual(lower);
  }
  const separate = structuredClone(source);
  separate.accessories.find(part => part.id === lower.id)!.depthMm = 160;
  const measured = await refineFacadeLayout(separate, photo, [], []);
  expect(measured.accessories.find(part => part.id === lower.id)).toMatchObject({ bbox: lower.bbox, depthMm: 160 });
  expect(body.pockets.every(part => part.shape === 'uncertain')).toBe(true);
});

it('сохраняет повторно измеренный проём и его световую линию при уточнении конструкции того же кармана', async () => {
  const image = await photograph('rim');
  const prior = await refineFacadeLayout(observation(), image, [], []);
  const candidate = structuredClone(prior), [pocket] = candidate.blocks[0].pockets!;
  pocket.id = 'revised-pocket';
  pocket.opening[1] = normalized([0, 332, 0, 0])[1];
  candidate.accessories.find(item => item.id === 'light')!.bbox = normalized([308, 334, 447, 343]);
  const current = await refineConstructionDetails(candidate, image, { preservePocket: prior });
  expect(current.blocks[0].pockets![0]).toMatchObject({ id: 'revised-pocket', opening: prior.blocks[0].pockets![0].opening });
  expect(current.accessories.find(item => item.id === 'light')).toMatchObject({ pocketId: 'revised-pocket',
    bbox: prior.accessories.find(item => item.id === 'light')!.bbox });

  candidate.accessories.find(item=>item.id==='rim-hint')!.pocketId='revised-pocket';
  const retained=await refineConstructionDetails(candidate,image,{preservePocket:prior,preservePocketIdentity:true});
  expect(retained.blocks[0].pockets![0].id).toBe(prior.blocks[0].pockets![0].id);
  expect(retained.accessories.filter(part=>['light','rim-hint'].includes(part.id)).every(part=>part.pocketId===retained.blocks[0].pockets![0].id)).toBe(true);
  expect(candidate.blocks[0].pockets![0].id).toBe('revised-pocket');

  const combined=structuredClone(candidate);
  const otherRegion={id:'open-seat-field',shape:'inset' as const,opening:normalized([308,500,447,535])};
  combined.blocks[0].pockets!.push(otherRegion);
  const fromSeveral=await refineConstructionDetails(combined,image,{preservePocket:prior,preservePocketIdentity:true});
  expect(fromSeveral.blocks[0].pockets![0]).toMatchObject({id:prior.blocks[0].pockets![0].id,
    opening:prior.blocks[0].pockets![0].opening,verifiedOpening:true});
  expect(fromSeveral.blocks[0].pockets![1]).toEqual(otherRegion);
  const ambiguous=structuredClone(candidate);
  ambiguous.blocks[0].pockets!.push({...ambiguous.blocks[0].pockets![0],id:'unresolved-same-position'});
  expect(await refineConstructionDetails(ambiguous,image,{preservePocket:prior,preservePocketIdentity:true})).toEqual(ambiguous);

  const obscured = await refineConstructionDetails(candidate, await photograph('obscured'), { preservePocket: prior });
  expect(obscured).toEqual(candidate);
  const other = structuredClone(candidate);
  other.blocks[0].pockets![0].opening = normalized([308, 145, 447, 219]);
  expect(await refineConstructionDetails(other, image, { preservePocket: prior })).toEqual(other);
});

it('не принимает блик на измеренной линейной подсветке за отдельный круглый светильник',async()=>{
  const source=await photograph('rim'), layout=await refineFacadeLayout(observation(),source,[],[]);
  layout.accessories.push({id:'glare',parentId:'hall',kind:'light',fixture:'round-flush',bbox:normalized([359,344,376,357])});
  const revised=await refineConstructionDetails(layout,source,{lighting:true});
  expect(revised.accessories.filter(part=>part.kind==='light').map(part=>part.id)).toEqual(['light']);
  const signed=await refineConstructionDetails(layout,source,{lighting:true,brief:'Предусмотреть светильники круглой формы.'});
  expect(signed.accessories.some(part=>part.id==='glare')).toBe(true);
});

it.each([true, false])('сохраняет вырезанный проём при повторном чтении и применяет новую высоту, подсветка %s', async lit => {
  const image = await photograph('rim');
  const layout = await refineFacadeLayout(observation(), image, [], []);
  const [pocket] = layout.blocks[0].pockets!;
  Object.assign(pocket, { wallLayers: 2, evidence: 'brief', wallFront: normalized([308, 330, 333, 412]),
    back: normalized([333, 353, 445, 416]) });
  if (!lit) layout.accessories = layout.accessories.filter(part => part.kind !== 'light');
  const caseworkSource = { layout, brief: 'Шкаф с углублённой нишей в двойной стенке.' + (lit ? ' LED 3000 К.' : ''),
    requestText: 'Габариты изделия 1200 × 2000 × 540 мм.' };
  const { spec: current } = compileFastCasework(caseworkSource), previousScene = compileScene(current);
  expect(previousScene.solids.some(part => part.role === 'lighting')).toBe(lit);
  const measuredHeight = (scene: typeof previousScene) => scene.panels.find(p => p.name === 'Верхний откос кармана')!.min[1] -
    scene.panels.find(p => p.name === 'Нижний откос кармана')!.max[1];
  expect(measuredHeight(previousScene)).not.toBeCloseTo(205, 2);

  const observed = structuredClone(layout), [rough] = observed.blocks[0].pockets!;
  observed.blocks[0].bbox[1]=normalized([0,101,0,0])[1];
  rough.id = 'reread';
  rough.opening[1] = normalized([0, 332, 0, 0])[1];
  for (const part of observed.accessories) if (part.pocketId === pocket.id) part.pocketId = rough.id;
  const read = vi.fn().mockResolvedValue(observed);
  const input = { current, previousScene, caseworkSource, history: [],
    images: [{ source: 'project' as const, mimeType: 'image/png', data: image.toString('base64') }] };
  const text = 'Исправь углублённую нишу в двойной стенке по исходному фото. Сделай дно и заднюю стенку, убери выступающую полку.';
  for (let repeat = 0; repeat < 2; repeat++) {
    const result = await editCaseworkConstruction({ ...input, text }, read);
    expect(result).toMatchObject({ kind: 'answer', text: expect.stringContaining('уже отражена') });
  }
  expect(read).toHaveBeenCalledTimes(2);

  const revised = await editCaseworkConstruction({ ...input, images: [], text: 'Высота проёма кармана 205 мм.' }, read);
  if (revised?.kind !== 'propose') throw Error(revised?.text);
  expect(measuredHeight(compileScene(revised.spec))).toBeCloseTo(205, 2);
  expect(compileScene(current)).toEqual(previousScene);
  expect(read).toHaveBeenCalledTimes(2);
});

it('привязывает грубую метку к откосу в измеренном отсеке, сохраняя видимую или заданную отдельную полку',async()=>{
  const input=observation(), [body]=input.blocks, [shelf,light]=input.accessories;
  body.photoFrontAspect=.72;
  body.pockets=[{id:'older-pocket',shape:'inset',evidence:'visual',opening:normalized([308,349,447,402])}];
  Object.assign(shelf,{bbox:normalized([308,377,447,386]),projection:'inset',pocketId:undefined});
  light.pocketId=undefined;
  const brief='Шкаф с открытой нишей. LED 3000 К.';
  const normal=structuredClone(input);
  const toPixels=async(kind:'rim'|'joint')=>({data:await sharp(await photograph(kind)).raw().toBuffer(),width,height});
  const read=refineOrphanPhotoPockets(normal,await toPixels('rim'),true,brief);
  expect([...read.verified]).toEqual(['older-pocket']);
  expect(Math.abs(normal.blocks[0].pockets![0].opening[3]*height/1000-424)).toBeLessThan(2);
  expect(normal.accessories.find(part=>part.id===shelf.id)).toMatchObject({projection:'flush',pocketId:'older-pocket'});
  for(const [frame,description] of [['joint',brief],['rim',brief+' Нужна отдельная полка внутри ниши.']] as const){
    const preserved=structuredClone(input);
    refineOrphanPhotoPockets(preserved,await toPixels(frame),true,description);
    expect(preserved.accessories.find(part=>part.id===shelf.id)).toMatchObject({bbox:shelf.bbox});
  }
});

it('отличает метку внутри освещённого кармана от самостоятельной выступающей полки',async()=>{
  const input=observation(), [block]=input.blocks, [marker]=input.accessories;
  block.photoFrontAspect=.72;
  block.pockets=[{id:'lit-bay',shape:'inset',evidence:'visual',opening:normalized([308,342,447,404])}];
  Object.assign(marker,{projection:'projecting',bbox:normalized([308,377,447,389])});
  const raw=async(kind:'rim'|'joint')=>({data:await sharp(await photograph(kind)).raw().toBuffer(),width,height});
  const image=await raw('rim'), brief='Шкаф с открытым отсеком. Подсветка LED 3000 К.';
  const measured=structuredClone(input);
  const proof=refineOrphanPhotoPockets(measured,image,true,brief);
  expect([...proof.verified]).toEqual(['lit-bay']);
  expect(measured.blocks[0].pockets).toHaveLength(1);
  const [opening]=measured.blocks[0].pockets!;
  expect(Math.abs(opening.opening[1]*height/1000-350)).toBeLessThan(3);
  expect(Math.abs(opening.opening[3]*height/1000-424)).toBeLessThan(3);
  expect(measured.accessories.find(part=>part.id===marker.id)).toMatchObject({projection:'flush',pocketId:'lit-bay'});

  const explicit=structuredClone(input);explicit.accessories[0].depthMm=88;
  const separate=structuredClone(input);delete separate.accessories[0].pocketId;
  const atSill=structuredClone(input);atSill.accessories[0].bbox=normalized([308,414,447,425]);
  for(const [original,picture,text] of [[input,await raw('joint'),brief],
    [input,image,brief+' Нужна отдельная выступающая полка.'],[explicit,image,brief],[separate,image,brief],[atSill,image,brief]] as const){
    const preserved=structuredClone(original);
    refineOrphanPhotoPockets(preserved,picture,true,text);
    expect(preserved.accessories.find(part=>part.id===marker.id)).toEqual(original.accessories[0]);
  }
});

function seatedWithMisplacedMarks(offset=0,repeat=false){
  const layout=observation(),[block]=layout.blocks,[shelf,light]=layout.accessories;
  block.photoFrontAspect=.72;
  block.mounting={support:'unknown',floorBand:normalized([42,590,448,620])};
  Object.assign(shelf,{projection:'projecting',pocketId:undefined,bbox:normalized([308+offset,419+offset,447,427+offset])});
  Object.assign(light,{pocketId:undefined,bbox:normalized([310+offset,425+offset,447,449+offset])});
  layout.accessories.push({kind:'light',id:'floor-glow',parentId:block.id,bbox:normalized([326,585,433,609])});
  if(repeat)layout.accessories.push({kind:'light',id:'near-header-reading',parentId:block.id,bbox:normalized([309,346+offset,447,374+offset])});
  return layout;
}

it.each([[-3,false],[0,false],[3,true]] as const)('измеряет проём до привязки смещённых отметок на %s px, повтор света %s',async(offset,repeat)=>{
  const input=seatedWithMisplacedMarks(offset,repeat),brief='Габариты корпуса 1170 × 1860 × 560 мм. LED 3000 К.';
  const result=await refineFacadeLayout(input,await photograph('rim'),[],[],brief);
  const [pocket]=result.blocks[0].pockets??[];
  expect(pocket).toMatchObject({shape:'inset',verifiedOpening:true});
  expect(Math.abs(pocket.opening[1]*height/1000-350)).toBeLessThan(3);
  expect(Math.abs(pocket.opening[3]*height/1000-424)).toBeLessThan(3);
  const lights=result.accessories.filter(part=>part.kind==='light');
  expect(lights).toHaveLength(1);
  expect(lights[0]).toMatchObject({id:repeat?'near-header-reading':'light',pocketId:pocket.id});
  const built=compileFastCasework({layout:result,brief}),scene=compileScene(built.spec);
  const near=scene.panels.find(p=>p.name==='Передняя стенка кармана')!,far=scene.panels.find(p=>p.name==='Задняя стенка кармана')!;
  const depth=Math.round((far.min[2]-near.min[2])*1000)/1000;
  expect(built.spec.assumptions.some(note=>note.startsWith('Эскизная глубина кармана '+depth+' мм'))).toBe(true);
  expect(scene.panels.filter(part=>part.role==='shelf')).toHaveLength(0);
  expect(scene.solids.filter(part=>part.role==='lighting')).toHaveLength(1);
});

it('сохраняет отдельный торец выступа, пользовательские размеры и назначенную подсветку внизу',async()=>{
  const brief='Габариты корпуса 1170 × 1860 × 560 мм. LED 3000 К.';
  const rim=await photograph('rim'), toe=await photograph('shelf-toe');
  const signed=seatedWithMisplacedMarks(), actual=seatedWithMisplacedMarks();
  signed.accessories[0].depthMm=132;
  for(const [input,image,text] of [[actual,toe,brief],[signed,rim,brief],
    [actual,rim,brief+' Нужна отдельная выступающая полка.']] as const){
    const refined=await refineFacadeLayout(input,image,[],[],text);
    expect(refined.accessories.find(part=>part.id==='rim-hint')).toMatchObject({projection:'projecting',bbox:input.accessories[0].bbox});
  }
  const lower=await refineFacadeLayout(actual,rim,[],[],brief+' Под шкафом нужна отдельная подсветка.');
  expect(lower.blocks[0].pockets?.some(part=>part.verifiedOpening)).toBe(true);
  expect(lower.accessories.find(part=>part.id==='floor-glow')).toEqual(actual.accessories.find(part=>part.id==='floor-glow'));
});

it('применяет подписанный отступ к единственному измеренному карману вместо эскизного расчёта',async()=>{
  const brief='Габариты корпуса 1170 × 1860 × 560 мм. LED 3000 К. Отступ задней стенки ниши 90 мм.';
  const layout=await refineFacadeLayout(seatedWithMisplacedMarks(),await photograph('rim'),[],[],brief);
  const built=compileFastCasework({layout,brief}),scene=compileScene(built.spec);
  const near=scene.panels.find(p=>p.name==='Передняя стенка кармана')!,far=scene.panels.find(p=>p.name==='Задняя стенка кармана')!;
  expect(far.min[2]-near.min[2]).toBeCloseTo(90,2);
  expect(built.spec.assumptions.some(note=>note.startsWith('Эскизная глубина кармана '))).toBe(false);
});

it.each(['light-only', 'obscured'] as const)('оставляет размеры проёма неизвестными без протяжённого нижнего откоса: %s', async kind => {
  const result = await refineFacadeLayout(observation(), await photograph(kind), [], []);
  expect(result.blocks[0].pockets).toBeUndefined();
});

it('использует размеченную полоску как нижний откос только при независимых оптических границах', async()=>{
  const input=observation(), [cabinet]=input.blocks;
  cabinet.dimensions={widthMm:1610,heightMm:2190,depthMm:530};
  cabinet.faces.splice(1,1,
    {kind:'open',bbox:normalized([308,48,447,420])},
    {kind:'fixed',bbox:normalized([308,420,447,437])},
    {kind:'open',bbox:normalized([308,437,447,537])});
  input.accessories=input.accessories.filter(part=>part.kind!=='shelf');
  const result=await refineFacadeLayout(input,await photograph('rim'),[],[]);
  expect(result.blocks[0].faces.filter(face=>face.kind==='fixed')).toHaveLength(0);
  expect(result.blocks[0].pockets?.[0]).toMatchObject({id:'lit-bay',shape:'inset',evidence:'visual'});
  const scene=compileScene(compileFastCasework({layout:result,brief:''}).spec);
  expect(scene.panels.filter(part=>part.name==='Нижний откос кармана')).toHaveLength(1);
  expect(scene.panels.filter(part=>part.role==='drawer-front')).toHaveLength(1);

  const independent=await refineFacadeLayout(input,await photograph('shelf-toe'),[],[]);
  expect(independent.blocks[0].faces.filter(face=>face.kind==='fixed')).toHaveLength(1);
  const requested=await refineFacadeLayout(input,await photograph('rim'),[],[],
    'Предусмотрите отдельную неподвижную горизонтальную планку между открытыми отсеками.');
  expect(requested.blocks[0].faces.filter(face=>face.kind==='fixed')).toHaveLength(1);
  expect(input.blocks[0].faces.filter(face=>face.kind==='fixed')).toHaveLength(1);
});

it('сохраняет подтверждённый описатель и требует общей ссылки для света и полки', async () => {
  const input = observation();
  const image = await photograph('rim');
  input.accessories[1].pocketId = 'separate';
  expect((await refineFacadeLayout(input, image, [], [])).blocks[0].pockets).toBeUndefined();
  input.accessories[1].pocketId = 'lit-bay';
  input.blocks[0].pockets = [{ id: 'lit-bay', shape: 'surface', evidence: 'brief', opening: normalized([308, 345, 447, 368]) }];
  expect((await refineFacadeLayout(input, image, [], [])).blocks[0].pockets).toEqual(input.blocks[0].pockets);
});

function withoutLinks() {
  const source = observation();
  source.accessories.forEach(part => {
    delete part.pocketId;
    delete part.projection;
  });
  const [shelf, light] = source.accessories;
  shelf.bbox = normalized([307, 339, 450, 352]);
  light.bbox = normalized([307, 327, 450, 342]);
  return source;
}

it('привязывает смещённые отметки света и откоса по общему пролёту без pocketId', async () => {
  const input = withoutLinks();
  const result = await refineFacadeLayout(input, await photograph('rim'), [], []);
  const [pocket] = result.blocks[0].pockets!;
  const [, top, , bottom] = pocket.opening.map((coordinate, axis) => coordinate * (axis % 2 ? height : width) / 1000);
  expect(Math.abs(top - 350)).toBeLessThan(3);
  expect(Math.abs(bottom - 424)).toBeLessThan(3);
  expect(result.accessories.find(part => part.kind === 'shelf')).toMatchObject({ pocketId: pocket.id, projection: 'flush' });
  expect(result.accessories.find(part => part.kind === 'light')?.pocketId).toBe(pocket.id);
  expect(pocket.setbackMm).toBeUndefined();

  const built = compileFastCasework({ layout: result, brief: 'Габариты корпуса 1100 × 1700 × 420 мм.' });
  const scene = compileScene(built.spec);
  const facing = scene.panels.find(part => part.name === 'Передняя стенка кармана')!;
  const sill = scene.panels.find(part => part.name === 'Нижний откос кармана')!;
  const lights = scene.solids!.filter(part => part.role === 'lighting');
  const seat = scene.solids!.find(part => part.role === 'seat')!;
  expect(lights).toHaveLength(1);
  expect(lights[0].min[2]).toBeCloseTo(sill.min[2], 3);
  expect(seat.max[2]).toBeCloseTo(facing.min[2], 3);
  expect(scene.panels.filter(part => part.role === 'shelf')).toHaveLength(0);

  result.accessories.find(part => part.kind === 'shelf')!.projection = 'projecting';
  const separate = compileFastCasework({ layout: result, brief: 'Габариты корпуса 1100 × 1700 × 420 мм.' });
  expect(compileScene(separate.spec).panels.filter(part => part.role === 'shelf')).toHaveLength(1);
});

it('проверяет подписанный свет и реальный откос, даже если отдельно размеченная полка находится намного выше',async()=>{
  const input=withoutLinks();
  const [shelf,light]=input.accessories;
  shelf.bbox=normalized([308,275,447,283]);
  light.bbox=normalized([308,354,447,366]);
  input.blocks[0].faces[1].bbox[3]=normalized([308,48,447,500])[3];
  const result=await refineFacadeLayout(input,await photograph('rim'),[],[],'LED 3000 К');
  expect(result.blocks[0].pockets?.[0]?.opening[3]).toBeCloseTo(normalized([308,350,447,424])[3],-1);
  expect(result.accessories.find(item=>item.id===shelf.id)?.bbox).toEqual(shelf.bbox);
  expect(result.accessories.find(item=>item.id===light.id)?.pocketId).toBe(result.blocks[0].pockets?.[0]?.id);
});

it('связывает уже замеченный карман с видимыми гранями единого открытого пролёта',async()=>{
  const input=withoutLinks(),[block]=input.blocks;
  input.accessories.splice(0,1);
  input.accessories[0].bbox=normalized([308,349,447,365]);
  block.pockets=[{id:'existing',shape:'inset',evidence:'visual',wallLayers:2,opening:normalized([308,352,447,422]),
    back:normalized([330,352,430,422])}];
  const open=block.faces[1];
  block.faces.splice(1,1,{...open,bbox:normalized([308,48,447,346])},
    {...open,bbox:normalized([308,346,447,423])},{...open,bbox:normalized([308,423,447,537])});
  const result=await refineFacadeLayout(input,await photograph('rim'),[],[],'LED 3000 К');
  expect(result.blocks[0].pockets?.map(pocket=>pocket.id)).toEqual(['existing']);
  expect(result.blocks[0].faces.filter(face=>face.kind==='open')).toHaveLength(1);
  expect(result.accessories.find(item=>item.kind==='light')?.pocketId).toBe('existing');
});

it('сохраняет раздельные или неоднозначные физические элементы даже при двух видимых линиях', async () => {
  const image = await photograph('rim');
  const projecting = withoutLinks();
  projecting.accessories[0].projection = 'projecting';
  const projected = await refineFacadeLayout(projecting, image, [], []);
  expect(projected.blocks[0].pockets).toBeUndefined();
  expect(projected.accessories[0]).toEqual(projecting.accessories[0]);

  const surface = withoutLinks();
  surface.blocks[0].pockets = [{ id: 'different-surface', shape: 'surface', evidence: 'visual', opening: normalized([308, 350, 447, 424]) }];
  expect((await refineFacadeLayout(surface, image, [], [])).blocks[0].pockets).toEqual(surface.blocks[0].pockets);

  const ambiguous = withoutLinks();
  ambiguous.accessories.push({ ...ambiguous.accessories[1], id: 'light-two' });
  expect((await refineFacadeLayout(ambiguous, image, [], [])).blocks[0].pockets).toBeUndefined();

  const separate = withoutLinks();
  separate.accessories[0].bbox = normalized([308, 382, 447, 391]);
  expect((await refineFacadeLayout(separate, image, [], [])).blocks[0].pockets).toBeUndefined();
  expect((await refineFacadeLayout(withoutLinks(), await photograph('light-only'), [], [])).blocks[0].pockets).toBeUndefined();
});

function displaced(division?: number) {
  const input = withoutLinks(), [block] = input.blocks;
  input.accessories[0].bbox = normalized([308, 464, 447, 475]);
  input.accessories[0].pocketId = input.accessories[2].pocketId = 'estimate';
  input.accessories[1].bbox = normalized([308, 462, 447, 476]);
  block.pockets = [{ id: 'estimate', shape: 'uncertain', opening: normalized([308, 470, 447, 530]) }];
  if (division !== undefined) {
    block.faces.splice(1, 1,
      { kind: 'open', bbox: normalized([308, 48, 447, division]) },
      { kind: 'open', bbox: normalized([308, division, 447, 537]) });
  }
  return input;
}

it.each([undefined, 470, 384])('ищет реальные границы по всему пролёту, даже при смещённой разметке и делении %s', async division => {
  const input = displaced(division), [original] = input.blocks;
  original.pockets!.push({ id: 'signed', shape: 'inset', evidence: 'brief', opening: normalized([327, 94, 422, 147]) });
  input.accessories.push({ id: 'separate-shelf', parentId: original.id, kind: 'shelf', projection: 'projecting',
    bbox: normalized([316, 447, 430, 455]), depthMm: 100 });
  const result = await refineFacadeLayout(input, await photograph('rim'), [], []);
  const [block] = result.blocks;
  expect(block.faces.filter(face => face.kind === 'open')).toHaveLength(1);
  expect(block.pockets).toHaveLength(2);
  expect(block.pockets?.find(pocket => pocket.id === 'signed')).toEqual(original.pockets![1]);
  const aperture = block.pockets!.find(pocket => pocket.id === 'estimate')!;
  expect(aperture.shape).toBe('inset');
  expect(Math.abs(aperture.opening[1] * height / 1000 - 350)).toBeLessThan(3);
  expect(Math.abs(aperture.opening[3] * height / 1000 - 424)).toBeLessThan(3);
  expect(result.accessories.find(part => part.kind === 'light')?.pocketId).toBe('estimate');
  expect(result.accessories.find(part => part.id === 'separate-shelf')).toEqual(input.accessories.at(-1));

  const scene = compileScene(compileFastCasework({ layout: result, brief: 'Габариты корпуса 1100 × 1700 × 420 мм.' }).spec);
  expect(scene.panels.filter(part => part.name === 'Нижний откос кармана')).toHaveLength(2);
  expect(scene.panels.filter(part => part.role === 'shelf')).toHaveLength(1);
  const seat = scene.solids!.find(part => part.role === 'seat')!;
  expect(seat.max[2]).toBeCloseTo(scene.panels.find(part => part.name === 'Передняя стенка кармана')!.min[2], 3);
});

it.each(['two', 'paint', 'light-only', 'joint'] as const)('не создаёт карман при неоднозначном или физически прерванном сигнале: %s', async kind => {
  const input = displaced(kind === 'joint' ? 384 : 470);
  const result = await refineFacadeLayout(input, await photograph(kind), [], []);
  expect(result.blocks[0].pockets).toEqual(input.blocks[0].pockets);
  expect(result.blocks[0].faces.filter(face => face.kind === 'open')).toHaveLength(2);
});

it('не объединяет открытую полосу сквозь закрытый фасад', async () => {
  const input = displaced();
  input.blocks[0].faces.splice(1, 1,
    { kind: 'open', bbox: normalized([308, 48, 447, 379]) },
    { kind: 'door', bbox: normalized([308, 379, 447, 400]) },
    { kind: 'open', bbox: normalized([308, 400, 447, 537]) });
  const result = await refineFacadeLayout(input, await photograph('rim'), [], []);
  expect(result.blocks[0].pockets).toEqual(input.blocks[0].pockets);
  expect(result.blocks[0].faces.filter(face => face.kind === 'door')).toHaveLength(2);
});

it.each(['отмечен свет', 'свет в ТЗ'] as const)('восстанавливает реальное отверстие без метки полки, когда %s', async lights => {
  const input = displaced(470), [block] = input.blocks;
  input.accessories = input.accessories.filter(part => part.kind !== 'shelf' && (lights === 'отмечен свет' || part.kind !== 'light'));
  // Cabin cladding and a separate seat localize the submitted light even if it has no own box.
  input.accessories.push({ id: 'lining', kind: 'panel', parentId: block.id, bbox: normalized([308, 48, 447, 510]) });
  const brief = lights === 'свет в ТЗ' ? 'Габариты корпуса 1100 × 1700 × 420 мм. Подсветка LED 3000 К.' : 'Габариты корпуса 1100 × 1700 × 420 мм.';
  const result = await refineFacadeLayout(input, await photograph('rim'), [], [], brief);
  expect(result.blocks[0].pockets).toEqual([expect.objectContaining({ id: 'estimate', shape: 'inset' })]);
  expect(result.accessories.filter(part => part.kind === 'light')).toHaveLength(1);
  expect(result.accessories.filter(part => part.kind === 'shelf')).toEqual([]);
  const scene = compileScene(compileFastCasework({ layout: result, brief }).spec);
  expect(scene.solids?.filter(part => part.role === 'lighting')).toHaveLength(1);
  expect(scene.panels.filter(part => part.name === 'Нижний откос кармана')).toHaveLength(1);
  if (lights === 'свет в ТЗ') {
    expect((await refineFacadeLayout(input, await photograph('rim'), [], [])).blocks[0].pockets).toEqual(block.pockets);
    expect((await refineFacadeLayout(input, await photograph('light-only'), [], [], brief)).blocks[0].pockets).toEqual(block.pockets);
  }
});

it('сохраняет подтверждённую локальную привязку прежних схем со смещённой нижней отметкой', async () => {
  const input = withoutLinks();
  input.accessories[0].bbox = normalized([308, 390, 447, 401]);
  input.accessories[1].bbox = normalized([308, 344, 447, 358]);
  const result = await refineFacadeLayout(input, await photograph('rim'), [], []);
  const opening = result.blocks[0].pockets![0].opening;
  expect(Math.abs(opening[3] * height / 1000 - 424)).toBeLessThan(3);
});

it('выбирает несколько пиксельно измеренных границ по локально подтверждённому свету, когда другая метка сдвинута', async () => {
  const input = displaced(470);
  input.accessories[0].bbox = normalized([308, 413, 447, 429]);
  input.accessories.push({ ...input.accessories[1], id: 'checked-light', bbox: normalized([308, 347, 447, 360]) });
  const result = await refineFacadeLayout(input, await photograph('rim'), [], []);
  expect(result.blocks[0].pockets).toEqual([expect.objectContaining({ id: 'estimate', shape: 'inset' })]);
  expect(result.accessories.find(part => part.id === 'checked-light')?.pocketId).toBe('estimate');
  expect(result.accessories.find(part => part.id === 'light')?.pocketId).toBeUndefined();
});

it.each([undefined, 'projecting'] as const)('убирает повтор уже измеренного откоса без собственного выступа: %s', async projection => {
  const input = observation();
  input.blocks[0].pockets = [{ id: 'settled', shape: 'inset', opening: normalized([308, 347, 447, 421]) }];
  const shelf = input.accessories[0];
  delete shelf.pocketId;
  shelf.projection = projection;
  shelf.bbox = normalized([308, 418, 447, 437]);
  const image = await photograph('rim');
  const result = await refineFacadeLayout(input, image, [], []);
  expect(result.blocks[0].pockets).toEqual(input.blocks[0].pockets);
  expect(result.accessories.some(part => part.id === shelf.id)).toBe(false);
  expect((await refineFacadeLayout(input, await photograph('shelf-toe'), [], [])).accessories.some(part => part.id === shelf.id)).toBe(true);
  expect((await refineFacadeLayout(input, image, [], [], 'Оставь отдельную дубовую полку.')).accessories.some(part => part.id === shelf.id)).toBe(true);
  shelf.depthMm = 80;
  expect((await refineFacadeLayout(input, image, [], [])).accessories.some(part => part.id === shelf.id)).toBe(true);
});
