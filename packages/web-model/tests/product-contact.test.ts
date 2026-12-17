import {it,expect} from 'vitest';
import {webSpecSchema} from '../src/spec.js';
import {inspectProduct} from '../src/product-tools.js';
import {designProduct} from '../src/product-design.js';
import {rectangle,line} from '../src/contours.js';

function slab(x:number){
  return webSpecSchema.parse({name:'Два щита',version:1,panels:[
    {id:'a',name:'Плоскость',plane:'xy',thickness:18,uSize:400,vSize:210,materialId:'board-oak'},
    {id:'b',name:'Поперечина',plane:'yz',x,thickness:16,uSize:145,vSize:200,materialId:'board-oak'}]});
}
async function inspect(spec:ReturnType<typeof slab>){
  const [msg]=await inspectProduct({kind:'measure',a:'a/panel',b:'b/panel'},spec);
  if(!('text' in msg)||!msg.text)throw Error('Нет измерения');
  return JSON.parse(msg.text);
}
it('различает зазор, контакт и пересечение панелей по выгруженной геометрии',async()=>{
  const joint=await inspect(slab(391.5));
  expect(joint.boundsOverlapMm).toEqual([8.5,145,18]);
  expect(joint.intersectionMm3).toBeCloseTo(8.5*145*18,0);
  expect(joint.gapMm).toBe(0);
  const contact=await inspect(slab(400));
  expect(contact.gapMm).toBe(0);expect(contact.intersectionMm3).toBe(0);
  const separated=await inspect(slab(402.3));
  expect(separated.gapMm).toBe(2.3);expect(separated.intersectionMm3).toBe(0);
});
it('вложение в сквозное окно не превращает пересечение габаритов в столкновение материала',async()=>{
  const spec=webSpecSchema.parse({version:1,name:'Вставка',panels:[
    {id:'a',name:'Рамка',plane:'xy',thickness:16,uSize:600,vSize:600,materialId:'board-oak',
      outline:'custom',contours:[rectangle(600,600),rectangle(400,400).reverse().map(({start,end})=>
        line([100+end[0],100+end[1]],[100+start[0],100+start[1]]))]},
    {id:'b',name:'Деталь',plane:'xy',x:200,y:210,thickness:16,uSize:150,vSize:200,materialId:'board-oak'}]});
  const result=await inspect(spec);
  expect(result.boundsOverlapMm).toEqual([150,200,16]);
  expect(result.intersectionMm3).toBe(0);
});
it('после отказа сообщает фактические границы обеих деталей и величину пересечения',async()=>{
  const messages:string[]=[];
  const answer=await designProduct({previous:{turns:[]},instruction:'Собрать два щита',signal:new AbortController().signal,references:[]},
    async call=>{messages.push(JSON.stringify(call.messages));return {role:'assistant',content:JSON.stringify({
      kind:'design',message:'Щиты',spec:slab(messages.length===1?391.5:400),
    })}});
  expect(answer.kind).toBe('designed');expect(messages).toHaveLength(2);
  expect(messages[1]).toContain('8.5 × 145 × 18 мм');
  expect(messages[1]).toContain('мм³');
  expect(messages[1]).toContain('a/panel [0,0,0]–[400,210,18]');
  expect(messages[1]).toContain('b/panel [391.5,0,0]–[407.5,145,200]');
});
