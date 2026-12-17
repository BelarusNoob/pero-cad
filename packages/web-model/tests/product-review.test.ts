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
it('без исходных изображений отделяет снимок CAD от исходников и повторяет ошибочную нумерацию один раз',async()=>{
  const {reviewProduct}=await import('../src/product-review.js');
  const wrong={role:'assistant' as const,content:JSON.stringify({...yes,compared:[1]})};
  const correct={...yes,compared:[]};
  const task={...input,instruction:'Две распашные двери',references:[]};
  const ask=vi.fn<typeof callModel>().mockResolvedValueOnce(wrong)
    .mockResolvedValueOnce({role:'assistant',content:JSON.stringify(correct)});
  expect(await reviewProduct(task,ask)).toEqual(correct);
  expect(ask).toHaveBeenCalledTimes(2);
  const prompts=ask.mock.calls.map(([call])=>JSON.stringify(call.messages));
  expect(prompts[0]).toContain('compared=[]');
  expect(prompts[1]).toContain('Повтори сверку');
  expect(prompts[1]).not.toContain('Две двери совпадают');
  expect(prompts[1].match(/data:image/g)).toHaveLength(1);
  const repeated=vi.fn<typeof callModel>().mockResolvedValue(wrong);
  const uncertain=await reviewProduct(task,repeated);
  expect(repeated).toHaveBeenCalledTimes(2);
  expect(uncertain.verdict).toBe('uncertain');
  expect(uncertain.observations.join(' ')).toMatch(/текст/iu);
});
it('при сохранении ошибочной нумерации у провайдера не теряет настоящий отрицательный вердикт повторной сверки',async()=>{
  const {reviewProduct}=await import('../src/product-review.js');
  const ask=vi.fn<typeof callModel>().mockImplementationOnce(async call=>{
    expect(call.outputValidator!.validate({role:'assistant',content:JSON.stringify({...yes,compared:[1]})})).toBe(false);
    throw Object.assign(new Error('Ошибка сверки'),{code:'MODEL_INVALID'});
  }).mockResolvedValueOnce({role:'assistant',content:JSON.stringify({...yes,compared:[],verdict:'different',differences:['Лишняя полка']})});
  expect(await reviewProduct({...input,references:[]},ask)).toMatchObject({verdict:'different',differences:['Лишняя полка']});
});
it('не повторяет отменённую проверку или исчерпание квоты',async()=>{
  const {reviewProduct}=await import('../src/product-review.js');
  const quota=vi.fn<typeof callModel>().mockRejectedValue(Object.assign(new Error('Квота'),{code:'PROVIDER_RATE_LIMIT'}));
  await expect(reviewProduct({...input,references:[]},quota)).rejects.toMatchObject({code:'PROVIDER_RATE_LIMIT'});
  expect(quota).toHaveBeenCalledTimes(1);
});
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
