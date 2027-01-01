import { expect,it,vi } from 'vitest';
import { mergeUpdates, parentToSend, prepareSend, followMarker, recoverFollow } from '../../apps/frontend/src/live/state.js';
import type { EventRow } from '../../apps/frontend/src/live/types.js';

const row=(seq:number):EventRow=>({seq,kind:'input',at:'2026-01-01'});
const message={input:{text:'Сохрани ручку'},mode:'now' as const,profile:'astra'};
const screen={revisionId:'r',source:'sketch' as const,sha256:'e'.repeat(64),turnSeq:5,targetJobId:'a',
  frame:{jpeg:'ABC',xray:true,grid:false,dimensions:true}};

it('отправляет экран отдельно от референсов, после потери ответа не выбирает заново ни кадр, ни ветку',()=>{
  const capture=vi.fn(()=>screen);
  const base=vi.fn(()=>({baseRevisionId:'r',baseJobId:'a'}));
  const first=prepareSend(message,base,undefined,capture);
  expect(JSON.parse(first.body)).toEqual({...message,id:first.id,screen,baseRevisionId:'r',baseJobId:'a'});
  const next=prepareSend({...message,resumeJobId:'uncertain'},base,first,capture);
  expect(next).toBe(first);
  expect(base).toHaveBeenCalledTimes(1);
  expect(capture).toHaveBeenCalledTimes(1);
});

it('присоединяет уточнение к показанному рабочему ходу и не берёт связи из последней готовой версии',()=>{
  const base=vi.fn(()=>({baseRevisionId:'earlier',baseJobId:'old'}));
  const shown={source:'working' as const,jobId:'live',checkpointSeq:5,turnSeq:3,
    revisionId:'draft',sha256:'f'.repeat(64),frame:screen.frame};
  const envelope=prepareSend(message,base,undefined,()=>shown);
  expect(JSON.parse(envelope.body)).toEqual({...message,id:envelope.id,screen:shown});
  expect(base).not.toHaveBeenCalled();
  expect(envelope.baseJobId).toBeUndefined();
  expect(prepareSend(message,base,envelope,()=>undefined)).toBe(envelope);
});

it('при превышении лимита тела убирает только снимок и сохраняет привязку, позу и исходные вложения',()=>{
  const request={...message,input:{...message.input,images:[{type:'image' as const,mimeType:'image/png',data:'AA=='}]}};
  const size=vi.spyOn(Blob.prototype,'size','get').mockReturnValueOnce(64*1024*1024+1);
  try{
    const v=prepareSend(request,()=>undefined,undefined,()=>screen);
    expect(JSON.parse(v.body)).toEqual({...request,id:v.id,screen:{...screen,frame:{xray:true,grid:false,dimensions:true}}});
    expect(screen.frame.jpeg).toBe('ABC');
  }finally{size.mockRestore();}
});

it('после перезагрузки продолжает следить только за своим заданием той же вкладки и того же пользователя',()=>{
  const events:EventRow[]=[{...row(1),id:'command'},{...row(2),id:'command',kind:'start',jobId:'live'}];
  const route={itemId:'desk',userId:'owner',revisionId:'r',jobId:'old'};
  const mark=followMarker(route,events,true);
  expect(recoverFollow(mark,route,events)).toBe('command');
  expect(followMarker(route,events,false)).toBeNull();
  for(const other of [{itemId:'chest'},{userId:'other'},{userId:undefined},{revisionId:'s'},{jobId:'different'}])
    expect(recoverFollow(mark,{...route,...other},events)).toBeUndefined();
  expect(recoverFollow(mark,route,[{...row(1),id:'other'}])).toBeUndefined();
  expect(recoverFollow(null,route,events)).toBeUndefined();
  const waiting=[...events,{...row(3),id:'queued'}];
  expect(recoverFollow(followMarker(route,waiting,'queued'),route,waiting)).toBe('queued');
});

it('восстанавливает поток событий без дублей и не маскирует пропуски',()=>{
  const past=[row(1),row(2)];
  const next=mergeUpdates(past,[row(2),row(3)]);
  expect(next.map(r=>r.seq)).toEqual([1,2,3]);
  expect(past).toHaveLength(2);
  expect(mergeUpdates(next,[])).toBe(next);
  expect(()=>mergeUpdates(past,[row(4)])).toThrow();
});

it('ответ на текущий вопрос использует его диалог, при выборе старой версии создаёт вариант от неё',()=>{
  const revisions=['first','second'].map((id,i)=>({id,seq:i+1,parentId:i?'first':null,jobId:'job-'+i}));
  expect(parentToSend(revisions,'first')).toBe('first');
  expect(parentToSend(revisions,'second')).toBeUndefined();
  expect(parentToSend([],undefined)).toBeUndefined();
  expect(()=>parentToSend(revisions,'foreign')).toThrow();
});

it('не создаёт ещё одно ответвление при уточнении активного варианта и ответе на вопрос',()=>{
  const versions=['a','b'].map((id,i)=>({id,seq:i+1,parentId:i?'a':null,jobId:'job-'+i}));
  const log:EventRow[]=[
    {...row(3),id:'command',baseRevisionId:'a'}, {...row(4),kind:'start',id:'command',jobId:'fork'},
    {...row(5),kind:'progress',jobId:'fork'},
  ];
  expect(parentToSend(versions,'a',log)).toBeUndefined();
  expect(parentToSend(versions,'a',[...log,{...row(6),kind:'end',jobId:'fork',status:'questions'}])).toBeUndefined();
  expect(parentToSend(versions,'a',[...log,{...row(6),kind:'end',jobId:'fork',status:'completed'}])).toBe('a');
});

it('при потере ответа повторяет тот же запрос для прежней редакции, даже если агент уже начал ответвление',()=>{
  const request={input:{text:'Сделай стол больше'},mode:'now' as const,profile:'astra'};
  const v=prepareSend(request,()=> 'r1');
  expect(v.baseRevisionId).toBe('r1');
  const next=prepareSend(request,()=> undefined,v);
  expect(next.body).toBe(v.body);
  expect(JSON.parse(next.body)).toMatchObject({baseRevisionId:'r1',input:request.input});
  const resumed=prepareSend({...request,resumeJobId:'paused'},()=>undefined);
  expect(JSON.parse(resumed.body).resumeJobId).toBe('paused');
  expect(prepareSend(request,()=>undefined,resumed).body).toBe(resumed.body);
  const changed=prepareSend({...request,input:{text:'Сделай другой стол'}},()=> 'r2',next);
  expect(JSON.parse(changed.body).id).not.toEqual(JSON.parse(v.body).id);
  expect(JSON.parse(changed.body).baseRevisionId).toBe('r2');
});
