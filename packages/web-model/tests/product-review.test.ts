import {expect, it, vi} from 'vitest';
import {webSpecSchema} from '../src/spec.js';
import {compileScene} from '../src/scene.js';
import {makeGlb} from '../src/glb.js';
import type {callModel} from '../src/go.js';
const spec=webSpecSchema.parse({name:'Шкаф',version:1,modules:[
  {id:'m',name:'Шкаф',width:600,height:720,depth:400,shelves:1,doors:2}]});
const scene=compileScene(spec);
const input={instruction:'Сравнить с чертежом',scene,glb:makeGlb(scene),signal:new AbortController().signal,
  references:[1,2].map(page=>({page,labels:[],png:Buffer.of(page)}))};
const yes={verdict:'match',compared:[1,2],observations:['Две двери совпадают'],differences:[]};
it('отправляет исходные виды и контрольное изображение, требует проверки каждого файла',async()=>{
  const {reviewProduct}=await import('../src/product-review.js');
  const ask=vi.fn<typeof callModel>().mockResolvedValue({role:'assistant',content:JSON.stringify(yes)});
  expect(await reviewProduct(input,ask)).toMatchObject(yes);
  const call=ask.mock.calls[0][0];
  expect(call.stage).toBe('review');
  expect(JSON.stringify(call.messages).match(/data:image/g)).toHaveLength(3);
  for(const invalid of [{...yes,compared:[1]},{...yes,compared:[1,1]},{...yes,differences:['Не хватает ящика']}]) {
    const result=await reviewProduct(input,async()=>({role:'assistant',content:JSON.stringify(invalid)}));
    expect(result.verdict).toBe('uncertain');
  }
});
it('не принимает ответ об исправлении без найденного расхождения и не скрывает отмену',async()=>{
  const {reviewProduct}=await import('../src/product-review.js');
  const review=await reviewProduct(input,async()=>({role:'assistant',content:JSON.stringify({...yes,verdict:'different'})}));
  expect(review.verdict).toBe('uncertain');
  const cancelled=AbortSignal.abort();
  await expect(reviewProduct({...input,signal:cancelled},vi.fn())).rejects.toMatchObject({name:'AbortError'});
});
