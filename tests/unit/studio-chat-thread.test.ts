import { describe,expect,it } from 'vitest';
import { conversation } from '../../apps/frontend/src/live/ChatThread.js';
import type { EventRow } from '../../apps/frontend/src/live/types.js';

function journal(...rows:Omit<EventRow,'seq'|'at'>[]) {
  return conversation(rows.map((row,i)=>({...row,seq:i+1,at:'2026-12-29T13:00:00Z'})));
}
const input=(id:string,baseRevisionId?:string,photo=false,mode:'now'|'queue'='now')=>({
  kind:'input' as const,id,mode,baseRevisionId,
  input:photo?{images:[{index:0,mimeType:'image/jpeg'}]}:{text:'Другой вариант'},
});
const start=(id:string)=>({kind:'start' as const,id,jobId:id});
const end=(id:string,revisionId:string)=>({
  kind:'end' as const,jobId:id,revisionId,status:'completed' as const,
});
const ask=(jobId:string,revisionId?:string)=>({
  kind:'end' as const,jobId,revisionId,status:'questions' as const,
  questions:[{question:'Эта полка?',imageIndex:0}],
});
const history=[input('first',undefined,true),start('first'),end('first','A'),
  input('second',undefined,true),start('second'),end('second','B')];

const saved=(jobId:string,revisionId='A')=>({...end(jobId,revisionId),hasAssembly:true});
const inspect=(jobId:string,ok=true)=>({kind:'progress' as const,jobId,activity:{
  type:'tool_end' as const,id:'measure-'+jobId,tool:'inspect_runner_mounts',ok,
}});
const revisit=(jobId:string,assemblyJobId='first')=>({...end(jobId,'A'),assemblyJobId,hasAssembly:false});

it('при повторном осмотре передаёт исходный вариант сборки без новой редакции и обновляет только его',()=>{
  const result=journal(start('first'),saved('first'),start('second'),saved('second'),
    start('again'),inspect('again'),revisit('again'),start('chat'),revisit('chat','second'));
  expect(result.messages.at(-2)).toMatchObject({
    kind:'reply',jobId:'again',measurementJobId:'first',jointAssembly:true,
  });
  expect(result.messages.at(-1)).not.toHaveProperty('measurementJobId');
  expect(Array.from(result.runnerInspections)).toEqual([['first',7]]);
  expect(Array.from(result.versions)).toEqual([['A',1]]);
});

it('осмотр, завершившийся новой выдачей, не меняет адрес старого отчёта',()=>{
  const result=journal(start('first'),saved('first'),start('change'),inspect('change'),saved('change'));
  expect(result.messages.at(-1)).toMatchObject({kind:'reply',jobId:'change',jointAssembly:true});
  expect(result.messages.at(-1)).not.toHaveProperty('measurementJobId');
  expect(result.runnerInspections.size).toBe(0);
});

it('не обновляет старую выдачу по вопросу, отмене, чужой редакции, тексту и незавершённой попытке',()=>{
  const done=revisit('later');
  for(const tail of [
    [inspect('later'),{...done,status:'cancelled' as const}],
    [inspect('later'),{...done,status:'questions' as const}],
    [inspect('later'),{...done,assemblyCleared:true}],
    [inspect('later'),{...done,mountPending:true}],
    [inspect('later'),{...done,revisionId:'B'}],
    [inspect('later'),revisit('later','missing')],
    [inspect('later'),revisit('later','later')],
    [inspect('later',false),done],[{...done,answer:'inspect_runner_mounts'}],
    [inspect('other'),done],[inspect('later')],
  ]){
    const result=journal(start('first'),saved('first'),start('later'),...tail);
    expect(result.runnerInspections.size).toBe(0);
    expect(result.messages.slice(1).every(m=>m.kind!=='reply'||!m.measurementJobId)).toBe(true);
  }
  expect(journal(start('first'),saved('first'),inspect('later'),done).runnerInspections.size).toBe(0);
});

it('повторное уточнение обновляет номер осмотра, а предыдущие сообщения остаются у выбранной сборки',()=>{
  const result=journal(start('first'),saved('first'),start('again'),inspect('again'),revisit('again'),
    start('ignored'),inspect('ignored'),ask('ignored','A'),start('follow'),revisit('follow'),
    start('new'),inspect('new'),revisit('new'));
  expect(Array.from(result.runnerInspections)).toEqual([['first',13]]);
  expect(result.messages.filter(r=>r.kind==='reply'&&r.measurementJobId).map(r=>r.seq)).toEqual([3,11]);
});

it('относит длительность и результат каждой вложенной проверки к своему действию',()=>{
  const step=(activity:NonNullable<EventRow['activity']>)=>({kind:'progress' as const,jobId:'a',activity});
  const result=journal(start('a'),
    step({type:'tool_start',id:'finish',label:'Отделка'}),
    step({type:'tool_start',id:'rerun',label:'Проверка крепежа'}),
    step({type:'tool_end',id:'rerun',ok:true,durationMs:40}),
    step({type:'tool_end',id:'other',ok:false,durationMs:10}),
    step({type:'tool_end',id:'finish',ok:true,durationMs:90}),end('a','A'));
  expect(result.messages.at(-1)).toMatchObject({steps:[
    {label:'Отделка',ok:true,durationMs:90},
    {label:'Проверка крепежа',ok:true,durationMs:40},
  ]});
  expect(journal(start('b'),{kind:'progress',jobId:'b',activity:{type:'tool_start',label:'Замеры'}},
    {kind:'progress',jobId:'b',activity:{type:'tool_end',ok:false,durationMs:77}}).messages.at(-1))
    .toMatchObject({steps:[{label:'Замеры',ok:false,durationMs:77}]});
});

it('замеры связаны только с завершённым ходом с успешной сверкой образца',()=>{
  const tool=(jobId:string,ok:boolean,tool:string)=>({kind:'progress' as const,jobId,activity:{type:'tool_end' as const,tool,ok}});
  const {messages}=journal(
    start('a'),tool('a',true,'assess_runner'),tool('a',false,'assess_runner'),end('a','A'),
    start('b'),tool('b',false,'assess_runner'),end('b','A'),
    start('c'),tool('c',true,'runner_catalog'),{...end('c','A'),answer:'assess_runner'},
    start('d'),tool('d',true,'assess_runner'),ask('d','A'),
    start('e'),tool('e',true,'assess_runner'));
  expect(messages.filter(m=>m.kind==='reply'&&m.runnerMeasurements).map(m=>m.seq)).toEqual([1]);
});

it('показывает сборку стыков даже при отсутствии направляющих и скрывает неудавшиеся попытки',()=>{
  const tool=(jobId:string,ok:boolean)=>({kind:'progress' as const,jobId,activity:{type:'tool_end' as const,tool:'join_panels',ok}});
  const {messages}=journal(start('a'),tool('a',true),end('a','A'),start('b'),tool('b',false),end('b','A'));
  expect(messages.filter(m=>m.kind==='reply'&&m.jointAssembly).map(m=>m.seq)).toEqual([1]);
});

it('показывает выдачу отдельной фурнитуры только после успешного монтажа',()=>{
  const tool=(jobId:string,ok:boolean)=>({kind:'progress' as const,jobId,activity:{type:'tool_end' as const,tool:'mount_hardware',ok}});
  const {messages}=journal(start('a'),tool('a',true),end('a','A'),start('b'),tool('b',false),end('b','B'));
  expect(messages.filter(m=>m.kind==='reply'&&m.jointAssembly).map(m=>m.seq)).toEqual([1]);
});

describe('Изображения в истории обсуждения',()=>{
  it('после отмены паузы сохраняет переписку и показывает прежние заявки без метки ожидания',()=>{
    const result=journal(...history,input('redo',undefined,true),start('redo'),input('next',undefined,true,'queue'),
      {kind:'end',jobId:'redo',status:'unknown'},
      {kind:'end',jobId:'discard',status:'cancelled',discardPending:true});
    expect(result.messages.filter(m=>m.kind==='user'&&m.queued)).toHaveLength(0);
    expect(result.messages.filter(m=>m.kind==='user').map(m=>m.event.id)).toContain('next');
    expect(result.activeImageId).toBe('second');
    expect(result.messages.at(-1)).toMatchObject({kind:'reply',end:{status:'cancelled'}});
  });

  it('возвращает эскиз выбранной редакции в вопрос и на панель с началом хода',()=>{
    const rows=[...history,input('fork','A'),start('fork')];
    expect(journal(...rows).activeImageId).toBe('first');
    const result=journal(...rows,ask('fork','A'));
    expect(result.messages.at(-1)).toMatchObject({kind:'reply',imageId:'first'});
    expect(result.activeImageId).toBe('first');
    expect(result.waiting).toBe(9);
    expect(journal(...rows,ask('fork','A'),input('response'),start('response'),end('response','C'))
      .activeImageId).toBe('first');
  });

  it('не использует чужое фото, если в исходной ветке изображений ещё не было',()=>{
    const result=journal(input('text'),start('text'),end('text','empty'),...history,
      input('fork','empty'),start('fork'),ask('fork','empty'));
    expect(result.activeImageId).toBeUndefined();
    expect(result.messages.at(-1)).toMatchObject({kind:'reply',imageId:undefined});
  });

  it('новое фото в вопросе не меняет связь первой сохранённой редакции',()=>{
    const rows=[...history,input('fork','A',true),start('fork'),ask('fork','A')];
    expect(journal(...rows).activeImageId).toBe('fork');
    const result=journal(...rows,input('reply'),start('reply'),end('reply','A'),
      input('again','A'),start('again'),ask('again','A'));
    expect(result.activeImageId).toBe('first');
    expect(result.messages.filter(m=>m.kind==='reply').map(m=>m.imageId))
      .toEqual(['first','second','fork','fork','first']);
  });

  it('фотография из очереди ждёт старта и не вытесняет уточнение в текущем ходе',()=>{
    const rows=[...history,input('fork','A'),start('fork'),input('next','B',true,'queue'),
      input('correction',undefined,true),ask('fork','A')];
    const before=journal(...rows);
    expect(before.activeImageId).toBe('correction');
    expect(before.messages.at(-1)).toMatchObject({kind:'user',queued:true});
    const result=journal(...rows,start('next'),ask('next','B'));
    expect(result.activeImageId).toBe('next');
    expect(result.messages.filter(m=>m.kind==='reply').map(m=>m.imageId))
      .toEqual(['first','second','correction','next']);
  });

  it('явное ответвление не становится уточнением другого активного запроса',()=>{
    const result=journal(...history,input('current'),start('current'),input('fork','A',true));
    expect(result.activeImageId).toBe('second');
    expect(result.messages.at(-1)).toMatchObject({kind:'user',queued:true});
  });

  it('отмена возвращает активный эскиз и не оставляет новое фото в дальнейшей истории',()=>{
    const result=journal(...history,input('fork','A',true),start('fork'),
      {kind:'end',jobId:'fork',status:'cancelled'},input('again'),start('again'),ask('again'));
    expect(result.activeImageId).toBe('second');
    expect(result.messages.at(-1)).toMatchObject({kind:'reply',imageId:'second'});
  });
});
