import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {nativeChild,nativeValue,readNativePreviewModel} from '../../packages/web-model/src/native-artifact.js';
import {framePoint} from '../../packages/web-model/src/frames.js';
import type {Vec3} from '../../packages/web-model/src/spec.js';
import type {KernelScene} from '../../studio/kernel/runtime/result.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import {explicitRotation} from '../../studio/kernel/explicit-rotation.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {installHardware} from '../../studio/kernel/hardware-native.js';
import {readJointLayout,StudioJointError} from '../../studio/kernel/joint-native-layout.js';
import {pivotMeasurements,pivotPlacement} from '../../studio/kernel/pivot-placement.js';
import {pivotDefinition} from './studio-pivot-fixture.js';
import {exporter} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);
type Edge='left'|'right';
function panel(id:string,min:Vec3,max:Vec3,plane:'xy'|'yz',groupId?:string):KernelScene['panels'][number]{
  const [u,v]=plane==='xy'?[0,1]:[1,2],w=max[u]-min[u],h=max[v]-min[v];
  const corner:[number,number][]=[[0,0],[w,0],[w,h],[0,h]];
  return {id,name:'Деталь',min,max,plane,groupId,moduleId:'m',materialId:'board',holes:[],edges:[],
    contours:[corner.map((p,i)=>({type:'line' as const,start:p,end:corner[(i+1)%4]}))]};
}
async function fixture(edge:Edge,inset=false,options:{axisZ?:number;angle?:number;axis?:Vec3;door?:number;
  width?:number;overlay?:number;front?:number;short?:boolean}={}){
  const w=options.width??650,x=options.overlay===undefined?(inset?21:3):18-options.overlay;
  const depth=options.door??18,front=options.front??(inset?0:20),z=inset?3:0;
  const pos=edge==='left'?x:w-x;
  const phase=options.angle??(inset?85:110);
  const scene:KernelScene={name:'Контрольный модуль',units:'mm',modules:[{name:'Корпус',id:'m'}],
    materials:[{name:'Плита',id:'board',color:'#AACCFF'}],
    groups:[{moduleId:'m',id:'swing',name:'Открывание',rotationMotion:{origin:[pos,40,options.axisZ??(inset?3:18)],
      axis:options.axis??[0,1,0],angleDegrees:edge==='left'?phase:-phase}}],explicitGroupFrames:true,panels:[
      panel('a',[0,0,front],[18,options.short?380:720,450],'yz'),
      panel('b',[w-18,0,front],[w,720,450],'yz'),
      panel('d',[x,5,z],[w-x,715,z+depth],'xy','swing'),
    ]};
  const artifact=await deliverArtifact(scene,exporter);
  const base=explicitRotation(artifact.b3d);
  const {model,furnitureList}=readNativePreviewModel(base);
  const layout=readJointLayout(model,furnitureList!);
  const site={panel:'d',support:edge==='left'?'a':'b',edge,fromTopMm:95};
  return {layout,site,base};
}

for(const edge of ['left','right'] as const)for(const inset of [false,true]){
  test('согласует мировые базы обеих плит и ход двери после нативного разворота '+edge+' '+(inset?'вкладная':'накладная'),async()=>{
    const {layout,base,site}=await fixture(edge,inset);
    const definition=pivotDefinition(inset);
    const sizes=pivotMeasurements(layout,site);
    expect(sizes).toMatchObject({edge,doorThicknessMm:18,supportThicknessMm:18,doorEdgeXmm:inset?3:-15,
      supportFrontZmm:inset?-21:2,doorHeightMm:710,fromTopMm:95,fromBottomMm:615,
      fromSupportTopMm:100,fromSupportBottomMm:620,axisXmm:inset?3:-15,axisZmm:inset?-18:0,angleDeg:inset?85:110});
    expect(sizes.sampledInterference).toBeUndefined();
    const mounts=[95,615].map(fromTopMm=>pivotPlacement(layout,definition,{...site,fromTopMm}));
    const x=edge==='left'?632:18,sign=edge==='left'?-1:1;
    const frame=mounts[0].anchors.surface;
    expect(frame.origin).toEqual([x,620,inset?21:18]);
    expect(framePoint(frame,[10,20,0])).toEqual([x+sign*10,620+sign*20,inset?21:18]);
    expect(mounts[0].bindings).toMatchObject({host:site.support,fixed:site.support,facade:'d',moving:'d'});
    const {b3d,meshes,axes}=installHardware(base,mounts);
    expect([meshes,axes]).toEqual([4,10]);
    const audit=auditBoring(b3d);
    expect(audit).toMatchObject({coverage:'checked',matched:10});
    const door=audit.holes.filter(h=>h.sourceId==='d'),support=audit.holes.filter(h=>h.sourceId===site.support);
    expect(door).toHaveLength(6);
    expect(support).toHaveLength(4);
    expect(door.filter(h=>h.diameterMm===35).map(h=>h.entry)).toEqual([
      [x+sign*(inset?24.5:6.5),620,inset?21:18],[x+sign*(inset?24.5:6.5),100,inset?21:18]]);
    expect(support.map(h=>h.entry[2]-(inset?0:20))).toEqual(inset?[41,73,41,73]:[18,50,18,50]);
    const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Сверка');
    const doorMotion=scene.motions![0];
    const moving=new Set(doorMotion.tracks.flatMap(t=>t.partIds));
    expect(nativeMeshes.filter(m=>moving.has(m.id))).toHaveLength(2);
    expect(nativeMeshes.filter(m=>!moving.has(m.id))).toHaveLength(2);
    expect(nativeValue(nativeChild(layout.panels.get('d')?.motion?.node,'Anim'),'Shift')).toBe(0);
  });
}

test('не привязывает размещение к рекомендованному углу и учитывает знак вектора оси',async()=>{
  for(const [angle,axis] of [[95,[0,2,0]],[-73,[0,-5,0]]] as [number,Vec3][]){
    const {layout,site}=await fixture('left',false,{angle,axis,width:780,axisZ:17});
    const measured=pivotMeasurements(layout,site);
    expect(measured.angleDeg).toBe(Math.abs(angle));
    expect(measured.axisZmm).toBe(-1);
    expect(pivotPlacement(layout,pivotDefinition(),site).anchors.surface.origin).toEqual([762,620,18]);
  }
});

test('выявляет пересечение вкладной двери со стойкой и даёт замер до отказа',async()=>{
  const {layout,site}=await fixture('right',true,{axisZ:18});
  const collision=pivotMeasurements(layout,site).sampledInterference;
  expect(collision?.angleDeg).toBeGreaterThan(11);
  expect(collision?.overlapMm).toBeGreaterThan(0);
  expect(()=>pivotPlacement(layout,pivotDefinition(true),site,4)).toThrow(/Стык 5.*пересеч.*мм/iu);
});

test('различает выбранную сторону, сторону оси, наружный ход и привязку к реальной опоре',async()=>{
  const {layout,site}=await fixture('left');
  const fit=pivotDefinition();
  for(const change of [{edge:'right' as const},{support:'b',edge:'right' as const},{support:'d'},
    {panel:'a'},{support:'none'},{fromTopMm:-10},{fromTopMm:710},{fromTopMm:10}]){
    expect(()=>pivotPlacement(layout,fit,{...site,...change})).toThrow(StudioJointError);
  }
  const short=await fixture('left',false,{short:true});
  expect(()=>pivotPlacement(short.layout,fit,short.site)).toThrow(/опор|стойк/iu);
  const reversed=await fixture('left',false,{angle:-80});
  expect(()=>pivotPlacement(reversed.layout,fit,reversed.site)).toThrow(/внутр|наруж/iu);
  const anim=nativeChild(layout.panels.get('d')!.motion!.node,'Anim')!;
  nativeChild(anim,'Shift')!.value=18;
  expect(()=>pivotPlacement(layout,fit,site)).toThrow(/сдвиг|смещ/iu);
});

test('объясняет расхождение толщины, наложения и положения торца без подгонки изделия',async()=>{
  const fit=pivotDefinition();
  const thick=await fixture('left',false,{door:16});
  expect(()=>pivotPlacement(thick.layout,fit,thick.site)).toThrow(/16.*18/u);
  const overlay=await fixture('left',false,{overlay:14});
  expect(()=>pivotPlacement(overlay.layout,fit,overlay.site)).toThrow(/14.*15/u);
  const gap=await fixture('left',false,{front:21});
  expect(()=>pivotPlacement(gap.layout,fit,gap.site)).toThrow(/3.*2/u);
});
