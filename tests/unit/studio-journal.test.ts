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

it('задание завершилось во время слежения: версия и сборка выбраны, слежение снято, на узком экране чат скрыт',async()=>{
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
  expect(done.hidden).toBe(true);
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
  expect(gone.syncError).toBe('Отказ');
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

it('обновление перезапускает опрос немедленно, остановка прерывает запрос и отменяет таймер',async()=>{
  let resolve:(value:unknown)=>void=()=>{};
  const {work}=setup(()=>new Promise(r=>{resolve=r;}));
  work.start();
  work.refresh();
  await advance(0);
  resolve(ok({events:journal,revisions,active:false}));
  await advance(0);
  expect(work.state.get().events).toEqual(journal);
  expect(polls()).toBe('?after=0 ?after=0');
  work.dispose();
  await advance(10000);
  expect(polls()).toBe('?after=0 ?after=0');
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
  expect(work.state.get().error).toBe('Отказ');
  expect(polls()).toContain('?after=2');
  expect(work.state.get().sending).toBe(false);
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
  expect(derived.canDownload).toBe(true);
  expect(derived.file.revisionId).toBe('r1');
  expect(derived.current).toBeNull();
  work.dispose();
});
