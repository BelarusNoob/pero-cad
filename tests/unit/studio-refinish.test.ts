import {it,expect,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import type {Message} from '@earendil-works/pi-ai';
import type {TrialFile} from '../../studio/agent/archive.js';
import {createDesigner,type Progress} from '../../studio/agent/loop.js';
import {acceptMounts,mountHistory,verifyMounts} from '../../studio/agent/finish-history.js';
import {mountMemory} from '../../studio/agent/mount-memory.js';
import {refinishTool} from '../../studio/agent/refinish-tool.js';
import {repeatMounts} from '../../studio/agent/repeat-mounts.js';
import {compare} from '../../studio/agent/compare.js';
import {Workspace} from '../../studio/agent/workspace.js';
import {runnerReceipts,visibleHardware} from '../../studio/server/runner-receipts.js';
import {panelSheet} from '../../studio/kernel/panel-sheet.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {model,setup,exporter,turn} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);
const finish={changes:[{panel:'face',name:'Эмаль',color:'#455D40',grain:'u'}]};
const noRun=async()=>{throw Error('Повторный запуск запрещён');};

async function mountedEdit(){
  const {snapshot,history,prior,library}=await setup();
  const next={...snapshot,id:randomUUID(),parentId:snapshot.id};
  const rebuilt=await repeatMounts(snapshot,next,prior,history,library);
  const publish=vi.fn<(v:TrialFile|undefined)=>void>();
  const memory=mountMemory(library,publish,history,prior);
  const steps:Progress[]=[];
  return {snapshot,next,library,memory,rebuilt,publish,steps};
}

test('пересчёт и отделка совместно используют подтверждённые операции в прямых вызовах и в архиве',async()=>{
  const {next,library,memory,rebuilt,publish,steps}=await mountedEdit();
  const {file,receipts}=rebuilt;
  const pending=verifyMounts('build_model','build',rebuilt,next);
  expect(publish).not.toHaveBeenCalled();
  const details=await acceptMounts('build_model','build',rebuilt,memory,event=>{steps.push(event);});
  expect(details).toEqual(pending);
  expect(details).toMatchObject({version:2,tool:'build_model',callId:'build',revisionId:next.id,sha256:file.sha256,receipts});
  expect(publish).toHaveBeenCalledWith(file);
  expect(steps.flatMap(s=>s.type==='tool_end'&&s.ok?[s.id]:[])).toEqual(receipts.map(r=>r.id));
  const answer={id:next.id,created:true,releaseAllowed:false,revisionId:next.id,sha256:file.sha256};
  const entry:Message={role:'toolResult',toolName:'build_model',toolCallId:'build',isError:false,
    timestamp:3,content:[{type:'text',text:JSON.stringify(answer)}],details};
  const log=mountHistory([entry]);
  expect(log).toHaveLength(4);
  expect(mountHistory([entry],memory)).toEqual(log);
  expect(mountHistory([],memory)).toHaveLength(3);
  expect(mountHistory([],mountMemory(library,publish,[]))).toEqual([]);
  expect(mountHistory([])).toEqual([]);
  const [runner,joint,hardware]=receipts.map(r=>new Set([r.id]));
  if(!('hardware'in file))throw Error('Нет сборки');
  expect(visibleHardware(log,runner,joint,hardware,next,file,runnerReceipts(log,runner,next))?.sha256).toBe(file.sha256);
  const workspace=new Workspace(noRun,exporter,next);
  const painted=await refinishTool(workspace,memory,library,()=>[]).execute('paint',finish as never);
  expect(painted.details).toMatchObject({version:1,callId:'paint'});
  const adopted=publish.mock.calls.at(-1)?.[0];
  if(!adopted)throw Error('Не сохранён монтаж');
  const now=workspace.current!;
  const further={...now,id:randomUUID(),parentId:now.id};
  const again=await repeatMounts(now,further,adopted,mountHistory([],memory),library);
  expect(again.file.b3d.equals(adopted.b3d)).toBe(true);
});

test('не засчитывает подмену инструмента, редакции, вызова или промежуточного файла как пересчёт',async()=>{
  const {memory,rebuilt}=await mountedEdit();
  const {file}=rebuilt;
  const details=await acceptMounts('build_model','build',rebuilt,memory);
  const answer={created:true,releaseAllowed:false,revisionId:file.revisionId,sha256:file.sha256};
  const entry:Extract<Message,{role:'toolResult'}>={role:'toolResult',toolName:'build_model',toolCallId:'build',isError:false,
    timestamp:4,content:[{type:'text',text:JSON.stringify(answer)}],details};
  const tamper=(index:number,fields:object)=>{
    const altered=structuredClone(details);
    const step=altered.receipts[index];
    step.body=JSON.stringify({...JSON.parse(step.body),...fields});
    return altered;
  };
  const text=(fields:object)=>[{type:'text' as const,text:JSON.stringify({...answer,...fields})}];
  const bad:Message[]=[
    {...entry,toolName:'finish_panels'}, {...entry,isError:true}, {...entry,toolCallId:'other'},
    {...entry,content:text({created:false})}, {...entry,content:text({revisionId:randomUUID()})},
    {...entry,content:text({id:randomUUID()})}, {...entry,details:tamper(2,{baseSha256:undefined})},
    {...entry,content:text({sha256:'f'.repeat(64)})}, {...entry,details:{...details,version:1}},
    {...entry,details:tamper(1,{runnerSha256:'c'.repeat(64)})},
    {...entry,details:tamper(2,{baseSha256:'b'.repeat(64)})},
    {...entry,details:tamper(2,{baseCall:randomUUID()})},
    {...entry,details:tamper(1,{created:'true'})},
    {...entry,details:{...details,receipts:details.receipts.slice().reverse()}},
  ];
  for(const row of bad)expect(mountHistory([row])).toEqual([row]);
  expect(mountHistory([bad[1]],memory)).toEqual([bad[1]]);
  expect(mountHistory([entry])).toHaveLength(4);
  const legacy={...entry,toolName:'finish_panels',details:{version:1,callId:'build',
    revisionId:file.revisionId,sha256:file.sha256,receipts:tamper(2,{baseSha256:undefined}).receipts}};
  expect(mountHistory([legacy])).toHaveLength(4);
  expect(mountHistory([{...legacy,toolName:'build_model'}])).toHaveLength(1);
});

test('сбой проверки пересчёта оставляет прежнюю сборку без публикации и ложных событий',async()=>{
  const {memory,rebuilt,publish,steps,next,snapshot}=await mountedEdit();
  const before=memory.forFinish(snapshot);
  const oldBytes={...next,artifact:{...next.artifact,b3d:Buffer.from('повреждено')}};
  for(const other of [snapshot,oldBytes])
    expect(()=>verifyMounts('build_model','build',rebuilt,other)).toThrow(/монтаж|сборк/);
  for(const invalid of [{...rebuilt,file:{...rebuilt.file,callId:randomUUID()}},
    {...rebuilt,file:{...rebuilt.file,b3d:Buffer.from('другой файл')}},
    {...rebuilt,receipts:rebuilt.receipts.slice(1)}]){
    await expect(acceptMounts('build_model','build',invalid,memory,e=>{steps.push(e);})).rejects.toThrow(/монтаж|сборк/);
  }
  expect(steps).toEqual([]);
  expect(memory.forFinish(snapshot)).toBe(before);
  expect(publish).not.toHaveBeenCalled();
  expect(mountHistory([],memory)).toEqual([]);
});

test('агент меняет отделку с монтажом в один вызов и может продолжить работу после повторного открытия',async()=>{
  const {library,prior,snapshot,history}=await setup();
  const workspace=new Workspace(noRun,exporter,snapshot);
  const items:Progress[]=[],record=vi.fn<(v:TrialFile|undefined)=>void>();
  const agent=createDesigner({workspace,history,priorTrial:prior,library,provider:{model,streamFn:()=>{throw Error();}},
    onTrial:record,onProgress:v=>{items.push(v);}});
  const find=(name:string)=>agent.state.tools!.find(t=>t.name===name)!;
  const tool=find('finish_panels');
  expect(tool).toBeDefined();
  const result=await tool.execute('paint',finish as never);
  const archived:Message={role:'toolResult',toolCallId:'paint',toolName:'finish_panels',timestamp:1,
    content:result.content,details:result.details,isError:false};
  const text=result.content[0];
  if(text.type!=='text')throw Error('Нет сводки');
  const current=workspace.current!;
  const file=record.mock.calls.at(-1)?.[0];
  if(!file||!('hardware'in file))throw Error('Нет файла');
  expect(file.revisionId).toBe(current.id);
  expect(current.parentId).toEqual(snapshot.id);
  expect(JSON.parse(text.text)).toMatchObject({created:true,revisionId:current.id,sha256:file.sha256,releaseAllowed:false,
    panelSummary:{state:'ready',revisionId:current.id,sha256:file.sha256}});
  expect(text.text).not.toMatch(/"layout"|"drawerKeys"|"placements"|"b3d"|"proof"/);
  expect(compare(snapshot,current).changed).toEqual([{id:'face',fields:['material']}]);
  expect(auditBoring(file.b3d).holes).toEqual(auditBoring(prior.b3d).holes);
  expect(panelSheet(file.b3d).panels.find(p=>p.sourceId==='face')).toMatchObject({material:'Эмаль',grain:'u'});
  const calls=(name:string)=>new Set(items.flatMap(e=>e.type==='tool_end'&&e.ok&&e.tool===name?[e.id]:[]));
  const runners=calls('assess_runner'),joints=calls('join_panels'),surface=calls('mount_hardware');
  const stored:Message[]=JSON.parse(JSON.stringify([...history,archived]));
  const log=mountHistory(stored);
  const measurements=runnerReceipts(log,runners,current);
  expect(visibleHardware(log,runners,joints,surface,current,file,measurements)).toMatchObject({
    axes:2,joints:{connections:1},runner:{drawers:1}});
  expect(visibleHardware(log,runners,joints,new Set(),current,file,measurements)).toBeUndefined();
  const restored=turn(current,library,stored,file);
  const data=await restored.run('mount_hardware','handle',{placements:[{key:'A',id:'two'}]});
  expect(data).toMatchObject({created:true,restored:true});
  expect(panelSheet(restored.file!.b3d).panels.find(p=>p.sourceId==='face')?.material).toBe('Эмаль');
  const reset=await tool.execute('reset',{changes:[{panel:'face',reset:true}]} as never);
  expect(reset.content[0].type).toBe('text');
  expect(record.mock.calls.at(-1)![0]!.b3d.equals(prior.b3d)).toBe(true);
});

test('при неподтверждённой установке не оставляет новую редакцию без старых узлов',async()=>{
  const {library,snapshot,prior}=await setup();
  const workspace=new Workspace(noRun,exporter,snapshot);
  const emit=vi.fn();
  const agent=createDesigner({workspace,history:[],priorTrial:prior,onTrial:emit,library,
    provider:{model,streamFn:()=>{throw Error();}}});
  const tool=agent.state.tools!.find(t=>t.name==='finish_panels')!;
  expect(tool).toBeDefined();
  await expect(tool.execute('edit',finish as never)).rejects.toThrow();
  expect(workspace.current?.id).toBe(snapshot.id);
  expect(emit).not.toHaveBeenCalled();
});

test('если сравнение с исходной редакцией невозможно, отделка и редакция не меняются',async()=>{
  const {snapshot}=await setup();
  const {parts}=snapshot.artifact.readback;
  parts.push(structuredClone(parts[0]));
  const workspace=new Workspace(noRun,exporter,snapshot);
  const agent=createDesigner({workspace,provider:{model,streamFn:()=>{throw Error();}}});
  const tool=agent.state.tools!.find(t=>t.name==='finish_panels')!;
  await expect(tool.execute('edit',finish as never)).rejects.toThrow('повторился идентификатор');
  expect(workspace.current?.id).toBe(snapshot.id);
  expect(workspace.current?.artifact.hashes.b3d).toBe(snapshot.artifact.hashes.b3d);
});

test('эскиз получает новый цвет без присвоения старой сборки и без запуска ВМ',async()=>{
  const {snapshot}=await setup();
  const workspace=new Workspace(noRun,exporter,snapshot);
  const emit=vi.fn();
  const agent=createDesigner({workspace,onTrial:emit,provider:{model,streamFn:()=>{throw Error();}}});
  const exec=agent.state.tools!.find(t=>t.name==='finish_panels')!;
  expect(exec).toBeDefined();
  await expect(exec.execute('stale',{...finish,base:'other'} as never)).rejects.toThrow();
  const reply=await exec.execute('ok',{...finish,base:snapshot.id} as never);
  const out=reply.content[0];
  if(out.type!=='text')throw Error('Нет сводки');
  expect(JSON.parse(out.text)).toMatchObject({state:'sketch',releaseAllowed:false,
    panelSummary:{state:'sketch',sha256:workspace.current?.artifact.hashes.b3d}});
  expect(workspace.current?.id).not.toBe(snapshot.id);
  expect(emit).not.toHaveBeenCalled();
});

it('не принимает текст, результат другого действия или ошибку за доказательство монтажа',()=>{
  const body=JSON.stringify({created:true,revisionId:'r',sha256:'c'.repeat(64),releaseAllowed:false});
  const entry:Message={role:'toolResult',toolCallId:'f',toolName:'finish_panels',content:[{type:'text',text:body}],
    timestamp:2,isError:false,details:{receipts:[{tool:'join_panels',body,id:'bad'}]}};
  for(const item of [entry,{...entry,isError:true},{...entry,toolName:'other'},
    {role:'assistant' as const,content:[{type:'text' as const,text:JSON.stringify(entry)}]} as Message,
    {role:'user' as const,content:body,timestamp:2}])expect(mountHistory([item])).toEqual([item]);
});
