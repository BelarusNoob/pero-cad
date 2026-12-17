import {it,expect,vi} from 'vitest';
import {compileScene} from '../src/scene.js';
import {webSpecSchema} from '../src/spec.js';
import {makeGlb} from '../src/glb.js';
import {reviewProduct} from '../src/product-review.js';
import {designProduct} from '../src/product-design.js';
import type {callModel} from '../src/go.js';
import * as review from '../src/product-review.js';
const source={references:[{png:Buffer.of(1),page:1,labels:[]}],instruction:'По фото. Оцени остальные размеры.',signal:new AbortController().signal};
const observation={sources:[1],layout:'Тёмная верхняя плита и наклонная рама',parts:[
  {name:'Опорный узел',shape:'Рама с раскосом',position:'Слева',finish:'Матовый металл'}],
  frame:[{from:'нижняя пята',to:'узел рамы',direction:'inclined',shape:'сужается к полу'}],
  joints:['Верх опирается на ветви'],unknowns:['Точная толщина профиля не задана']};
const profile={id:'leg',name:'Нога',from:[90,0,180],to:[90,630,360],width:25,depth:18,fromCut:'y',toCut:'y',materialId:'metal-aluminum-graphite'};
const make=(from:number[])=>webSpecSchema.parse({name:'Опора',version:1,profiles:[{...profile,from}]});
const reply=(data:unknown)=>({role:'assistant' as const,content:JSON.stringify(data)});

it('получает независимое описание без подсказки готовой геометрии и сверяет номер каждого листа',async()=>{
  const ask=vi.fn<typeof callModel>().mockResolvedValue(reply(observation));
  expect(await review.observeProduct(source,ask)).toEqual(observation);
  expect(ask.mock.calls[0][0].outputValidator?.operation).toBe('product_observation');
  expect(JSON.stringify(ask.mock.calls[0][0].messages)).not.toContain('Расчётная модель');
  expect(await review.observeProduct(source,async()=>reply({...observation,sources:[1,1]}))).toBeUndefined();
  const skipped=vi.fn<typeof callModel>();
  expect(await review.observeProduct({...source,references:[]},skipped)).toBeUndefined();
  expect(skipped).not.toHaveBeenCalled();
});
it('возвращает проект без наблюдаемого наклонного элемента на исправление до выдачи модели',async()=>{
  const ask=vi.fn<typeof callModel>().mockResolvedValueOnce(reply({kind:'design',message:'Сборка',spec:make([90,0,360])}))
   .mockResolvedValueOnce(reply({kind:'design',message:'Исправлено',spec:make(profile.from)}));
  const result=await designProduct({...source,previous:{turns:[]},observation},ask);
  if(result.kind!=='designed')throw Error('Нет сборки');
  expect(result.product.spec!.profiles![0].from).toEqual(profile.from);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(ask.mock.calls[0][0].messages)).toContain('сужается к полу');
  expect(JSON.stringify(ask.mock.calls[1][0].messages)).toContain('наклон');
  expect(result.product.observation).toEqual(observation);
});
it('даёт сверке фактические тела профилей, цвета, разрезы и дополнительные ракурсы в сложной сборке',async()=>{
  const scene=compileScene(make(profile.from));
  const ask=vi.fn<typeof callModel>().mockResolvedValue(reply({verdict:'match',compared:[1],observations:['Наклон есть'],differences:[]}));
  await reviewProduct({...source,scene,glb:makeGlb(scene),observation},ask);
  const input=JSON.stringify(ask.mock.calls[0][0].messages);
  expect(input).toContain('leg/solid');expect(input).toContain(scene.materials[0].color);
  expect(input).toContain('сужается к полу');
  expect(input.match(/data:image/g)).toHaveLength(3);
});
it('не блокирует намеренное изменение угла опор относительно фотографии',async()=>{
  const ask=vi.fn<typeof callModel>().mockResolvedValue(reply({kind:'design',
    message:'По просьбе сотрудника опоры вертикальные',spec:make([90,0,360])}));
  const result=await designProduct({...source,previous:{turns:[]},observation,
    instruction:'Оцени размеры по фото, но опору сделай вертикальной.'},ask);
  if(result.kind!=='designed')throw Error('Не учтено изменение');
  expect(result.product.spec!.profiles![0].from).toEqual([90,0,360]);
  expect(ask.mock.calls.length).toBeLessThanOrEqual(2);
});
it('не выдаёт неудачную сверку за доступное к применению предложение и не расходует квоту без прогресса',()=>{
  const different={verdict:'different' as const,compared:[1],differences:['Опора отличается'],observations:['Число ветвей неверно']};
  expect(review.repairAction(different,undefined)).toBe('retry');
  expect(review.repairAction(different,{...different,differences:['Опора отличается','Материал неверный']})).toBe('retry');
  expect(review.repairAction(different,{...different,differences:['Осталась ошибка']})).toBe('clarify');
  expect(review.repairAction({...different,verdict:'match',differences:[]},different)).toBe('ready');
  expect(review.reviewQuestion(different).message).toContain('Опора отличается');
});
