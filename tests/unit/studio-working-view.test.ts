import {expect,it} from 'vitest';
import {AssistantMessageEventStream} from '@earendil-works/pi-ai/utils/event-stream';
import type {AssistantMessage,Context,Model,Api,ToolCall} from '@earendil-works/pi-ai';
import {JournalConflict,type Entry} from '../../studio/agent/journal.js';
import {DesignSession} from '../../studio/agent/session.js';
import {SessionArchive} from '../../studio/agent/archive.js';
import type {Snapshot,Workspace} from '../../studio/agent/workspace.js';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {join} from 'node:path';
import {setup,model,pulls,joints,runner} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);

test('одна команда даёт вращаемую геометрию, затем монтаж и ровно одну законченную редакцию',async()=>{
  const {root,library,snapshot}=await setup();
  const archive=new SessionArchive(join(root,'archive'));
  const scope={workspaceId:'test',itemId:'user-model'};
  const entries:Entry[]=[],contexts:Context[]=[];
  const journal={
    read:async(_:typeof scope,after=0)=>entries.slice(after),
    append:async(_:typeof scope,seq:number,key:string,event:Record<string,unknown>)=>{
      if(seq!==entries.length||entries.some(e=>e.key===key))throw new JournalConflict();
      const entry={seq:seq+1,key,event:structuredClone(event),at:new Date().toISOString()};
      entries.push(entry);
      return entry;
    },
  };
  const sequence:Pick<ToolCall,'name'|'arguments'>[]=[{name:'build_model',arguments:{source:'пример'}},{name:'assess_runner',arguments:runner},
    {name:'join_panels',arguments:joints},{name:'mount_hardware',arguments:{placements:pulls.map(p=>({...p,angleDeg:p.angleDeg??0}))}}];
  const gates=sequence.map(()=>{
    let release!:()=>void;
    const promise=new Promise<void>(resolve=>{release=resolve;});
    return {promise,resolve:release};
  });
  const streamFn=(_model:Model<Api>,context:Context)=>{
    const step=contexts.length,stream=new AssistantMessageEventStream();
    contexts.push(structuredClone(context));
    const action=sequence[step];
    const reason=action?'toolUse':'stop';
    const reply:AssistantMessage={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:1,
      usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:{...model.cost,total:0}},
      stopReason:reason,content:action?[{type:'toolCall',id:'action'+step,...action}]:[{type:'text',text:'Собрано'}]};
    void (async()=>{
      if(step>0)await gates[step-1]?.promise;
      stream.push({type:'start',partial:reply});
      stream.push({type:'done',reason,message:reply});
      stream.end();
    })();
    return stream;
  };
  const session=new DesignSession(scope,{archive,journal,library,provider:()=>({model,streamFn}),
    workspace:()=>{
      let current:Snapshot|undefined;
      return {get current(){return current;},build:async()=>current=snapshot,
        inspect:()=>({id:current?.id})} as unknown as Workspace;
    }});
  await session.send({id:'m',input:{text:'Собери тумбу'},mode:'now',userId:'owner',profile:'writer'});
  const work=session.work();
  let last=0;
  let previousProof='';
  try{
    for(const [index,stage] of ['shape','runners','joints','hardware'].entries()){
      await expect.poll(()=>contexts.length,{timeout:3500,interval:10}).toBe(index+2);
      const checkpoints=entries.filter(e=>e.event.kind==='checkpoint');
      expect(checkpoints).toHaveLength(index+1);
      const point=checkpoints.at(-1)!;
      const jobId=String(point.event.jobId);
      expect(point.event).toMatchObject({revisionId:snapshot.id,stage});
      expect(await session.revisions()).toHaveLength(0);
      expect(await session.working('other',point.seq)).toBeUndefined();
      if(last)expect(await session.working(jobId,last)).toBeUndefined();
      const view=await session.working(jobId,point.seq);
      expect(view?.stage).toBe(stage);
      expect(view?.snapshot.id).toBe(snapshot.id);
      if(index===0)expect(view?.trial).toBeUndefined();
      else expect(auditBoring(view!.trial!.b3d).matched).toBe([0,2,4,6][index]);
      const proof=view?.trial?.sha256??view!.snapshot.artifact.hashes.b3d;
      expect(proof).not.toBe(previousProof);
      previousProof=proof;
      last=point.seq;
      expect(JSON.stringify(await session.events())).not.toMatch(/"ref"|"b3d"|"trial"/);
      gates[index].resolve();
    }
  }finally{
    for(const gate of gates)gate.resolve();
    await work;
  }
  expect(await session.revisions()).toHaveLength(1);
  const end=entries.at(-1)!.event;
  expect(end).toMatchObject({kind:'end',status:'completed',hasAssembly:true});
  expect((await session.restore()).trial?.sha256).toBe(previousProof);
  expect(await session.working(String(end.jobId),last)).toBeUndefined();
  const prompt=JSON.stringify(contexts[0].messages.filter(m=>m.role==='system'));
  expect(prompt).toContain('одно законченное изделие');
  expect(prompt).not.toContain('Ссылка на файл с крепежом появится в');
});

test('замечание относится к рабочей сборке своего активного хода с проверенным B3D',async()=>{
  const {root,snapshot,prior}=await setup();
  const archive=new SessionArchive(join(root,'private'));
  const scope={workspaceId:'test',itemId:'first'};
  const data=await archive.save(scope,{snapshot,history:[],trial:prior});
  const now=new Date().toISOString();
  const entries:Entry[]=[
    {seq:1,key:'active',at:now,event:{kind:'start',id:'msg',jobId:'active'}},
    {seq:2,key:'mount',at:now,event:{kind:'progress',jobId:'active',activity:{type:'tool_end',tool:'mount_hardware',id:prior.callId,ok:true}}},
    {seq:3,key:'preview',at:now,event:{kind:'checkpoint',jobId:'active',revisionId:snapshot.id,ref:data,stage:'hardware'}},
  ];
  const session=new DesignSession(scope,{archive,journal:{read:async()=>entries,
    append:async(_scope,seq,key,event)=>{
      const row={seq:seq+1,key,event,at:now};entries.push(row);return row;
    }}});
  const screen={source:'working' as const,revisionId:snapshot.id,jobId:'active',turnSeq:1,checkpointSeq:3,sha256:prior.sha256};
  const command={id:'remark',screen,mode:'now' as const,userId:'agent',profile:'profile',input:{text:'Передвинь ручку'}};
  for(const override of [{jobId:'past'},{checkpointSeq:1},{sha256:snapshot.artifact.hashes.b3d},{turnSeq:3}]){
    await expect(session.send({...command,screen:{...screen,...override}})).rejects.toThrow();
  }
  await session.send(command);
  expect(entries.at(-1)?.event).toMatchObject({kind:'input',id:command.id});
  expect((await session.working('active',3))?.trial?.sha256).toBe(prior.sha256);
  entries.push({seq:entries.length+1,key:'stop',event:{kind:'stop',jobId:'active'},at:now});
  expect(await session.working('active',3)).toBeUndefined();
});
