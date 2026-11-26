import sharp from 'sharp';
import { expect, it } from 'vitest';
import { measureDrawnLowerFields, measureGlassMullionProfile, measureGlassMullions, specifiedGlazingFrame,
  type GlassQuad } from '../src/kitchen-glazing-optics.js';
import { fitFastKitchenPacket, kitchenFastAssemblySchema, refineKitchenGlazing } from '../src/kitchen-fast-assembly.js';
import { compileScene } from '../src/scene.js';

const quad:GlassQuad=[[100,200],[900,200],[900,780],[100,780]];
const image=(positions:number[],short=false)=>sharp(Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="300"><rect width="500" height="300" fill="#c6b3a3"/>'+
  '<rect x="49" y="60" width="402" height="175" fill="#ab825f" stroke="#664a36" stroke-width="4"/>'+
  positions.map(x=>`<rect x="${x-2}" y="${short?90:60}" width="4" height="${short?45:175}" fill="#50392c"/>`).join('')+
  '<ellipse cx="245" cy="129" rx="14" ry="7" fill="#dec7a7"/></svg>'
)).jpeg().toBuffer();

it('меряет неравные ширины реальных переплётов пикселями и отбрасывает отражения',async()=>{
  const widths=await measureGlassMullions(await image([176,308]),quad,3);
  expect(widths?.length).toBe(3);
  expect(widths?.[0]).toBeCloseTo(.315,2);
  expect(widths?.[1]).toBeCloseTo(.33,2);
  expect(widths?.[2]).toBeCloseTo(.355,2);
});

it('не придумывает разбиение при коротких бликах и нескольких возможных переплётах',async()=>{
  expect(await measureGlassMullions(await image([176,308],true),quad,3)).toBeUndefined();
  expect(await measureGlassMullions(await image([153,240,365]),quad,3)).toBeUndefined();
});

const photoWidth=920, photoHeight=468;
const project=(u:number,v:number):[number,number]=>{
  const f=1+.23*u+.04*v;
  return [(79+885*u+18*v)/f,(74+53*u+303*v)/f];
};
const glassFrame=(offset=0):GlassQuad=>[[0,0],[1,0],[1,1],[0,1]].map(([x,y],i)=>{
  const [u,v]=project(x,y);
  return [(u+(i%2?offset:-offset))*1000/photoWidth,(v+(i<2?-offset:offset))*1000/photoHeight];
}) as unknown as GlassQuad;
const glassOpenings=[[.026,.284],[.321,.648],[.692,.965]];
function glassPhoto(occluded=false) {
  const area=(left:number,top:number,right:number,bottom:number,color:string)=>{
    const points=[[left,top],[right,top],[right,bottom],[left,bottom]].map(([x,y])=>project(x,y).join(',')).join(' ');
    return `<polygon points="${points}" fill="${color}"/>`;
  };
  const layers=occluded?[
    area(.026,.055,.965,.935,'#caab80'),area(.284,.31,.321,.58,'#443831'),area(.648,.31,.692,.58,'#443831'),
  ]:glassOpenings.map(([a,b])=>area(a,.055,b,.935,'#caab80'));
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${photoWidth}" height="${photoHeight}">`+
    '<rect width="100%" height="100%" fill="#cec4b2"/>'+area(0,0,1,1,'#443831')+layers.join('')+'</svg>')).png().toBuffer();
}

it('в привязанной косой плоскости считывает оба края разных переплётов и переносит их в детали',async()=>{
  const image=await glassPhoto();
  for(const offset of [0,1.75]){
    const reading=await measureGlassMullionProfile(image,glassFrame(offset),3,true);
    expect(reading?.edges?.mullions).toHaveLength(2);
    expect(reading!.edges!.mullions.flat()).toEqual([
      expect.closeTo(.284,2),expect.closeTo(.321,2),expect.closeTo(.648,2),expect.closeTo(.692,2),
    ]);
  }
  const packet=kitchenFastAssemblySchema.parse({layout:{name:'Витрины',room:{estimated:true},plans:[
    {id:'base',name:'Пеналы',kind:'tall',height:2000,purpose:'Опора',placement:{type:'wall',wall:'back'}},
    {id:'crown',name:'Витрины',kind:'upper',height:400,purpose:'Стеклянные створки',placement:{type:'above',aboveRun:'base'}},
  ]},runs:[{runId:'base',modules:[{id:'support',name:'Хранение',kind:'doors',width:1800}]},
    {runId:'crown',modules:[{id:'glass',name:'Створки',kind:'doors',front:'glass',width:1800,doors:3}]}],
    glazing:[{runId:'crown',image:1,quad:glassFrame()}]});
  const measured=await refineKitchenGlazing(packet,new Map([[1,image]]),undefined,new Map([['crown',3]]));
  const scene=compileScene(fitFastKitchenPacket(measured.packet,'',[]).built.spec);
  const panes=scene.panels.filter(part=>part.materialId==='front-glass-graphite-6').sort((a,b)=>a.min[0]-b.min[0]);
  expect(panes).toHaveLength(3);
  for(const [i,pane] of panes.entries()){
    expect(pane.min[0]/1800).toBeCloseTo(glassOpenings[i][0],2);
    expect(pane.max[0]/1800).toBeCloseTo(glassOpenings[i][1],2);
    expect(scene.motions?.filter(motion=>motion.tracks[0].partIds.includes(pane.id))).toHaveLength(1);
  }
  const signed=compileScene(fitFastKitchenPacket(measured.packet,'Ширина алюминиевого профиля витрин 31 мм.',[]).built.spec);
  expect(signed.solids?.filter(part=>part.materialId==='metal-aluminum-graphite'&&/-left\//u.test(part.id))).toHaveLength(3);
  for(const part of signed.solids?.filter(part=>part.materialId==='metal-aluminum-graphite'&&/-left\//u.test(part.id))??[])
    expect(part.max[0]-part.min[0]).toBeCloseTo(31,4);
  expect(specifiedGlazingFrame('Алюминиевая рамка витрин, артикул PR-9.',[])).toEqual({width:undefined,locked:true});
  expect(specifiedGlazingFrame('Ширина алюминиевого профиля подсветки 20 мм.',[])).toEqual({width:undefined,locked:false});
});

it('не объявляет измеренными кромки частично видимого блика',async()=>{
  const reading=await measureGlassMullionProfile(await glassPhoto(true),glassFrame(),3,true);
  expect(reading?.edges).toBeUndefined();
});

it('считывает соседние пары ящиков по реальным швам и проверяет число из ТЗ',async()=>{
  const raster=await sharp(Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="285"><rect width="500" height="285" fill="#f1f0ef"/>'+
    '<rect x="25" y="65" width="450" height="160" fill="#bfc0bf"/>'+
    '<path d="M115 65v160 M205 65v160 M295 65v160 M385 65v160 M25 145h180" stroke="#272a2c" stroke-width="3"/></svg>'
  )).jpeg().toBuffer();
  const frame:GlassQuad=[[25,65],[475,65],[475,225],[25,225]];
  const proof=await measureDrawnLowerFields(raster,frame,4);
  expect(proof?.map(row=>[row.type,row.drawers])).toEqual([
    ['drawer-stack',2],['drawer-stack',2],['door',undefined],['door',undefined],['door',undefined],
  ]);
  expect(await measureDrawnLowerFields(raster,frame,3)).toBeUndefined();
});
