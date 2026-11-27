import sharp from 'sharp';
import { expect, it } from 'vitest';
import { calibrateCabinetPhoto, readVisibleCabinetFrame } from '../src/photo-cabinet-frame.js';
import type { PhotoDimensionPerception } from '../src/photo-dimension-perception.js';
import { proposePhotoEnvelope } from '../src/photo-dimension-scale.js';

const size={width:480,height:640};
const observation:Extract<PhotoDimensionPerception,{kind:'cabinet'}>={
  kind:'cabinet',subject:'Шкаф',sources:[{image:1,role:'appearance'}],
  overview:{image:1,pose:'front',framing:'side-cropped',quad:[[0,26],[310,26],[310,590],[0,590]]},
  cabinet:{faces:[{kind:'door',bbox:[0,26,155,590]},{kind:'door',bbox:[155,26,310,590]}]},
  productEdges:[{axis:'height',from:[305,26],to:[305,590],image:1,projection:'front-parallel',valueMm:2100,quote:'2100 мм'}],
};

async function picture(showCabinet=true,left=0,roomLines=false){
  const bytes=Buffer.alloc(size.width*size.height*3,230);
  const fill=(x0:number,y0:number,x1:number,y1:number,color:number)=>{
    for(let y=y0;y<y1;y++)bytes.fill(color,3*(y*size.width+x0),3*(y*size.width+x1));
  };
  if(showCabinet){
    fill(left,25,330,555,165);
    fill(154,25,157,555,85);
    fill(left,160,330,163,92);
    if(roomLines){
      fill(0,25,left,28,105);
      fill(0,160,left,163,92);
      fill(0,553,left,555,120);
    }
  }
  // A line in the floor covering continues beyond the cabinet.
  fill(0,589,480,591,110);
  return sharp(bytes,{raw:{...size,channels:3}}).png().toBuffer();
}

it('anchors a visible perimeter at the ends of the joints, retaining the cropped flank and signed height',async()=>{
  const result=await calibrateCabinetPhoto(observation,await picture(),size);
  if(result.kind!=='cabinet')throw Error('Ожидался шкаф');
  const [[left],[right],[,floor]]=result.overview.quad;
  expect(left).toBe(0);expect(Math.abs(right-330)).toBeLessThan(6);
  expect(Math.abs(floor-555)).toBeLessThan(6);
  expect(result.overview.framing).toBe('side-cropped');
  expect(result.cabinet!.faces[1].bbox[3]).toBe(floor);
  expect(result.productEdges![0]).toMatchObject({valueMm:2100,to:[305,floor]});
  expect(observation.cabinet!.faces[1].bbox).toEqual([155,26,310,590]);
});

it('keeps the source framing when only a floor line is visible or the view is oblique',async()=>{
  expect(await calibrateCabinetPhoto(observation,await picture(false),size)).toEqual(observation);
  const other={...observation,overview:{...observation.overview,pose:'oblique' as const}};
  expect(await calibrateCabinetPhoto(other,await picture(),size)).toEqual(other);
});

it.each([false,true])('reads a visible cropped flank without absorbing a real margin (mirrored %s)',async mirrored=>{
  const frame=structuredClone(observation);
  frame.overview.framing='full';
  frame.overview.quad=[[18,27],[326,27],[326,558],[18,558]];
  frame.cabinet!.faces=[{kind:'door',bbox:[18,27,154,558]},{kind:'door',bbox:[156,27,326,558]}];
  const reflect=(x:number)=>size.width-1-x;
  if(mirrored){
    const [a,b,c,d]=frame.overview.quad;
    frame.overview.quad=[b,a,d,c].map(([x,y])=>[reflect(x),y]) as typeof frame.overview.quad;
    for(const face of frame.cabinet!.faces){const [l,t,r,b]=face.bbox;face.bbox=[reflect(r),t,reflect(l),b];}
  }
  const image=async (show:boolean,left=0,roomLines=false)=>{
    const bytes=await picture(show,left,roomLines);
    return mirrored?sharp(bytes).flop().png().toBuffer():bytes;
  };
  const useful=await calibrateCabinetPhoto(frame,await image(true),size);
  expect(useful.overview.framing).toBe('side-cropped');
  expect(useful.overview.quad[mirrored?1:0][0]).toBe(mirrored?size.width-1:0);
  const detached=await calibrateCabinetPhoto(frame,await image(true,18),size);
  expect(detached.overview.framing).toBe('full');
  const wall=await calibrateCabinetPhoto(frame,await image(true,18,true),size);
  expect(wall.overview.framing).toBe('full');
  const blank=await calibrateCabinetPhoto(frame,await image(false),size);
  expect(blank.overview.framing).toBe('full');
});

function mistakenCorner(right: number) {
  const result = structuredClone(observation);
  result.overview.quad = [[0,43], [right+14,75], [right+14,570], [0,574]];
  result.cabinet!.faces = [
    {kind:'door',bbox:[0,43,Math.round(right*.31),190]},
    {kind:'door',bbox:[Math.round(right*.31),45,Math.round(right*.61),190]},
    {kind:'door',bbox:[Math.round(right*.61),55,right+14,190]},
    {kind:'door',bbox:[0,190,Math.round(right*.61),574]},
    {kind:'open',bbox:[Math.round(right*.61),193,right+12,390]},
    {kind:'fixed',bbox:[Math.round(right*.61),393,right+13,574]},
  ];
  result.productEdges=[{axis:'height',from:[right,75],to:[right,570],image:1,projection:'front-parallel',valueMm:2100,quote:'2100 мм'}];
  return result;
}

async function contourPicture(right:number, joins=2, tilted=false) {
  const pixels=Buffer.alloc(size.width*size.height*3,232);
  for(let y=0;y<size.height;y++)for(let x=0;x<size.width;x++){
    const skew=tilted?Math.round(31*x/right):0, row=y-skew;
    let value=232;
    if(x>=right&&y>=76&&y<=546)value=207;
    if(x>=right+14&&x<=right+18&&y>=53&&y<=558)value=65;
    if(x<right && row>=42 && row<570){
      value=162;
      if(joins&&Math.abs(x-right*.31)<=1 || joins>1&&Math.abs(x-right*.61)<=1)value=73;
      if(joins&&row>=191&&row<=194 || joins>1&&row>=389&&row<=392)value=75;
      // A vertical reflection crosses the furniture's own joints instead of ending them.
      if(x===right-12 || x===right-11)value=208;
    }
    if(y>=598&&y<601)value=96;
    pixels.fill(value,(y*size.width+x)*3,(y*size.width+x+1)*3);
  }
  return sharp(pixels,{raw:{...size,channels:3}}).png().toBuffer();
}

it.each([294,351])('проверяет спорные углы по физическим стыкам, не принимая молдинг или блик за габарит (%d)',async right=>{
  const input=mistakenCorner(right), photo=await contourPicture(right);
  const settled=await calibrateCabinetPhoto(input,photo,size);
  if(settled.kind!=='cabinet')throw Error('Ожидался шкаф');
  expect(settled).not.toEqual(input);
  const [[left,top],[edge,rightTop],[lowerRight,bottom],[,leftBottom]]=settled.overview.quad;
  expect(left).toBe(0);
  expect(edge).toBe(lowerRight);
  expect(Math.abs(edge-right)).toBeLessThan(6);
  expect(top).toBe(rightTop);
  expect(leftBottom).toBe(bottom);
  expect(Math.abs(top-42)).toBeLessThan(6);
  expect(Math.abs(bottom-570)).toBeLessThan(6);
  expect(settled.overview.framing).toBe('side-cropped');
  expect(settled.productEdges?.[0]).toMatchObject({valueMm:2100,quote:'2100 мм'});
  const signed=proposePhotoEnvelope(settled,{brief:'Ширина шкафа 1145 мм. Высота шкафа 2100 мм.',notes:[],imageSizes:[size]});
  expect(signed.find(group=>group.id==='product')?.dimensions).toEqual(expect.arrayContaining([
    expect.objectContaining({id:'width',valueMm:1145,source:'user'}),expect.objectContaining({id:'height',valueMm:2100,source:'user'}),
  ]));
});

it('оставляет неоднозначную рамку при одиночном стыке и настоящем перспективном наклоне',async()=>{
  const input=mistakenCorner(329);
  expect(await calibrateCabinetPhoto(input,await contourPicture(329,1),size)).toEqual(input);
  expect(await calibrateCabinetPhoto(input,await contourPicture(329,2,true),size)).toEqual(input);
  expect(await calibrateCabinetPhoto(input,await contourPicture(329),size,false)).toEqual(input);
});

it.each([1,1.5])('читает видимый край из исходных пикселей при разном разрешении (%s)', async zoom=>{
  const right=329, input=mistakenCorner(right), original=await contourPicture(right);
  const resized=await sharp(original).resize(size.width*zoom,size.height*zoom).png().toBuffer();
  const view={...input.overview,quad:input.overview.quad.map(([x,y])=>[x*zoom,y*zoom]) as typeof input.overview.quad};
  const evidence=await readVisibleCabinetFrame(resized,view);
  expect(evidence).toMatchObject({clipped:'left',imageSize:{width:size.width*zoom,height:size.height*zoom}});
  expect(evidence?.bounds[0]).toBe(0);
  expect(Math.abs(evidence!.bounds[2]/zoom-right)).toBeLessThan(6);
  expect(await readVisibleCabinetFrame(resized,{...view,pose:'oblique'})).toBeUndefined();
  expect(await readVisibleCabinetFrame(resized,{...view,framing:'full'})).toBeUndefined();
});

it('отличает обрезанную мебель от пустого поля, перспективы и одиночного стыка',async()=>{
  const input=mistakenCorner(329);
  expect(await readVisibleCabinetFrame(await picture(true,18),input.overview)).toBeUndefined();
  expect(await readVisibleCabinetFrame(await contourPicture(329,2,true),input.overview)).toBeUndefined();
  expect(await readVisibleCabinetFrame(await contourPicture(329,1),input.overview)).toBeUndefined();
});
