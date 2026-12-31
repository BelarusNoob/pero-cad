import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {loadHardwareCatalog} from '../../studio/library/hardware-catalog.js';
import type {Library} from '../../studio/library/tools.js';
import type {Snapshot} from '../../studio/agent/workspace.js';
import {storedPlacements} from '../../studio/agent/hardware-tools.js';
import {adaptMounts} from '../../studio/agent/repeat-mounts.js';
import {visibleHardware} from '../../studio/server/runner-receipts.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import type {KernelScene} from '../../studio/kernel/runtime/result.js';
import {exporter,turn} from './studio-mount-fixture.js';
import {pivotDefinition} from './studio-pivot-fixture.js';
import {bodyDefinition} from './studio-hardware-body-fixture.js';

const test=it.skipIf(!hasB3dExporter);
const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{force:true,recursive:true});});

async function library(){
  const root=await mkdtemp(join(tmpdir(),'pivot-cards-'));
  roots.push(root);
  async function save(file:string,data:unknown){
    const text=JSON.stringify(data);
    await writeFile(join(root,file),text,{mode:0o600});
    return {file,bytes:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')};
  }
  const items=[];
  for(const card of [pivotDefinition(),pivotDefinition(true),bodyDefinition()]){
    const bytes=await save(card.id+'.json',card);
    items.push({id:card.id,...bytes,...('pivot'in card.fit&&{installation:{needs:[{title:'Проверить монтажные винты',count:2}]}})});
  }
  const pin=await save('index.json',{version:1,kind:'pero-hardware',releaseAllowed:false,items});
  return {snapshot:{data:{}},hardware:await loadHardwareCatalog(root,pin.sha256)} as unknown as Library;
}

async function frame({width=600,edge='left',inset=false,frontZ=inset?0:20,revision='a'}={}):Promise<Snapshot>{
  const lo=inset?21:3,front=inset?3:0;
  const scene:KernelScene={name:'Контрольный блок',units:'mm',modules:[{id:'m',name:'Корпус'}],
    materials:[{id:'core',name:'Плита',color:'#AB8060'}],panels:[],
    groups:[{moduleId:'m',id:'motion',name:'Распашная дверь',
      rotationMotion:{origin:[edge==='left'?lo:width-lo,0,inset?3:18],axis:[0,1,0],
        angleDegrees:(edge==='left'?1:-1)*(inset?85:110)}}],explicitGroupFrames:true};
  type Panel=KernelScene['panels'][number];
  function add(id:string,plane:'xy'|'yz',min:Panel['min'],max:Panel['max']){
    const [u,v]=plane==='xy'?[0,1]:[1,2],a=max[u]-min[u],b=max[v]-min[v];
    scene.panels.push({id,moduleId:'m',name:'Панель '+id,materialId:'core',plane,min,max,edges:[],holes:[],
      ...(id==='door'?{groupId:'motion'}:{}),
      contours:[[{type:'line',start:[0,0],end:[a,0]},{type:'line',start:[a,0],end:[a,b]},
        {type:'line',start:[a,b],end:[0,b]},{type:'line',start:[0,b],end:[0,0]}]]});
  }
  add('post-1','yz',[0,0,frontZ],[18,720,420]);
  add('post-2','yz',[width-18,0,frontZ],[width,720,420]);
  add('door','xy',[lo,3,front],[width-lo,717,front+18]);
  return {id:revision,parentId:revision==='a'?null:'a',program:{source:'пример',params:{}},
    result:{scene,status:'calculated',info:{partCount:3},proof:{
      protocol:1,runtime:'vm',image:'demo',inputHash:'in',sceneHash:'shape',elapsedMs:1}},
    artifact:await deliverArtifact(scene,exporter)};
}

test('расчёт до построения не зависит от загруженной модели и не угадывает артикул по названию',async()=>{
  const {parts,...item}=pivotDefinition();
  const api={snapshot:{data:{}},hardware:{recheck:async()=>{},templates:[{...item,id:'arbitrary-9',meshes:2,axes:5,owners:5,travelStagesMm:[]}]}} as unknown as Library;
  const agent=turn(undefined as unknown as Snapshot,api);
  const datum={innerX:50,frontZ:0,bottomY:-2,topY:690,freeEdgeX:420};
  const layout=await agent.run('plan_pivot','x',{id:'arbitrary-9',edge:'left',datum});
  expect(layout.door).toEqual({min:[35,-2,-20],max:[420,690,-2]});
  expect(layout.motion.origin).toEqual([35,-2,-2]);
  expect(layout.kinematicsProven).toBe(false);
  await expect(agent.run('plan_pivot','y',{id:'pivot-overlay',edge:'left',datum})).rejects.toThrow(/каталог|артикул|карт/iu);
});

const id='pivot-overlay';
const site=(fromTopMm=97)=>({panel:'door',support:'post-1',edge:'left',fromTopMm});
const placements=[{id,key:'top',...site()},{id,key:'bottom',...site(617)},
  {key:'grip',panel:'door',side:'front',id:'sample-pull',uMm:150}];

test('проектировщик получает положение полотна и условную ось в осях программы до первой сборки',async()=>{
  const api=await library();
  const agent=turn(await frame(),api);
  const a=await agent.run('plan_pivot','a',{id,edge:'left',datum:{innerX:18,frontZ:20,bottomY:3,topY:717,freeEdgeX:597}});
  expect(a).toMatchObject({id,releaseAllowed:false,kinematicsProven:false,
    door:{min:[3,3,0],max:[597,717,18]},motion:{origin:[3,3,18],axis:[0,1,0],angleDegrees:110}});
  const b=await agent.run('plan_pivot','b',{id:'pivot-inset',edge:'right',datum:{innerX:582,frontZ:0,bottomY:3,topY:717,freeEdgeX:21}});
  expect(b).toMatchObject({door:{min:[21,3,3],max:[579,717,21]},motion:{origin:[579,3,3],axis:[0,1,0],angleDegrees:-85}});
  await expect(agent.run('plan_pivot','invalid',{id,edge:'left',datum:{innerX:18,frontZ:20,bottomY:3,topY:717,freeEdgeX:2}})).rejects.toThrow();
  expect(agent.file).toBeUndefined();
});

test('две петли и ручка в единой сборке сохраняют подвижную чашку, неподвижную планку и сверления',async()=>{
  const api=await library(),snap=await frame(),agent=turn(snap,api);
  const card=(await agent.run('hardware_catalog','a',{})).items.find((t:{id:string})=>t.id===id);
  expect(card).toMatchObject({operation:'mount_hardware',fit:{pivot:{kinematicsProven:false}}});
  const read=await agent.run('plan_pivot','b',{id,...site()});
  expect(read).toMatchObject({measured:{doorEdgeXmm:-15,supportFrontZmm:2},fits:true,kinematicsProven:false});
  const result=await agent.run('mount_hardware','add',{placements});
  expect(result).toMatchObject({placements,count:3,axes:12,created:true,releaseAllowed:false});
  expect(result.installation.rows).toContainEqual(expect.objectContaining({count:2,panel:'Панель door',
    needs:[{title:'Проверить монтажные винты',count:4}]}));
  const file=agent.file;
  if(!file||!('hardware'in file))throw Error('Нет сборки');
  expect(storedPlacements(file,result)).toEqual(placements);
  expect(file.hardware.items[0].pivot).toMatchObject({support:'post-1',edge:'left',fromTopMm:97,
    kinematicsProven:false,plateArticle:'P1'});
  const audit=auditBoring(file.b3d);
  expect(audit).toMatchObject({coverage:'checked',matched:12});
  expect(audit.holes.filter(h=>h.sourceId==='post-1')).toHaveLength(4);
  expect(audit.holes.filter(h=>h.sourceId==='door')).toHaveLength(8);
  const model=importB3dWithNativeMeshes(file.b3d,'Проверка');
  expect(model.nativeMeshes).toHaveLength(5);
  const mobile=model.scene.motions![0].tracks.flatMap(t=>t.partIds);
  expect(model.nativeMeshes.filter(m=>mobile.includes(m.id))).toHaveLength(3);
  const view=visibleHardware(agent.history,new Set(),new Set(),new Set(['add']),snap,file,[]);
  expect(view?.items[0]).toMatchObject({panel:'Панель door',pivot:{support:'Панель post-1',edge:'left',fromTopMm:97}});
  const partial={...file,unverifiedPivotPairs:3};
  const receipt=visibleHardware(agent.history,new Set(),new Set(),new Set(['add']),snap,partial,[]);
  expect(receipt).toMatchObject({unverifiedPivotPairs:3});
  const follow=turn(snap,api,[...agent.history],partial);
  expect((await follow.run('hardware_catalog','partial',{})).assembly).toMatchObject({
    unverifiedPivotPairs:3,pivotNote:expect.stringContaining('проверить'),
  });
  const forged=structuredClone(result);
  forged.placements[0].support='post-2';
  expect(()=>storedPlacements(file,forged)).toThrow();
  const tampered=agent.history.map(m=>m.role==='toolResult'&&m.toolCallId==='add'?
    {...m,content:[{type:'text' as const,text:JSON.stringify(forged)}]}:m);
  expect(visibleHardware(tampered,new Set(),new Set(),new Set(['add']),snap,file,[])).toBeUndefined();
  const reopened=turn(snap,api,agent.history,file);
  const next=await reopened.run('mount_hardware','move',{placements:[{key:'top',fromTopMm:132}]});
  expect(next.placements).toEqual([{...placements[0],fromTopMm:132},...placements.slice(1)]);
  expect(reopened.file?.sha256).not.toBe(file.sha256);
  const moved=reopened.file!;
  const replay=await adaptMounts(snap,await frame({width:665,revision:'b'}),moved,reopened.history,api);
  expect('hardware'in replay.file&&'hardware'in moved&&replay.file.hardware).toEqual('hardware'in moved&&moved.hardware);
  expect(auditBoring(replay.file.b3d).matched).toBe(12);
  await expect(adaptMounts(snap,await frame({frontZ:21,revision:'c'}),moved,reopened.history,api)).rejects.toThrow();
});

test('монтаж врезного узла справа различает фасад и стойку, корректно отклоняет несовместимые места',async()=>{
  const api=await library(),snap=await frame({edge:'right',inset:true});
  const good={key:'x',id:'pivot-inset',panel:'door',support:'post-2',edge:'right',fromTopMm:108};
  const agent=turn(snap,api);
  const r=await agent.run('mount_hardware','mount',{placements:[good]});
  expect(r.axes).toBe(5);
  const status=await agent.run('plan_pivot','measure',{...site(108),support:'post-2',edge:'right',id});
  expect(status.fits).toBe(false);
  expect(status.measured.doorEdgeXmm).toBeCloseTo(3);
  expect(status.measured.supportFrontZmm).toBeCloseTo(-21);
  for(const change of [{support:'post-1'},{edge:'left'},{fromTopMm:-5},{support:'door'},
    {id},{panel:'post-2'},{uMm:20},{side:'front'}]){
    const bad=turn(snap,api);
    await expect(bad.run('mount_hardware','reject',{placements:[{...good,...change}]})).rejects.toThrow();
    expect(bad.file).toBeUndefined();
  }
});
