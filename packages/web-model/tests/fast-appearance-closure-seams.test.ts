import sharp from 'sharp';
import { expect, it } from 'vitest';
import { readPhotoClosureSeam } from '../src/fast-appearance-closure-seams.js';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import type { DimensionedView } from '../src/fast-drawing.js';
import type { FastPerception } from '../src/fast-perception.js';

const width=210,height=192;
const bus={left:36,right:162,expected:98,top:30,bottom:160};
function raster() {
  const data=Buffer.alloc(width*height*3,185);
  return {width,height,data};
}
function horizontal(p:ReturnType<typeof raster>,y:number,left:number,right:number,gray:number) {
  p.data.fill(gray,(y*p.width+left)*3,(y*p.width+right)*3);
}

it('считывает центр отдельного узкого стыка в открытом пролёте',()=>{
  const p=raster();
  horizontal(p,91,36,163,45);
  horizontal(p,92,36,163,105);
  expect(readPhotoClosureSeam(p,bus)).toBeCloseTo(91.36,1);
});

it('сохраняет чертёжную границу при перекрытой линии, переходе материала или двух одинаковых канавках',()=>{
  const partlyHidden=raster();
  horizontal(partlyHidden,91,36,83,45);
  horizontal(partlyHidden,91,114,163,45);
  expect(readPhotoClosureSeam(partlyHidden,bus)).toBeUndefined();

  const oneEdge=raster();
  for(let y=91;y<height;y++)horizontal(oneEdge,y,36,163,225);
  expect(readPhotoClosureSeam(oneEdge,bus)).toBeUndefined();

  const parallel=raster();
  horizontal(parallel,90,36,163,48);
  horizontal(parallel,96,36,163,45);
  expect(readPhotoClosureSeam(parallel,bus)).toBeUndefined();
});

const view:DimensionedView={widthMm:1200,heightMm:2200,depthMm:500,plinthMm:80,
  bounds:{left:0,top:0,right:1200,bottom:2200},imageSize:{width:1200,height:2200},mmPerPixel:1,profile:{aspect:1200/2200,steps:[]},
  shells:[{leftMm:0,rightMm:425,widthMm:425,topMm:2200},{leftMm:425,rightMm:1200,widthMm:775,topMm:710}],
  columns:[{leftMm:16,rightMm:409,clearWidthMm:393,clearWidthSource:'label',bottomMm:80,topMm:2200,shelfLevelsMm:[],shelves:[]},
    {leftMm:441,rightMm:1184,clearWidthMm:743,clearWidthSource:'label',bottomMm:80,topMm:710,shelfLevelsMm:[384],
      shelves:[{levelMm:384,toMm:400,confirmed:true}]}],
  measurements:[],unresolved:[],
};
const scene=(extra='')=>sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="500" height="650">
  <rect width="500" height="650" fill="#716359"/>
  <rect x="45" y="33" width="146" height="551" fill="#cebda1"/>
  <rect x="45" y="584" width="414" height="20" fill="#86694b"/>
  <rect x="192" y="420" width="267" height="164" fill="#deccae"/>
  <rect x="192" y="489" width="267" height="1" fill="#33271c"/>
  ${extra}
</svg>`)).png().toBuffer();
const drawing=(faces:FastPerception['blocks'][number]['faces'],bounds:FastPerception['blocks'][number]['bbox']=[90,51,918,929]):FastPerception=>({
  visualImage:1,sources:[{image:1,role:'appearance'}],
  blocks:[{id:'stack',kind:'composition',bbox:bounds,faces}],accessories:[],
});

it('мерит одну и ту же линию при разных контурах лиц, числе групп и посторонней верхней панели',async()=>{
  const pixels=await scene();
  const cases=[
    drawing([{kind:'flap',bbox:[384,650,918,752]},{kind:'flap',bbox:[384,752,918,899]}]),
    drawing([{kind:'drawer',bbox:[325,754,764,880],count:4,repeat:'x'}]),
    drawing([{kind:'flap',bbox:[395,51,862,140]},{kind:'drawer',bbox:[515,643,862,913],count:2,repeat:'y'}],
      [83,62,926,919]),
    drawing([{kind:'drawer',bbox:[405,653,855,892]}],[83,52,927,963]),
    drawing([]),
  ];
  const results=await Promise.all(cases.map(layout=>refineFacadeLayout(layout,pixels,[view],[])));
  const seams=results.map(layout=>layout.blocks[0].observedClosureSeams);
  expect(seams[0]).toEqual([expect.objectContaining({leftMm:441,rightMm:1184,dividerBottomMm:384})]);
  expect(seams[0]![0].frontYmm).toBeCloseTo(446,-1);
  expect(seams.every(result=>JSON.stringify(result)===JSON.stringify(seams[0]))).toBe(true);
});

it('не даёт фасадную отметку по перекрытому шву или при отсутствии опорной линии корпуса',async()=>{
  const annotated=drawing([{kind:'flap',bbox:[384,650,918,752]},{kind:'flap',bbox:[384,752,918,899]}]);
  for(const hidden of ['<rect x="264" y="464" width="91" height="45" fill="#deccae"/>',
    '<rect x="44" y="0" width="148" height="60" fill="#cebda1"/>']){
    const result=await refineFacadeLayout(annotated,await scene(hidden),[view],[]);
    expect(result.blocks[0].observedClosureSeams).toBeUndefined();
  }
});
