import {describe, it, expect} from 'vitest';
import {webSpecSchema} from '../src/spec.js';
import {designProduct} from '../src/product-design.js';

const model=()=>webSpecSchema.parse({name:'Два модуля',version:1,modules:[
  {id:'left',name:'Левый',width:600,height:720,depth:400},
  {id:'right',name:'Правый',width:300,height:720,depth:400,x:600}
]});
const bind=(target:string,source:string,factor=1,offsetMm=0)=>({target,terms:[{source,factor}],offsetMm});

describe('Связанные размеры',()=>{
  it('проверяет полный габарит и не даёт неподтверждённой правке заменить замер',async()=>{
    const {resolveProduct}=await import('../src/product-parameters.js');
    const spec=model();
    expect(()=>resolveProduct({spec,rules:[],instruction:'Ширина 860 мм'})).toThrow(/ширин/iu);
    const first=resolveProduct({spec,rules:[],instruction:'Ширина 900 мм'});
    expect(first.parameters['overall.width'].value).toBe(900);
    spec.modules.pop();
    expect(()=>resolveProduct({spec,rules:[],instruction:'По чертежу',labels:['Ширина 825 мм']})).toThrow(/ширин/iu);
    const saved=resolveProduct({spec,rules:[],instruction:'Ширина 600 мм'});
    spec.modules[0].width=650;
    expect(()=>resolveProduct({spec,rules:[],instruction:'Добавь полку',previous:saved.parameters})).toThrow(/ширин/iu);
    expect(resolveProduct({spec,rules:[],instruction:'Ширина 650 мм',previous:saved.parameters}).parameters['overall.width'].value)
      .toBe(650);
  });
  it('пересчитывает цепочку независимо от порядка, округляет один раз на параметр и сохраняет исходник',async()=>{
    const {resolveProduct}=await import('../src/product-parameters.js');
    const spec=model();
    spec.modules[0].width=721.1;
    const result=resolveProduct({spec,rules:[bind('right.x','left.width'),bind('right.width','right.x',.5,-1)],instruction:''});
    expect(result.spec.modules[1]).toMatchObject({width:359.6,x:721.1});
    expect(result.parameters['right.width']).toMatchObject({source:'calculated',value:359.6});
    expect(result.spec.modules[0].id).toBe('left');
    expect(spec.modules[1].width).toBe(300);
  });
  it('блокирует циклы, неизвестные поля, дублирующие правила и неверный размер',async()=>{
    const {resolveProduct}=await import('../src/product-parameters.js');
    const rule=bind('right.width','left.width');
    for (const rules of [[rule,bind('left.width','right.width')],[rule,rule],[bind('right.width','unknown.height')],
      [bind('right.name','left.height')],[bind('right.width','left.height',-1)]])
      expect(()=>resolveProduct({spec:model(),rules,instruction:''})).toThrow();
  });
  it('сохраняет подтверждения для неизменённых габаритов и не подтверждает неподписанные параметры',async()=>{
    const {resolveProduct}=await import('../src/product-parameters.js');
    const spec=model();spec.modules.pop();
    const first=resolveProduct({spec,rules:[],instruction:'Ширина 600 мм, высота 720 мм'});
    expect(first.parameters['left.width'].source).toBe('confirmed');
    expect(first.parameters['left.depth'].source).toBe('assumed');
    const next=resolveProduct({spec,rules:[],instruction:'Глубина 400 мм',previous:first.parameters});
    expect(next.parameters['left.width'].source).toBe('confirmed');
    expect(next.parameters['left.depth'].source).toBe('confirmed');
    expect(()=>resolveProduct({spec,rules:[],instruction:'Ширина 700 мм'})).toThrow(/ширин/iu);
  });
  it('при одном неподписанном фото требует замеры до сборки даже при готовом ответе модели',async()=>{
    const spec=model();spec.modules.pop();
    const result=await designProduct({instruction:'Сделай по фото',previous:{turns:[]},
      signal:new AbortController().signal,references:[{png:Buffer.of(1),page:1,labels:[]}]},
      async()=>({role:'assistant',content:JSON.stringify({kind:'design',message:'Готово',spec})}));
    expect(result).toMatchObject({kind:'clarify',questions:[{unit:'mm'},{unit:'mm'},{unit:'mm'}]});
  });
});
