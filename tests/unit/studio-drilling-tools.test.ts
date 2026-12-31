import {expect,it} from 'vitest';
import type {AssistantMessage,Context,UserMessage} from '@earendil-works/pi-ai';
import {AssistantMessageEventStream} from '@earendil-works/pi-ai/utils/event-stream';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {setup,turn,model} from './studio-mount-fixture.js';
import {createDesigner} from '../../studio/agent/loop.js';
import {ScreenViews} from '../../studio/agent/screen-views.js';
import type {Workspace} from '../../studio/agent/workspace.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';

const test=it.skipIf(!hasB3dExporter);
test('показывает в инструментах точные категории и отличает вход в торец от входа через ленту',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const agent=turn(snapshot,library,history,prior);
  const a=await agent.run('inspect_panels','measure',{});
  const audit=auditBoring(prior.b3d);
  expect(audit.holes).toHaveLength(6);
  expect(a.drilling).toEqual({coverage:'checked',expected:6,matched:6,face:5,edge:1,
    edgeWithBand:0,edgeWithoutBand:1,through:3,unknown:0});
  expect(a.notes).toContainEqual(expect.stringContaining('Из них через ленту 0'));
  expect((await agent.run('hardware_catalog','c',{})).assembly.check.drilling).toEqual(a.drilling);
  const updated=await agent.run('mount_hardware','change',{placements:[],remove:['B']});
  expect(updated.panelSummary.drilling).toEqual({...a.drilling,matched:5,expected:5,face:4,through:2});
  const fresh=await agent.run('inspect_panels','latest',{view:'bandHoles'});
  expect(fresh.drilling).toEqual(updated.panelSummary.drilling);
  expect(fresh.sha256).not.toEqual(a.sha256);
  expect(fresh.rows).toHaveLength(0);
  expect((await turn(snapshot,library).run('inspect_panels','blank',{})).drilling).toBeUndefined();
});

test('прикладывает итог присадки только к сообщению о том же файле без изменения истории',async()=>{
  const {library,snapshot,prior}=await setup();
  const frames=new ScreenViews();
  const input='Проверь, пожалуйста.';
  const description:UserMessage={role:'user',timestamp:14,content:input};
  const source={source:'assembly' as const,revisionId:snapshot.id,jobId:'a',sha256:prior.sha256,turnSeq:1};
  const contexts:Context[]=[];
  const agent=createDesigner({workspace:{current:snapshot} as unknown as Workspace,library,screens:frames,priorTrial:prior,
    provider:{model,streamFn:(_m,ctx)=>{
      contexts.push(structuredClone(ctx));
      const stream=new AssistantMessageEventStream();
      const response:AssistantMessage={role:'assistant',api:model.api,provider:model.provider,model:model.id,
        timestamp:23,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:model.cost as AssistantMessage['usage']['cost']},
        stopReason:'stop',content:[{type:'text',text:'Завершено'}]};
      stream.push({type:'start',partial:response});stream.push({type:'done',reason:'stop',message:response});
      stream.end();return stream;
    }}});
  frames.attach(description,source);
  await agent.prompt(description);
  const notes=JSON.stringify(contexts[0].messages.at(-1));
  expect(notes).toContain('В пласть 5. В торец 1. Из них через ленту 0');
  expect(notes).toContain(prior.sha256);
  expect(notes).toContain('Панель face');
  expect(notes).toContain('Кнопка');
  expect(description.content).toBe(input);
  const text='Сверь другую.';
  for(const other of [{...source,sha256:'f'.repeat(64)},{...source,revisionId:'stale'},
    {...source,source:'sketch' as const,sha256:snapshot.artifact.hashes.b3d},undefined]){
    const query:UserMessage={role:'user',content:text,timestamp:44};
    frames.attach(query,other);
    await agent.prompt(query);
    expect(JSON.stringify(contexts.at(-1)?.messages.at(-1))).not.toContain('В пласть 5');
    const first=contexts.at(-1)?.messages.find(m=>m.role==='user');
    expect(JSON.stringify(first)).toContain('В пласть 5');
  }
  expect(JSON.stringify(agent.state.messages)).not.toContain('В пласть 5');
});

test('показывает фактические сквозные отверстия, их детали и крепёж по выбранным байтам',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const agent=turn(snapshot,library,history,prior);
  const a=await agent.run('inspect_panels','at',{view:'through',limit:1});
  expect(a).toMatchObject({total:3,sha256:prior.sha256,next:1});
  const b=await agent.run('inspect_panels','rest',{view:'through',offset:1,sha256:a.sha256});
  const all=[...a.rows,...b.rows];
  expect(all).toHaveLength(3);
  const handle=all.filter(p=>p.sourceId==='face');
  expect(handle).toHaveLength(2);
  expect(new Set(handle.map(h=>h.ownerId)).size).toBe(2);
  expect(handle[0]).toMatchObject({panel:'Панель face',owner:expect.stringContaining('Кнопка'),diameterMm:4});
  expect(handle[0].entryMm).toHaveLength(3);
  const filtered=await agent.run('inspect_panels','pick',{view:'through',panelId:handle[0].panelId});
  expect(filtered).toMatchObject({rows:handle,total:2});
  const changed=await agent.run('mount_hardware','change',{placements:[],remove:['B']});
  expect(changed.panelSummary.notes.join(' ')).toContain('Кнопка');
  expect(changed.panelSummary.notes.join(' ')).toContain('Панель face');
  await expect(agent.run('inspect_panels','expired',{view:'through',sha256:a.sha256})).rejects.toThrow();
  expect(await agent.run('inspect_panels','next',{view:'through',sourceId:'face'})).toMatchObject({total:1});
  const noFile=turn(snapshot,library);
  expect(await noFile.run('inspect_panels','only-shape',{view:'through'})).toMatchObject({total:null,rows:[]});
});
