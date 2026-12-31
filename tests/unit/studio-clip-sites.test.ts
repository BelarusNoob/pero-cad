import {createHash} from 'node:crypto';
import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import type {Frame,Vec3} from '../../packages/web-model/src/spec.js';
import {framePoint} from '../../packages/web-model/src/frames.js';
import {clipProfile,measureClipSites,verifyClipProfile} from '../../studio/kernel/clip-sites.js';
import {installHardware} from '../../studio/kernel/hardware-native.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import type {RunnerSiteContext} from '../../studio/kernel/runner-site-context.js';
import type {HardwareDefinition} from '../../studio/library/hardware-catalog.js';
import {drawer,section} from './studio-hardware-runners-fixture.js';
import {exporter} from './studio-mount-fixture.js';
import {clipFixture} from './studio-clip-sites-fixture.js';

function sample(){
  const {parts,profile}=clipFixture();
  const fit={nominalMm:300,physicalDepthMm:314,minWidthExclusiveMm:130,supportThicknessMm:[18],
    facadeThicknessMm:16,facadeOffsetZMm:0,baseOffsetYMm:14,meshMinY:4,meshMaxY:10,meshMinZ:-25,
    reservedAboveWallMm:6,facadeInsetMm:12,
    box:{bottom:'insetRear' as const,depthMm:287,travelMm:255,wallMm:16,bottomMm:16,riseMm:10,gapMm:6}};
  const card={maker:'Фабрика',article:'Т1',...fit};
  const definition:HardwareDefinition={id:'sample',maker:card.maker,article:card.article,
    title:'Учебный узел',notes:[],fit,parts};
  return {definition,card,profile};
}

it('сверяет свет и глубину каждого прохода без привязки к названию и одинаковому числу винтов',()=>{
  const {definition,profile}=sample();
  expect(()=>verifyClipProfile(definition,profile)).not.toThrow();
  definition.maker='Другая фабрика';
  profile.sides[1].points.reverse();
  profile.sides[0].points.pop();
  expect(()=>verifyClipProfile(definition,profile)).not.toThrow();
  expect(clipProfile.safeParse({sides:[profile.sides[0],profile.sides[0]]}).success).toBe(false);
  expect(clipProfile.safeParse({...profile,pilotDiameterMm:2}).success).toBe(false);
});

it('не принимает сдвиг оси, вымышленную поверхность, чужой узел и два обращения к одной точке',()=>{
  for(const test of ['sha','side','part','fixed','travel','normal','reverse','center','shift','diameter','length',
    'repeat','blocked','open','repeated-wall']){
    const {definition,profile}=sample(),side=profile.sides[0],point=side.points[0];
    const part=definition.parts[0];
    if(part.type!==10000)throw Error();
    if(test==='sha')side.sha256='d'.repeat(64);
    if(test==='side')part.anchor='right';
    if(test==='part')side.part=17;
    if(test==='fixed')part.bind='fixed';
    if(test==='travel')part.travelMm=115;
    if(test==='normal')point.normal=[1,0,0];
    if(test==='reverse')point.normal=[0,0,-1];
    if(test==='center')point.centerMm[0]+=.05;
    if(test==='shift')point.centerMm[2]+=.1;
    if(test==='diameter')point.apertureMm=4;
    if(test==='length')point.wallMm=1;
    if(test==='repeat')side.points.push(structuredClone(point));
    if(test==='blocked'||test==='open'||test==='repeated-wall'){
      let bytes=Buffer.from(part.triData,'base64');
      if(test==='blocked'){
        // Поперечная грань перекрывает ось между двумя правильными торцами.
        const cap=Buffer.alloc(112);
        [-3,-3,-1,3,-3,-1,0,3,-1,...Array(4).fill([0,0,1]).flat()]
          .forEach((value,k)=>cap.writeFloatLE(value,4*k));
        bytes=Buffer.concat([bytes,cap]);
      }else if(test==='repeated-wall'){
        // Сумма углов по-прежнему 360°, но в одном месте стенки нет.
        bytes.copy(bytes,141,141+8*112,141+10*112);
      }else bytes=Buffer.concat([bytes.subarray(0,141),bytes.subarray(141+2*112)]);
      bytes.writeUInt32LE((bytes.length-141)/112,137);
      part.triData=bytes.toString('base64');
      side.sha256=createHash('sha256').update(bytes).digest('hex');
    }
    expect(()=>verifyClipProfile(definition,profile),test).toThrow();
  }
});

async function current(){
  const {definition,card,profile}=sample();
  const {artifact}=await section(card,exporter);
  const base=importB3dWithNativeMeshes(artifact.b3d,'Образец').scene;
  const panel=(name:string)=>base.panels.find(p=>p.sourcePartId===name)!;
  const anchor=(x:number):Frame=>({origin:[x,panel('a').min[1],panel('l').min[2]],rotation:[0,1,0,0]});
  const anchors={left:anchor(panel('l').min[0]),right:anchor(panel('r').max[0])};
  const bindings={...drawer,fixed:'l',moving:'a'};
  const {b3d,installations}=installHardware(artifact.b3d,[{definition,anchors,bindings}]);
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Изделие');
  const context:RunnerSiteContext={b3d,definition,anchors,bindings,scene,nativeMeshes,
    partIds:installations[0][0].meshIds,audit:auditBoring(b3d)};
  return {profile,context};
}

it.skipIf(!hasB3dExporter)('считает от фактических кромок слева и справа и не задаёт сверления в плите',async()=>{
  const {profile,context}=await current(),before=Buffer.from(context.b3d);
  const sites=measureClipSites(profile,context);
  expect(sites).toHaveLength(4);
  for(const [i,row]of sites.entries()){
    expect(row.side).toBe(i<2?'left':'right');
    expect(row.sideMm).toBeCloseTo(i%2?36:6,4);
    expect(row.frontMm).toBeCloseTo(20,4);
    expect(row.wallMm).toBeCloseTo(i%2?6:3,4);
    expect(row.apertureMm).toBeCloseTo(profile.sides[0].points[i%2].apertureMm,4);
    expect(row.gapMm).toBeCloseTo(0,4);
    expect(row.onMaterial).toBe(true);
  }
  expect(context.b3d.equals(before)).toBe(true);
  expect(context.audit.holes).toHaveLength(0);
  expect(JSON.stringify(sites)).not.toMatch(/sha256|pilot|drill|partId|sourceId|centerMm/);
});

it.skipIf(!hasB3dExporter)('отмечает пустое место на самом дне, отклоняет другую сетку, номер или ход',async()=>{
  const {profile,context}=await current();
  const floor=context.scene.panels.find(p=>p.sourcePartId==='floor')!;
  const f=floor.frame!,pt:Vec3=[floor.max[0]-6,floor.min[1],floor.min[2]+20];
  const project=(u:Vec3)=>framePoint({...f,origin:[0,0,0]},u).reduce((sum,v,i)=>sum+v*(pt[i]-f.origin[i]),0);
  floor.holes.push({face:'min',diameter:5,depth:f.thickness,center:[project([1,0,0]),project([0,1,0])]});
  expect(measureClipSites(profile,context).map(p=>p.onMaterial)).toEqual([false,true,true,true]);
  const bad=(patch:Partial<RunnerSiteContext>)=>expect(()=>measureClipSites(profile,{...context,...patch})).toThrow();
  bad({partIds:[...context.partIds].reverse()});
  bad({bindings:{...context.bindings,bottom:'back'}});
  bad({scene:{...context.scene,motions:[]}});
  bad({anchors:{...context.anchors,left:{origin:[0,0,0],rotation:[0,1,0,0]}}});
  const mesh=context.nativeMeshes[0];
  mesh.primitives[0].positions[0]+=.01;
  bad({});
});
