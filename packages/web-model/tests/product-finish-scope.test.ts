import {it,expect,vi} from 'vitest';
import {webSpecSchema} from '../src/spec.js';
import {designProduct} from '../src/product-design.js';
import {repairAction,type VisualReview} from '../src/product-review.js';
import {compileScene} from '../src/scene.js';
import type {callModel} from '../src/go.js';

const spec=webSpecSchema.parse({name:'Два фасада',version:1,modules:[
  {id:'book',name:'Шкаф',width:740,height:900,depth:400,drawers:2}
]});
const scene=compileScene(spec);
const [side,other]=scene.panels;
const color='#2d6872';
const source={previous:{spec,turns:[]},references:[],
  instruction:'Поменяй только цвет панели '+side.id+' на '+color+'.',signal:new AbortController().signal};
const paint=(id:string,hex=color)=>({action:'setAppearance',target:{kind:'part',id},params:{color:hex}});
const answer=(...operations:unknown[])=>({role:'assistant' as const,content:JSON.stringify({kind:'edit',message:'Цвет',operations})});
const mismatch:VisualReview={verdict:'different',compared:[1],observations:['Фасады'],differences:['Уточнить оттенок ящиков']};

it('отклоняет лишнюю отделку и подтверждает ровно заданный цвет нужной панели',async()=>{
  const ask=vi.fn<typeof callModel>().mockResolvedValueOnce(answer(paint(side.id),paint(other.id)))
    .mockResolvedValueOnce(answer(paint(side.id,'#111122'))).mockResolvedValueOnce(answer(paint(side.id)));
  const result=await designProduct(source,ask);
  expect(ask).toHaveBeenCalledTimes(3);
  expect(result.kind).toBe('designed');
  if(result.kind!=='designed')throw Error('Ожидалась правка');
  expect(result.finishScope).toBe('exact');
  expect(result.scene.panels.find(p=>p.id===other.id)).toEqual(other);
  expect(result.scene.panels.find(p=>p.id===side.id)?.edges).toEqual(side.edges);
  expect(repairAction(mismatch,undefined,result.finishScope)).toBe('preserve');
  expect(mismatch.verdict).toBe('different');
});

it('не даёт заменить точечную правку списком, текстурой или перестройкой корпуса',async()=>{
  const multiple={...paint(side.id),target:{kind:'part',ids:[side.id,other.id]}};
  const texture={...paint(side.id),params:{color,texture:{image:'none'}}};
  const resize={action:'setParameters',target:{kind:'module',id:'book'},params:{height:910}};
  for(const operation of [multiple,texture,resize,paint(other.id)]){
    const ask=vi.fn<typeof callModel>().mockResolvedValue(answer(operation));
    await expect(designProduct({...source,instruction:'Цвет только у '+side.id+' — '+color+'. Остальное не трогай.'},ask))
      .rejects.toMatchObject({code:'MODEL_INVALID'});
  }
});

it('разрешает совместную правку, но не расширяет её по замечанию проверяющего',async()=>{
  const ask=vi.fn<typeof callModel>().mockResolvedValue(answer(paint(side.id),paint(other.id)));
  const result=await designProduct({...source,instruction:'Перекрась '+side.id+' и '+other.id+' в сине-зелёный.'},ask);
  if(result.kind!=='designed')throw Error('Ожидалась правка');
  expect(result.finishScope).toBe('appearance');
  expect(repairAction(mismatch,undefined,result.finishScope)).toBe('clarify');
  expect(repairAction(mismatch,undefined)).toBe('retry');
});

it('отличает адресата перекраски от явно исключённого соседа',async()=>{
  for(const exception of [other.id+' не трогай','оставь '+other.id+' как есть','кроме '+other.id]){
    const instruction='Перекрась только '+side.id+' в '+color+', '+exception+'.';
    const ask=vi.fn<typeof callModel>().mockResolvedValueOnce(answer(paint(side.id),paint(other.id)))
      .mockResolvedValueOnce(answer(paint(side.id)));
    const result=await designProduct({...source,instruction},ask);
    expect(ask).toHaveBeenCalledTimes(2);
    if(result.kind!=='designed')throw Error('Ожидалась правка');
    expect(result.finishScope).toBe('exact');
    expect(result.scene.panels.find(p=>p.id===other.id)).toEqual(other);
  }
});

it('не расширяет область отделки после ответа на уточнение',async()=>{
  const ask=vi.fn<typeof callModel>().mockResolvedValueOnce(answer(paint(side.id),paint(other.id)))
    .mockResolvedValueOnce(answer(paint(side.id)));
  const result=await designProduct({...source,instruction:'Лучше тёмный',previous:{
    ...source.previous,pendingFinishIds:[side.id],
  }},ask);
  expect(ask).toHaveBeenCalledTimes(2);
  if(result.kind!=='designed')throw Error('Ожидалась правка');
  expect(result.finishScope).toBe('appearance');
  expect(result.finishIds).toEqual([side.id]);
  expect(result.product.pendingFinishIds).toBeUndefined();
});

it('уточняет неоднозначное исключение без самовольной перекраски',async()=>{
  const ask=vi.fn<typeof callModel>().mockResolvedValue(answer(paint(side.id),paint(other.id)));
  const result=await designProduct({...source,instruction:'Поменяй только цвет '+side.id+' и '+other.id+' не меняй.'},ask);
  expect(result.kind).toBe('clarify');
  if(result.kind!=='clarify')throw Error('Ожидался вопрос');
  const more='Поменяй только цвет '+side.id+' и '+other.id+' не меняй.\n'+result.message+' — Только '+side.id;
  const next=await designProduct({...source,instruction:more},vi.fn<typeof callModel>().mockResolvedValue(answer(paint(side.id))));
  expect(next.kind).toBe('designed');
  const list=more+'\n'+other.id;
  const choose=vi.fn<typeof callModel>().mockResolvedValueOnce(answer(paint(side.id)))
    .mockResolvedValueOnce(answer(paint(side.id),paint(other.id)));
  const both=await designProduct({...source,instruction:list},choose);
  expect(choose).toHaveBeenCalledTimes(2);
  expect(both.kind==='designed'&&both.finishIds).toEqual([side.id,other.id]);
});

it('не ограничивает другие виды правок и коррекцию первого построения',async()=>{
  const resize={action:'setParameters',target:{kind:'module',id:'book'},params:{height:910}};
  const ask=vi.fn<typeof callModel>().mockResolvedValue(answer(resize,paint(side.id)));
  const result=await designProduct({...source,instruction:'Поменяй высоту корпуса на 910 мм и цвет '+side.id+' на '+color},ask);
  if(result.kind!=='designed')throw Error('Ожидалась правка');
  expect(result.finishScope).toBeUndefined();
  expect(result.scene.bounds.max[1]).toBe(910);
  const auto=await designProduct({...source,instruction:'Построй шкаф.',differences:['Светлее фото']},
    vi.fn<typeof callModel>().mockResolvedValue(answer(paint(side.id))));
  expect(auto.kind==='designed'&&auto.finishScope).toBeUndefined();
});
