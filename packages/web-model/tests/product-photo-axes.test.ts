import {it,expect} from 'vitest';
import sharp from 'sharp';
import {webSpecSchema} from '../src/spec.js';
import {compileScene} from '../src/scene.js';
import {makeGlb} from '../src/glb.js';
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

it('показывает измерения наблюдателю и не засчитывает ответ о совпадении при несовпадении направления и числа элементов',async()=>{
  const png=await input();
  const task={instruction:'Собрать по фотографии',references:[{png,page:1,labels:[]}],signal:new AbortController().signal};
  const data={layout:'Перпендикулярные секции',sources:[1],parts:[{name:'Модуль',shape:'Корпус',position:'Слева',finish:'Дерево'}],
    counts:{doors:2,drawers:1},lowerSurface:'fronts',frame:[{from:'пята',to:'узел',direction:'inclined',shape:'раскос'}],joints:[],unknowns:[]};
  let prompt='';
  const observation=await review.observeProduct(task,async call=>{
    prompt=JSON.stringify(call.messages);return {role:'assistant',content:JSON.stringify(data)};
  });
  expect(prompt.includes('crosswise')).toBe(true);
  expect(observation?.axes?.relation).toBe('crosswise');
  const scene=compileScene(webSpecSchema.parse({name:'Два узла',version:1,
    panels:[{id:'p',name:'Верх',role:'countertop',plane:'xz',uSize:1850,vSize:690,thickness:22,y:730,materialId:'board-oak'}],
    modules:[{id:'m',name:'Секция',width:530,height:730,depth:420,x:700,z:0,doors:1}]}));
  const positive=async()=>({role:'assistant' as const,content:JSON.stringify({verdict:'match',compared:[1],
    observations:['Совпадает'],differences:[]})});
  const result=await review.reviewProduct({...task,scene,glb:makeGlb(scene),observation},positive);
  expect(result.verdict).toBe('different');
  for(const field of [/ориентац/iu,/створк/iu,/ящик/iu,/наклон/iu])expect(result.differences.join(' ')).toMatch(field);
  const changed=await review.reviewProduct({...task,instruction:'Покрась одну дверь в белый.',scene,glb:makeGlb(scene),observation},positive);
  expect(changed.verdict).toBe('different');
  expect(changed.differences.join(' ')).toMatch(/створк/iu);
  for(const instruction of ['Ничего не переставляй, только измени цвет.','Поверни только ручку тумбы.',
    'Не нужно поворачивать секцию.','Поверни полку внутри корпуса.']){
    const r=await review.reviewProduct({...task,instruction,scene,glb:makeGlb(scene),observation},positive);
    expect(r.differences.join(' ')).toMatch(/ориентац/iu);
  }
  const side={...observation!,lowerSurface:'side' as const,counts:{doors:2,drawers:0},frame:[]};
  const edited=await review.reviewProduct({...task,instruction:'Сделай одну дверь вместо двух.',scene,glb:makeGlb(scene),observation:side},positive);
  expect(edited.verdict).toBe('match');
  const unknown=await review.reviewProduct({...task,scene,glb:makeGlb(scene),observation:{...side,counts:{},lowerSurface:'unknown'}},positive);
  expect(unknown.verdict).toBe('uncertain');
});

it('не переносит выводы о параллельности при явной просьбе изменить планировку',async()=>{
  const png=await input(),source={instruction:'Поверни секции по сравнению с фото',signal:new AbortController().signal,references:[{png,page:1,labels:[]}]};
  const data={layout:'Две секции',sources:[1],parts:[{name:'Модуль',shape:'Плита',position:'У стены',finish:'МДФ'}],frame:[],joints:[],unknowns:[]};
  const answer=await review.observeProduct(source,async()=>({role:'assistant',content:JSON.stringify(data)}));
  expect(answer?.axes).toBeUndefined();
  expect(answer?.layout).toBe(data.layout);
});
