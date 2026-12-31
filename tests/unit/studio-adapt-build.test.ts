import type {Message} from '@earendil-works/pi-ai';
import {expect,it,vi} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {Workspace} from '../../studio/agent/workspace.js';
import {createDesigner,type Progress} from '../../studio/agent/loop.js';
import type {TrialFile} from '../../studio/agent/archive.js';
import {mountHistory} from '../../studio/agent/finish-history.js';
import {runnerReceipts,visibleHardware} from '../../studio/server/runner-receipts.js';
import {section} from './studio-hardware-runners-fixture.js';
import {setup,model,exporter,turn} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);
async function editor(){
  const {library,snapshot,prior,history}=await setup();
  const resized=await section(library.runners!.templates[0],exporter,600);
  const conflict=await section(library.runners!.templates[0],exporter,600,140,21);
  const kernel=vi.fn(async ({params}:{params:Record<string,unknown>})=>
    structuredClone((params.invalid?conflict:resized).result));
  const workspace=new Workspace(kernel,exporter,snapshot);
  const items:Progress[]=[],published:(TrialFile|undefined)[]=[];
  const agent=createDesigner({workspace,history,priorTrial:prior,library,provider:{model,
    streamFn:()=>{throw Error('Сеть не требуется');}},onTrial:f=>published.push(f),onProgress:event=>{items.push(event);}});
  const find=(name:string)=>agent.state.tools!.find(t=>t.name===name)!;
  const build=find('build_model');
  async function run(tool:string,callId:string,args:Record<string,unknown>){
    const out=await find(tool).execute(callId,args as never);
    const text=out.content[0];
    if(text.type!=='text')throw Error('Нет ответа');
    const message:Message={role:'toolResult',toolCallId:callId,toolName:tool,content:out.content,details:out.details,
      isError:false,timestamp:2};
    return {answer:JSON.parse(text.text),message};
  }
  return {library,snapshot,history,prior,kernel,workspace,items,published,build,run};
}

test('обычная правка ширины автоматически переносит сборку и сохраняет работоспособность API',async()=>{
  const {run,workspace,prior,published,history,items,library,kernel}=await editor();
  const {answer,message}=await run('build_model','width',{base:'sample',params:{width:600}});
  const after=workspace.current!,file=published.at(-1);
  expect(file).toBeDefined();
  if(!file||!('hardware' in file))throw Error('Комплект не перенесён.');
  expect(answer).toMatchObject({created:true,releaseAllowed:false,id:after.id,revisionId:after.id,
    sha256:file.sha256,assembly:{layers:['runners','joints','hardware']},panelSummary:{state:'ready',catalogHoles:6}});
  expect(file.revisionId).toBe(after.id);
  expect(after.parentId).toBe('sample');
  expect(file.hardware).toEqual(prior.hardware);
  expect(kernel).toHaveBeenCalledOnce();
  const before=auditBoring(prior.b3d).holes;
  const now=auditBoring(file.b3d).holes;
  expect(now.length).toBe(before.length);
  for(const [i,p] of now.entries())if(p.sourceId==='face')
    expect(p.entry[0]-before[i].entry[0]).toBeCloseTo(50,5);
  const calls=(name:string)=>new Set(items.flatMap(e=>e.type==='tool_end'&&e.ok&&e.tool===name?[e.id]:[]));
  const runners=calls('assess_runner'),joints=calls('join_panels'),surface=calls('mount_hardware');
  const log=mountHistory([...history,message]);
  const receipts=runnerReceipts(log,runners,after);
  expect(visibleHardware(log,runners,joints,surface,after,file,receipts)).toMatchObject({
    axes:2,joints:{connections:1},runner:{drawers:1}});
  expect(JSON.stringify(message.content)).not.toMatch(/"receipts"|"placements"|"drawerKeys"|"program"/u);
  const changed=turn(after,library,[...history,message],file);
  expect(await changed.run('mount_hardware','move',{placements:[{key:'A',uMm:-69}]})).toMatchObject({created:true});
});

test('правка габаритов и материала последовательно сохраняет монтаж при прямом вызове',async()=>{
  const {run,workspace,published,kernel}=await editor();
  await run('finish_panels','finish1',{changes:[{panel:'face',name:'Шалфей',color:'#AABB88'}]});
  await run('build_model','width',{params:{width:600}});
  expect(workspace.measure(['face']).parts[0].dimensionsMm.width).toBeGreaterThan(600);
  expect(workspace.current?.finishes?.assignments[0].surface?.name).toBe('Шалфей');
  await run('finish_panels','finish2',{changes:[{panel:'cap',name:'Орех',color:'#654123'}]});
  expect(published).toHaveLength(3);
  expect(auditBoring(published.at(-1)!.b3d).matched).toBe(6);
  expect(kernel).toHaveBeenCalledOnce();
});

test('отказ адаптации оставляет прежнюю версию и позволяет перепроектировать тот же расчёт без второго запуска',async()=>{
  const {build,published,workspace,run,kernel}=await editor();
  let failed='';
  try{await build.execute('fail',{params:{invalid:true}} as never);}
  catch(error){failed=(error as Error).message;}
  expect(failed).toContain('replan');
  expect(failed).toMatch(/prepared=[0-9a-f-]{36}/);
  const prepared=failed.match(/prepared=([0-9a-f-]{36})/)![1];
  expect(published).toHaveLength(0);
  expect(workspace.current?.id).toBe('sample');
  for(const bad of [{prepared},{prepared,mounting:'replan',params:{}},
    {prepared,mounting:'replan',base:'other'},{prepared:'bad',mounting:'replan'}]){
    await expect(build.execute('invalid',bad as never)).rejects.toThrow();
    expect(workspace.current?.id).toBe('sample');
  }
  const {answer}=await run('build_model','revise',{mounting:'replan',prepared});
  expect(answer).toMatchObject({id:prepared,releaseAllowed:false,mounting:'replan'});
  expect(published.at(-1)).toBeUndefined();
  expect(workspace.current?.parentId).toBe('sample');
  expect(kernel).toHaveBeenCalledOnce();
  await expect(build.execute('again',{mounting:'replan',prepared} as never)).rejects.toThrow();
});

test('не переходит к перепроектированию молча после неудачной замены на установленной сборке',async()=>{
  const {run,workspace,build,kernel,published}=await editor();
  await expect(run('mount_hardware','bad',{placements:[{key:'A',id:'unknown'}]})).rejects.toThrow();
  await expect(build.execute('width',{params:{width:600}} as never)).rejects.toThrow(/replan/);
  expect(kernel).not.toHaveBeenCalled();
  expect(workspace.current?.id).toBe('sample');
  expect(published.some(Boolean)).toBe(false);
  const {answer}=await run('build_model','width2',{mounting:'replan',params:{width:600}});
  expect(answer).toMatchObject({mounting:'replan',releaseAllowed:false});
  const {answer:catalog}=await run('hardware_catalog','assignment',{});
  expect(catalog.previous).toHaveLength(2);
  expect(published.some(Boolean)).toBe(false);
});

test('нельзя применить подготовленный размер после смены назначения фурнитуры той же редакции',async()=>{
  const {run,workspace,build}=await editor();
  const rejected=await build.execute('invalid',{params:{invalid:true}} as never)
    .then(()=>'',error=>String(error.message));
  const prepared=rejected.match(/prepared=([0-9a-f-]{36})/)?.[1];
  expect(prepared).toBeDefined();
  const update=await run('mount_hardware','changed',{placements:[{key:'A',id:'two'}]});
  expect(update.answer.created).toBe(true);
  await expect(build.execute('old',{mounting:'replan',prepared} as never)).rejects.toThrow();
  expect(workspace.current?.id).toBe('sample');
});

test('после возобновления перепроектирования не принимает геометрию без подтверждённых установок за чистую модель',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const original=await section(library.runners!.templates[0],exporter,600);
  original.id='next';
  original.parentId=snapshot.id;
  const kernel=vi.fn(async()=>original.result);
  const workspace=new Workspace(kernel,exporter,original);
  const agent=createDesigner({workspace,history,priorTrial:prior,library,provider:{model,
    streamFn:()=>{throw Error('Сеть не требуется');}},onTrial:()=>{}});
  const tool=agent.state.tools!.find(t=>t.name==='build_model')!;
  await expect(tool.execute('again',{params:{width:640}} as never)).rejects.toThrow(/replan/);
  expect(kernel).not.toHaveBeenCalled();
  expect(workspace.current?.id).toBe(original.id);
});

test('отменённую либо устаревшую кандидатуру нельзя принять повторно',async()=>{
  const {workspace,build,run}=await editor();
  const stop=new AbortController();
  await expect(build.execute('aborted',{params:{invalid:true}} as never,AbortSignal.abort())).rejects.toThrow();
  const rejected=await build.execute('invalid',{params:{invalid:true}} as never)
    .then(()=>'',error=>String(error.message));
  const id=rejected.match(/prepared=([0-9a-f-]{36})/)?.[1];
  expect(id).toBeDefined();
  stop.abort();
  await expect(build.execute('stopped',{mounting:'replan',prepared:id} as never,stop.signal)).rejects.toThrow();
  await run('finish_panels','change',{changes:[{panel:'face',name:'Шалфей',color:'#AABB88'}]});
  const current=workspace.current!.id;
  await expect(build.execute('old',{mounting:'replan',prepared:id} as never)).rejects.toThrow();
  expect(workspace.current?.id).toBe(current);
});
