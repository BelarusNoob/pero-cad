import {randomUUID} from 'node:crypto';
import {expect, it, vi} from 'vitest';
import type {AssistantMessage,Context,UserMessage} from '@earendil-works/pi-ai';
import {AssistantMessageEventStream} from '@earendil-works/pi-ai/utils/event-stream';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {SessionArchive} from '../../studio/agent/archive.js';
import {DesignSession} from '../../studio/agent/session.js';
import {JournalConflict,type Entry,type SessionKey} from '../../studio/agent/journal.js';
import type {ProviderIssue} from '../../studio/provider/issue.js';
import {Workspace} from '../../studio/agent/workspace.js';
import {setup,model,exporter,runner,joints,pulls} from './studio-mount-fixture.js';

export const test=it.skipIf(!hasB3dExporter);
export type Step=string|{name:string;arguments:Record<string,unknown>};
export const create={name:'build_model',arguments:{source:'образец'}};
export const mounted=[create,{name:'assess_runner',arguments:runner},{name:'join_panels',arguments:joints},
  {name:'mount_hardware',arguments:{placements:pulls}}];
export const ask={name:'ask_user',arguments:{questions:[{question:'Оставить ручки?'}]}};
export const send=(text:string,userId='first')=>({id:randomUUID(),input:{text},userId,profile:'fixture',mode:'now' as const});
export const userTexts=(history:Context['messages'])=>history.filter((m):m is UserMessage=>m.role==='user')
  .map(m=>typeof m.content==='string'?m.content:m.content.filter(c=>c.type==='text').map(c=>c.text).join(' '));

export async function setupResume(steps:Step[]){
  const {root,library,snapshot}=await setup();
  const scope={workspaceId:'test',itemId:randomUUID()};
  const entries:Entry[]=[],contexts:Context[]=[];
  const archive=new SessionArchive(root);
  const known=new Set(['first','second']);
  const authors:string[]=[];
  const journal={
    read:async(_:SessionKey,after=0)=>structuredClone(entries.slice(after)),
    append:async(_:SessionKey,seq:number,key:string,event:Record<string,unknown>)=>{
      if(seq!==entries.length||entries.some(e=>e.key===key))throw new JournalConflict();
      const entry={seq:seq+1,key,event:structuredClone(event),at:new Date().toISOString()};
      entries.push(entry);
      return entry;
    }
  };
  let before:((action:Step)=>Promise<void>)|undefined;
  const calculate=vi.fn(async()=>snapshot.result);
  const open=()=>new DesignSession(scope,{archive,journal,library,
    mayRun:async(_,person)=>known.has(person),
    workspace:previous=>new Workspace(calculate,exporter,previous),
    provider:job=>{
      authors.push(job.userId);
      let issue:ProviderIssue|undefined;
      const engine={...model,input:['text','image']} as typeof model;
      return {model:engine,get issue(){return issue;},streamFn:(_,context)=>{
        contexts.push(structuredClone(context));
        const stream=new AssistantMessageEventStream();
        const step=steps.shift()??'Готово';
        void (async()=>{
          await before?.(step);
          const failed=step==='отказ';
          issue=failed?{kind:'unavailable',httpStatus:503}:undefined;
          const reason=failed?'error':typeof step==='string'?'stop':'toolUse';
          const message:AssistantMessage={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:1,
            stopReason:reason,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:{...model.cost,total:0}},
            content:typeof step==='string'?[{type:'text',text:failed?'не публиковать':step}]:
              [{type:'toolCall',id:'action_'+contexts.length,...step} as never]};
          if(reason==='error')stream.push({type:'error',reason,error:message});
          else stream.push({type:'done',reason,message});
          stream.end();
        })();
        return stream;
      }};
    },
  });
  const last=()=>entries.at(-1)!.event;
  const pause=async()=>{
    const id=await open().dispatchState();
    expect(id).toMatchObject({paused:true,queued:false});
    expect(last()).toMatchObject({kind:'end',jobId:id.pausedJobId,status:'failed',providerPaused:true});
    return id.pausedJobId!;
  };
  return {open,entries,archive,contexts,calculate,authors,known,last,pause,scope,
    before: (hook?:typeof before)=>{before=hook;}};
}
