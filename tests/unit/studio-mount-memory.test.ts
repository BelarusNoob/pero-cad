import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Message,Model,Api} from '@earendil-works/pi-ai';
import {afterEach,expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {loadHardwareCatalog,type HardwareDefinition} from '../../studio/library/hardware-catalog.js';
import {hardwareRunners} from '../../studio/library/hardware-runners.js';
import {loadJointCatalog} from '../../studio/library/joint-catalog.js';
import {createDesigner} from '../../studio/agent/loop.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import type {TrialFile,HardwareTrial} from '../../studio/agent/archive.js';
import type {Workspace,Snapshot} from '../../studio/agent/workspace.js';
import type {Library} from '../../studio/library/tools.js';
import {drawer,section} from './studio-hardware-runners-fixture.js';
import {jointFixture} from './studio-joint-catalog-fixture.js';

const exporter=process.env.BAZIS_B3D_EXPORTER??fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),import.meta.url));
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const temp:string[]=[];
afterEach(async()=>{for(const root of temp.splice(0))await rm(root,{force:true,recursive:true});});
const pulls=[{id:'one',key:'A',panel:'face',side:'front',uMm:-72,vMm:14,angleDeg:90},
  {id:'one',key:'B',panel:'face',side:'front',uMm:72,vMm:14}];
const runner={article:'ED-25',action:'assemble',drawers:[drawer]};
const joints={placements:[{scheme:'J42',face:'l',edge:'base',cup:'y+'}]};
const model:Model<Api> = {id:'example',provider:'private',api:'openai-responses',baseUrl:'https://example.test',
  name:'Test',reasoning:true,contextWindow:10000,maxTokens:4000,input:['text'],
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};

function turn(snapshot:Snapshot,library:Library,history:Message[]=[],priorTrial?:TrialFile){
  let trial:TrialFile|undefined;
  const cleared:string[]=[];
  const workspace={current:snapshot} as unknown as Workspace;
  const agent=createDesigner({workspace,library,history,priorTrial,onClearAssembly:id=>{cleared.push(id);},onTrial:v=>{trial=v;},provider:{model,
    streamFn:()=>{throw Error('Для переноса узлов нельзя обращаться к провайдеру.');}}});
  async function run(toolName:string,id:string,args:Record<string,unknown>){
    const tool=agent.state.tools!.find(t=>t.name===toolName)!;
    const r=await tool.execute(id,args as never);
    history.push({role:'toolResult',toolName,toolCallId:id,isError:false,timestamp:1,content:r.content});
    const first=r.content[0];
    if(first.type!=='text')throw Error('Нет результата.');
    return JSON.parse(first.text);
  }
  return {run,history,workspace,cleared,get file(){return trial;}};
}

async function setup(){
  const root=await mkdtemp(join(tmpdir(),'mount-plan-'));
  temp.push(root);
  async function save(dir:string,name:string,data:unknown){
    const body=JSON.stringify(data);
    await writeFile(join(dir,name),body,{mode:0o600});
    return {sha256:sha(body),bytes:Buffer.byteLength(body)};
  }
  const hw=join(root,'hardware'),jk=join(root,'joints');
  await mkdir(hw,{mode:0o700});await mkdir(jk,{mode:0o700});
  const defs:HardwareDefinition[]=['one','two'].map((id,i)=>({
    id,maker:'Фабрика',article:'H-'+(i+1),title:'Ручка',notes:[],fit:{thicknessMm:18},
    parts:[{type:3001,anchor:'surface',bind:'host',targets:['host'],name:'Кнопка',origin:[0,0,0],rotation:[0,0,0,1],
      record:{Name:'Кнопка '+id,DatumMode:1,ParamOffset:0,MinX:-5,MinY:-5,MinZ:-18,MaxX:5,MaxY:5,MaxZ:5,
        RotHoleIndex:-1,RotEdgeIndex:-1,Holes:[{X:0,Y:0,Z:0,DirX:0,DirY:0,DirZ:-1,Radius:2+i,Depth:18,DrillMode:1}]}}]}));
  defs.push({id:'rail',maker:'Механика',article:runner.article,title:'Профиль',notes:[],
    fit:{nominalMm:300,physicalDepthMm:314,minWidthExclusiveMm:160,supportThicknessMm:[18],facadeThicknessMm:18,
      facadeOffsetZMm:0,baseOffsetYMm:14,meshMinY:-12,meshMaxY:30,meshMinZ:-305,reservedAboveWallMm:3,facadeInsetMm:12,
      box:{bottom:'insetRear',depthMm:287,travelMm:261,wallMm:16,bottomMm:16,riseMm:10,gapMm:6}},
    parts:[{type:3001,anchor:'left',bind:'fixed',name:'Ось профиля',origin:[0,8,-35],rotation:[0,0,0,1],
      targets:['leftSupport','leftSupport'],record:{Name:'Две точки',DatumMode:1,ParamOffset:0,
        MinX:-8,MaxX:8,MinY:-3,MaxY:3,MinZ:-75,MaxZ:3,RotHoleIndex:-1,RotEdgeIndex:-1,
        Holes:[0,-72].map(Z=>({X:0,Y:0,Z,DirX:-1,DirY:0,DirZ:0,Radius:2,Depth:8,DrillMode:2}))}}]});
  const items=[];
  for(const d of defs)items.push({id:d.id,file:d.id+'.json',...await save(hw,d.id+'.json',d)});
  const pin=await save(hw,'index.json',{kind:'pero-hardware',version:1,releaseAllowed:false,items});
  const hardware=await loadHardwareCatalog(hw,pin.sha256),runners=hardwareRunners(hardware);
  const kit=jointFixture();
  const index=await save(jk,'index.json',{kind:'pero-face-edge-joints-index',version:1,releaseAllowed:false,
    file:'joints.json',...await save(jk,'joints.json',kit),catalogEntries:kit.catalog.length,
    schemes:kit.schemes.map(({id,scheme:{mounts,...meta}})=>({id,...meta}))});
  const jointCatalog=await loadJointCatalog(jk,index.sha256);
  const library={snapshot:{data:{}},hardware,runners,joints:jointCatalog} as unknown as Library;
  const snapshot=await section(runners.templates[0],exporter);
  const first=turn(snapshot,library);
  await first.run('assess_runner','r',runner);
  await first.run('join_panels','j',joints);
  await first.run('mount_hardware','m',{placements:pulls});
  if(!first.file||!('hardware'in first.file))throw Error('Первая сборка не выдана.');
  return {root,library,snapshot,prior:first.file,history:first.history};
}
const test=it.skipIf(!hasB3dExporter);
test('inspect_panels читает выбранный файл и его страницы, отделяет промежуточную сборку и новый эскиз',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const edit=turn(snapshot,library,history,prior);
  const read=(args:Record<string,unknown>={})=>edit.run('inspect_panels','check',args);
  const saved=await read();
  expect(saved).toMatchObject({state:'saved',revisionId:snapshot.id,sha256:prior.sha256,coverage:'checked',
    panelCount:10,catalogHoles:6,edgeHoles:1,bandHoles:0,withoutCatalog:7});
  expect(saved.rows).toBeUndefined();
  expect(edit.file).toBeUndefined();
  const card=await read({sourceId:'face'});
  expect(card).toMatchObject({total:1,rows:[{sourceId:'face',name:'Панель face',material:expect.any(String),
    thicknessMm:18,panelId:expect.any(Number),segmentCount:4,catalogHoles:2,edgeHoles:0}]});
  const first=await read({view:'withoutCatalog',limit:2});
  const rest=await read({view:'withoutCatalog',offset:first.next,sha256:first.sha256});
  expect(first).toMatchObject({total:7,next:2});
  expect(new Set([...first.rows,...rest.rows].map(p=>p.panelId)).size).toBe(7);
  const step=await edit.run('join_panels','step',{mode:'update',placements:[]});
  expect(step.panelSummary).toMatchObject({state:'pending',sha256:step.sha256,catalogHoles:4,withoutCatalog:8});
  expect((await read({panelId:card.rows[0].panelId})).rows[0].catalogHoles).toBe(0);
  await expect(read({view:'panels',offset:2,sha256:first.sha256})).rejects.toThrow();
  const ready=await edit.run('mount_hardware','done',{placements:[]});
  expect(ready.panelSummary).toMatchObject({state:'ready',sha256:edit.file!.sha256,catalogHoles:6,withoutCatalog:7});
  Object.assign(edit.workspace,{current:{...snapshot,id:'other'}});
  const sketch=await read();
  expect(sketch).toMatchObject({state:'sketch',revisionId:'other',sha256:snapshot.artifact.hashes.b3d,catalogHoles:0});
  expect(sketch.notes.join(' ')).toMatch(/эскиз/i);
});

test('inspect_panels не доверяет подмене файла, основы или числа осей, проверяет повторное чтение',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const copy={...prior,b3d:Buffer.from(prior.b3d)};
  const edit=turn(snapshot,library,[...history],copy);
  expect((await edit.run('inspect_panels','known',{})).coverage).toBe('checked');
  copy.b3d[0]^=1;
  expect(await edit.run('inspect_panels','bad',{})).toMatchObject({coverage:'unavailable',catalogHoles:null});
  const invalid=Buffer.from('повреждено');
  for(const entry of [{...prior,b3d:invalid,sha256:createHash('sha256').update(invalid).digest('hex')},
    {...prior,sourceSha:'b'.repeat(64)},{...prior,basis:{...prior.basis!,revisionId:'foreign'}},
    {...prior,hardware:{...prior.hardware,axes:99}}]){
    const next=turn(snapshot,library,[...history],entry);
    const reading=await next.run('inspect_panels','unverified',{view:'withoutCatalog'});
    expect(reading.coverage).not.toBe('checked');
    expect(reading.withoutCatalog).toBeNull();
    expect(reading.total).toBeNull();
    expect(reading.notes.length).toBeGreaterThan(0);
    expect(reading.rows).toEqual([]);
  }
});

test('inspect_panels показывает на какой кромке сверлят, сохраняя исходные оси и статус примерки',async()=>{
  const {library,snapshot}=await setup();
  const scene=structuredClone(snapshot.result.scene);
  scene.materials.push({id:'rim',name:'Лента 0,8',color:'#227744'});
  scene.panels.find(p=>p.id==='base')!.edges=[0,1,2,3].map(segmentIndex=>({
    contourIndex:0,segmentIndex,materialId:'rim',thickness:.8,width:22,
  }));
  const withBand={...snapshot,artifact:await deliverArtifact(scene,exporter),result:{...snapshot.result,scene}};
  const edit=turn(withBand,library);
  const joined=await edit.run('join_panels','first',joints);
  const mounted=await edit.run('mount_hardware','finish',{placements:pulls});
  for(const result of [joined,mounted]){
    expect(result.releaseAllowed).toBe(false);
    expect(result.panelSummary).toMatchObject({state:'ready',bandHoles:1,edgeHoles:1,coverage:'checked'});
    expect(result.panelSummary.notes.join(' ')).toMatch(/технолог/i);
  }
  const found=await edit.run('inspect_panels','read',{view:'bandHoles'});
  expect(found).toMatchObject({total:1,rows:[{sourceId:'base',panelId:expect.any(Number),name:'Панель base',
    band:{segment:expect.any(Number),holes:1,thicknessMm:.8,widthMm:22}}]});
  expect((await edit.run('inspect_panels','all',{view:'bands',sourceId:'base'})).total).toBe(4);
  const sizes=await edit.run('inspect_panels','sizes',{view:'sizes',sourceId:'base'});
  const board=scene.panels.find(p=>p.id==='base')!;
  const [u,v]=[0,2].map(i=>board.max[i]-board.min[i]);
  expect(sizes).toMatchObject({total:1,view:'sizes',sha256:mounted.sha256,
    rows:[{sourceId:'base',sizes:{basis:'trim-assumed',contourMm:[u,v],finishedMm:[u,v],
      coreMm:[expect.closeTo(u-1.6,6),expect.closeTo(v-1.6,6)],
      blankMm:[expect.closeTo(u-1.6,6),expect.closeTo(v-1.6,6)]}}]});
  expect(sizes.rows[0]).not.toHaveProperty('bands');
  expect(sizes.notes.join(' ')).toMatch(/раскро/i);
  const compact=await edit.run('inspect_panels','compact',{view:'panels',sourceId:'base'});
  expect(compact.rows[0]).not.toHaveProperty('sizes');
  expect(auditBoring(edit.file!.b3d)).toMatchObject({banded:1,matched:4});
});

const sideCam={scheme:'J43',face:'face',edge:'a',cup:'x-'};
const obstruction={
  kind:'panel',sourceId:'a',mateSourceId:'face',obstacleSourceId:'l',
  panel:'Панель a',matePanel:'Панель face',obstaclePanel:'Панель l',
  distanceMm:6,finding:'approach',cup:{outward:[1,0,0]},
};

test('выдаёт доступ по собранному файлу и пересчитывает его по выбранной старой выдаче без доверия к тексту',async()=>{
  const {library,snapshot}=await setup();
  const first=turn(snapshot,library);
  const joint=await first.run('join_panels','side',{placements:[sideCam]});
  expect(joint.access).toMatchObject({coverage:'checked',examined:1,issues:[obstruction]});
  const mounted=await first.run('mount_hardware','finish',{placements:pulls});
  expect(mounted).toMatchObject({accessState:'ready',accessSha256:first.file!.sha256,
    access:{coverage:'checked',examined:1,issues:[obstruction]}});
  const archived=structuredClone(first.history);
  for(const entry of archived){
    if(entry.role!=='toolResult'||entry.content[0]?.type!=='text')throw Error('Нет записи');
    const data=JSON.parse(entry.content[0].text);
    if(entry.toolName==='join_panels')data.access={coverage:'checked',examined:0,issues:[]};
    else delete data.access;
    delete data.accessState;
    delete data.accessSha256;
    entry.content[0].text=JSON.stringify(data);
  }
  const selected=turn(snapshot,library,archived,first.file);
  const catalog=await selected.run('joint_catalog','read',{});
  expect(catalog).toMatchObject({revision:snapshot.id,accessState:'saved',accessSha256:mounted.sha256,
    access:{coverage:'checked',examined:1,issues:[obstruction]}});
  expect(catalog.accessSha256).not.toEqual(joint.sha256);
  expect(catalog.access).toEqual(mounted.access);
  expect(selected.file).toBeUndefined();
  expect(selected.cleared).toEqual([]);
});

test('различает промежуточную раскладку, готовую к выдаче сборку и сброс после смены редакции',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const edit=turn(snapshot,library,history,prior);
  const step=await edit.run('join_panels','change',{placements:[sideCam]});
  expect(step.pending).toBeTruthy();
  expect(step).toMatchObject({accessState:'pending',accessSha256:step.sha256,
    access:{coverage:'checked',issues:[obstruction]}});
  expect(edit.file).toBeUndefined();
  expect(await edit.run('joint_catalog','review',{})).toMatchObject({
    accessState:'pending',accessSha256:step.sha256,access:step.access});
  const ready=await edit.run('mount_hardware','final',{placements:[]});
  expect(ready).toMatchObject({accessState:'ready',accessSha256:edit.file!.sha256,
    access:{coverage:'checked',issues:[obstruction]}});
  expect(ready.accessSha256).not.toEqual(step.sha256);
  expect((await edit.run('joint_catalog','after',{})).accessSha256).toBe(ready.sha256);
  Object.assign(edit.workspace,{current:{...snapshot,id:'other'}});
  const stale=await edit.run('joint_catalog','stale',{});
  expect(stale.access).toBeUndefined();
  expect(stale.accessSha256).toBeUndefined();
});

test('не возвращает старую диагностику после снятия, неудачной правки или подмены контрольной суммы',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const bad={...prior,b3d:Buffer.from(prior.b3d)};
  bad.b3d[0]^=1;
  for(const src of [bad,{...prior,revisionId:'stale'},{...prior,sourceSha:'a'.repeat(64)}]){
    const branch=turn(snapshot,library,[...history],src);
    expect((await branch.run('joint_catalog','wrong',{})).access).toBeUndefined();
  }
  const edit=turn(snapshot,library,history,prior);
  expect((await edit.run('joint_catalog','before',{})).accessSha256).toBe(prior.sha256);
  await expect(edit.run('join_panels','fail',{placements:[]})).rejects.toThrow();
  expect((await edit.run('joint_catalog','failed',{})).access).toBeUndefined();
  const again=turn(snapshot,library,[...history],prior);
  await again.run('mount_hardware','clear',{remove:['A','B'],placements:[],omit:['joints','runners']});
  const after=await again.run('joint_catalog','removed',{});
  expect(after.access).toBeUndefined();
  expect(after.accessSha256).toBeUndefined();
});

test('заменяет одну ручку по ключу, возвращает прежние направляющие, стяжки и соседнюю установку',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const next=turn(snapshot,library,history,prior);
  const result=await next.run('mount_hardware','next',{placements:[{key:'A',id:'two'}]});
  expect(result).toMatchObject({created:true,restored:true,baseSha256:prior.basis!.sha256,baseCall:'j'});
  expect(result.placements).toEqual([{...pulls[0],id:'two'},pulls[1]]);
  expect(JSON.stringify(result)).not.toContain('b3d');
  const current=next.file as HardwareTrial;
  expect(current.basis).toEqual(prior.basis);
  const before=auditBoring(prior.b3d),after=auditBoring(current.b3d);
  expect(after.coverage).toBe('checked');
  expect(after.holes).toHaveLength(6);
  expect(after.holes.map(h=>h.entry)).toEqual(before.holes.map(h=>h.entry));
  expect(after.holes.filter(h=>h.diameterMm!==before.holes.find(b=>b.ownerId===h.ownerId&&b.holeIndex===h.holeIndex)!.diameterMm)).toHaveLength(1);
});

test('не теряет стяжки при добавлении узла и не захватывает другую редакцию или неподтверждённую запись',async()=>{
  const {library,snapshot,prior,history}=await setup();
  for(const log of [history.slice(1),[...history,history[0]],history.slice(0,2)]){
    const turn2=turn(snapshot,library,[...log],prior);
    await expect(turn2.run('mount_hardware','edit',{mode:'update',placements:[{key:'A',id:'two'}]})).rejects.toThrow();
    expect(turn2.file).toBeUndefined();
  }
  const bad={...prior,b3d:Buffer.from(prior.b3d)};
  bad.b3d[0]^=1;
  for(const invalid of [bad,{...prior,revisionId:'stale'},{...prior,sourceSha:'1'.repeat(64)}]){
    const turn2=turn(snapshot,library,[...history],invalid);
    await expect(turn2.run('mount_hardware','edit',{mode:'update',placements:[pulls[0]]})).rejects.toThrow();
    expect(turn2.file).toBeUndefined();
  }
});

test('явно удаляет одну установку либо заменяет всю схему без прежних слоёв',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const next=turn(snapshot,library,[...history],prior);
  const result=await next.run('mount_hardware','remove',{placements:[],remove:['A']});
  expect(result.placements).toEqual([pulls[1]]);
  expect((next.file as HardwareTrial).basis).toEqual(prior.basis);
  const raw=turn(snapshot,library,[...history],prior);
  await raw.run('mount_hardware','only',{placements:[pulls[1]],mode:'replace',omit:['runners','joints']});
  const alone=raw.file as HardwareTrial;
  expect(alone.hardware.items).toHaveLength(1);
  expect(alone.basis).toBeUndefined();
  expect(auditBoring(alone.b3d).holes).toHaveLength(1);
});

test('восстанавливает из старых ответов без отдельного хеша направляющих через сверку полной сборки',async()=>{
  const {library,snapshot,prior,history}=await setup();
  if(!prior.basis||!('joints' in prior.basis)||!prior.basis.runner)throw Error('Нет связей');
  delete prior.basis.runner.sha256;
  for(const entry of history){
    if(entry.role!=='toolResult'||entry.content[0]?.type!=='text')throw Error('Нет ответа');
    const data=JSON.parse(entry.content[0].text);
    if(data.trial){delete data.trial.sha256; delete data.trial.hardwareId;}
    delete data.runnerSha256;
    delete data.baseSha256;
    entry.content[0].text=JSON.stringify(data);
  }
  const next=turn(snapshot,library,[...history],prior);
  const old=await next.run('mount_hardware','again',{placements:[]});
  expect(old).toMatchObject({created:true,restored:true,sha256:prior.sha256});
  expect(next.file?.b3d.equals(prior.b3d)).toBe(true);
  const one=turn(snapshot,library,[...history],prior);
  const step=await one.run('join_panels','adjust',{mode:'update',placements:[]});
  expect(step).toMatchObject({runnerRestored:true,runnerCallId:'r'});
  expect(step.runnerSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(step.pending).toContain('mount_hardware');
  expect(one.file).toBeUndefined();
  await one.run('mount_hardware','updated',{placements:[]});
  expect(one.file?.b3d.equals(prior.b3d)).toBe(true);
});

test('после явного снятия группы её отложенный результат больше не участвует в сборке',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const turn2=turn(snapshot,library,[...history],prior);
  await turn2.run('assess_runner','rr',runner);
  await turn2.run('join_panels','jj',{mode:'update',omit:['runners'],placements:[]});
  const result=await turn2.run('mount_hardware','hh',{placements:[]});
  expect(result.baseCall).toBe('jj');
  expect(auditBoring(turn2.file!.b3d).holes).toHaveLength(4);
  const noJoints=turn(snapshot,library,[...history],prior);
  await noJoints.run('mount_hardware','hh',{omit:['joints'],placements:[]});
  expect((noJoints.file as HardwareTrial).basis?.callId).toBe('r');
  expect(auditBoring(noJoints.file!.b3d).holes).toHaveLength(4);
});

test('не возвращает устаревшие назначения после явной выдачи без стяжек и ручек',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const second=turn(snapshot,library,[...history],prior);
  await second.run('assess_runner','rr',{...runner,omit:['joints','hardware']});
  const next=turn(snapshot,library,second.history,second.file);
  const card=await next.run('hardware_catalog','query',{});
  expect(card.previous).toEqual([]);
  const joins=await next.run('joint_catalog','query2',{});
  expect(joins.previous).toEqual([]);
});

test('уточнение по новой карточке не меняет выбранную базу и не переопределяет соседнюю ручку',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const advice=turn(snapshot,library,[...history],prior);
  const items=await advice.run('hardware_catalog','query',{});
  expect(items.previous).toEqual(pulls);
  expect(advice.file).toBeUndefined();
  advice.history.push({role:'user',timestamp:2,content:'Подойдёт вторая карточка?'});
  const branch=turn(snapshot,library,[...advice.history],prior);
  await branch.run('mount_hardware','other',{mode:'replace',placements:[{...pulls[0],key:'foreign'}]});
  const selected=turn(snapshot,library,branch.history,prior);
  const answer=await selected.run('mount_hardware','after',{placements:[{key:'A',id:'two'}]});
  expect(answer.placements).toEqual([{...pulls[0],id:'two'},pulls[1]]);
  expect(auditBoring(selected.file!.b3d).holes).toHaveLength(6);
  const again=turn(snapshot,library,[...selected.history],selected.file);
  const rebased=await again.run('mount_hardware','second-edit',{placements:[{key:'B',uMm:96}]});
  expect(rebased.placements).toEqual([{...pulls[0],id:'two'},{...pulls[1],uMm:96}]);
  expect(rebased.baseSha256).toBe(prior.basis!.sha256);
});

test('сняв единственную ручку, помнит чистый эскиз даже после консультации и не возрождает прошлое назначение',async()=>{
  const {library,snapshot}=await setup();
  const first=turn(snapshot,library);
  await first.run('mount_hardware','first',{placements:[pulls[0]]});
  const edit=turn(snapshot,library,[...first.history],first.file);
  const answer=await edit.run('mount_hardware','last',{placements:[],remove:['A']});
  expect(answer).toMatchObject({created:false,cleared:true,revisionId:snapshot.id});
  expect(edit.cleared).toEqual([snapshot.id]);
  expect(edit.file).toBeUndefined();
  expect((await edit.run('hardware_catalog','query',{})).previous).toEqual([]);
  await expect(edit.run('mount_hardware','attempt',{placements:[{key:'A',id:'two'}]})).rejects.toThrow();
  expect(edit.file).toBeUndefined();
  await edit.run('mount_hardware','valid',{placements:[pulls[1]]});
  expect((edit.file as HardwareTrial).hardware.items.map(x=>x.key)).toEqual(['B']);
  expect(edit.cleared).toEqual([snapshot.id]);
  const reopened=turn(snapshot,library,edit.history);
  expect((await reopened.run('hardware_catalog','after',{})).previous).toEqual([]);
});

test('без явного отказа от крепежа и направляющих последняя снятая ручка оставляет указание по сохранению слоёв',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const edit=turn(snapshot,library,[...history],prior);
  const answer=await edit.run('mount_hardware','last',{placements:[],remove:['A','B']});
  expect(answer).toMatchObject({created:false,cleared:false});
  expect(answer.pending).toContain('join_panels');
  expect(edit.cleared).toEqual([]);
  expect(edit.file).toBeUndefined();
  const next=await edit.run('join_panels','finish',{placements:[],mode:'update',omit:['hardware']});
  expect(next.created).toBe(true);
  expect(edit.file?.sha256).toBe(prior.basis!.sha256);
  expect(edit.cleared).toEqual([]);
  const onlyRunner=turn(snapshot,library,[...history],prior);
  const step=await onlyRunner.run('mount_hardware','last',{placements:[],remove:['A','B'],omit:['joints']});
  expect(step.pending).toContain('assess_runner');
  await onlyRunner.run('assess_runner','finish',{...runner,omit:['hardware','joints']});
  expect(auditBoring(onlyRunner.file!.b3d).holes).toHaveLength(2);
  expect(onlyRunner.cleared).toEqual([]);
});

test('не очищает по неверному ключу, пустому replace или чужой редакции, допускает исправление после отказа',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const edit=turn(snapshot,library,[...history],prior);
  const clear={placements:[],remove:['A','B'],omit:['runners','joints']};
  for(const request of [{...clear,remove:['A','C']},{...clear,remove:['A','A']},
    {...clear,remove:[],mode:'replace'}]){
    await expect(edit.run('mount_hardware','wrong',request)).rejects.toThrow();
    expect(edit.cleared).toEqual([]);
  }
  expect((await edit.run('hardware_catalog','intact',{})).previous).toEqual(pulls);
  const wrong=turn({...snapshot,id:'other'},library,[...history],prior);
  await expect(wrong.run('mount_hardware','wrong',clear)).rejects.toThrow();
  expect(wrong.cleared).toEqual([]);
  const ok=await edit.run('mount_hardware','ok',clear);
  expect(ok.cleared).toBe(true);
  expect(edit.file).toBeUndefined();
  expect(edit.cleared).toEqual([snapshot.id]);
  const catalog=await edit.run('hardware_catalog','now',{});
  expect(catalog.previous).toEqual([]);
  expect(catalog.assembly.layers).toEqual([]);
  expect(catalog.assembly.article).toBeUndefined();
  expect((await edit.run('joint_catalog','now2',{})).previous).toEqual([]);
});

test('после пересчёта эскиза требует восстановить потерянные группы, отказ не публикует прошлый файл',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const next=turn(snapshot,library,[...history],prior);
  Object.assign(next.workspace,{current:{...snapshot,id:'new'}});
  await expect(next.run('mount_hardware','edit',{placements:[pulls[0]]})).rejects.toThrow(/assess_runner/);
  expect(next.file).toBeUndefined();
  const step=await next.run('assess_runner','rr',runner);
  expect(step.trial.pending).toContain('join_panels');
  expect(next.file).toBeUndefined();
  const attach=await next.run('join_panels','jj',{mode:'update',placements:[]});
  expect(attach.pending).toContain('mount_hardware');
  expect(next.file).toBeUndefined();
  await next.run('mount_hardware','next',{mode:'update',placements:[]});
  expect(next.file?.revisionId).toBe('new');
});
