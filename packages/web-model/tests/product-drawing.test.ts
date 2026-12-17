import {expect,it,vi} from 'vitest';
import {designProduct} from '../src/product-design.js';
import type {callModel,ProviderMessage} from '../src/go.js';
const source={previous:{turns:[]},instruction:'Собери оба блока по чертежу.',signal:new AbortController().signal,
  references:[{page:1,labels:[],png:Buffer.of(1)},{page:1,labels:[],png:Buffer.of(2)}]};
const panel={id:'a',name:'Левый блок',width:715,height:1630,depth:390};
const pair={version:1,name:'Мебель',modules:[panel,{...panel,id:'b',name:'Правый блок',width:615,x:715}]};
const lines=['Левый блок — 715 × 1630 × 390 мм','Правый блок — 615 × 1630 × 390 мм'];
const drawing=lines.map((quote,i)=>({target:pair.modules[i].id,source:2,quote}));
const reply=(data:unknown):ProviderMessage=>({role:'assistant',content:JSON.stringify(data)});
const design={kind:'design',message:'Блоки',spec:pair,drawing};
const mock=()=>vi.fn<typeof callModel>();

it('сверяет независимое чтение каждой строки с адресом блока, не подсказывая числа при повторном чтении',async()=>{
  const ask=mock().mockResolvedValueOnce(reply(design)).mockResolvedValueOnce(reply({lines}));
  const result=await designProduct(source,ask);
  if(result.kind!=='designed')throw Error('Не распознаны подписанные блоки');
  const second=ask.mock.calls[1][0];
  expect(JSON.stringify(second.messages)).not.toContain('1630');
  expect(JSON.stringify(second.messages)).not.toContain('Собери оба блока');
  expect(result.product.parameters?.['b.width']).toMatchObject({source:'confirmed',value:615});
  expect(result.product.parameters?.['a.depth'].basis).toContain('№2');
  expect(result.product.parameters?.['overall.width']).toMatchObject({source:'calculated',value:1330});
  expect(result.product.parameters?.['overall.height'].source).toBe('calculated');
});
it('при несовпадающей строке или неподтверждённом источнике не выдаёт размер блока за известный',async()=>{
  for(const rows of [[lines[0]],['Правая тумба — 715 × 1630 × 390 мм',lines[1]],['Левый блок — 715 × 1630 × 391 мм',lines[1]]]){
    const ask=mock().mockResolvedValueOnce(reply(design)).mockResolvedValue(reply({lines:rows}));
    const result=await designProduct(source,ask);
    expect(result.kind).toBe('clarify');
    if(result.kind==='clarify')expect(result.questions?.[0].question).toMatch(/блок/iu);
  }
});
it('не принимает чужую строку, неверный размер или один и тот же источник за размеры разных блоков',async()=>{
  for(const receipts of [[drawing[1],drawing[0]].map((row,i)=>({...row,target:pair.modules[i].id})),
    drawing.map(row=>({...row,source:12})),[drawing[0],{...drawing[0],target:'b'}]]){
    const ask=mock().mockResolvedValueOnce(reply({...design,drawing:receipts})).mockResolvedValue(reply({lines}));
    expect((await designProduct(source,ask)).kind).toBe('clarify');
  }
});
it('не требует повторного запроса для строк, буквально присутствующих в текстовом слое',async()=>{
  const ask=mock().mockResolvedValue(reply(design));
  const result=await designProduct({...source,references:[source.references[0],{...source.references[1],labels:lines}]},ask);
  expect(result.kind).toBe('designed');expect(ask).toHaveBeenCalledTimes(1);
});

it('не меняет размер блока из проверенной карточки при локальной правке другого свойства',async()=>{
  const ask=mock().mockResolvedValueOnce(reply(design)).mockResolvedValueOnce(reply({lines}));
  const result=await designProduct(source,ask);
  if(result.kind!=='designed')throw Error('Не распознаны подписанные блоки');
  const bad={kind:'edit',message:'Добавил полку',operations:[
    {action:'setParameters',target:{kind:'module',id:'b'},params:{shelves:1,width:614}}]};
  const edit={instruction:'Добавь полку в правый блок.',previous:result.product,references:[],signal:source.signal};
  await expect(designProduct(edit,mock().mockResolvedValue(reply(bad)))).rejects.toThrow(/размер|ширин/iu);
  bad.operations[0].params.width=615;
  const good=await designProduct(edit,mock().mockResolvedValue(reply(bad)));
  if(good.kind!=='designed')throw Error('Не выполнена правка');
  expect(good.product.parameters?.['b.width']).toEqual(result.product.parameters?.['b.width']);
  bad.operations[0].params.width=614;
  const updated=await designProduct({...edit,instruction:'Правый блок — ширина 614 мм. Остальное сохрани.'},
    mock().mockResolvedValue(reply(bad)));
  if(updated.kind!=='designed')throw Error('Не выполнена правка');
  expect(updated.product.parameters?.['b.width']).toMatchObject({value:614,source:'confirmed',basis:'Сообщение пользователя'});
  expect(updated.product.parameters?.['a.width']).toEqual(result.product.parameters?.['a.width']);
  expect(updated.product.parameters?.['overall.width']).toMatchObject({value:1329,source:'calculated'});
  bad.operations[0].params.width=613;
  await expect(designProduct({...edit,previous:updated.product},mock().mockResolvedValue(reply(bad)))).rejects.toThrow();
});

it('не считает размеры разных предметов единым габаритом, сохраняет явный габарит комплекта',async()=>{
  const {userEnvelope}=await import('../src/product-parameters.js');
  expect(userEnvelope('Общий габарит 1350 × 1630 × 390 мм. Блок 715 × 1630 × 390 мм, корпус 615 × 1630 × 390 мм.'))
    .toMatchObject({width:1350,height:1630,depth:390});
});

it('не принимает просьбу не оценивать размеры за разрешение при наличии предмета масштаба',async()=>{
  const ask=mock().mockResolvedValue(reply({kind:'design',message:'Макет',spec:{...pair,modules:[panel]}}));
  const result=await designProduct({...source,instruction:'Используй высоту 1630 мм как ориентир для масштаба. Остальное не оценивай.'},ask);
  expect(result.kind).toBe('clarify');
});

it('заменяет старую подпись при адресном изменении единственного корпуса с сохранённым вложением',async()=>{
  const solo={...pair,modules:[panel]};
  const references=[{...source.references[0],labels:['Размеры 715 × 1630 × 390 мм']}];
  const initial=await designProduct({...source,references},mock().mockResolvedValue(reply({...design,spec:solo,drawing:undefined})));
  if(initial.kind!=='designed')throw Error('Нет изделия');
  const edit={kind:'edit',message:'Изменил ширину',operations:[
    {action:'setParameters',target:{kind:'module',id:'a'},params:{width:725}}]};
  const next=await designProduct({...source,previous:initial.product,instruction:'Левый блок — ширина 725 мм.',references},
    mock().mockResolvedValue(reply(edit)));
  if(next.kind!=='designed')throw Error('Правка отклонена');
  expect(next.product.parameters?.['overall.width']).toMatchObject({value:725,source:'confirmed'});
});

it('отличает запрет материала от запрета оценки',async()=>{
  const ask=mock().mockResolvedValue(reply({kind:'design',message:'Макет',spec:{...pair,modules:[panel]}}));
  const result=await designProduct({...source,instruction:'Не используй МДФ. Оцени остальные размеры по фото.'},ask);
  expect(result.kind).toBe('designed');
});

it('сверяет размерную строку для группы корпусов по общим физическим габаритам и обнаруживает сдвиг',async()=>{
  const quote='Левая секция — 1330 × 1630 × 390 мм';
  const members={...design,drawing:[{target:['a','b'],label:'Левая секция',source:2,quote}]};
  const ask=mock().mockResolvedValueOnce(reply(members)).mockResolvedValueOnce(reply({lines:[quote]}));
  const result=await designProduct(source,ask);
  if(result.kind!=='designed')throw Error('Нет составного блока');
  expect(result.product.parameters?.['block:a.width']).toMatchObject({source:'confirmed',value:1330});
  const change={kind:'edit',message:'Полка',operations:[
    {action:'setParameters',target:{kind:'module',id:'b'},params:{x:720}}]};
  await expect(designProduct({...source,previous:result.product,instruction:'Добавь полку'},
    mock().mockResolvedValue(reply(change)))).rejects.toThrow(/размер/iu);
});

it('не допускает потерю соседнего подтверждённого блока при локальной правке',async()=>{
  const ask=mock().mockResolvedValueOnce(reply(design)).mockResolvedValueOnce(reply({lines}));
  const result=await designProduct(source,ask);
  if(result.kind!=='designed')throw Error('Не распознаны подписанные блоки');
  const response=reply({kind:'edit',message:'Секции',operations:[
    {action:'setParameters',target:{kind:'module',id:'a'},params:{shelves:1}},
    {action:'removeSource',target:{kind:'module',id:'b'},params:{}}]});
  const extra={...source,previous:result.product,instruction:'Добавь полку слева.'};
  await expect(designProduct(extra,mock().mockResolvedValue(response))).rejects.toThrow(/блок/iu);
  const removed=await designProduct({...extra,instruction:'Добавь полку слева. Удали «Правый блок».'},
    mock().mockResolvedValue(response));
  if(removed.kind!=='designed')throw Error('Нельзя удалить блок');
  expect(removed.product.parameters?.['b.width']).toBeUndefined();
});

it('заменяет только указанное ограничение составной секции из двух и сохраняет остальные',async()=>{
  const modules=[...pair.modules,{...panel,id:'c',x:1350},{...panel,id:'d',x:2065}];
  const printed=['Пара 1 — 1330 × 1630 × 390 мм','Пара 2 — 1430 × 1630 × 390 мм'];
  const grouped={...design,spec:{...pair,modules},drawing:printed.map((quote,i)=>({
    source:1,quote,label:'Пара '+(i+1),target:i?['c','d']:['a','b']}))};
  const result=await designProduct(source,mock().mockResolvedValueOnce(reply(grouped)).mockResolvedValueOnce(reply({lines:printed})));
  if(result.kind!=='designed')throw Error('Не распознаны секции');
  const response=reply({kind:'edit',message:'Сузил секцию',operations:[
    {action:'setParameters',target:{kind:'module',id:'b'},params:{width:605}}]});
  const next=await designProduct({...source,previous:result.product,instruction:'Пара 1 — ширина 1320 мм.'},
    mock().mockResolvedValue(response));
  if(next.kind!=='designed')throw Error('Нельзя сузить блок');
  expect(next.product.parameters?.['block:a.width']).toMatchObject({value:1320,source:'confirmed',basis:'Сообщение пользователя'});
  expect(next.product.parameters?.['block:a.height']).toEqual(result.product.parameters?.['block:a.height']);
  expect(next.product.parameters?.['block:c.width']).toEqual(result.product.parameters?.['block:c.width']);
});

it.each(['Длина стола 1600 мм, остальное определи по этому размеру.',
 'Высота шкафа 1630 мм. Все остальное ты должен определить исходя из пропорций.',
 'Длина полки 700 мм. Используй её для масштаба.',
 'Столешница 1600 мм, остальное определи опираясь на этот размер.',
 'На тумбе ваза 20 см в высоту, это ориентир для определения масштаба.'])(
 'уважает явную инструкцию применить масштаб и помечает результат как оценку — %s',async instruction=>{
  const ask=mock().mockResolvedValue(reply({kind:'design',message:'Макет',spec:{...pair,modules:[panel]}}));
  const result=await designProduct({...source,instruction},ask);
  expect(result.kind).toBe('designed');
  if(result.kind==='designed'){
    expect(result.product.parameters?.['overall.depth'].source).toBe('assumed');
    expect(result.product.checks?.modelStatus).toBe('review');
  }
});
it.each(['Не используй вазу 20 см для масштаба.', 'Тумба 1200 мм. Не определяй размеры по пропорциям.',
 'Остальное определи по подписям на чертеже.','Только точные размеры. Высота 1630 мм, остальное по пропорциям.'])(
 'не придумывает разрешение на оценку — %s',async instruction=>{
  const ask=mock().mockResolvedValue(reply({kind:'design',message:'Макет',spec:{...pair,modules:[panel]}}));
  expect((await designProduct({...source,instruction},ask)).kind).toBe('clarify');
});
