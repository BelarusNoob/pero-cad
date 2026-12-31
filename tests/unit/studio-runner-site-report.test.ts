import {createHash} from 'node:crypto';
import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import type {Frame} from '../../packages/web-model/src/spec.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import {installHardware} from '../../studio/kernel/hardware-native.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {measureRunnerSites,runnerSites} from '../../studio/kernel/runner-site-report.js';
import {drawer,section} from './studio-hardware-runners-fixture.js';
import {exporter} from './studio-mount-fixture.js';
import {runnerSiteFixture} from './studio-runner-site-fixture.js';

const test=it.skipIf(!hasB3dExporter);
const shaft={side:'left',diameterMm:6,depthMm:10,matched:true};
const hook={...shaft,sideMm:7,bottomMm:11};
const rail={...shaft,frontMm:40,heightMm:44,panelMm:16,markDiameterMm:7,axisOffsetMm:0};
const clip={side:'left',sideMm:7,frontMm:20,apertureMm:4,wallMm:3,gapMm:0,onMaterial:true};
const pair=(v:object)=>[v,{...v,side:'right'}];
const row={name:'Контрольный ящик',index:0,bottomThicknessMm:14,clips:pair(clip),rails:pair(rail),hooks:pair(hook)};
const report={sha256:'f'.repeat(64),article:'R1',drawers:[row],notes:[],releaseAllowed:false};

it('проверяет все строки отчёта, последовательность ящиков и отсутствие внутренних номеров и исходных данных',()=>{
  expect(runnerSites.safeParse(report).success).toBe(true);
  for(const patch of [{sha256:'invalid'},{article:''},{releaseAllowed:true},{drawers:[]},{drawers:[row,row]},
    {drawerKeys:['hidden']},{notes:[false]},{drawers:[{...row,index:1}]},
    ...[{clips:[{...clip,part:4}]},{rails:[{...rail,ownerId:25}]},{hooks:[{...hook,side:'rear'}]},
      {rails:pair({...rail,markDiameterMm:0})},{clips:pair({...clip,wallMm:0})},{hooks:pair({...hook,depthMm:Infinity})},
      {clips:[],hooks:[],rails:[]},{hooks:[...pair(hook),hook]}].map(d=>({drawers:[{...row,...d}]}))])
    expect(runnerSites.safeParse({...report,...patch}).success,JSON.stringify(patch)).toBe(false);
});

async function current(double=false,shift=0){
  const {definition,installation}=runnerSiteFixture();
  if(!('box'in definition.fit))throw Error();
  const base=await section({...definition.fit,maker:definition.maker,article:definition.article},exporter);
  const scene0=structuredClone(base.result.scene);
  if(double){
    const panels=structuredClone(scene0.panels);
    const group=structuredClone(scene0.groups![0]);
    group.id+='-other';group.name='Второй ящик';
    group.linearMotion!.origin[0]+=600;
    scene0.groups!.push(group);
    for(const p of panels){
      p.id+='-other';p.min[0]+=600;p.max[0]+=600;
      if(p.groupId)p.groupId=group.id;
      scene0.panels.push(p);
    }
  }
  const bytes=double?(await deliverArtifact(scene0,exporter)).b3d:base.artifact.b3d;
  const {scene:source}=importB3dWithNativeMeshes(bytes,'Основа');
  const actual=structuredClone(definition);
  actual.parts[10].origin[1]+=shift;
  const placements=(double?['','-other']:['']).map(suffix=>{
    const panel=(name:string)=>source.panels.find(p=>p.sourcePartId===name+suffix)!;
    const frame=(x:number):Frame=>({origin:[x,panel('a').min[1],panel('l').min[2]],rotation:[0,1,0,0]});
    const anchors={left:frame(panel('l').min[0]),right:frame(panel('r').max[0])};
    const bindings=Object.fromEntries(Object.entries({...drawer,fixed:'l',moving:'a'}).map(([k,v])=>[k,v+suffix]));
    return {definition:actual,bindings,anchors};
  });
  const {b3d}=installHardware(bytes,placements);
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Установка');
  return {definition:{...definition,installation},placements,b3d,scene,nativeMeshes,audit:auditBoring(b3d)};
}

test('объединяет реальные оси и проходы комплектов по порядку установки без переноса чужих отверстий',async()=>{
  const data=await current(true),before=Buffer.from(data.b3d);
  const proof=measureRunnerSites(data)!;
  expect(proof).toMatchObject({article:'R-1',releaseAllowed:false,sha256:createHash('sha256').update(before).digest('hex')});
  expect(proof.drawers.map(d=>d.index)).toEqual([0,1]);
  for(const d of proof.drawers){
    expect(d.bottomThicknessMm).toBe(14);
    expect(d.clips).toHaveLength(4);
    expect(d.rails).toHaveLength(4);
    expect(d.clips.every(c=>c.onMaterial)).toBe(true);
    expect(d.rails.every(c=>c.matched)).toBe(true);
    expect(d.hooks).toEqual(pair(hook));
  }
  expect(proof.notes.join(' ')).toMatch(/посадк/iu);
  expect(JSON.stringify(proof)).not.toMatch(/fastId|sourceId|partId|ownerId|bindings|anchors|other|TriData|radius/iu);
  expect(data.b3d.equals(before)).toBe(true);
  expect(()=>measureRunnerSites({...data,placements:data.placements.slice(1)})).toThrow();
  expect(()=>measureRunnerSites({...data,placements:[...data.placements].reverse()})).toThrow();
});

test('без схем отчёт не возникает, при наличии одной схемы видна только измеренная часть',async()=>{
  const data=await current();
  const {installation,...base}=data.definition;
  expect(measureRunnerSites({...data,definition:base})).toBeUndefined();
  for(const key of ['clips','rails'] as const){
    const proof=measureRunnerSites({...data,definition:{...base,installation:{...installation,[key]:undefined}}})!;
    expect(proof.drawers[0][key]).toEqual([]);
    expect(proof.drawers[0].hooks).toHaveLength(2);
    expect(proof.notes.join(' ')).toMatch(key==='clips'?/клипс/iu:/профил|боковин/iu);
  }
});

test('отличает расхождение позиции от подмены владельца, панели, пласти и направления',async()=>{
  const data=await current(false,1);
  const proof=measureRunnerSites(data)!;
  expect(proof.drawers[0].hooks).toEqual([{...hook,bottomMm:12,matched:false},{...hook,side:'right'}]);
  const bore=data.audit.holes.find(h=>h.sourceId==='back')!;
  for(const patch of [{face:'N-'},{side:'edge'},{sourceId:'floor'},{ownerId:0},{panelId:0},{fastId:42},
    {holeIndex:9},{through:true},{depthMm:9},{direction:[0,0,1]},{drillMode:1}]){
    const audit=structuredClone(data.audit);
    Object.assign(audit.holes.find(h=>h.ownerId===bore.ownerId)!,patch);
    expect(()=>measureRunnerSites({...data,audit}),JSON.stringify(patch)).toThrow();
  }
  const wrong=structuredClone(data.placements);
  wrong[0].bindings.rear='floor';
  expect(()=>measureRunnerSites({...data,placements:wrong})).toThrow();
  expect(()=>measureRunnerSites({...data,audit:{...data.audit,holes:[...data.audit.holes,bore]}})).toThrow();
});
