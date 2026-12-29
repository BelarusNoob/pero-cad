import { expect, it, vi } from 'vitest';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import type { createProvider } from '../../studio/provider/agent.js';
import type { SessionArchive } from '../../studio/agent/archive.js';
import { JournalConflict, type Entry, type SessionKey } from '../../studio/agent/journal.js';
import { DesignSession } from '../../studio/agent/session.js';
import type { Snapshot, Workspace } from '../../studio/agent/workspace.js';

const scope:SessionKey={workspaceId:'test',itemId:'shelf'};
const model:Model<Api>={id:'local',name:'local',provider:'fake',api:'openai-responses',baseUrl:'https://example.test',
  reasoning:true,contextWindow:32000,maxTokens:4000,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const command=(id:string,text:string)=>({id,input:{text},userId:'owner',profile:'writer',mode:'now' as const});

function finish(stream:AssistantMessageEventStream,reason:'toolUse'|'stop'|'error'|'aborted',id:string) {
  const message:AssistantMessage={role:'assistant',api:model.api,provider:model.provider,model:model.id,
    stopReason:reason,timestamp:1,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:{...model.cost,total:0}},
    content:reason==='toolUse'?[{type:'toolCall',id:'call_'+id,name:'build_model',arguments:{source:id}}]:
      reason==='stop'?[{type:'text',text:'Проверил полку.'}]:[]};
  if(reason==='error'||reason==='aborted') stream.push({type:'error',reason,error:message});
  else stream.push({type:'done',reason,message});
  stream.end();
}

function setup(streamFn:ReturnType<typeof createProvider>['streamFn']) {
  const entries:Entry[]=[];
  const data=new Map<string,Parameters<SessionArchive['save']>[1]>();
  const journal={
    read:async(_:SessionKey,after=0)=>structuredClone(entries.slice(after)),
    append:async(_:SessionKey,seq:number,key:string,event:Entry['event'])=>{
      if(seq!==entries.length || entries.some(e=>e.key===key)) throw new JournalConflict();
      const entry={seq:seq+1,key,event:structuredClone(event),at:new Date().toISOString()};
      entries.push(entry);
      return entry;
    },
  };
  const archive={
    save:async(_:SessionKey,value:Parameters<SessionArchive['save']>[1])=>{
      const ref='local-'+data.size;
      data.set(ref,structuredClone(value));
      return ref;
    },
    load:async(_:SessionKey,ref:string)=>structuredClone(data.get(ref)!),
  };
  const build=vi.fn((source:string,previous?:Snapshot)=>({
    id:source,parentId:previous?.id??null,program:{source,params:{}},
  } as Snapshot));
  const session=()=>new DesignSession(scope,{journal,archive,provider:()=>({model,streamFn}),
    workspace:(previous?:Snapshot)=>{
      let current=previous;
      return {
        get current(){return current;},
        build:async({source}:{source:string})=>current=build(source,current),
        inspect:()=>({id:current?.id}),
      } as unknown as Workspace;
    },
  });
  return {journal,session,build};
}

it('сбой ответа после сборки оставляет черновик для проверки и сохраняет подтверждённую редакцию',async()=>{
  const answers=['toolUse','stop','toolUse','error'] as const;
  const streamFn=vi.fn(()=>{
    const stream=new AssistantMessageEventStream();
    const i=streamFn.mock.calls.length-1;
    finish(stream,answers[i]??'error',i<2?'first':'changed');
    return stream;
  });
  const {session,build}=setup(streamFn);
  const owner=session();
  await owner.send(command('1','Собери полку.'));
  await owner.work();
  expect((await owner.restore()).snapshot?.id).toBe('first');
  await owner.send(command('2','Сдвинь перегородку.'));
  await owner.work();

  const fresh=session();
  expect(build).toHaveBeenCalledTimes(2);
  expect(await fresh.events()).toContainEqual(expect.objectContaining({kind:'end',status:'failed'}));
  expect((await fresh.restore()).snapshot?.id).toBe('first');
  expect(await fresh.draft()).toMatchObject({id:'changed',parentId:'first',program:{source:'changed'}});
  await fresh.work();
  expect(streamFn).toHaveBeenCalledTimes(4);
});

it('остановка из другого процесса прерывает зависший поток за две секунды без повтора запроса',async()=>{
  let announce!:(signal:AbortSignal|undefined)=>void;
  const started=new Promise<AbortSignal|undefined>(resolve=>{announce=resolve;});
  let release!:()=>void;
  const streamFn=vi.fn<ReturnType<typeof createProvider>['streamFn']>((_model,_context,options)=>{
    const stream=new AssistantMessageEventStream();
    release=()=>finish(stream,'aborted','hang');
    options?.signal?.addEventListener('abort',release,{once:true});
    announce(options?.signal);
    return stream;
  });
  const {session,journal}=setup(streamFn);
  const owner=session();
  await owner.send(command('1','Проверь модель.'));
  const running=owner.work();
  const signal=await started;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    expect(signal?.aborted).toBe(false);
    const entries=await journal.read(scope);
    const jobId=entries.find(e=>e.event.kind==='start')?.event.jobId;
    expect(typeof jobId).toBe('string');
    // В другом процессе нет доступа к локальному AbortController работника.
    await journal.append(scope,entries.length,'stop/'+jobId,{kind:'stop',jobId});
    const aborted=new Promise<boolean>(resolve=>{
      timer=setTimeout(()=>resolve(false),2000);
      if(signal?.aborted)resolve(true);
      else signal?.addEventListener('abort',()=>resolve(true),{once:true});
    });
    expect(await aborted).toBe(true);
    await running;
    await session().work();
    expect(await session().events()).toContainEqual(expect.objectContaining({kind:'end',jobId,status:'cancelled'}));
    expect(streamFn).toHaveBeenCalledTimes(1);
  } finally {
    clearTimeout(timer);
    if(!signal?.aborted) release();
    await running;
  }
});
