import { expect, it, vi } from 'vitest';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import type { Context, AssistantMessage, Model, Api } from '@earendil-works/pi-ai';
import { DesignSession } from '../../studio/agent/session.js';
import { JournalConflict, type Entry, type SessionKey } from '../../studio/agent/journal.js';
import type { Snapshot, Workspace } from '../../studio/agent/workspace.js';
import type { SessionArchive } from '../../studio/agent/archive.js';

const model:Model<Api> = {id:'test',provider:'private',api:'openai-responses',baseUrl:'https://example.test',
  name:'Test',reasoning:true,contextWindow:10000,maxTokens:4000,input:['text','image'],
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const scope={workspaceId:'a',itemId:'lamp'};
const command=(id:string,text:string,mode:'now'|'queue'='now')=>({id,input:{text},userId:'owner',profile:'writer',mode});
const question={name:'ask_user',arguments:{questions:[{question:'Высота?',options:['720','750']}]}};
const create={name:'build_model',arguments:{source:'пример'}};
const built=(id:string)=>({name:'build_model',arguments:{source:id}});
type Action = string | typeof question | typeof create;

function setup(actions:Action[],mayRun?:(scope:SessionKey,userId:string)=>Promise<boolean>){
  const entries:Entry[]=[];
  const data = new Map<string,Parameters<SessionArchive['save']>[1]>();
  const contexts:Context[]=[];
  const journal={
    read:async(key:SessionKey,after=0)=>key.workspaceId===scope.workspaceId && key.itemId===scope.itemId
      ? structuredClone(entries.slice(after)) : [],
    append:async(_:SessionKey,seq:number,key:string,event:Record<string,unknown>)=>{
      if(seq!==entries.length || entries.some(e=>e.key===key)) throw new JournalConflict();
      const entry={seq:seq+1,key,event:structuredClone(event),at:new Date().toISOString()};
      entries.push(entry);
      return entry;
    }
  };
  const archive={
    save:async(_:SessionKey,value:Parameters<SessionArchive['save']>[1])=>{
      const id='ref-'+data.size;
      data.set(id,structuredClone(value));
      return id;
    },
    load:async(key:SessionKey,id:string)=>{
      if(key.workspaceId!==scope.workspaceId || key.itemId!==scope.itemId) throw new Error('Вложение недоступно.');
      return structuredClone(data.get(id)!);
    },
  };
  let beforeReply:()=>Promise<void> = async()=>{};
  const signals:(AbortSignal|undefined)[]=[];
  const streamFn=(_model:Model<Api>,context:Context,options?:{signal?:AbortSignal})=>{
    signals.push(options?.signal);
    const stream=new AssistantMessageEventStream();
    contexts.push(structuredClone(context));
    const action=actions.shift()??'Готово';
    void beforeReply().then(()=>{
      const reason=typeof action==='string'?'stop':'toolUse';
      const msg:AssistantMessage={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:1,
        stopReason:reason,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:{...model.cost,total:0}},
        content:typeof action==='string'?[{type:'text',text:action}]:[{type:'toolCall',id:'call_'+contexts.length,...action}]};
      stream.push({type:'start',partial:msg});
      stream.push({type:'done',reason,message:msg});
      stream.end();
    });
    return stream;
  };
  const build=vi.fn((source:string,previous?:Snapshot)=>({
    id:source,parentId:previous?.id??null,program:{source,params:{}},
  } as Snapshot));
  const provider=vi.fn(()=>({model,streamFn}));
  const session=(key:SessionKey=scope)=>new DesignSession(key,{archive,journal,provider,mayRun,
    workspace:(previous?:Snapshot)=>{
      let current=previous;
      return {
        get current(){return current;},
        build:async({source}:{source:string})=>current=build(source,current),
        inspect:()=>({id:current?.id}),
      } as unknown as Workspace;
    },
  });
  return {session,entries,data,contexts,build,provider,journal,signals,intercept(fn:()=>Promise<void>){beforeReply=fn;}};
}

function screenFixture(actions:Action[]=['Выбрана ручка']){
  const suite=setup(actions);
  const {entries,data}=suite;
  const snapshot={id:'one',artifact:{hashes:{b3d:'a'.repeat(64)}}} as Snapshot;
  for(const jobId of ['first','second']){
    const ref='file-'+jobId;
    data.set(ref,{snapshot,history:[{role:'user',timestamp:0,content:'Сборка '+jobId}],
      trial:{revisionId:'one',sourceSha:snapshot.artifact.hashes.b3d,callId:'mount-'+jobId,
        maker:'Фабрика',article:jobId,drawerKeys:['box'],meshes:1,runnerAxes:2,
        sha256:(jobId==='first'?'b':'c').repeat(64),b3d:Buffer.from(jobId)}});
    for(const event of [{kind:'start',id:'seed',jobId},
      {kind:'progress',jobId,activity:{type:'tool_end',tool:'assess_runner',id:'mount-'+jobId,ok:true}},
      {kind:'end',jobId,ref,revisionId:'one',status:'completed',hasAssembly:true}])
      entries.push({seq:entries.length+1,key:event.kind+jobId,event,at:new Date().toISOString()});
  }
  const screen={source:'assembly' as const,revisionId:'one',jobId:'second',targetJobId:'second',
    turnSeq:entries.length,sha256:'c'.repeat(64),frame:{jpeg:'R0lG',xray:true,grid:false,dimensions:true,
      selected:{id:'b3d-5',sourceId:'face',name:'Фасад ящика'},motions:[{id:'runner',open:.75}]}};
  return {...suite,screen};
}

it('связывает вид с сообщением и отделяет кадр от фото, истории и публичного журнала',async()=>{
  const {session,screen,contexts,entries,data}=screenFixture([question,'Понятно']);
  const photo={type:'image' as const,mimeType:'image/png',data:'AAEC'};
  const task={...command('inspect','Эту деталь покрасить'),input:{text:'Эту деталь покрасить',images:[photo]},screen};
  const client=session();
  await client.send(task);
  await client.work();
  const last=contexts[0].messages.at(-1)!;
  const shown=JSON.stringify(last.content);
  expect(shown).toContain(screen.sha256);
  expect(shown).toContain('Фасад ящика');
  expect(shown).toContain('0.75');
  expect(shown).toContain('R0lG');
  expect(shown).toContain(photo.data);
  expect((await client.image('inspect',0)).data).toEqual(photo.data);
  await expect(client.image('inspect',1)).rejects.toThrow();
  expect(JSON.stringify(entries)).not.toContain('R0lG');
  expect(JSON.stringify(await client.events())).not.toMatch(/R0lG|b3d-5|sha256/);
  const held=entries.at(-1)!.event;
  expect(held.status).toBe('questions');
  expect(JSON.stringify(data.get(String(held.ref))?.history)).not.toContain('R0lG');
  const sketch={...screen,source:'sketch' as const,jobId:undefined,sha256:'a'.repeat(64),turnSeq:entries.length,
    frame:{...screen.frame,jpeg:'QUJD'}};
  await session().send({...command('answer','Оставь размеры'),screen:sketch});
  await session().work();
  const next=JSON.stringify(contexts.at(-1)!.messages);
  expect(next).toContain('Высота?');
  expect(next).toContain('QUJD');
  expect(next).not.toContain('R0lG');
  expect(next).toContain('sketch');
  expect((await client.events()).at(-1)?.assemblyJobId).toBe('second');
  await client.send(task);
  expect(entries.filter(e=>e.event.kind==='input')).toHaveLength(2);
  await expect(client.send({...task,screen:{...screen,frame:{...screen.frame,jpeg:'QUJD'}}})).rejects.toThrow(/уже использован/);
});

it('отклоняет подмену экрана между двумя сборками одной редакции до начала вызова',async()=>{
  const {session,screen,entries,provider}=screenFixture();
  const client=session();
  const task={...command('inspect','Поправь ручку'),screen};
  const first={...screen,jobId:'first',targetJobId:'first',sha256:'b'.repeat(64)};
  for(const change of [{sha256:'a'.repeat(64)},{turnSeq:2},{targetJobId:'first'},
    {jobId:'first'},{jobId:'other',targetJobId:'other'},{revisionId:'absent'}]){
    await expect(client.send({...task,screen:{...screen,...change}})).rejects.toThrow();
  }
  await expect(client.send({...task,baseJobId:'first',baseRevisionId:'one'})).rejects.toThrow();
  await expect(client.send({...task,screen:first})).rejects.toThrow();
  expect(entries).toHaveLength(6);
  expect(provider).not.toHaveBeenCalled();
  await client.send({...task,screen:first,baseJobId:'first',baseRevisionId:'one'});
  await client.work();
  expect((await client.events()).at(-1)?.assemblyJobId).toBe('first');
});

it('включает кадр уточнения только после его поступления в текущий ход',async()=>{
  const {session,contexts,entries,intercept,screen,provider}=screenFixture(['Первый ответ','Понял']);
  await session().send({...command('a','Проверь'),screen});
  intercept(async()=>{
    if(contexts.length!==1)return;
    const turnSeq=entries.filter(e=>e.event.kind==='start').at(-1)!.seq;
    await session().send({...command('b','Теперь посмотри здесь'),screen:{...screen,turnSeq,
      frame:{...screen.frame,jpeg:'QUJD'}}});
  });
  await session().work();
  expect(provider).toHaveBeenCalledTimes(1);
  expect(contexts).toHaveLength(2);
  expect(JSON.stringify(contexts[0].messages)).not.toContain('QUJD');
  expect(JSON.stringify(contexts[1].messages.at(-1))).toContain('QUJD');
  expect(JSON.stringify(contexts[1].messages.at(-1))).toContain('Теперь посмотри здесь');
});

it.each(['questions','unknown','failed'] as const)('не подменяет показанную сборку при продолжении после %s',async status=>{
  const {session,screen,entries,data}=screenFixture();
  const client=session();
  const questionId='prompt';
  const base={...command('edited','Сверь ручку'),baseRevisionId:'one',baseJobId:'first'};
  await client.send(base);
  const event=(row:Record<string,unknown>)=>entries.push({key:'add-'+entries.length,seq:entries.length+1,
    event:row,at:new Date().toISOString()});
  event({kind:'start',jobId:questionId,id:base.id});
  data.set('pending',{history:[],snapshot:{id:'not-yet-published',parentId:'one'} as Snapshot});
  event({kind:'end',jobId:questionId,status,...(status==='questions'?{revisionId:'not-yet-published',ref:'pending'}:{})});
  const message={...command('reply','Сверь эту деталь'),screen:{...screen,turnSeq:entries.length},
    ...(status==='unknown'?{resumeJobId:questionId}:{})};
  await expect(client.send(message)).rejects.toThrow(/изменился/);
  const matching={...message.screen,sha256:'b'.repeat(64),jobId:'first',targetJobId:'first'};
  await client.send({...message,screen:matching});
  expect(entries.at(-1)?.event).toMatchObject({kind:'input',id:message.id});
});

it('не даёт новому сообщению второй вкладки незаметно примкнуть к ещё не стартовавшей чужой задаче',async()=>{
  const {session,screen,entries}=screenFixture();
  const client=session();
  const next={...command('first-work','Сделай новый вариант'),screen};
  await client.send(next);
  await expect(client.send({...command('another','Замени только её'),screen})).rejects.toThrow(/изменился/);
  await client.send(next);
  expect(entries.filter(e=>e.event.kind==='input')).toHaveLength(1);
});

it('кадр не считается пользовательским референсом для следующего уточнения',async()=>{
  const ask={name:'ask_user',arguments:{questions:[{question:'Этот образец?',imageIndex:0}]}};
  const {session,screen,contexts}=screenFixture([ask as Action,'Запрошу фото']);
  await session().send({...command('a','Новый декор'),screen});
  await session().work();
  expect(contexts).toHaveLength(2);
  expect(contexts.at(-1)?.messages.at(-1)).toMatchObject({role:'toolResult',isError:true});
});

it('берёт контекст выбранной сборки даже при нескольких ответах об одной редакции',async()=>{
  const {session,entries,data,contexts}=setup(['Изменено']);
  const snapshot={id:'one',artifact:{hashes:{b3d:'sha'}}} as Snapshot;
  for(const name of ['первая','вторая','третья']){
    const ref='file-'+name;
    data.set(ref,{snapshot,history:[{role:'user',timestamp:0,content:name}],
      trial:{revisionId:'one',sourceSha:'sha',callId:'mount-'+name,maker:'Производитель',article:'S',
        drawerKeys:['a'],meshes:1,runnerAxes:2,sha256:'proof',b3d:Buffer.from('test')}});
    for(const event of [{kind:'start',id:'seed',jobId:name},
      {kind:'progress',jobId:name,activity:{type:'tool_end',tool:'assess_runner',id:'mount-'+name,ok:true}},
      {kind:'end',jobId:name,ref,revisionId:'one',status:'completed',hasAssembly:true}])
      entries.push({seq:entries.length+1,key:event.kind+name,event,at:new Date().toISOString()});
  }
  const task={...command('edit','Новая ручка'),baseRevisionId:'one',baseJobId:'вторая'};
  const client=session();
  await expect(client.send({...task,baseJobId:'чужая'})).rejects.toThrow();
  await expect(client.send({...task,baseRevisionId:undefined})).rejects.toThrow();
  await client.send(task);
  await expect(client.send({...task,baseJobId:'первая'})).rejects.toThrow();
  await client.work();
  expect(contexts).toHaveLength(1);
  expect(contexts[0].messages.filter(m=>m.role==='user').map(m=>m.content)).toEqual(['вторая','Новая ручка']);
  expect(JSON.stringify(await client.events())).not.toContain('file-вторая');
  const answer=(await client.events()).at(-1);
  expect(answer?.assemblyJobId).toBe('вторая');
  expect(answer?.carriedJobId).toBeUndefined();
});

it('консультация после явного снятия сборки не возвращает предыдущую фурнитуру',async()=>{
  const {session,entries,data}=setup(['Обсудили эскиз']);
  const snapshot={id:'one',artifact:{hashes:{b3d:'base'}}} as Snapshot;
  data.set('before',{snapshot,history:[]});
  entries.push({seq:1,key:'end/cleared',at:new Date().toISOString(),event:{
    kind:'end',jobId:'cleared',revisionId:'one',ref:'before',status:'completed',assemblyCleared:true}});
  const client=session();
  await client.send(command('1','Обсудим цвет'));
  await client.work();
  expect((await client.events()).at(-1)).toMatchObject({assemblyCleared:true,revisionId:'one'});
  await expect(client.send({...command('2','Другая'),baseRevisionId:'one',baseJobId:'cleared'})).rejects.toThrow();
});

it('перезагрузка после вопроса сохраняет варианты и историю, дубликат не вызывает модель повторно',async()=>{
  const {session,contexts}=setup([question,'Выбрана высота 750 мм']);
  const first=session();
  const cmd=command('1','Собери стол');
  await Promise.all([first.send(cmd),session().send(cmd)]);
  await Promise.all([first.work(),session().work()]);
  const events=await first.events();
  expect(contexts).toHaveLength(1);
  expect(JSON.stringify(events)).toContain('Высота?');
  expect(JSON.stringify(events)).not.toContain('ref-');
  expect(await session().events(events.at(-1)!.seq)).toEqual([]);
  await session().send(cmd);
  await session().work();
  expect(contexts).toHaveLength(1);
  await expect(first.send(command('1','Другой запрос'))).rejects.toThrow();
  await session().send(command('2','750 мм'));
  await session().work();
  expect(JSON.stringify(contexts[1].messages)).toContain('Собери стол');
  expect(JSON.stringify(contexts[1].messages)).toContain('Высота?');
  expect(JSON.stringify(contexts[1].messages)).toContain('750 мм');
  expect(JSON.stringify(await first.events(events.at(-1)!.seq))).toContain('Выбрана высота 750 мм');
});

it('принимает уточнение до запуска устаревшего инструмента и отдельно выполняет очередь',async()=>{
  const {session,contexts,build,intercept,provider}=setup([create,'Верх белый','Поменял ножки']);
  const owner=session();
  await owner.send(command('1','Сделай стол'));
  intercept(async()=>{
    if(contexts.length!==1)return;
    await session().send(command('2','Сделай ещё верх белым'));
    await session().send(command('3','Поменяй ножки','queue'));
  });
  await owner.work();
  expect(build).not.toHaveBeenCalled();
  expect(JSON.stringify(contexts[1])).toContain('Сделай ещё верх белым');
  expect(JSON.stringify(contexts[1])).not.toContain('Поменяй ножки');
  expect(JSON.stringify(contexts[2])).toContain('Поменяй ножки');
  expect(provider).toHaveBeenCalledTimes(2);
});

it.each(['отозван доступ','проверка недоступна'])('до запуска очереди перепроверяет автора и пропускает снятый ход, если %s',async reason=>{
  let canEdit=true;
  const mayRun=vi.fn(async(_scope:SessionKey,userId:string)=>{
    if(userId!=='editor' || canEdit)return true;
    if(reason==='проверка недоступна')throw new Error('Временный сбой');
    return false;
  });
  const {session,contexts,intercept,provider,entries}=setup(['Начал','Завершил'],mayRun);
  const owner=session();
  await owner.send(command('1','Собери комод'));
  intercept(async()=>{
    if(contexts.length!==1)return;
    await session().send({...command('2','Сними ручки'),userId:'editor'});
    await session().send(command('3','Сделай корпус белым','queue'));
    canEdit=false;
  });
  await owner.work();
  expect(provider).toHaveBeenCalledTimes(2);
  expect(mayRun.mock.calls).toEqual([[scope,'owner'],[scope,'editor'],[scope,'owner']]);
  const cancelled=entries.find(e=>e.event.kind==='start' && e.event.id==='2')!.event.jobId;
  expect(await owner.events()).toContainEqual(expect.objectContaining({kind:'end',jobId:cancelled,status:'cancelled'}));
  expect(contexts[1].messages.filter(m=>m.role==='user').map(m=>m.content))
    .toEqual(['Собери комод','Сделай корпус белым']);
  canEdit=true;
  await session().work();
  expect(provider).toHaveBeenCalledTimes(2);
});

it.each([true,false])('перед повтором потерянного хода проверяет автора и его уточнения, доступ редактора %s',async allowed=>{
  let canEdit=true;
  const {session,entries,intercept,contexts}=setup(['Потерянный ответ','Готово'],async(_,userId)=>userId==='owner' || canEdit);
  await session().send({...command('1','Сделай выше'),userId:'editor'});
  intercept(async()=>{
    if(contexts.length!==1)return;
    const run=entries.find(e=>e.event.kind==='start')!;
    await session().send({...command('2','Убери полку'),userId:'editor'});
    await session().interruptLostWorker(String(run.event.jobId));
  });
  await session().work();
  canEdit=allowed;
  await session().send({...command('3','Сделай двери белыми'),resumeJobId:(await session().dispatchState()).pausedJobId});
  await session().work();
  expect(contexts[1].messages.filter(m=>m.role==='user').map(m=>m.content))
    .toEqual(allowed?['Сделай выше','Убери полку','Сделай двери белыми']:['Сделай двери белыми']);
});

it('не подмешивает в оплаченный ход чужое уточнение с устаревшей привязкой к нему',async()=>{
  const {session,entries,intercept,contexts}=setup(['Готово'],async(_,userId)=>userId==='owner');
  await session().send(command('1','Сделай комод'));
  intercept(async()=>{
    if(contexts.length!==1)return;
    await session().send({...command('2','Убери ручки'),userId:'editor'});
    // Старое событие, записанное до разделения авторов уточнений.
    entries.at(-1)!.event.join=entries.find(e=>e.event.kind==='start')!.event.jobId;
  });
  await session().work();
  expect(contexts).toHaveLength(1);
  expect(JSON.stringify((await session().restore()).history)).not.toContain('Убери ручки');
});

it('отмена до расчёта снимает только первое задание и не включает его в следующее',async()=>{
  const {session,contexts,entries}=setup(['Учёл']);
  await session().send(command('1','Собери кухню'));
  await session().send(command('2','Собери полку','queue'));
  await session().stop();
  expect(entries.at(-1)?.event).toMatchObject({kind:'end',status:'cancelled'});
  expect(await session().dispatchState()).toMatchObject({queued:true});
  await session().work();
  expect(contexts).toHaveLength(1);
  expect(contexts[0].messages.filter(m=>m.role==='user').map(m=>m.content)).toEqual(['Собери полку']);
  expect(await session().dispatchState()).toMatchObject({queued:false});
});

it('если работник опередил отмену при старте, отменяет именно этот ход даже после потери работника',async()=>{
  const {session,contexts,entries,journal}=setup(['Учёл']);
  await session().send(command('1','Собери кухню'));
  await session().send(command('2','Собери полку','queue'));
  const append=journal.append;
  vi.spyOn(journal,'append').mockImplementationOnce(async(...args)=>{
    await append(scope,entries.length,'start/race',{kind:'start',id:'1',jobId:'race'});
    return append(...args);
  });
  await session().stop();
  expect(entries.at(-1)?.event).toMatchObject({kind:'stop',jobId:'race'});
  await session().interruptLostWorker('race');
  expect(entries.at(-1)?.event).toMatchObject({kind:'end',jobId:'race',status:'cancelled'});
  await session().work();
  expect(contexts.map(c=>c.messages.filter(m=>m.role==='user').map(m=>m.content))).toEqual([['Собери полку']]);
});

it('после фиксации отмены до старта потеря соединения не делает её неопределённым ходом',async()=>{
  const {session,contexts,entries,journal}=setup([]);
  await session().send(command('1','Собери кухню'));
  const append=journal.append;
  vi.spyOn(journal,'append').mockImplementation(async(...args)=>{
    if(args[3].kind==='end')throw Error('Разрыв');
    return append(...args);
  });
  await expect(session().stop()).rejects.toThrow('Разрыв');
  vi.restoreAllMocks();
  const {active}=await session().dispatchState();
  expect(active).toBeTruthy();
  await session().interruptLostWorker(active!);
  await session().work();
  expect(entries.at(-1)?.event).toMatchObject({status:'cancelled'});
  expect(contexts).toHaveLength(0);
});

it.each([true,false])('не повторяет прерванный платный ход через старую очередь, отмена паузы %s',async cancel=>{
  const {session,contexts,entries,intercept}=setup(['Потерянный ход','Готово','Принято']);
  await session().send(command('1','Сделай стол'));
  await session().send(command('2','Измени цвет ножек','queue'));
  intercept(async()=>{
    if(contexts.length===1)await session().interruptLostWorker(String(entries.find(e=>e.event.kind==='start')!.event.jobId));
  });
  await session().work();
  await session().work();
  expect(contexts).toHaveLength(1);
  const snapshot=structuredClone(entries);
  expect(await session().dispatchState()).toMatchObject({paused:true,queued:false});
  const {pausedJobId}=await session().dispatchState();
  expect(pausedJobId).toBeTruthy();
  await expect(session().send(command('late','Уточнение до паузы','queue'))).rejects.toThrow('Очередь изменилась');
  await expect(session().stop()).rejects.toThrow('Очередь изменилась');
  if(cancel){
    await session().stop(pausedJobId);
    expect(entries.at(-1)?.event).toMatchObject({kind:'end',status:'cancelled',discardPending:true});
  }
  const commandAfter={...command('3',cancel?'Новый шкаф':'Продолжай'),resumeJobId:cancel?undefined:pausedJobId};
  await session().send(commandAfter);
  await session().send(commandAfter);
  await expect(session().stop(pausedJobId)).rejects.toThrow('Очередь изменилась');
  expect(await session().dispatchState(snapshot)).toMatchObject({paused:true,queued:false});
  expect(await session().dispatchState()).toMatchObject({queued:true});
  await session().work();
  const messages=contexts.at(-1)!.messages.filter(m=>m.role==='user').map(m=>m.content);
  expect(messages).toEqual(cancel?['Новый шкаф']:['Сделай стол','Измени цвет ножек','Продолжай']);
});

it('потеря блокировки прерывает Pi, исключает сохранение позднего ответа и запуск очереди',async()=>{
  const {session,contexts,signals,entries,intercept}=setup(['Не публиковать','Не запускать']);
  const lease=new AbortController();
  await session().send(command('1','Стол'));
  await session().send(command('2','Тумба','queue'));
  intercept(async()=>lease.abort());
  await session().work(lease.signal);
  expect(signals[0]?.aborted).toBe(true);
  expect(contexts).toHaveLength(1);
  expect(entries.some(e=>e.event.kind==='end')).toBe(false);
  const {active}=await session().dispatchState();
  expect(active).toBeTruthy();
  await session().interruptLostWorker(active!);
  expect(entries.at(-1)?.event).toMatchObject({status:'unknown'});
});

it('потеря блокировки перед запуском не расходует запрос и не забирает следующее задание',async()=>{
  const lease=new AbortController();
  const {session,entries,contexts}=setup([],async()=>{lease.abort();return true;});
  await session().send(command('1','Стол'));
  await session().send(command('2','Тумба','queue'));
  await session().work(AbortSignal.abort());
  expect(entries.some(e=>e.event.kind==='start')).toBe(false);
  await session().work(lease.signal);
  expect(contexts).toHaveLength(0);
  expect(entries.filter(e=>e.event.kind==='start')).toHaveLength(1);
  expect(entries.some(e=>e.event.kind==='end')).toBe(false);
});

it('отмена с другой вкладки исключает поздний ответ и повторный запуск',async()=>{
  const {session,contexts,intercept,entries}=setup(['уже не нужно']);
  const owner=session();
  await owner.send(command('1','Сделай модель'));
  intercept(async()=>{await session().stop();});
  await owner.work();
  await session().work();
  expect(contexts).toHaveLength(1);
  expect(JSON.stringify(entries)).not.toContain('уже не нужно');
  expect(JSON.stringify(await owner.events())).toContain('cancelled');
});

it('после потери процесса не начинает неизвестный платный ход заново',async()=>{
  const {session,contexts,entries}=setup(['Ответ получен']);
  const owner=session();
  await owner.send(command('1','Сделай модель'));
  await owner.work();
  const index=entries.findIndex(e=>e.event.kind==='start');
  expect(index).toBeGreaterThanOrEqual(0);
  entries.splice(index+1);
  await session().work();
  expect(contexts).toHaveLength(1);
  await session().interruptLostWorker(String(entries[index].event.jobId));
  await session().work();
  expect(contexts).toHaveLength(1);
  expect(JSON.stringify(await owner.events())).toContain('unknown');
});

it('после потери процесса передаёт исходное задание и уточнение только при явном продолжении',async()=>{
  const {session,contexts,entries,intercept}=setup(['Ответ потерян','Продолжил работу']);
  const initial=command('1','Собери тумбу с двумя ящиками');
  const extra=command('2','Ширину измени на 470 мм');
  const resume=command('3','Продолжай');
  await session().send(initial);
  intercept(async()=>{
    if(contexts.length!==1)return;
    const run=entries.find(e=>e.event.kind==='start')!;
    await session().send(extra);
    await session().interruptLostWorker(String(run.event.jobId));
  });
  await session().work();
  await session().work();
  expect(contexts).toHaveLength(1);
  expect(JSON.stringify(await session().events())).toContain('unknown');
  await session().send({...resume,resumeJobId:(await session().dispatchState()).pausedJobId});
  await session().work();
  expect(contexts).toHaveLength(2);
  const resumed=contexts[1].messages;
  expect(resumed.filter(m=>m.role==='user').map(m=>m.content))
    .toEqual([initial.input.text,extra.input.text,resume.input.text]);
  expect(JSON.stringify(resumed)).not.toContain('Ответ потерян');
});

it('восстанавливает из событий пометки, ответы и порядок фото, отдаёт файлы отдельно только в области изделия',async()=>{
  const {session}=setup(['Уточнения получены']);
  const images=[
    {type:'image' as const,mimeType:'image/png',data:'AAEC'},
    {type:'image' as const,mimeType:'image/jpeg',data:'AQID'},
  ];
  const text='Оставь правую боковину';
  const notes=[{revisionId:'r-7',partId:'left',text:'Здесь шпон'}];
  const answers=[{question:'Размер?',answer:'780 мм'}];
  await session().send({...command('photo',text),input:{text,images,notes,answers}});
  await session().work();
  const afterReload=session();
  const events=await afterReload.events();
  expect(events).toContainEqual(expect.objectContaining({kind:'input',id:'photo',input:{
    text,notes,answers,images:[{index:0,mimeType:'image/png'},{index:1,mimeType:'image/jpeg'}],
  }}));
  expect(JSON.stringify(events)).not.toMatch(/AAEC|AQID|ref-|"data":|"ref":|"digest":/);
  expect(await afterReload.image('photo',1)).toEqual(images[1]);
  expect(await afterReload.image('photo',0)).toEqual(images[0]);
  await expect(afterReload.image('photo',2)).rejects.toThrow();
  await expect(session({...scope,workspaceId:'b'}).image('photo',0)).rejects.toThrow();
  await expect(session({...scope,itemId:'other'}).image('photo',0)).rejects.toThrow();
});

it('ответвляет от первого завершения без более поздних вопросов и сохраняет исходную ветку',async()=>{
  const {session,entries,contexts,build}=setup([
    built('a'),'Собрал полку',question,'Ответ принят',built('b'),'Второй вариант',
    built('c'),'Третий вариант',
  ]);
  const owner=session();
  await owner.send(command('1','Собери полку'));
  await owner.work();
  const origin=await owner.restore();
  await owner.send(command('2','Уточни высоту'));
  await owner.work();
  await owner.send(command('3','750 мм'));
  await owner.work();
  expect((await owner.restore()).history.length).toBeGreaterThan(origin.history.length);
  await owner.send(command('4','Добавь перегородку'));
  await owner.work();
  const branch={...command('5','Покрась в синий'),baseRevisionId:'a'};
  await Promise.all([session().send(branch),owner.send(branch)]);
  await session().work();
  expect(build.mock.calls.map(([id,prev])=>[id,prev?.id])).toEqual([['a',undefined],['b','a'],['c','a']]);
  expect(contexts.at(-2)?.messages.filter(m=>m.role==='user').map(m=>m.content))
    .toEqual(['Собери полку','Покрась в синий']);
  const reopened=session();
  expect(await reopened.restore('a')).toEqual(origin);
  expect((await reopened.restore('b')).snapshot).toMatchObject({id:'b',parentId:'a'});
  expect((await reopened.restore()).snapshot).toMatchObject({id:'c',parentId:'a'});
  const ends=entries.filter(e=>e.event.kind==='end');
  expect(await reopened.revisions()).toEqual([0,3,4].map((at,i)=>({
    id:['a','b','c'][i],parentId:i?'a':null,jobId:ends[at].event.jobId,seq:ends[at].seq,
  })));
  await expect(owner.send({...branch,baseRevisionId:'b'})).rejects.toThrow();
  await expect(owner.send(command('5','Покрась в синий'))).rejects.toThrow();
  await owner.send(branch);
  await owner.work();
  expect(build).toHaveBeenCalledTimes(3);
});

it('не отправляет команды другой редакции в уже запущенное построение',async()=>{
  const {session,intercept,contexts,build}=setup([built('a'),'Первая',built('b'),'Вторая',built('c'),'Третья']);
  const owner=session();
  await owner.send(command('1','Стол'));
  await owner.work();
  intercept(async()=>{
    if(contexts.length===3)await session().send({...command('3','Низ чёрный'),baseRevisionId:'a'});
  });
  await owner.send(command('2','Верх белый'));
  await owner.work();
  expect(build.mock.calls.map(([id,prev])=>[id,prev?.id])).toEqual([['a',undefined],['b','a'],['c','a']]);
  expect(JSON.stringify(contexts[3])).not.toContain('Низ чёрный');
  expect(JSON.stringify(contexts[4])).not.toContain('Верх белый');
});

it('отделяет промежуточный снимок от открываемого родителя и поддерживает старые записи',async()=>{
  const {session,entries}=setup([built('tmp1'),built('a'),'Первая',built('tmp2'),built('b'),'Вторая']);
  const owner=session();
  for(const id of ['1','2']){
    await owner.send(command(id,'Сделай вариант '+id));
    await owner.work();
  }
  const ends=entries.filter(e=>e.event.kind==='end');
  expect(ends.map(e=>e.event.parentId)).toEqual([null,'a']);
  expect((await owner.restore('a')).snapshot?.parentId).toBe('tmp1');
  expect((await owner.restore('b')).snapshot?.parentId).toBe('tmp2');
  const expected=ends.map((e,i)=>({id:i?'b':'a',parentId:i?'a':null,jobId:e.event.jobId,seq:e.seq}));
  expect(await owner.revisions()).toEqual(expected);
  for(const e of ends)delete e.event.parentId;
  expect(await session().revisions()).toEqual(expected);
  await expect(owner.restore('tmp1')).rejects.toThrow();
  await expect(owner.send({...command('3','Измени'),baseRevisionId:'tmp2'})).rejects.toThrow();
});

it('проверяет доступ к редакции по изделию и рабочей области до постановки в очередь',async()=>{
  const {session,entries,contexts}=setup([built('a'),'Готово']);
  await session().send(command('1','Полка'));
  await session().work();
  const length=entries.length;
  for(const key of [{...scope,itemId:'другое'},{...scope,workspaceId:'другое'}]){
    const other=session(key);
    expect(await other.revisions()).toEqual([]);
    await expect(other.restore('a')).rejects.toThrow();
    await expect(other.send({...command('2','Поменяй цвет'),baseRevisionId:'a'})).rejects.toThrow();
  }
  await expect(session().send({...command('3','Измени'),baseRevisionId:''})).rejects.toThrow();
  await expect(session().send({...command('3','Измени'),baseRevisionId:'unknown'})).rejects.toThrow();
  expect(entries).toHaveLength(length);
  expect(contexts).toHaveLength(2);
});

it('явный возврат не включает пожелания из сорванного хода другой ветки',async()=>{
  const {session,contexts,entries,intercept}=setup([built('a'),'Первая','Отменённая','Новая']);
  const owner=session();
  await owner.send(command('1','Полка'));
  await owner.work();
  intercept(async()=>{
    if(contexts.length!==3)return;
    const run=[...entries].reverse().find(e=>e.event.kind==='start')!;
    await owner.send(command('3','Ножки из латуни'));
    await session().interruptLostWorker(String(run.event.jobId));
  });
  await owner.send(command('2','Сделай выше'));
  await owner.work();
  await owner.send({...command('4','Окрась дно'),baseRevisionId:'a',resumeJobId:(await owner.dispatchState()).pausedJobId});
  await owner.work();
  expect(contexts[3]?.messages.filter(m=>m.role==='user').map(m=>m.content))
    .toEqual(['Полка','Окрась дно']);
});

it.each([
  {issue:{kind:'unavailable',httpStatus:503},expected:'failed'},
  {issue:{kind:'rate',httpStatus:429},expected:'failed'},
  {issue:{kind:'network'},expected:'unknown'},
  {issue:{kind:'ledger'},expected:'unknown'},
  {issue:{kind:'access',message:'external-secret'},expected:'failed'},
  {issue:{kind:'arbitrary-external-secret'},expected:'failed'},
])('сохраняет безопасную причину ответа в конце только своего задания $issue.kind',async({issue,expected})=>{
  const {provider,session,entries}=setup([]);
  const api=session();
  let unconfirmed=false;
  provider.mockImplementationOnce(()=>({
    model,issue,get unconfirmed(){return unconfirmed;},
    streamFn:()=>{
      const stream=new AssistantMessageEventStream();
      unconfirmed=expected==='unknown';
      const error:AssistantMessage={role:'assistant',content:[],provider:model.provider,model:model.id,api:model.api,
        stopReason:'error',timestamp:0,errorMessage:'external-secret',
        usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{...model.cost,total:0}}};
      stream.push({type:'error',reason:'error',error});
      stream.end();
      return stream;
    },
  }));
  await api.send(command('1','Собери тумбу'));
  await api.work();
  const end=entries.at(-1)!.event;
  expect(end).toMatchObject({kind:'end',status:expected});
  expect(end.issue).toEqual(JSON.stringify(issue).includes('external-secret')?undefined:issue);
  expect(JSON.stringify(entries)).not.toContain('external-secret');
  expect(entries.some(r=>r.event.kind!=='end'&&r.event.issue!==undefined)).toBe(false);
  expect((await api.dispatchState()).paused===true).toBe(expected==='unknown'||end.issue!==undefined);
});

it('при успешном завершении не оставляет прежнюю диагностику поставщика',async()=>{
  const {session,entries,provider}=setup(['Проверил.']);
  const initial=provider.getMockImplementation()!;
  provider.mockImplementation(()=>({...initial(),issue:{kind:'access',httpStatus:403}}));
  const owner=session();
  await owner.send(command('1','Опиши'));
  await owner.work();
  expect(entries.at(-1)?.event).toMatchObject({kind:'end',status:'completed'});
  expect(entries.at(-1)?.event).not.toHaveProperty('issue');
});

it.each(['обрыв ответа','сбой записи расхода','обрыв и сбой записи статуса','отказ до отправки','отказ поставщика'])(
  'различает ошибки в очереди и ждёт подтверждения после отказа или неизвестного исхода, %s',async reason=>{
    const {createProvider}=await import('../../studio/provider/agent.js');
    const {session,entries,provider,journal}=setup([]);
    const current=session();
    const lostStatus=reason==='обрыв и сбой записи статуса';
    const unknown=reason==='обрыв ответа'||reason==='сбой записи расхода'||lostStatus;
    const paused=unknown||reason==='отказ поставщика';
    if(lostStatus){
      const append=journal.append;
      let first=true;
      journal.append=async(...args)=>{
        if(first && args[3].kind==='end'){
          first=false;
          throw Error('Запись временно недоступна');
        }
        return append(...args);
      };
    }
    const finish=vi.fn(async(_workspace:string,_id:string,outcome:{status:string})=>{
      if(reason==='сбой записи расхода')throw new Error('Временная ошибка хранения.');
      return outcome;
    });
    const ledger={
      begin:async()=>{
        if(reason==='отказ до отправки')throw new Error('Не удалось создать попытку.');
        return true;
      },finish,
    } as unknown as import('../../studio/usage/ledger.js').UsageLedger;
    const fetchImpl=vi.fn(async()=>{
      if(reason==='обрыв ответа'||lostStatus)throw new Error('Потеря соединения');
      if(reason==='отказ поставщика')return new Response('{}',{status:401});
      const data={id:'chat',model:'test',choices:[{index:0,delta:{role:'assistant',content:'Ответ'},finish_reason:'stop'}]};
      return new Response('data: '+JSON.stringify(data)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
    });
    const source={provider:'test',baseUrl:'https://test.example/v1'};
    provider.mockImplementation(()=>createProvider({
      profile:{...source,protocol:'chat',version:'v1',secretRef:'fixture',model:'test',images:false,
        maxOutput:1024,contextWindow:8192,tariff:null},
      task:{...scope,revisionId:null,jobId:'job-1',userId:'owner',role:'designer',operation:'create'},
      resolver:async()=>({...source,apiKey:'fixture'}),ledger,fetchImpl,
    }));
    await current.send(command('1','Собери кухню'));
    await current.send(command('2','Измени мойку','queue'));
    await current.work();
    await session().work();
    expect(entries.filter(e=>e.event.kind==='end').map(e=>e.event.status))
      .toEqual(unknown?['unknown']:paused?['failed']:['failed','failed']);
    expect(!!(await current.dispatchState()).paused).toBe(paused);
    expect(fetchImpl).toHaveBeenCalledTimes(paused?1:0);
    if(reason==='обрыв ответа')expect(finish.mock.calls[0][2].status).toBe('unknown');
    if(reason==='сбой записи расхода')expect(finish.mock.calls[0][2].status).toBe('answered');
  });
