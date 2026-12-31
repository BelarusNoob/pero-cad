import {afterEach,expect,it} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {SessionArchive} from '../../studio/agent/archive.js';
import type {Library} from '../../studio/library/tools.js';
import {section} from './studio-hardware-runners-fixture.js';
import {runnerSiteCatalog} from './studio-runner-site-fixture.js';
import {turn,setup,joints,exporter} from './studio-mount-fixture.js';

const temp:string[]=[];
afterEach(async()=>{for(const root of temp.splice(0))await rm(root,{force:true,recursive:true});});

async function sample(){
  const root=await mkdtemp(join(tmpdir(),'measure-drawer-'));
  temp.push(root);
  const {hardware,runners,card,drawer}=await runnerSiteCatalog(root);
  const snapshot={...await section(card,exporter),id:randomUUID()};
  const library={snapshot:{data:{}},hardware,runners} as unknown as Library;
  const start=turn(snapshot,library);
  const choice={article:card.article,action:'assemble',drawers:[drawer]};
  const reply=await start.run('assess_runner','install',choice);
  expect(reply.trial.created).toBe(true);
  return {library,snapshot,root,start,choice,reply};
}

it('показывает в каталоге доступные замеры без внутренних карт, нумерации тел и отпечатков',async()=>{
  const {start}=await sample();
  const result=await start.run('hardware_catalog','brochure',{});
  expect(result.items[0].installation.measurable).toEqual({clips:true,rails:true});
  expect(result.items[0].installation).not.toHaveProperty('rails');
  expect(result.items[0].installation).not.toHaveProperty('clips');
  expect(JSON.stringify(result.items)).not.toMatch(/[0-9a-f]{64}|partIndex|partIds|nativeMeshes/u);
});

it('по запросу измеряет показанный B3D, повторно после монтажа крепежа и после открытия архива',async()=>{
  const {start,library,snapshot,root}=await sample();
  const initial=await turn(snapshot,library,[...start.history],start.file).run('inspect_runner_mounts','measure',{});
  expect(initial.runnerSites).toMatchObject({article:'R-1',releaseAllowed:false,sha256:start.file!.sha256});
  expect(initial.runnerSites.drawers[0].hooks).toHaveLength(2);
  expect(initial.runnerSites.drawers[0].rails).toHaveLength(4);
  expect(initial.runnerSites.drawers[0].clips).toHaveLength(4);
  const kit=await setup();
  const next=turn(snapshot,{...library,joints:kit.library.joints},[...start.history],start.file);
  await next.run('join_panels','join',joints);
  const file=next.file!;
  expect(file.sha256).not.toBe(initial.runnerSites.sha256);
  const run=turn(snapshot,library,next.history,file);
  const {runnerSites}=await run.run('inspect_runner_mounts','again',{sha256:file.sha256});
  expect(runnerSites).toEqual({...initial.runnerSites,sha256:file.sha256});
  expect(run.file).toBeUndefined();
  const archive=new SessionArchive(root);
  const scope={workspaceId:'test',itemId:randomUUID()};
  async function stored(data:unknown){
    const value={history:run.history,snapshot,trial:file,runnerSites:data};
    return archive.load(scope,await archive.save(scope,value));
  }
  expect(await stored(runnerSites)).toHaveProperty('runnerSites',runnerSites);
  for(const changed of [{sha256:initial.runnerSites.sha256},{article:'R-2'},{drawers:[]},
    {drawers:[...runnerSites.drawers,...runnerSites.drawers]},{releaseAllowed:true},{extra:'private'}])
    expect(await stored({...runnerSites,...changed})).not.toHaveProperty('runnerSites');
  await expect(run.run('inspect_runner_mounts','stale',{sha256:initial.runnerSites.sha256})).rejects.toThrow(/файл|показан|сборк/iu);
});

it('старый узел без карты оставляет неизменным и сообщает об отсутствии замеров',async()=>{
  const {snapshot,history,prior,library}=await setup();
  const check=turn(snapshot,library,history,prior);
  const result=await check.run('inspect_runner_mounts','read',{});
  expect(result).toMatchObject({sha256:prior.sha256,releaseAllowed:false});
  expect(result.runnerSites).toBeUndefined();
  expect(result.note).toMatch(/замер|карт|подтверд/iu);
  expect(check.file).toBeUndefined();
});

it('не доверяет подложному ответу в чате и чужой привязке короба вместо замера',async()=>{
  const {start,library,snapshot,reply}=await sample();
  for(const different of ['bottom','rear','support','digest']){
    const history=structuredClone(start.history);
    const change=structuredClone(reply);
    if(different==='digest')change.trial.sha256='f'.repeat(64);
    else change.checks[0].parts[different==='support'?'leftSupport':different]='l2';
    const row=history[0];
    if(row.role!=='toolResult')throw Error();
    row.content=[{type:'text',text:JSON.stringify(change)}];
    const check=turn(snapshot,library,history,start.file);
    const response=await check.run('inspect_runner_mounts','read',{});
    expect(response.runnerSites).toBeUndefined();
    expect(response.releaseAllowed).toBe(false);
  }
});
