import sharp from 'sharp';
import { expect, it } from 'vitest';
import { refineFacadeLayout } from '../src/fast-appearance.js';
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

async function raster(withSlats:boolean,withPlate=true) {
  const rgb=Buffer.alloc(w*h*3,228);
  const paint=(box:Box,color:(x:number,y:number)=>number)=>{
    for(let y=box[1];y<box[3];y++)for(let x=box[0];x<box[2];x++){
      const offset=(y*w+x)*3, n=color(x,y);rgb.set([n+4,n,n-4],offset);
    }
  };
  paint([42,42,342,482],()=>169); paint([485,42,708,482],()=>168);
  const vertical=(x:number)=>withSlats?(x-126)%9<4?102:182:149;
  paint([126,42,243,383],vertical); paint([243,42,342,333],vertical);
  paint([131,82,337,90],()=>218);
  if(withPlate)paint([243,123,318,285],(_,y)=>202-Math.round((y-123)*.10));
  paint([146,190,224,202],()=>62);
  for(const center of [152,173,194,215])paint([center-2,185,center+2,199],()=>54);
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
