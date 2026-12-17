import {expect, it, vi} from 'vitest';
import {designProduct} from '../src/product-design.js';
import type {callModel} from '../src/go.js';
const source={previous:{turns:[]},references:[],instruction:'Сделай тумбу 600 × 720 × 365 мм с полкой.',signal:new AbortController().signal};
const cabinet={kind:'design',message:'Тумба',spec:{version:1,name:'Тумба',modules:[
  {id:'base',name:'Тумба',width:600,height:720,depth:365,shelves:1}
]}};
const response=(obj:unknown)=>({role:'assistant' as const,content:JSON.stringify(obj)});
it('при ошибке схемы возвращает точный путь и сохраняет исходное задание в следующем запросе',async()=>{
  const broken=structuredClone(cabinet);
  broken.spec.modules[0].shelves=-1;
  const ask=vi.fn<typeof callModel>().mockResolvedValueOnce(response(broken)).mockResolvedValueOnce(response(cabinet));
  const result=await designProduct(source,ask);
  expect(result.kind).toBe('designed');
  const second=ask.mock.calls[1][0];
  expect(JSON.stringify(second.messages)).toContain('spec.modules.0.shelves');
  expect(JSON.stringify(second.messages)).toContain(source.instruction);
  expect(second.session).toBe(ask.mock.calls[0][0].session);
});

it('не продолжает автоматически после ограничения подписки',async()=>{
  const error=Object.assign(new Error('Лимит'),{code:'PROVIDER_RATE_LIMIT'});
  const ask=vi.fn<typeof callModel>().mockRejectedValue(error);
  await expect(designProduct(source,ask)).rejects.toBe(error);
  expect(ask).toHaveBeenCalledTimes(1);
});
