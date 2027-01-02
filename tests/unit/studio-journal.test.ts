import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createWork,deriveWork,type WorkInput,type WorkState} from '../../apps/frontend/src/app/data/work.js';
import type {EventRow,Revision} from '../../apps/frontend/src/live/types.js';

type Detail={events:EventRow[];revisions:Revision[];active:boolean;pausedJobId?:string;access?:'owner'|'editor'|'viewer'|'admin'};
const ITEM='11111111-2222-4333-8444-555555555555';
const at='2026-12-29T11:35:10.000Z';
const row=(seq:number,patch:Partial<EventRow>={}):EventRow=>({seq,at,kind:'progress',...patch});
const rev=(id:string,jobId:string,seq:number,parentId:string|null=null):Revision=>({id,jobId,seq,parentId});
const journal=[row(1,{kind:'input',id:'m1',mode:'now'}),row(2,{kind:'start',jobId:'j1',id:'m1'})];
const revisions=[rev('r1','j0',1)];

const ok=(detail:Detail)=>({ok:true,status:200,json:async()=>detail});
const failure=(status:number,body:unknown={error:'Отказ'})=>({ok:false,status,json:async()=>body});

function setup(route:(url:string,init?:RequestInit)=>Promise<unknown>|unknown,input:Partial<WorkInput>={}){
  vi.stubGlobal('fetch',vi.fn(route));
  const onReadOnly=vi.fn(),onSessionLost=vi.fn(),onAccessLost=vi.fn();
  const work=createWork({id:ITEM,fresh:false,narrow:()=>false,viewer:()=>false,capture:()=>undefined,
    profile:()=>'astra',historyState:()=>null,onReadOnly,onSessionLost,onAccessLost,...input});
  return {work,onReadOnly,onSessionLost,onAccessLost};
}
const advance=(ms:number)=>vi.advanceTimersByTimeAsync(ms);
const polls=()=>(fetch as unknown as {mock:{calls:[string][]}}).mock.calls.map(([url])=>new URL(url,'http://x').search).join(' ');

beforeEach(()=>{vi.useFakeTimers();});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});

it('опрос добавляет только новые события, без изменений подписчики не уведомляются, задержка 650 при работе и 2700 в простое',async()=>{
  const details:Detail[]=[
    {events:journal,revisions,active:true},
    {events:[],revisions,active:true},
    {events:[row(3,{kind:'checkpoint',jobId:'j1',revisionId:'r1',stage:'shape'})],revisions,active:false},
  ];
  let poll=0;
  const {work}=setup(()=>ok(details[Math.min(poll++,details.length-1)]));
  const seen:WorkState[]=[];
  work.state.subscribe(()=>seen.push(work.state.get()));
  work.start();
  await advance(0);
  const first=work.state.get();
  expect(first.events).toEqual(journal);
  expect(first.loaded).toBe(true);
  expect(first.active).toBe(true);
  expect(first.following).toBe(true);
  expect(seen).toHaveLength(1);
  // Простой опрос: те же данные — тот же объект состояния, уведомления нет.
  await advance(649);
  expect(work.state.get()).toBe(first);
  expect(seen).toHaveLength(1);
  await advance(1);
  expect(work.state.get()).toBe(first);
  expect(seen).toHaveLength(1);
  expect(polls()).toBe('?after=0 ?after=2');
  // Новое событие — одно уведомление; задание закончилось, следующий опрос через 2700 мс.
  await advance(650);
  expect(work.state.get().events).toHaveLength(3);
  expect(work.state.get().active).toBe(false);
  expect(seen).toHaveLength(2);
  await advance(2699);
  expect(polls()).toBe('?after=0 ?after=2 ?after=2');
  await advance(1);
  expect(polls()).toBe('?after=0 ?after=2 ?after=2 ?after=3');
  work.dispose();
  await advance(10000);
  expect(polls().split(' ')).toHaveLength(4);
});

it('после завершения версия и сборка выбраны, на узком экране остаётся чат',async()=>{
  const end=row(3,{kind:'end',jobId:'j1',revisionId:'r2',status:'completed',hasAssembly:true});
  const details:Detail[]=[
    {events:journal,revisions,active:true},
    {events:[end],revisions:[...revisions,rev('r2','j1',2,'r1')],active:false},
  ];
  const {work}=setup(url=>ok(details[Number(new URL(url,'http://x').searchParams.get('after'))>0?1:0]),{narrow:()=>true});
  work.start();
  await advance(0);
  expect(work.state.get().chosen).toBeUndefined();
  expect(work.state.get().following).toBe(true);
  await advance(650);
  const done=work.state.get();
  expect(done.chosen).toBe('r2');
  expect(done.manual).toBe(false);
  expect(done.following).toBe(false);
  expect(done.assembly?.automatic).toBe(true);
  expect(done.assembly?.target.revisionId).toBe('r2');
  expect(done.hidden).toBe(false);
  work.dispose();
});

it('потеря связи показывает текст и продолжает опрос; 401 очищает журнал и сообщает о сессии; 403 — о доступе один раз за серию',async()=>{
  let answer:unknown=new TypeError('Failed to fetch');
  const {work,onReadOnly,onSessionLost,onAccessLost}=setup(()=>{if(answer instanceof Error)throw answer;return answer;});
  work.start();
  await advance(0);
  expect(work.state.get().syncError).toBe('Нет связи со студией. Проверьте подключение.');
  expect(work.state.get().loaded).toBe(false);
  answer=ok({events:journal,revisions,active:false});
  await advance(2700);
  expect(work.state.get().syncError).toBe('');
  expect(work.state.get().events).toEqual(journal);
  answer=failure(401);
  await advance(2700);
  const gone=work.state.get();
  expect(gone.denied).toBe(true);
  expect(gone.events).toEqual([]);
  expect(gone.revisions).toEqual([]);
  expect(gone.syncError).toContain('Войдите');
  expect(onSessionLost).toHaveBeenCalledTimes(1);
  expect(onReadOnly).toHaveBeenLastCalledWith(true);
  answer=failure(403);
  await advance(2700);
  await advance(2700);
  expect(onAccessLost).toHaveBeenCalledTimes(1);
  answer=ok({events:journal,revisions,active:false});
  await advance(2700);
  expect(work.state.get().denied).toBe(false);
  expect(onReadOnly).toHaveBeenLastCalledWith(false);
  expect(work.state.get().events).toEqual(journal);
  work.dispose();
});

it('пропуск события в журнале — сообщение о повторной загрузке, прежние события сохраняются',async()=>{
  const details:Detail[]=[{events:[journal[0]],revisions,active:false},{events:[row(3)],revisions,active:false}];
  const {work}=setup(url=>ok(details[Number(new URL(url,'http://x').searchParams.get('after'))>0?1:0]));
  work.start();
  await advance(0);
  expect(work.state.get().events).toHaveLength(1);
  await advance(2700);
  expect(work.state.get().events).toHaveLength(1);
  expect(work.state.get().syncError).toBe('В истории не хватает событий. Повторяем загрузку.');
  work.dispose();
});

it.each(['отмена','поздний ответ'])('перезапуск опроса игнорирует старый запрос (%s) и оставляет один таймер',async mode=>{
  let release:()=>void=()=>{};
  let calls=0;
  const {work}=setup((_,init)=>++calls===1?new Promise((resolve,reject)=>{
    release=()=>resolve(ok({events:[],revisions,active:false,access:'viewer'}));
    if(mode==='отмена')init?.signal?.addEventListener('abort',()=>reject(Error('Отмена')));
  }):ok({events:calls===2?journal:[],revisions,active:false}));
  const errors:string[]=[];
  work.state.subscribe(()=>{if(work.state.get().syncError)errors.push(work.state.get().syncError);});
  work.start();
  work.refresh();
  await advance(0);
  release();
  await advance(0);
  expect(errors).toEqual([]);
  expect(work.state.get().readOnly).toBe(false);
  expect(work.state.get().events).toEqual(journal);
  expect(polls()).toBe('?after=0 ?after=0');
  await advance(2700);
  expect(polls()).toBe('?after=0 ?after=0 ?after=2');
  work.dispose();
  await advance(10000);
  expect(polls()).toBe('?after=0 ?after=0 ?after=2');
});

it.each(['send','stop'])('ответ на %s после закрытия изделия не возобновляет опрос',async action=>{
  let finish:()=>void=()=>{};
  const {work,onReadOnly}=setup((_,init)=>init?.method==='POST'
    ?new Promise(resolve=>{finish=()=>resolve(ok({events:[],revisions,active:false}));})
    :ok({events:[],revisions:[],active:false}),{fresh:action==='send'});
  work.start();
  await advance(0);
  onReadOnly.mockClear();
  const pending=action==='send'?work.send({text:'Тумба'},'now'):work.stopJob();
  work.dispose();
  finish();
  await pending;
  await advance(3000);
  expect(onReadOnly).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(action==='send'?1:2);
});

it('ссылка на раннюю версию сохраняет её при загрузке истории',async()=>{
  const {work}=setup(()=>ok({events:journal,revisions:[...revisions,rev('r2','j1',2,'r1')],active:false}),{startRevision:'r1'});
  work.start();
  await advance(0);
  expect(work.derive().revision).toBe('r1');
  work.dispose();
});

it('смена прав на просмотр очищает журнал и ссылки на вложения, следующий опрос идёт с начала',async()=>{
  const events=[{...journal[0],input:{images:[{index:0,mimeType:'image/png'}]}},journal[1]];
  let editor=true;
  const {work}=setup(()=>ok({events:editor?events:[],revisions,access:editor?'editor':'viewer',active:false}));
  work.start();
  await advance(0);
  expect(work.derive().referenceUrls).toHaveLength(1);
  editor=false;
  await advance(2700);
  expect(work.state.get().events).toEqual([]);
  expect(work.derive().referenceUrls).toBeUndefined();
  await advance(2700);
  expect(polls()).toBe('?after=0 ?after=2 ?after=0');
  work.dispose();
});

const checkpoint=[...journal,row(3,{kind:'checkpoint',jobId:'j1',revisionId:'r1',stage:'shape'})];
const paused=[...checkpoint,row(4,{kind:'end',jobId:'j1',status:'failed',providerPaused:true,recoverySeq:3})];
const resumed=[...paused,row(5,{kind:'input',id:'m2',mode:'now',resumeJobId:'j1'}),row(6,{kind:'start',id:'m2',jobId:'j2'})];
it.each<[string,EventRow[]]>([['работа',checkpoint],['пауза',paused],['продолжение',resumed]])('экран показывает рабочую геометрию (%s)',(_,events)=>{
  const {work}=setup(()=>undefined);
  work.set({events,active:events!==paused,pausedJobId:events===paused?'j1':undefined,following:true,workImage:{
    jobId:'j1',revisionId:'r1',stage:'shape',checkpointSeq:3,title:'Тумба',glb:'mesh',sha256:'f'.repeat(64),b3d:'',
    parts:[{id:'p',sourceId:'a',name:'Дно',min:[0,0,0],max:[1,1,1],material:'Материал',color:'#abcdef'}],
    issues:[],motions:[],bounds:{min:[0,0,0],max:[1,1,1]}}});
  expect(work.derive().file.artifact).toBe(work.state.get().workImage);
});

it.each(['waiting','blocked'])('при восстановлении %s повторная отправка запрещена',async phase=>{
  const {work}=setup(()=>ok({events:[],revisions,active:false}));
  work.set({events:paused,active:true,pausedJobId:phase==='waiting'?'j1':'другое'});
  expect(work.derive().recovery?.phase).toBe(phase);
  await expect(work.send({text:'Ещё'},'now')).rejects.toThrow('Состояние задания изменилось');
  expect(fetch).not.toHaveBeenCalled();
});

it('сообщение отправляется, задание включается, ответ отслеживается; 409 показывает отказ сервера и перечитывает изделие',async()=>{
  const calls:{url:string;init?:RequestInit}[]=[];
  let status=200;
  const {work}=setup((url,init)=>{
    if(url.endsWith('/messages')){calls.push({url,init});return status===200?{ok:true,status:200,json:async()=>({id:'m2'})}:failure(409);}
    return ok({events:journal,revisions:[],active:true});
  });
  work.start();
  await advance(0);
  await work.send({text:'Сделай выше'},'now');
  expect(calls).toHaveLength(1);
  const body=JSON.parse(calls[0].init?.body as string);
  expect(body.input).toEqual({text:'Сделай выше'});
  expect(body.mode).toBe('now');
  const sent=work.state.get();
  expect(sent.sending).toBe(false);
  expect(sent.submitted).toBe(true);
  expect(sent.active).toBe(true);
  expect(sent.following).toBe(body.id);
  expect(sent.error).toBe('');
  status=409;
  await expect(work.send({text:'Ещё'},'queue')).rejects.toMatchObject({status:409});
  expect(work.state.get().error).toContain('изменил');
  expect(polls()).toContain('?after=2');
  expect(work.state.get().sending).toBe(false);
  work.dispose();
});

it('при обрыве первой отправки сверяет журнал с исходным номером и не повторяет POST',async()=>{
  let messageId='';
  let posts=0;
  const {work}=setup((_,init)=>{
    if(init?.method==='POST'){
      posts++;
      messageId=JSON.parse(String(init.body)).id;
      throw new TypeError('Network');
    }
    return ok({events:[row(1,{kind:'input',id:messageId,mode:'now'})],active:true,revisions:[]});
  },{fresh:true});
  work.start();
  await work.send({text:'Тумба'},'now');
  await advance(0);
  expect(work.state.get().submitted).toBe(true);
  expect(posts).toBe(1);
  work.dispose();
});

it('при истечении сессии во время отправки закрывает данные и просит повторный вход',async()=>{
  const {work,onSessionLost}=setup((_,init)=>init?.method==='POST'?failure(401):ok({events:journal,active:false,revisions:[]}));
  work.start();
  await advance(0);
  await expect(work.send({text:'Тумба'},'now')).rejects.toMatchObject({status:401});
  expect(onSessionLost).toHaveBeenCalledOnce();
  expect(work.state.get().events).toEqual([]);
  work.dispose();
});

it('явный выбор версии снимает слежение и закрепления другой версии; в восстановлении игнорируется',async()=>{
  const two=[...revisions,rev('r2','j1',2,'r1')];
  const {work}=setup(()=>ok({events:journal,revisions:two,active:false}));
  work.start();
  await advance(0);
  work.set({pins:[{revisionId:'r1',partId:'p',name:'Д'}],chosen:'r1'});
  work.followTo('m9');
  work.select('r2',{revisionId:'r2',jobId:'j1'});
  const chosen=work.state.get();
  expect(chosen.chosen).toBe('r2');
  expect(chosen.manual).toBe(true);
  expect(chosen.following).toBe(false);
  expect(chosen.pins).toEqual([]);
  expect(chosen.assembly?.automatic).toBe(false);
  work.dispose();
});

it('производные величины экрана вычисляются из состояния и доступны компоненту',async()=>{
  const {work}=setup(()=>ok({events:[...journal,row(3,{kind:'end',jobId:'j1',revisionId:'r1',status:'completed',hasAssembly:true})],
    revisions,active:false}));
  work.start();
  await advance(0);
  const derived=deriveWork(work.state.get(),{id:ITEM,fromViewer:false});
  expect(derived.revision).toBe('r1');
  expect(derived.recovery).toBeUndefined();
  expect(derived.canDownload).toBe(false);
  expect(derived.file.downloadUrl).toBeUndefined();
  expect(derived.file.revisionId).toBe('r1');
  expect(derived.current).toBeNull();
  work.dispose();
});
