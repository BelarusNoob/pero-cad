import sharp from 'sharp';
import { expect,it } from 'vitest';
import { squareProfiledReturns } from '../src/casework-corner-crease.js';

const w=320,h=225, corner=98;
const body=[29*1000/w,61*1000/h,284*1000/w,194*1000/h] as const;
const face:[number,number][]=[[94,102],[284,66],[284,153],[94,190]];

async function image(round:boolean,straightTop=false) {
  const data=Buffer.alloc(w*h,235);
  for(let y=0;y<h;y++)for(let x=29;x<285;x++){
    const angle = x < corner && !straightTop ? .34 : -.19;
    const upper=100+angle*(x-corner);
    if(y<upper||y>=upper+90)continue;
    data[y*w+x]=round ? 155-Math.round(32*Math.max(0,Math.min(1,(x-corner+11)/22))) : x<corner?155:123;
  }
  return sharp(data,{raw:{width:w,height:h,channels:1}}).png().toBuffer();
}

it('подтверждает прямой стык боковины только по узкому ребру и двум сходящимся верхним граням',async()=>{
  expect(await squareProfiledReturns(await image(false),body,face,{width:w,height:h})).toEqual(['left']);
  expect(await squareProfiledReturns(await image(true),body,face,{width:w,height:h})).toEqual([]);
  expect(await squareProfiledReturns(await image(false,true),body,face,{width:w,height:h})).toEqual([]);
});
