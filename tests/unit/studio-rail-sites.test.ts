import {fileURLToPath} from 'node:url';
import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {nativeChild,nativeProperties,nativeValue,readNativePreviewModel,type NativeNode}
  from '../../packages/web-model/src/native-artifact.js';
import type {Frame} from '../../packages/web-model/src/spec.js';
import type {HardwareDefinition} from '../../studio/library/hardware-catalog.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {installHardware} from '../../studio/kernel/hardware-native.js';
import type {RunnerSiteContext} from '../../studio/kernel/runner-site-context.js';
import {measureRailSites,railProfile,verifyRailProfile} from '../../studio/kernel/rail-sites.js';
import {drawer,section} from './studio-hardware-runners-fixture.js';
import {railFixture} from './studio-rail-sites-fixture.js';

const exporter=process.env.BAZIS_B3D_EXPORTER??fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),import.meta.url));
const fit={nominalMm:300,physicalDepthMm:314,minWidthExclusiveMm:160,supportThicknessMm:[16,18],facadeThicknessMm:17,
  facadeOffsetZMm:0,baseOffsetYMm:14,meshMinY:0,meshMaxY:23,meshMinZ:-202,reservedAboveWallMm:3,facadeInsetMm:12,
  box:{bottom:'insetRear' as const,depthMm:287,travelMm:261,wallMm:15,bottomMm:14,riseMm:10,gapMm:6}};
function sample(){
  const {parts,profile}=railFixture();
  const definition:HardwareDefinition={id:'independent',maker:'Механика',article:'Пара',title:'Пример',fit,parts,notes:[]};
  return {definition,profile};
}

async function actual(thickness=18,offset=0,edit?:(copy:HardwareDefinition)=>void){
  const {definition,profile}=sample();
  const frame=(x:number):Frame=>({origin:[x,fit.baseOffsetYMm,0],rotation:[0,1,0,0]});
  const anchors={left:frame(thickness+568),right:frame(thickness)};
  const original=await section({...fit,maker:definition.maker,article:definition.article},exporter,568,176,thickness);
  const bindings={...drawer,fixed:'l',moving:'a'};
  const mounted=structuredClone(definition);
  mounted.parts[2].origin[1]+=offset;
  edit?.(mounted);
  const {b3d}=installHardware(original.artifact.b3d,[{definition:mounted,anchors,bindings}]);
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Узел');
  const partIds:number[]=[];
  function walk(n:NativeNode){
    const members=nativeChild(n,'Objs')?.children??[];
    if(nativeProperties(n).has('PERO_MOUNT_ID'))for(const p of members)partIds.push(Number(nativeValue(p,'ID')));
    else members.forEach(walk);
  }
  readNativePreviewModel(b3d).model.children.forEach(walk);
  const context:RunnerSiteContext={b3d,definition,partIds,bindings,anchors,scene,nativeMeshes,audit:auditBoring(b3d)};
  return {profile,context};
}

it('связывает обе проекции с фиксированной сеткой и фактическими осями, включая две оси одного владельца',()=>{
  const {definition,profile}=sample();
  expect(railProfile.parse(profile)).toEqual(profile);
  expect(()=>verifyRailProfile(definition,profile)).not.toThrow();
  for(const p of definition.parts)p.name='Любое имя';
  definition.maker='Другой производитель';definition.article='Иное исполнение';
  expect(()=>verifyRailProfile(definition,profile)).not.toThrow();
});

it('не разрешает считать одну проекцию двумя, терять канал или отправлять его в другую плиту',()=>{
  const {definition:d,profile:p}=sample();
  for(const edit of [
    (s:typeof p)=>s.sides[0].points.pop(),
    (s:typeof p)=>s.sides[0].points.push(s.sides[0].points[0]),
    (s:typeof p)=>s.sides[0].points[0].marks[1]=s.sides[0].points[0].marks[0],
    (s:typeof p)=>s.sides[0].points[0].marks[0].segment=1,
    (s:typeof p)=>s.sides[0].points[0].marks[0].segment=999,
    (s:typeof p)=>s.sides[0].points[0].ownerPart=7,
    (s:typeof p)=>s.sides[0].profilePart=4,
    (s:typeof p)=>s.maxAxisOffsetMm=.001,
    (s:typeof p)=>s.maxAxisOffsetMm=10,
  ]){
    const changed=structuredClone(p);edit(changed);
    expect(()=>verifyRailProfile(d,changed)).toThrow();
  }
  const both=structuredClone(p);both.sides[1].side='left';
  expect(railProfile.safeParse(both).success).toBe(false);
  for(const edit of [
    (s:typeof d)=>s.parts[0].origin[2]-=300,
    (s:typeof d)=>s.parts[0].bind='moving',
    (s:typeof d)=>s.parts[1].rotation=[0,0,0,1],
    (s:typeof d)=>s.parts[2].origin[0]=1,
    (s:typeof d)=>s.parts[2].origin[0]+=70,
    (s:typeof d)=>s.parts[3].rotation=[0,1,0,0],
    (s:typeof d)=>{const a=s.parts[3];if(a.type===3001)a.targets[0]='rightSupport';},
    (s:typeof d)=>{const a=s.parts[3];if(a.type===3001)a.record.Holes[0].DirX=1;},
    (s:typeof d)=>{const a=s.parts[3];if(a.type===3001)a.record.Holes[0].DrillMode=1;},
  ]){
    const changed=structuredClone(d);edit(changed);
    expect(()=>verifyRailProfile(changed,p)).toThrow();
  }
});

it.skipIf(!hasB3dExporter).each([16,18])('измеряет собранную пару с боковиной %i по реальным UID и от низа каждой стойки',async t=>{
  const {profile,context}=await actual(t);
  const rows=measureRailSites(profile,context);
  expect(rows).toHaveLength(4);
  for(const side of ['left','right']){
    const pair=rows.filter(q=>q.side===side);
    expect(pair.map(q=>q.frontMm)).toEqual([40,151.5]);
    for(const row of pair)expect(row).toMatchObject({heightMm:t+26,panelMm:t,diameterMm:3,
      depthMm:4,axisOffsetMm:.012,markDiameterMm:6.4,matched:true});
  }
});

it.skipIf(!hasB3dExporter)('смещение реальной разметки в файле не скрывается чтением паспортных координат',async()=>{
  const {profile,context}=await actual(18,.3);
  const rows=measureRailSites(profile,context);
  expect(rows).toHaveLength(4);
  for(const row of rows)expect(row).toMatchObject(row.side==='left'?{axisOffsetMm:.312,matched:false}:
    {axisOffsetMm:.012,matched:true});
});

it.skipIf(!hasB3dExporter)('не подтверждает изменённые плоскости или диаметры даже при тех же центрах проекций',async()=>{
  for(const edit of [
    (d:HardwareDefinition)=>{d.parts[2].origin[0]+=70;},
    (d:HardwareDefinition)=>{d.parts[0].origin[2]-=21;},
    (d:HardwareDefinition)=>{
      for(const mark of d.parts.slice(1,3)){
        if(mark.type!==8100)throw Error();
        const contour=Buffer.from(mark.contour,'base64');
        contour.writeDoubleLE(5,21);
        mark.contour=contour.toString('base64');
      }
    },
  ]){
    const {profile,context}=await actual(18,0,edit);
    const rows=measureRailSites(profile,context);
    expect(rows[0].axisOffsetMm).toBe(.012);
    expect(rows[0].matched).toBe(false);
    expect(rows.slice(2).every(t=>t.matched)).toBe(true);
  }
});

it.skipIf(!hasB3dExporter)('не выдаёт подтверждение при подмене ролей, UID или результата сверления',async()=>{
  const {profile,context:c}=await actual();
  const check=(v:Partial<RunnerSiteContext>)=>expect(()=>measureRailSites(profile,{...c,...v})).toThrow();
  const ids=[...c.partIds];[ids[3],ids[7]]=[ids[7],ids[3]];
  check({partIds:ids});check({partIds:c.partIds.slice(1)});
  check({nativeMeshes:c.nativeMeshes.slice(1)});
  check({bindings:{...c.bindings,leftSupport:'r'}});
  check({audit:{...c.audit,coverage:'partial'}});
  check({audit:{...c.audit,holes:c.audit.holes.slice(1)}});
  const bad=structuredClone(c.audit);bad.holes[0].direction=[0,1,0];check({audit:bad});
  const entry=structuredClone(c.audit);entry.holes[0].entry[1]+=2;check({audit:entry});
  const repeat=structuredClone(c.audit);repeat.holes[1]=repeat.holes[0];check({audit:repeat});
});
