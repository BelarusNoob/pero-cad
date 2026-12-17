import {it,expect} from 'vitest';
import {webSpecSchema} from '../src/spec.js';
import {compileScene} from '../src/scene.js';
import {checkProduct} from '../src/product-checks.js';
import {reviewProduct} from '../src/product-review.js';
import {makeGlb} from '../src/glb.js';

const layout=(crosspiece:boolean,flush=false)=>webSpecSchema.parse({name:'Два соединяемых узла',version:1,
  modules:[{id:'unit',name:'Секция',width:420,height:570,depth:360,x:650,z:200,doors:1}],
  panels:[{id:'top',name:'Верх',role:'countertop',plane:'xz',x:0,y:740,z:0,
    uSize:1130,vSize:620,thickness:22,materialId:'board-oak'},
    {id:'left',name:'Опора',role:'side',plane:'yz',x:0,y:0,z:100,
      uSize:740,vSize:380,thickness:16,materialId:'board-oak'},
    ...crosspiece?[{id:'rib',name:'Связь',role:'side',plane:'xy',x:16,y:420,z:flush?260:184,
      uSize:flush?634:650,vSize:320,thickness:16,materialId:'board-oak'}]:[]]});

it('дверца не подтверждает соединение двух неподвижных частей изделия',()=>{
  const spec=layout(true),scene=compileScene(spec);
  const check=checkProduct(spec,scene);
  expect(check.modelStatus).toBe('review');
  expect(check.separation).toMatchObject({groups:2,minGapMm:18});
  expect(check.review.join(' ')).toMatch(/неподвижн/iu);
  expect(check.blocking).toEqual([]);
  expect(check.separation?.parts).not.toContain('unit/door-0');
});
it('снимает замечание, если связь действительно доходит до неподвижной боковины',()=>{
  const spec=layout(true,true),report=checkProduct(spec,compileScene(spec));
  expect(report.separation).toBeUndefined();
  expect(report.modelStatus).toBe('checked');
});
it('показывает фактический разрыв и передаёт его для визуальной проверки без запрета отдельных предметов',async()=>{
  const spec=layout(false),scene=compileScene(spec),report=checkProduct(spec,scene);
  expect(report.separation).toMatchObject({groups:2,minGapMm:170});
  expect(report.blocking).toEqual([]);
  let body='';
  await reviewProduct({scene,glb:makeGlb(scene),instruction:'Две отдельные секции',references:[],
    separation:report.separation,signal:new AbortController().signal},async call=>{
    body=JSON.stringify(call.messages);
    return {role:'assistant',content:JSON.stringify({verdict:'match',compared:[],observations:['Две части'],differences:[]})};
  });
  expect(body).toMatch(/неподвижн/iu);
  expect(body).toContain('170');
});
it('не принимает касание по одному ребру за площадку опоры',()=>{
  const spec=webSpecSchema.parse({name:'Скользящее касание',version:1,panels:[
    {id:'a',name:'Верх',plane:'xz',x:0,y:400,uSize:600,vSize:440,thickness:20,materialId:'board-oak'},
    {id:'b',name:'Опора',plane:'yz',x:600,y:0,uSize:400,vSize:440,thickness:16,materialId:'board-oak'}]});
  expect(checkProduct(spec,compileScene(spec)).separation).toMatchObject({groups:2,minGapMm:0});
});
