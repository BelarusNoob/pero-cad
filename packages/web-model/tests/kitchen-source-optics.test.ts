import sharp from 'sharp';
import { expect, it } from 'vitest';
import { readRenderedKitchen } from '../src/kitchen-render-frontage.js';
import { readKitchenPhotoStructure } from '../src/kitchen-photo-structure.js';
import type { GlassQuad } from '../src/kitchen-glazing-optics.js';

const image=(width:number,height:number,body:string)=>sharp(Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`)).jpeg().toBuffer();
const rect=(x:number,y:number,w:number,h:number,color:string)=>`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${color}"/>`;
type Point=readonly [number,number];
const poly=(points:readonly Point[],color:string)=>`<polygon points="${points.map(p=>p.join(',')).join(' ')}" fill="${color}"/>`;
function drawnRow(seam=true,sink:'none'|'basin'|'complete'='none') {
  const cells=[];
  let x=120;
  const roof=(x:number)=>552-(x-120)*.34;
  for(const [i,w] of [77,70,83,74,69].entries()){
    const depths=seam&&i<2?[[0,70],[74,146]]:[[0,i>2?83:146]];
    for(const [a,b] of depths)cells.push(poly([[x,roof(x)+a],[x+w,roof(x+w)+a],[x+w,roof(x+w)+b],[x,roof(x)+b]],'#bcc0bc'));
    x+=w+4;
  }
  const stain=sink==='none'?'':rect(207,466,106,22,'#a78841');
  const spout=sink==='complete'?rect(241,432,4,38,'#967734')+rect(243,432,25,4,'#a78841')+rect(264,432,4,11,'#a78841'):'';
  return image(1000,780,rect(0,0,1000,780,'#55514c')+cells.join('')+stain+spout);
}

it('составляет поля из видимых заполнений без рамки модели, допуская перекрытие нижней части',async()=>{
  const observed=await readRenderedKitchen(await drawnRow(),4);
  expect(observed?.fields.map(({type,drawers})=>[type,drawers])).toEqual([
    ['drawer-stack',2],['drawer-stack',2],['door',undefined],['door',undefined],['door',undefined],
  ]);
  expect(observed?.island).toBeUndefined();
  expect(await readRenderedKitchen(await drawnRow(),3)).toBeUndefined();
  expect(await readRenderedKitchen(await drawnRow(false),4)).toBeUndefined();
});

it('читает видимую чашу только вместе с оптически читаемым вертикальным смесителем',async()=>{
  expect((await readRenderedKitchen(await drawnRow(true,'basin'),4))?.sink).toBeUndefined();
  expect((await readRenderedKitchen(await drawnRow(true,'complete'),4))?.sink?.centreFraction).toBeCloseTo(.36,1);
});

it('калибрует витрину в обоих единицах и отделяет оптические стойки и два прибора от тонких отражений',async()=>{
  const dimensions=[800,560] as const;
  const q:GlassQuad=[[180,122],[442,87],[442,180],[180,215]];
  const bars=[.067,.33,.68,.88].map((u,i)=>{
    const x=180+262*u,y=122-35*u,r=i===1||i===2?3.5:.6;
    return poly([[x-r,y],[x+r,y],[x+r,y+93],[x-r,y+93]],'#24282a');
  }).join('');
  const raster=await image(...dimensions,rect(0,0,800,560,'#d4c6b8')+poly(q,'#9c8f7b')+bars+
    rect(326,263,64,33,'#242326')+rect(326,313,64,73,'#222228'));
  const normalized=q.map(([x,y])=>[x*1000/800,y*1000/560]) as unknown as GlassQuad;
  for(const hints of [q,normalized]){
    const observed=await readKitchenPhotoStructure(raster,hints);
    expect(observed?.panes).toBe(3);
    expect(observed?.stack?.upper).toBe('compact-device');
    expect(observed?.stack?.bottomBelowGlazing).toBeCloseTo(2.08,1);
  }
  expect(await readKitchenPhotoStructure(await image(...dimensions,rect(0,0,800,560,'#d4c6b8')),q)).toBeUndefined();
});
