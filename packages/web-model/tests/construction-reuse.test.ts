import {it,expect} from 'vitest';
import type {ConstructionCard} from '../src/construction-search.js';
import {compileScene} from '../src/scene.js';

const side=(x:number)=>({min:[x,0,0],max:[x+18,720,400],thickness:18,stock:'ЛДСП',role:'Боковина',rectangular:true,edges:1,cuts:0});
const source:ConstructionCard={id:'a'.repeat(20),source:'b'.repeat(20),kind:'b3d',family:'Шкаф',scope:'assembly',
  width:600,height:720,depth:400,examples:3,completed:true,materialized:true,coverage:'partial',materials:['ЛДСП'],
  tags:['Боковина'],pattern:'e'.repeat(20),boxes:[side(0),side(582),{...side(0),role:'Полка',min:[18,351,0],max:[582,369,400]}]};

it('пересчитывает пролёт полки, сохраняя стыки, толщину плиты и исходную модель',async()=>{
  const {reuseConstruction}=await import('../src/construction-reuse.js');
  const actual=reuseConstruction({turns:[]},source,{width:800,height:920,depth:510});
  expect(actual.scene.bounds).toEqual({min:[0,0,0],max:[800,920,510]});
  expect(actual.scene.panels.find(p=>p.role==='shelf')).toMatchObject({min:[18,451,0],max:[782,469,510]});
  expect(actual.product.turns[0].reply).toContain('Шкаф');
  expect(actual.product.sources?.[0].card).toBe(source.id);
  const updated=reuseConstruction(actual.product,source,{width:600,height:720,depth:400});
  expect(compileScene(updated.product.spec!).panels.slice(0,3)).toEqual(actual.scene.panels);
  expect(updated.scene.bounds.max[0]).toBe(1400);
  expect(source.boxes[1].min[0]).toBe(582);
});
it('блокирует сжатие до нуля, неподтверждённую форму, пересечение и висящую деталь',async()=>{
  const {reuseConstruction}=await import('../src/construction-reuse.js');
  for(const x of [{...source,completed:false},{...source,materialized:false},{...source,kind:'skp' as const},
    {...source,boxes:[...source.boxes,side(500)]},{...source,boxes:[side(0),side(582)]},
    {...source,boxes:source.boxes.map(b=>({...b,cuts:1}))}])
    expect(()=>reuseConstruction({turns:[]},x,source)).toThrow();
  expect(()=>reuseConstruction({turns:[]},source,{...source,width:36})).toThrow();
});
