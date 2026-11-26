import sharp from 'sharp';
import { expect, it } from 'vitest';
import { calibrateCabinetPhoto } from '../src/photo-cabinet-frame.js';
import type { PhotoDimensionPerception } from '../src/photo-dimension-perception.js';

const size={width:480,height:640};
const observation:Extract<PhotoDimensionPerception,{kind:'cabinet'}>={
  kind:'cabinet',subject:'Шкаф',sources:[{image:1,role:'appearance'}],
  overview:{image:1,pose:'front',framing:'side-cropped',quad:[[0,26],[310,26],[310,590],[0,590]]},
  cabinet:{faces:[{kind:'door',bbox:[0,26,155,590]},{kind:'door',bbox:[155,26,310,590]}]},
  productEdges:[{axis:'height',from:[305,26],to:[305,590],image:1,projection:'front-parallel',valueMm:2100,quote:'2100 мм'}],
};

async function picture(showCabinet=true){
  const bytes=Buffer.alloc(size.width*size.height*3,230);
  const fill=(x0:number,y0:number,x1:number,y1:number,color:number)=>{
    for(let y=y0;y<y1;y++)bytes.fill(color,3*(y*size.width+x0),3*(y*size.width+x1));
  };
  if(showCabinet){
    fill(0,25,330,555,165);
    fill(154,25,157,555,85);
    fill(0,160,330,163,92);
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
