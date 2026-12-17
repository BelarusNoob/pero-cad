import {it,expect} from 'vitest';
import sharp from 'sharp';
import {webSpecSchema} from '../src/spec.js';
import {compileScene} from '../src/scene.js';
import * as review from '../src/product-review.js';

async function input(mirror=false){
 const image='<svg xmlns="http://www.w3.org/2000/svg" width="840" height="550"><rect width="840" height="550" fill="white"/>'+
 '<g transform="'+(mirror?'translate(840,0) scale(-1,1)':'')+'">'+
 '<polygon points="70,141 510,80 704,130 219,190" fill="#624430"/>'+
 '<polygon points="490,152 693,140 801,163 801,410 710,449 490,379" fill="#353535"/>'+
 '<polygon points="560,167 632,169 632,423 560,400" fill="#070707"/>'+
 '<polygon points="710,156 801,163 801,410 710,449" fill="#141414"/>'+
 '<path d="M170,176L160,460" stroke="#333" stroke-width="12"/></g></svg>';
 return sharp(Buffer.from(image)).png().toBuffer();
}
it('сопоставляет направления верхнего и нижнего поясов, включая зеркальный вид',async()=>{
 for(const mirrored of [true,false]){
  const hint=await review.measurePhotoAxes(await input(mirrored));
  expect(hint?.relation).toBe('crosswise');
  expect(Math.sign(hint!.upper.angle)).not.toBe(Math.sign(hint!.lower.angle));
  expect(hint!.divisions.length).toBeGreaterThanOrEqual(2);
 }
});
it('не придумывает ориентацию пустого кадра или фронтальной проекции',async()=>{
 expect(await review.measurePhotoAxes(Buffer.of(0))).toBeUndefined();
 expect(await review.measurePhotoAxes(await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="white"/><rect x="70" y="70" width="500" height="300" fill="#222"/></svg>')).png().toBuffer())).toBeUndefined();
});
it('сопоставляет рамки открывающихся фасадов и опоры с измеренными направлениями',async()=>{
 const evidence=await review.measurePhotoAxes(await input());
 const make=(yaw:number)=>compileScene(webSpecSchema.parse({name:'Два узла',version:1,
   panels:[{id:'p',name:'Верх',role:'countertop',plane:'xz',uSize:1500,vSize:690,thickness:22,y:730,materialId:'board-oak'}],
   modules:[{id:'m',name:'Секция',width:530,height:730,depth:420,x:700,z:550,doors:1,yaw}]}));
 expect(review.photoAxisConflict(make(0),evidence)).toMatch(/ориентац|направлен/iu);
 expect(review.photoAxisConflict(make(90),evidence)).toBeUndefined();
 expect(review.photoAxisConflict(make(270),evidence)).toBeUndefined();
});
