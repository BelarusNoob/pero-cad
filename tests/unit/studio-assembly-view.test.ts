import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Measurements} from '../../apps/frontend/src/live/RunnerMeasurements.js';
import {Chat} from '../../apps/frontend/src/live/Chat.js';
import {assemblyBase,assemblyFor,acceptPreview,assemblyUrl,assemblyLabel,followedEnd,editingTarget,screenFor,mountPending,sameAssembly,
  activeCheckpoint,acceptCheckpoint,workingPreview,itemFile,checkpointUrl,revisionView,revisionUrl,type AssemblyView} from '../../apps/frontend/src/live/assembly.js';
import {prepareSend} from '../../apps/frontend/src/live/state.js';
import type {EventRow,Revision} from '../../apps/frontend/src/live/types.js';

const sha256='c'.repeat(64);
const versions:Revision[]=['one','two'].map((id,i)=>({id,jobId:'job-'+i,seq:i+1,parentId:i?'one':null}));
const end=(seq:number,jobId:string,revisionId:string):EventRow=>({
  seq,at:'2026-01-03T10:00:00Z',kind:'end',jobId,revisionId,status:'completed',hasAssembly:true});
const rows=[end(1,'old','one'),end(2,'first','two'),end(3,'second','two')];
const selected={revisionId:'two',jobId:'second'};

const mounted:AssemblyView={...selected,sha256,sourceFormat:'b3d',title:'Пример',b3d:'',
  parts:[{sourceId:'p',id:'b3d-1',name:'Плита',material:'Дуб',color:'#AB8060',min:[0,0,0],max:[1,1,1]}],
  motions:[],issues:[],glb:'AA==',bounds:{min:[0,0,0],max:[1,1,1]}};
const current={...mounted,sha256:'f'.repeat(64)};
const frame={jpeg:'JPG',xray:true,dimensions:false,grid:true};

it('передаёт отметку именно открытого файла и не подменяет его исходными панелями при загрузке',()=>{
  const candidate={target:selected,automatic:true};
  const seen:unknown[]=[];
  const data={revisionId:'two',current,candidate,showing:mounted,capture:(value:unknown)=>{seen.push(value);return frame;}};
  const history:EventRow[]=[...rows,{seq:4,at:'',kind:'start',jobId:'editing'},{seq:5,at:'',kind:'progress'}];
  expect(screenFor(history,data)).toEqual({source:'assembly',revisionId:'two',jobId:'second',targetJobId:'second',sha256,turnSeq:4,frame});
  expect(()=>screenFor(rows,{...data,showing:undefined})).toThrow();
  expect(seen).toEqual([mounted]);
  expect(itemFile('item',data,true)).toEqual({artifact:mounted,revisionId:'two',
    downloadUrl:'studio-api/items/item/jobs/second/runners/b3d'});
  expect(itemFile('item',{...data,showing:undefined},true)).toMatchObject({artifact:null});
  expect(itemFile('item',{...data,showing:undefined},true).downloadUrl).toBeUndefined();
  expect(itemFile('item',data,false).downloadUrl).toBeUndefined();
});

it('при переключении между двумя сборками не отправляет прошлый кадр или файл с неверной суммой',()=>{
  const stale={revisionId:'two',current,showing:mounted,candidate:{target:{...selected,jobId:'first'},automatic:false}};
  expect(()=>screenFor(rows,stale)).toThrow();
  expect(()=>screenFor(rows,{...stale,showing:undefined})).toThrow();
  expect(()=>screenFor(rows,{...stale,candidate:{...stale.candidate,target:{...selected,sha256:'f'.repeat(64)}}})).toThrow();
  expect(()=>screenFor(rows,{revisionId:'two',current:null})).toThrow();
  expect(()=>screenFor(rows,{revisionId:'two',current:{...current,sha256:'bad'}})).toThrow();
  expect(()=>screenFor(rows,{...stale,revisionId:'one'})).toThrow();
  expect(screenFor([],{current:null})).toBeUndefined();
  expect(screenFor([],{revisionId:'one',current,capture:()=>undefined})).toEqual({
    source:'sketch',revisionId:'one',sha256:current.sha256,turnSeq:0});
});

it('открывает актуальную сборку редакции и сохраняет явный выбор из истории',()=>{
  const candidate=editingTarget(undefined,assemblyFor(rows,versions,'two'));
  expect(candidate).toEqual({target:selected,automatic:false});
  expect(assemblyBase(versions,'two',rows,candidate?.target,false,candidate?.automatic))
    .toEqual({baseRevisionId:'two',baseJobId:'second'});
  expect(screenFor(rows,{revisionId:'two',current,candidate,showing:mounted})).toMatchObject({
    source:'assembly',revisionId:'two',targetJobId:'second',sha256,turnSeq:3});
  const first={target:{revisionId:'two',jobId:'first'},automatic:false};
  expect(editingTarget(first,selected)).toBe(first);
  expect(assemblyBase(versions,'two',rows,undefined,false,false,true)).toBe('two');
  const asking:EventRow[]=[{seq:1,at:'',kind:'input',id:'q',baseRevisionId:'two'},
    {seq:2,at:'',kind:'start',id:'q',jobId:'question'},{...end(3,'question','two'),status:'questions',hasAssembly:false}];
  expect(assemblyBase(versions,'two',asking,undefined,false,false,true)).toBeUndefined();
});

const start:EventRow={seq:4,at:'',kind:'start',jobId:'live',id:'message'};
const step:EventRow={seq:5,at:'',kind:'checkpoint',jobId:'live',revisionId:'draft',stage:'shape'};
const nextStep:EventRow={...step,seq:7,stage:'hardware'};
const live={...mounted,jobId:'live',revisionId:'draft',checkpointSeq:5,stage:'shape' as const};
const history=[...rows,start,step,{...step,kind:'progress' as const,seq:6}];

it('после перепроектирования показывает геометрию без ссылки до завершения монтажа',()=>{
  const pending={...end(4,'replan','two'),mountPending:true,hasAssembly:false};
  const update=[...rows,pending,{...end(5,'consult','two'),hasAssembly:false}];
  const display={revisionId:'two',current,mountPending:mountPending(update,'two')};
  expect(display.mountPending).toBe(true);
  expect(assemblyFor(update,versions,'two')).toBeUndefined();
  expect(assemblyFor(update,versions,'two','replan')).toBeUndefined();
  expect(itemFile('item',display,true)).toMatchObject({artifact:current,mountPending:true});
  expect(itemFile('item',display,true).downloadUrl).toBeUndefined();
  expect(screenFor(update,display)).toMatchObject({source:'sketch',revisionId:'two',sha256:current.sha256});
  expect(mountPending(update,'one')).toBe(false);
  expect(mountPending([{...end(6,'ordinary','two'),hasAssembly:false}],'two')).toBe(false);
  expect(itemFile('item',{revisionId:'two',current},true).downloadUrl).toBe('studio-api/items/item/revisions/two/b3d');
});

it('снимает предупреждение только после подтверждения нужной редакции или явного снятия монтажа',()=>{
  const update=[...rows,{...end(4,'pending','two'),mountPending:true,hasAssembly:false}];
  const carried={...end(5,'carried','two'),hasAssembly:undefined,assemblyJobId:'second'};
  const cleared={...end(5,'clear','two'),hasAssembly:undefined,assemblyCleared:true};
  for(const signal of [end(5,'complete','two'),carried,cleared,{...carried,status:'questions' as const}]){
    expect(mountPending([...update,signal],'two')).toBe(false);
  }
  for(const signal of [end(5,'complete','one'),{...carried,assemblyJobId:'old'},{...carried,assemblyJobId:'missing'},
    {...cleared,status:'failed' as const},{...end(5,'failed','two'),status:'cancelled' as const}]){
    expect(mountPending([...update,signal],'two')).toBe(true);
  }
  expect(assemblyFor([...update,carried],versions,'two')).toEqual(selected);
  expect(assemblyFor([...update,cleared],versions,'two')).toBeUndefined();
});

it('не блокирует выбранный готовый вариант и не подменяет промежуточный кадр старым предупреждением',()=>{
  const display={revisionId:'two',current,mountPending:true};
  const ready={...display,candidate:{target:selected,automatic:false},showing:mounted};
  const chosen=itemFile('item',ready,true);
  expect(chosen.downloadUrl).toBe('studio-api/items/item/jobs/second/runners/b3d');
  expect(chosen.mountPending).not.toBe(true);
  expect(itemFile('item',ready,false).downloadUrl).toBeUndefined();
  const work=itemFile('item',{...display,working:live},true);
  expect(work.artifact).toBe(live);
  expect(work.mountPending).not.toBe(true);
  expect(work.downloadUrl).toBeUndefined();
  expect(itemFile('item',{...display,current:null},true).mountPending).not.toBe(true);
  const update=[...rows,{...end(4,'pending','two'),mountPending:true,hasAssembly:false}];
  expect(assemblyFor(update,versions,'two','second')).toEqual(selected);
});

it('отслеживает только рабочие версии текущего хода и не уводит с открытой истории или с задания в очереди',()=>{
  const target={jobId:'live',revisionId:'draft',checkpointSeq:5,stage:'shape'};
  expect(activeCheckpoint(history,true,true)).toEqual(target);
  expect(activeCheckpoint(history,true,'message')).toEqual(target);
  expect(activeCheckpoint(history,true,'queued')).toBeUndefined();
  expect(activeCheckpoint(history,true,false)).toBeUndefined();
  expect(activeCheckpoint(history,false,true)).toBeUndefined();
  expect(activeCheckpoint([...history,nextStep],true,true)).toMatchObject({checkpointSeq:7,stage:'hardware'});
  for(const entry of [{...end(7,'live','two')},{...start,jobId:'other',seq:7},{...start,kind:'stop' as const,seq:7}])
    expect(activeCheckpoint([...history,entry],true,true)).toBeUndefined();
  expect(activeCheckpoint([start,{...step,stage:undefined}],true,true)).toBeUndefined();
  expect(activeCheckpoint([start,{...step,jobId:'other'}],true,true)).toBeUndefined();
  expect(checkpointUrl('item/a',{...live,jobId:'job?b'})).toBe('studio-api/items/item%2Fa/jobs/job%3Fb/checkpoints/5');
});

it('при явном просмотре истории не присоединяет новую команду к активной работе на той же базе',()=>{
  const activeRows:EventRow[]=[...rows,{seq:4,at:'',kind:'input',baseRevisionId:'two',baseJobId:'second',id:'message'},
    {...start,seq:5}];
  expect(assemblyBase(versions,'two',activeRows,selected,true,false,false,true))
    .toEqual({baseRevisionId:'two',baseJobId:'second'});
  expect(assemblyBase(versions,'two',activeRows,selected,true,false)).toBeUndefined();
  expect(assemblyBase(versions,'two',activeRows,undefined,true,false,false,true)).toBe('two');
});

it('уточнение следует за рабочим ходом, к которому оно фактически присоединено',()=>{
  const joined:EventRow={seq:7,at:'',kind:'input',id:'clarify',join:'live'};
  const done=end(8,'live','two');
  expect(activeCheckpoint([...history,joined],true,'clarify')?.checkpointSeq).toBe(5);
  expect(followedEnd([...history,joined,done],[done],'clarify')).toBe(done);
});

it('не переиспользует открытую редактором модель после смены роли и загружает только разрешённую проекцию',()=>{
  expect(revisionUrl('box','r',true)).toBe('studio-api/items/box/revisions/r/display');
  expect(revisionUrl('box','r',false)).toBe('studio-api/items/box/revisions/r');
  const stored={id:'r',viewer:false,value:current};
  expect(revisionView('r',true,stored)).toBeNull();
  expect(revisionView('r',false,{...stored,viewer:true})).toBeNull();
  expect(revisionView('old',false,stored)).toBeNull();
  expect(revisionView('r',true,{...stored,viewer:true})).toBe(current);
  expect(revisionView('r',true,undefined)).toBeNull();
});

it('не доверяет устаревшему ответу, но не убирает показанную геометрию при загрузке следующего шага',()=>{
  const target=activeCheckpoint(history,true,true)!;
  const next=activeCheckpoint([...history,nextStep],true,true)!;
  expect(acceptCheckpoint(live,target)).toBe(true);
  for(const diff of [{revisionId:'wrong'},{jobId:'stale'},{checkpointSeq:8},{stage:'joints'},{sha256:'bad'},{glb:''}])
    expect(acceptCheckpoint({...live,...diff},target)).toBe(false);
  expect(acceptCheckpoint(live,next)).toBe(false);
  expect(workingPreview(next,live)).toBe(live);
  expect(workingPreview({...next,jobId:'other'},live)).toBeUndefined();
  expect(workingPreview(undefined,live)).toBeUndefined();
  expect(workingPreview(target,{...live,checkpointSeq:7})).toBeUndefined();
});

it('видимый рабочий файл получает собственный кадр без назначения, скачивания и переключения родителя',()=>{
  const input={working:live,current,revisionId:'two',candidate:{target:selected,automatic:true},showing:mounted};
  const shown=itemFile('item',input,true);
  expect(shown.artifact).toBe(live);
  expect(shown.revisionId).toBe('draft');
  expect(shown.downloadUrl).toBeUndefined();
  const actual=screenFor(history,{...input,capture:value=>value===live?frame:undefined});
  expect(actual).toEqual({source:'working',revisionId:'draft',jobId:'live',checkpointSeq:5,turnSeq:4,sha256,frame});
  expect(screenFor(history,{current:null,working:live})).toMatchObject({source:'working',revisionId:'draft'});
  expect(()=>screenFor([...history,end(7,'live','two')],input)).toThrow();
});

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

it('вопрос о новом неопубликованном монтаже остаётся в ветке его исходной сборки',()=>{
  const question:EventRow={...end(6,'active','draft'),status:'questions',hasAssembly:undefined,mountPending:true,
    questions:[{question:'Выбрать другой механизм?'}]};
  const asked=[...working,question];
  expect(sameAssembly(asked,first)).toBe(true);
  expect(assemblyBase(versions,'two',asked,first,false)).toBeUndefined();
  expect(sameAssembly(asked,selected)).toBe(false);
  expect(assemblyBase(versions,'two',asked,selected,false)).toEqual({baseRevisionId:'two',baseJobId:'second'});
  expect(mountPending(asked,'two')).toBe(false);
  expect(sameAssembly([...working,{...question,revisionId:'one'}],first)).toBe(false);
  expect(sameAssembly([...working,{...question,status:'completed'}],first)).toBe(false);
});

it('не уводит ответы с выбранной сборки на неопубликованную редакцию после промежуточного расчёта',()=>{
  const question={...end(6,'active','draft'),status:'questions' as const,hasAssembly:undefined,
    questions:[{question:'Оставить ручку?',options:['Да','Нет']}]};
  const asked=[...working,question];
  const continuing:EventRow[]=[...asked,{seq:7,at:'',kind:'input',id:'answer'},
    {seq:8,at:'',kind:'start',id:'answer',jobId:'follow'}];
  const paused:EventRow[]=[...working,{seq:6,kind:'end',jobId:'active',at:'',status:'unknown'}];
  expect(assemblyBase(versions,'two',paused,first,false)).toBeUndefined();
  expect(assemblyBase(versions,'two',paused,selected,false)).toEqual({baseRevisionId:'two',baseJobId:'second'});
  for(const log of [asked,continuing]){
    expect(assemblyBase(versions,'two',log,first,true)).toBeUndefined();
    expect(assemblyBase(versions,'two',log,selected,true)).toEqual({baseRevisionId:'two',baseJobId:'second'});
  }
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

it('предлагает 3D для трёх видов подтверждённых файлов без второй ссылки скачивания в чате',()=>{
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
    expect(html).not.toMatch(/href=|download=|Скачать B3D/);
    expect(html).not.toContain(sha256);
  }
  for(const record of [{},{trial:{...trial,sha256:'x'}},{trial,receipts:[{...row,status:'blocked'}]}])
    expect(render(record)).not.toContain('Показать в 3D');
});
