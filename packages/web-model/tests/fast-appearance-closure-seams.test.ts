import { expect, it } from 'vitest';
import { readPhotoClosureSeam } from '../src/fast-appearance-closure-seams.js';

const width=210,height=192;
const bus={left:36,right:162,expected:98,upper:[34,30,165,89] as [number,number,number,number],
  lower:[35,92,164,160] as [number,number,number,number]};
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
