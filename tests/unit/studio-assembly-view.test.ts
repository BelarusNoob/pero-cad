import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Measurements} from '../../studio/src/live/RunnerMeasurements.js';
import {Chat} from '../../studio/src/live/Chat.js';
import {assemblyBase,assemblyFor,acceptPreview,assemblyUrl,assemblyLabel,followedEnd} from '../../studio/src/live/assembly.js';
import {prepareSend} from '../../studio/src/live/state.js';
import type {EventRow,Revision} from '../../studio/src/live/types.js';

const sha256='c'.repeat(64);
const versions:Revision[]=['one','two'].map((id,i)=>({id,jobId:'job-'+i,seq:i+1,parentId:i?'one':null}));
const end=(seq:number,jobId:string,revisionId:string):EventRow=>({
  seq,at:'2026-01-03T10:00:00Z',kind:'end',jobId,revisionId,status:'completed',hasAssembly:true});
const rows=[end(1,'old','one'),end(2,'first','two'),end(3,'second','two')];
const selected={revisionId:'two',jobId:'second'};

it('выбирает последний подтверждённый файл редакции, игнорирует неудавшиеся и чужие сборки',()=>{
  const history:EventRow[]=[...rows,{...end(4,'failed','two'),status:'failed'},
    {...end(5,'later','two'),hasAssembly:false},end(6,'foreign','missing')];
  expect(assemblyFor(history,versions,'two')).toMatchObject(selected);
  expect(assemblyFor(history,versions,'two','first')).toMatchObject({jobId:'first',revisionId:'two'});
  expect(assemblyFor(history,versions,'missing')).toBeUndefined();
  expect(assemblyFor(history,versions,'two','old')).toBeUndefined();
  expect(assemblyFor(history,versions,'two','failed')).toBeUndefined();
  expect(assemblyFor(history,versions,'two','later')).toBeUndefined();
  expect(assemblyFor(history,versions,'two','unknown')).toBeUndefined();
  expect(assemblyFor([...rows,end(4,'second','two')],versions,'two','second')).toBeUndefined();
});

it('не подменяет последнее вложение консультацией и поддерживает ручной просмотр архивного файла',()=>{
  const legacy:EventRow[]=[{seq:1,at:'',kind:'progress',jobId:'old',
    activity:{type:'tool_end',tool:'join_panels',ok:true}},{...end(2,'old','one'),hasAssembly:undefined}];
  expect(assemblyFor(legacy,versions,'one')).toBeUndefined();
  expect(assemblyFor(legacy,versions,'one','old')).toMatchObject({jobId:'old',revisionId:'one'});
  expect(assemblyFor(legacy.slice(1),versions,'one','old')).toBeUndefined();
  expect(assemblyFor([...rows,{...end(4,'chat','two'),hasAssembly:undefined}],versions,'two')).toMatchObject(selected);
});

it('после консультации открывает перенесённую сборку и сохраняет контекст диалога при следующем сообщении',()=>{
  const carried:EventRow={...end(4,'chat','two'),hasAssembly:undefined,assemblyJobId:'first'};
  const input={revisionId:'two',jobId:'first'};
  const history=[...rows,carried];
  expect(assemblyFor(history,versions,'two')).toEqual(input);
  expect(assemblyFor([...rows,{...carried,status:'questions'}],versions,'two')).toEqual(input);
  expect(assemblyFor(history,versions,'two','chat')).toBeUndefined();
  expect(assemblyBase(versions,'two',history,input,false,true)).toBeUndefined();
  expect(assemblyBase(versions,'two',history,selected,false,true))
    .toEqual({baseJobId:'second',baseRevisionId:'two'});
  expect(assemblyBase(versions,'two',history,input,false,false))
    .toEqual({baseJobId:'first',baseRevisionId:'two'});
  for(const assemblyJobId of ['chat','old','external'])
    expect(assemblyFor([...rows,{...carried,assemblyJobId}],versions,'two')).toBeUndefined();
});

it('проверяет ответ предпросмотра по ходу, редакции, хешу и формату',()=>{
  const a={...selected,sha256,sourceFormat:'b3d',title:'Пример',parts:[{sourceId:'p',id:'b3d-1'}],motions:[],issues:[],glb:'AA==',
    bounds:{min:[0,0,0],max:[1,1,1]}};
  expect(acceptPreview(a,{...selected,sha256})).toBe(true);
  for(const change of [{jobId:'foreign'},{revisionId:'one'},{sha256:'4'.repeat(64)},{sha256:'x'},
    {parts:[]},{glb:''},{sourceFormat:'skp'},{motions:null},{bounds:null}])
    expect(acceptPreview({...a,...change},{...selected,sha256})).toBe(false);
  expect(assemblyUrl('id/a','job?b')).toBe('studio-api/items/id%2Fa/jobs/job%3Fb/runners');
});

it('отправляет обе ссылки на выбранную сборку и сохраняет контекст уточнения',()=>{
  const input={input:{text:'Другой цвет'},mode:'now' as const,profile:'test'};
  const base=(active=false)=>assemblyBase(versions,'two',rows,selected,active);
  const next=prepareSend(input,()=>base());
  expect(JSON.parse(next.body)).toMatchObject({baseJobId:'second',baseRevisionId:'two'});
  expect(prepareSend(input,()=>base(true),next).body).toBe(next.body);
  expect(assemblyBase(versions,'one',rows,{revisionId:'one',jobId:'old'},false))
    .toEqual({baseJobId:'old',baseRevisionId:'one'});
  expect(()=>assemblyBase(versions,'one',rows,selected,false)).toThrow();
  expect(assemblyBase(versions,'two',rows,undefined,false)).toBeUndefined();
  expect(assemblyBase(versions,'one',rows,undefined,false)).toBe('one');
  expect(base(true)).toBeUndefined();
  const nextQuestion:EventRow[]=[...rows,{...end(4,'running','two'),status:'questions',hasAssembly:false}];
  expect(assemblyBase(versions,'two',nextQuestion,selected,false)).toBeUndefined();
});

const first={revisionId:'two',jobId:'first'};
const working:EventRow[]=[...rows,
  {seq:4,at:'',kind:'input',id:'user',baseJobId:'first',baseRevisionId:'two',input:{text:'Ручка'}},
  {seq:5,at:'',kind:'start',id:'user',jobId:'active'}];
const asking:EventRow[]=[...working,{...end(6,'active','two'),status:'questions',hasAssembly:undefined,
  assemblyJobId:'first',questions:[{question:'Какой цвет?',options:['Синий','Чёрный']}]}];
const chat=(events:EventRow[],active=false,otherAssembly=false)=>renderToStaticMarkup(createElement(Chat,{
  events,itemId:'item',active,otherAssembly,sending:false,pins:[],profiles:[],profile:'',
  onProfile:()=>{},onSend:async()=>{},onStop:()=>{},onRemovePin:()=>{},imageUrl:()=>'',onRevision:()=>{},onView:()=>{},
}));

it('уточняет только активную сборку и сохраняет явную ссылку при выборе другой в той же редакции',()=>{
  const link={baseRevisionId:'two',baseJobId:'second'};
  for(const automatic of [false,true]){
    expect(assemblyBase(versions,'two',working,selected,true,automatic)).toEqual(link);
    expect(assemblyBase(versions,'two',asking,selected,false,automatic)).toEqual(link);
    expect(assemblyBase(versions,'two',working,first,true,automatic)).toBeUndefined();
    expect(assemblyBase(versions,'two',asking,first,false,automatic)).toBeUndefined();
  }
  expect(assemblyBase(versions,'one',working,{revisionId:'one',jobId:'old'},true))
    .toEqual({baseRevisionId:'one',baseJobId:'old'});
  expect(assemblyBase(versions,'two',[...rows,{...working[3],baseJobId:undefined},working[4]],selected,true))
    .toEqual(link);
  expect(assemblyBase(versions,'two',[...rows,{...working[3],baseJobId:undefined,baseRevisionId:undefined},
    working[4]],selected,true)).toBeUndefined();
});

it('не отправляет ответы на вопросы другой сборки и объясняет очередь вместо уточнения',()=>{
  expect(chat(asking)).toContain('Отправить ответы');
  expect(chat(asking,false,true)).not.toContain('Отправить ответы');
  expect(chat(asking,false,true)).not.toContain('Ответ на вопрос');
  expect(chat(working,true)).toContain('Отправить уточнение');
  expect(chat(working,true,true)).not.toContain('Отправить уточнение');
  expect(chat(working,true,true)).toContain('В очередь для выбранной сборки');
});

it('после уточнения показывает выданную сборку с присадкой даже без повторного вызова монтажа',()=>{
  const question={...end(1,'question','two'),status:'questions' as const,hasAssembly:undefined};
  const held=chat([question,end(2,'reply','two')]);
  expect(held).toContain('Сборка и присадка');
  expect(held).not.toContain('Замеры направляющих');
  const simple=chat([{seq:1,at:'',kind:'progress',jobId:'runner',
    activity:{type:'tool_end',tool:'assess_runner',ok:true}},end(2,'runner','one')]);
  expect(simple).toContain('Замеры направляющих');
  expect(simple).not.toContain('Сборка и присадка');
});

it('после снятия последнего компонента показывает только эскиз и оставляет доступ к истории',()=>{
  const clear:EventRow={...end(7,'active','two'),hasAssembly:undefined,assemblyCleared:true};
  const history:EventRow[]=[...working,{seq:6,at:'',kind:'progress',jobId:'active',
    activity:{type:'tool_end',tool:'mount_hardware',ok:true}},clear];
  expect(assemblyFor(history,versions,'two')).toBeUndefined();
  expect(assemblyFor(history,versions,'two','active')).toBeUndefined();
  expect(assemblyFor(history,versions,'two','second')).toEqual(selected);
  expect(assemblyFor(history,versions,'one')).toMatchObject({jobId:'old'});
  expect(assemblyFor([...history,{...end(8,'talk','two'),hasAssembly:undefined}],versions,'two')).toBeUndefined();
  expect(assemblyFor([...history,end(8,'new','two')],versions,'two')).toMatchObject({jobId:'new'});
  expect(assemblyFor([...working,{...clear,status:'failed'}],versions,'two')).toEqual(selected);
  expect(assemblyFor([...working,{...clear,status:'questions'}],versions,'two')).toBeUndefined();
  expect(chat(history.slice(rows.length))).not.toContain('Сборка и присадка');
  expect(chat(history).match(/Сборка и присадка/gu)).toHaveLength(rows.length);
});

it('не возвращает картинку чужого задания при отправке запроса к другой сборке в очередь',()=>{
  const queue:EventRow={seq:6,at:'',kind:'input',id:'next',baseJobId:'second',baseRevisionId:'two'};
  const a=end(7,'active','two');
  const start:EventRow={seq:8,at:'',kind:'start',id:'next',jobId:'next-job'};
  const b=end(9,'next-job','two');
  const events=[...working,queue,a,start,b];
  expect(followedEnd(events,[queue,a],'next')).toBeUndefined();
  expect(followedEnd(events,[a,start,b],'next')).toBe(b);
  expect(followedEnd(events,[a])).toBe(a);
});

it('различает архивные файлы и новые сборки одной редакции даже при одинаковом времени выдачи',()=>{
  const archive:EventRow[]=[
    {seq:1,at:'',kind:'progress',jobId:'past',activity:{type:'tool_end',tool:'join_panels',ok:true}},
    {...end(2,'past','two'),hasAssembly:undefined},
    {seq:3,at:'',kind:'progress',jobId:'previous',activity:{type:'tool_end',tool:'mount_hardware',ok:true}},
    {...end(4,'previous','two'),hasAssembly:undefined},end(5,'second','two')];
  expect(assemblyLabel(rows,selected)).toEqual('№2');
  const names=['past','previous','second'].map(jobId=>assemblyLabel(archive,{revisionId:'two',jobId}));
  expect(new Set(names).size).toBe(3);
  expect(names[2]).toContain('№3');
});

it('предлагает 3D для трёх видов подтверждённых файлов рядом с их скачиванием, без новой команды пользователя',()=>{
  const row={maker:'Фабрика',article:'S/360',title:'Фасад',drawerKey:'a',status:'candidate' as const,
    minDepthMm:370,freeDepthMm:380,rows:[]};
  const trial={maker:row.maker,article:row.article,drawerKeys:['a'],meshes:18,runnerAxes:6,sha256};
  const joints={connections:2,owners:4,axes:10,sha256};
  const hardware={items:[{maker:'Завод',article:'A',panel:'Фасад',title:'Скоба',key:'slot',axes:2}],axes:2,sha256};
  const render=(attachment:object)=>renderToStaticMarkup(createElement(Measurements,{
    itemId:'i',jobId:'j',number:1,receipts:[row],onPreview:()=>{},...attachment}));
  for(const record of [{trial},{joints},{hardware}]){
    const html=render(record);
    expect(html.match(/Показать в 3D/g)).toHaveLength(1);
    expect(html.match(/href="studio-api\/items\/i\/jobs\/j\/runners\/b3d"/g)).toHaveLength(1);
    expect(html).not.toContain(sha256);
  }
  for(const record of [{},{trial:{...trial,sha256:'x'}},{trial,receipts:[{...row,status:'blocked'}]}])
    expect(render(record)).not.toContain('Показать в 3D');
});
