import {it,expect,vi} from 'vitest';
import {webSpecSchema} from '../src/spec.js';
import {designProduct} from '../src/product-design.js';
import type {callModel} from '../src/go.js';
const panels=Array.from({length:97},(_,n)=>({id:'slat-'+n,name:'Элемент '+n,x:n*32,y:0,z:0,
  plane:'xy',uSize:20,vSize:750,thickness:18,materialId:'board-oak'}));
const spec=webSpecSchema.parse({name:'Декоративная вставка',version:1,panels});
const source={instruction:'Сдвинь вставки в глубину, крайние сохрани.',previous:{spec,turns:[]},
  references:[],signal:new AbortController().signal};
const ids=panels.slice(1,-1).map(p=>p.id);
function ask(operations:unknown[]){
  const content=JSON.stringify({kind:'edit',message:'Сдвиг',operations});
  return vi.fn<typeof callModel>().mockResolvedValue({role:'assistant',content});
}
const compact=(list:string[])=>({action:'setParameters',target:{kind:'panel',ids:list},params:{z:12}});
it('атомарно меняет выбранные детали и сохраняет соседние и исходную редакцию',async()=>{
  for(const operations of [[compact(ids)],ids.map(id=>({action:'setParameters',target:{kind:'panel',id},params:{z:12}}))]){
    const model=ask(operations);
    const result=await designProduct(source,model);
    if(result.kind!=='designed')throw Error('Не применена групповая правка');
    expect(model).toHaveBeenCalledTimes(1);
    expect(result.scene.panels.filter(p=>p.min[2]===12)).toHaveLength(ids.length);
    expect(result.scene.panels.filter(p=>p.min[2]===0).map(p=>p.id)).toEqual(['slat-0/panel','slat-96/panel']);
    expect(result.product.spec!.panels.map(p=>p.id)).toEqual(spec.panels.map(p=>p.id));
    expect(spec.panels.every(p=>p.z===0)).toBe(true);
  }
});
it('при ошибке в последней цели не оставляет частичный результат и не применяет одну правку дважды',async()=>{
  for(const op of [compact([...ids,'missing']),compact([...ids,ids[0]]),compact([])]){
    await expect(designProduct(source,ask([op]))).rejects.toMatchObject({code:'MODEL_INVALID'});
    expect(spec.panels.every(p=>p.z===0)).toBe(true);
  }
});
