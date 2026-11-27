import sharp from 'sharp';
import { expect, it } from 'vitest';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import { visibleSlatMountAssumption } from '../src/fast-appearance-slats.js';
import type { DimensionedView, DrawingShell } from '../src/fast-drawing.js';
import type { FastPerception } from '../src/fast-perception.js';
import type { SourceNote } from '../src/reference-context.js';

type Box = [number,number,number,number];
const w=800, h=600;
const normalized=(box:Box)=>box.map((value,i)=>Math.round(value*1000/(i%2?h:w))) as Box;
const photoBox=(box:Box)=>box.map((value,i)=>Math.round(value*(i%2?h:w)/1000)) as Box;
const notes:SourceNote[]=[{image:3,role:'specification',subject:'Ведомость',transcribed:true,
  requirements:['Реечная панель. Настенная полка 760 × 220 × 31 мм. Настенное зеркало. Вешалка на 4 крючка.'],
  layout:[],measured:[],uncertainty:[]}];

function drawing(widthMm:number,x:number,shells:DrawingShell[],image=1):DimensionedView & {image:number} {
  return {image, widthMm,heightMm:1600,depthMm:320,bounds:{left:x,top:40,right:x+widthMm/4,bottom:440},
    imageSize:{width:1200,height:800},mmPerPixel:4,profile:{aspect:widthMm/1600,steps:[]},shells,
    columns:shells.map(shell=>({leftMm:shell.leftMm,rightMm:shell.rightMm,clearWidthMm:shell.widthMm-32,
      clearWidthSource:'label',bottomMm:0,topMm:shell.topMm,shelfLevelsMm:[],shelves:[]})),measurements:[],unresolved:[]};
}
const views = [drawing(1100,53,[{leftMm:0,rightMm:310,widthMm:310,topMm:1600},
  {leftMm:310,rightMm:740,widthMm:430,topMm:360},{leftMm:740,rightMm:1100,widthMm:360,topMm:540}]),
  drawing(810,570,[{leftMm:0,rightMm:810,widthMm:810,topMm:1600}])];

function observed():FastPerception {
  return {visualImage:2,sources:[{image:1,role:'drawing'},{image:2,role:'appearance'},{image:3,role:'specification'}],accessories:[],
    blocks:[{id:'case-a',kind:'composition',bbox:normalized([42,42,342,482]),faces:[
      {kind:'door',bbox:normalized([42,42,126,482])}, {kind:'door',bbox:normalized([126,383,243,482])},
      {kind:'drawer',bbox:normalized([243,333,342,482])},
    ]},{id:'case-b',kind:'cabinet',bbox:normalized([485,42,708,482]),faces:[{kind:'door',bbox:normalized([485,42,708,482])}]}]};
}

async function raster(withSlats:boolean,withPlate=true,slatEnds:[number,number]=[383,333],separate=false,
  mirrorBand?: 'reflection' | 'shelf', roof?:'connected'|'dark-connected'|'separate-shelf'|'overhang') {
  const rgb=Buffer.alloc(w*h*3,228);
  const paint=(box:Box,color:(x:number,y:number)=>number)=>{
    for(let y=box[1];y<box[3];y++)for(let x=box[0];x<box[2];x++){
      const offset=(y*w+x)*3, n=color(x,y);rgb.set([n+4,n,n-4],offset);
    }
  };
  paint([42,42,342,482],()=>169); paint([485,42,708,482],()=>168);
  const vertical=(x:number)=>withSlats?(x-126)%9<4?102:182:149;
  paint([126,42,243,slatEnds[0]],vertical); paint([243,42,342,slatEnds[1]],vertical);
  if(separate)paint([365,42,458,456],vertical);
  paint([131,82,337,90],()=>218);
  const reflection = (x:number) => Math.round(207 - (x-243)*.35);
  if(withPlate)paint([243,123,318,285],(x,y)=>mirrorBand ? reflection(x) : 202-Math.round((y-123)*.10));
  if(mirrorBand==='reflection') paint([243,275,318,285],x=>reflection(x)+7);
  if(mirrorBand==='shelf') paint([243,275,318,289],()=>194);
  paint([146,190,224,202],()=>62);
  for(const center of [152,173,194,215])paint([center-2,185,center+2,199],()=>54);
  if(roof){
    paint([230,309,243,368],()=>128);
    paint([243,309,342,336],vertical);
    paint([243,336,342,482],()=>190);
    if(roof==='dark-connected')paint([230,293,236,371],()=>222);
    const leaves=roof==='overhang'?[235,351]:[243,342];
    const bottom=roof==='separate-shelf'?327:336;
    paint([leaves[0],315,leaves[1],bottom],()=>roof==='dark-connected'?104:202);
    paint([leaves[0],bottom-3,leaves[1],bottom],()=>89);
    if(roof==='separate-shelf')paint([243,336,342,339],()=>88);
  }
  return sharp(rgb,{raw:{width:w,height:h,channels:3}}).png().toBuffer();
}

it('связывает видимые рейки, зеркало, планку и подписанную полку с одним открытым рядом измеренных блоков', async()=>{
  const result=await refineFacadeLayout(observed(),await raster(true),views,notes,'Изготовь изделие по двум видам.');
  const wall=result.accessories.find(part=>part.kind==='slats')!;
  expect(wall).toMatchObject({parentId:'case-a',slatPitchMm:expect.any(Number)});
  expect(wall.slatPitchMm).toBeCloseTo(33,0);
  expect(photoBox(wall.bbox)[3]).toBeCloseTo(383,0);
  const mirror=result.accessories.find(part=>part.kind==='mirror')!;
  expect(mirror.parentId).toBe(wall.id);
  expect(photoBox(mirror.bbox).every((value,i)=>Math.abs(value-[243,123,318,285][i])<=7)).toBe(true);
  const rail=result.accessories.find(part=>part.kind==='hooks')!;
  expect(rail).toMatchObject({parentId:wall.id,count:4});
  expect(photoBox(rail.bbox).every((value,i)=>Math.abs(value-[146,190,224,202][i])<=7)).toBe(true);
  expect(result.accessories.find(part=>part.kind==='shelf')).toMatchObject({parentId:wall.id,depthMm:220,thicknessMm:31});
});

it('требует видимой периодики и связи проёмов с одним измеренным источником', async()=>{
  const raw=await raster(false);
  expect((await refineFacadeLayout(observed(),raw,views,notes)).accessories).toEqual([]);
  const unrelated=[views[0],{...views[1],image:4}];
  expect((await refineFacadeLayout(observed(),await raster(true),unrelated,notes)).accessories).toEqual([]);
  const unsigned=notes.map(note=>({...note,transcribed:false}));
  expect((await refineFacadeLayout(observed(),await raster(true),views,unsigned)).accessories).toEqual([]);
});

it('сохраняет видимую стенку и крепление, оставляя ненаблюдаемое зеркало для сверки', async()=>{
  const result=await refineFacadeLayout(observed(),await raster(true,false),views,notes);
  expect(result.accessories.map(part=>part.kind).sort()).toEqual(['hooks','shelf','slats']);
});

function markedWall(box:Box=[126,42,342,456]) {
  const design=observed();
  design.accessories.push({id:'long-mark',parentId:'case-a',kind:'slats',bbox:normalized(box)},
    {id:'existing-mirror',parentId:'case-a',kind:'mirror',bbox:normalized([243,123,318,285])},
    {id:'existing-hooks',parentId:'case-a',kind:'hooks',count:4,bbox:normalized([146,185,224,202])},
    {id:'existing-shelf',parentId:'case-a',kind:'shelf',bbox:normalized([131,82,337,90]),widthMm:760,depthMm:220,thicknessMm:31});
  return design;
}

it.each([-5,-2,-1,0,1,2,5])('узнаёт одну и ту же подписанную крышку при смещении разметки на %i пикселей',async shift=>{
  const initial=markedWall([126,42,342,383]);
  initial.accessories.push({id:'roof-reading',parentId:shift<0?'case-a':'long-mark',kind:shift%2===0?'panel':'shelf',
    basis:shift%2===0?'Горизонтальный настил':'Верхняя полоса', bbox:normalized([243+shift,317-shift,342+shift,335-shift])});
  const matched=await refineFacadeLayout(initial,await raster(true,true,[383,333],false,undefined,'connected'),views,notes);
  expect(matched.accessories.some(part=>part.id==='roof-reading')).toBe(false);
  expect(matched.accessories.filter(part=>part.kind==='shelf').map(part=>part.id)).toEqual(['existing-shelf']);
});

it('связывает тёмную крышку и светлый фасад по своим кромкам рядом с более тёмным швом другого корпуса',async()=>{
  const initial=markedWall([126,42,342,383]);
  initial.accessories.push({id:'dark-top-callout',parentId:'long-mark',kind:'shelf',bbox:normalized([241,316,343,336])});
  const result=await refineFacadeLayout(initial,await raster(true,true,[383,333],false,undefined,'dark-connected'),views,notes);
  expect(result.accessories.filter(part=>part.kind==='shelf').map(part=>part.id)).toEqual(['existing-shelf']);
});

it.each(['separate-shelf','overhang','signed','different-owner'] as const)('сохраняет отдельную доску или заданный вынос (%s)',async kind=>{
  const initial=markedWall([126,42,342,383]);
  initial.accessories.push({id:'distinct-board',parentId:kind==='different-owner'?'case-b':'long-mark',kind:'shelf',
    bbox:normalized(kind==='overhang'?[235,315,351,336]:[243,315,342,kind==='separate-shelf'?330:336])});
  const photo=await raster(true,true,[383,333],false,undefined,kind==='signed'||kind==='different-owner'?'connected':kind);
  const brief=kind==='signed'?'Отдельная верхняя полка над тумбой с вылетом 25 мм.':'';
  const result=await refineFacadeLayout(initial,photo,views,notes,brief);
  expect(result.accessories.some(part=>part.id==='distinct-board')).toBe(true);
});

it.each(['reflection','shelf','specified-shelf','projecting','uncertain-card'] as const)(
  'подтверждает размеры выбранной полки и различает отражение и отдельную полку у того же края (%s)', async mode => {
    const initial=markedWall([126,42,342,383]);
    const upper=initial.accessories.find(part=>part.id==='existing-shelf')!;
    delete upper.widthMm;
    delete upper.thicknessMm;
    delete upper.depthMm;
    initial.accessories.push({ id: 'lower-shelf-reading', kind: 'shelf', parentId: 'case-a',
      bbox: normalized([241,275,320,288]), ...(mode==='projecting' && {projection:'projecting' as const}) });
    const picture=await raster(true,true,[383,333],false,mode==='shelf'?'shelf':'reflection');
    const declared=mode==='specified-shelf'?'Две отдельные настенные полки. Нижняя полка под зеркалом.':'';
    const result=await refineFacadeLayout(initial,picture,views,mode==='uncertain-card'?notes.map(note=>({...note,needsOriginal:true})):notes,declared);
    const shelves=result.accessories.filter(part=>part.kind==='shelf');
    expect(shelves.map(part=>part.id)).toEqual(mode==='reflection'?['existing-shelf']:['existing-shelf','lower-shelf-reading']);
    expect(shelves[0].widthMm).toBe(mode==='uncertain-card'?undefined:760);
    if(mode!=='uncertain-card') expect(shelves[0]).toMatchObject({depthMm:220,thicknessMm:31});
    expect(result.accessories.find(part=>part.id==='existing-mirror')?.parentId).toBe('long-mark');
    expect(initial.accessories.filter(part=>part.kind==='shelf')).toHaveLength(2);
  });

it('перерегистрирует завышенную отметку реек по двум видимым окончаниям и подписанным верхам тумб', async()=>{
  const initial=markedWall();
  const picture=await raster(true,true,[372,319]);
  const result=await refineFacadeLayout(initial,picture,views,notes);
  const control=await refineFacadeLayout(markedWall([126,42,342,372]),picture,views,notes);
  const wall=result.accessories.find(part=>part.id==='long-mark')!;
  expect(wall.basis).toBe(visibleSlatMountAssumption);
  expect(photoBox(wall.bbox)[3]).toBe(383);
  expect(wall.bbox).toEqual(control.accessories.find(part=>part.id==='long-mark')!.bbox);
  expect(initial.accessories[0].bbox).toEqual(normalized([126,42,342,456]));
  expect(result.accessories.find(part=>part.id==='existing-shelf')).toMatchObject({widthMm:760,depthMm:220,thicknessMm:31});
});

it.each(['continuous','open','open-cell','separate','written','height'] as const)
('сохраняет видимое продолжение или подписанный габарит %s',async kind=>{
  const initial=kind==='separate'?markedWall([365,42,458,456]):markedWall();
  if(kind==='height')initial.accessories[0].heightMm=1450;
  if(kind==='open')initial.blocks[0].faces[1].kind='open';
  if(kind==='open-cell')initial.blocks[0].faces.push({kind:'open',bbox:normalized([139,410,169,444])});
  const result=await refineFacadeLayout(initial,await raster(true,true,kind==='continuous'?[456,456]:[372,319],kind==='separate'),views,notes,
    kind==='written'?'Реечная панель продолжается до пола за тумбами.':'');
  const wall=result.accessories.find(part=>part.id==='long-mark')!;
  expect(wall.bbox[3]).toBe(initial.accessories[0].bbox[3]);
  expect(wall.basis).toBeUndefined();
  if(kind==='open'||kind==='open-cell')expect(result.blocks[0].faces.some(face=>face.kind==='open')).toBe(true);
  if(kind==='height')expect(wall.heightMm).toBe(1450);
  expect(result.accessories.find(part=>part.id==='existing-shelf')).toMatchObject({widthMm:760,depthMm:220,thicknessMm:31});
});
