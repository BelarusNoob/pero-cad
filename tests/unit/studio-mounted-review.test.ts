import {createHash} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {createDesigner} from '../../studio/agent/loop.js';
import * as tools from '../../studio/agent/assembly-review.js';
import type {HardwareMotionReview} from '../../studio/kernel/hardware-motion.js';
import {Workspace,type Snapshot} from '../../studio/agent/workspace.js';
import type {HardwareTrial} from '../../studio/agent/archive.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {hardwareMotionSample} from './studio-hardware-motion-fixture.js';
import {exporter,model} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');

it('агент отделяет посадку и измерение до вычета сверлений от внешних помех и показывает ту же позу',()=>{
  const report:HardwareMotionReview={coverage:'partial',examined:4,tested:11,unverified:0,parts:[],notes:[],
    motions:[{id:'door',kind:'door',label:'Дверь',tested:11,requiresOpen:['other']}],
    findings:[
      {partIds:['a','b'],kind:'closed',fraction:0,intersection:'volume',volumeMm3:55,beforeDrilling:true},
      {partIds:['c','d'],kind:'seat',fraction:0,intersection:'crossing'},
      {partIds:['a','d'],kind:'travel',motionId:'door',fraction:0,intersection:'crossing'},
      {partIds:['c','b'],kind:'closed',fraction:0,intersection:'volume',volumeMm3:3},
    ]};
  const page=tools.hardwarePage(report,new Set(),0,1,true);
  expect(page).toMatchObject({obstacles:2,total:4,next:1,findings:[{kind:'travel',motionId:'door'}]});
  expect(tools.hardwarePage(report,new Set(),1,1,true).findings[0].partIds).toEqual(['c','b']);
  const staticReport=tools.hardwarePage(report,new Set(),0,12,false);
  expect(staticReport).toMatchObject({obstacles:1,total:3});
  expect(staticReport.findings.some(f=>f.motionId)).toBe(false);
  expect(tools.hardwarePage(report,new Set(['a']),0,12,false)).toMatchObject({total:1,obstacles:0});
});
async function fixture(clear=false){
  const {scene,artifact,b3d}=await hardwareMotionSample(clear);
  const snapshot:Snapshot={id:'a',parentId:null,program:{source:'отдельный текст программы',params:{}},artifact,
    result:{scene,status:'calculated',info:{partCount:2},proof:{
      protocol:1,runtime:'vm',image:'demo',inputHash:'in',sceneHash:'shape',elapsedMs:1}}};
  const trial:HardwareTrial={revisionId:'a',sourceSha:artifact.hashes.b3d,callId:'mount',sha256:sha(b3d),b3d,
    hardware:{items:[{id:'sample-pull',key:'grip',panel:'door',maker:'Фабрика',article:'T1',title:'Пример',axes:2}],axes:2}};
  const workspace=new Workspace(async()=>snapshot.result,exporter,snapshot);
  const render=vi.fn(async()=>Buffer.from('test'));
  const api=createDesigner({workspace,priorTrial:trial,render,provider:{model:{...model,input:['text','image']},
    streamFn:()=>{throw Error('Для проверки не нужен доступ к поставщику.');}}});
  async function ask(name:string,params:Record<string,unknown>={}){
    const t=api.state.tools!.find(tool=>tool.name===name)!;
    const r=await t.execute(name+'-1',params as never);
    if(r.content[0].type!=='text')throw Error('Нет результата');
    return JSON.parse(r.content[0].text);
  }
  return {trial,workspace,snapshot,ask,render};
}

test('вид, движение и покой относятся к одному B3D, находят ручку только в пути',async()=>{
  const {trial,ask,render}=await fixture();
  const shown=await ask('render_view',{view:'corner'});
  expect(shown.sha256).toBe(trial.sha256);
  const r=await ask('review_motion',{sha256:shown.sha256});
  expect(r).toMatchObject({id:'a',sha256:shown.sha256,source:'assembly',hardware:{coverage:'partial'}});
  expect(r.coverage).toBe('partial');
  const error=r.hardware.findings.find((f:{kind:string})=>f.kind==='travel');
  expect(error.fraction).toBeGreaterThan(0);
  expect(error.fraction).toBeLessThan(1);
  expect(error.intersection).toBe('volume');
  expect(error.volumeMm3).toBeGreaterThan(0);
  expect(error.motionId).toBe(shown.motions[0].id);
  const parts=r.hardware.parts.filter((p:{id:string})=>error.partIds.includes(p.id));
  expect(parts).toContainEqual(expect.objectContaining({sourceId:'obstacle'}));
  const handle=parts.find((p:{kind:string})=>p.kind==='hardware');
  expect(handle).toBeDefined();
  const view=await ask('render_view',{sha256:r.sha256,view:'top',motions:[{id:error.motionId,open:error.fraction}]});
  expect(view.motions[0].open).toBe(error.fraction);
  expect(render).toHaveBeenCalledTimes(2);
  for(const key of [handle.id,'obstacle']){
    const detail=await ask('review_motion',{ids:[key]});
    expect(detail.hardware.findings).toContainEqual(error);
  }
  const stat=await ask('review_geometry',{});
  expect(stat.sha256).toBe(shown.sha256);
  expect(stat.hardware.findings.some((f:{kind:string})=>f.kind==='travel')).toBe(false);
  await expect(ask('review_motion',{sha256:'f'.repeat(64)})).rejects.toThrow(/измен|редакц/iu);
  await expect(ask('review_motion',{ids:['not_found']})).rejects.toThrow();
  const raw=await ask('review_motion',{source:'sketch'});
  expect(raw.sha256).toBe(trial.sourceSha);
  expect(raw.hardware).toBeUndefined();
  expect(JSON.stringify(r)).not.toMatch(/отдельный текст|TriData|PERO_MOUNT_ID|PERO_MOUNT_SPEC/iu);
},35000);

test('разнесённые детали не объявляются препятствием и подмена байтов не проходит через кеш',async()=>{
  const {trial,ask}=await fixture(true);
  const r=await ask('review_motion',{});
  expect(r.hardware).toBeDefined();
  expect(r.hardware.findings).not.toContainEqual(expect.objectContaining({kind:'travel'}));
  const decoded=importB3dWithNativeMeshes(trial.b3d,'file');
  expect(r.hardware.motions[0].id).toBe(decoded.scene.motions![0].id);
  trial.b3d[0]^=1;
  await expect(ask('review_motion',{})).rejects.toThrow(/сборк|редакц/iu);
},35000);
