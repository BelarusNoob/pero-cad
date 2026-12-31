import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {axes,rectangle,roundedRect} from '../../packages/web-model/src/contours.js';
import {readNativePreviewModel} from '../../packages/web-model/src/native-artifact.js';
import type {Frame,Vec3} from '../../packages/web-model/src/spec.js';
import type {KernelScene} from '../../studio/kernel/runtime/result.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {installHardware} from '../../studio/kernel/hardware-native.js';
import {readJointLayout,StudioJointError,vector} from '../../studio/kernel/joint-native-layout.js';
import {bearingPlacement,measureBearing,type BearingSite} from '../../studio/kernel/bearing-placement.js';
import {bearingDefinition,bearingProfile} from './studio-bearing-fixture.js';
import {exporter} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);
type Panel=KernelScene['panels'][number];
function panel(id:string,plane:Panel['plane'],min:Vec3,max:Vec3):Panel{
  const [u,v]=axes[plane];
  return {id,moduleId:'m',name:'Плита',materialId:'b',plane,min,max,holes:[],edges:[],
    contours:[rectangle(max[u]-min[u],max[v]-min[v])]};
}

async function fixture(options:{depth?:number;front?:number;bottom?:number;gap?:number;hole?:boolean;
  rounded?:boolean;moving?:boolean;supportHole?:boolean}={}){
  const d=options.depth??322,z=options.front??20,y=options.bottom??138,x=18+(options.gap??1);
  const a=panel('a','yz',[0,0,0],[18,330,d]);
  const top=panel('deck','xz',[x,y,z],[593,y+18,d-20]);
  if(options.rounded)top.contours![0]=roundedRect(593-x,d-z-20,20).filter(s=>s.type!=='circle');
  if(options.hole)top.contours!.push([{type:'circle',center:[4,37],radius:2}]);
  if(options.supportHole)a.contours!.push([{type:'circle',center:[y-2.5,z+37],radius:6}]);
  if(options.moving)top.groupId='moving';
  const scene:KernelScene={units:'mm',name:'Проверка',modules:[{id:'m',name:'Секция'}],
    materials:[{id:'b',name:'Материал',color:'#785934'}],
    ...(options.moving&&{explicitGroupFrames:true,groups:[{id:'moving',name:'Ход',moduleId:'m',
      linearMotion:{origin:[0,0,0],delta:[0,0,-140]}}]}),
    panels:[a,panel('b','yz',[594,0,0],[612,330,d]),panel('c','xy',[18,0,0],[594,330,18]),
      panel('d','xy',[18,0,d-18],[594,330,d]),top]};
  const {b3d}=await deliverArtifact(scene,exporter);
  const {model,furnitureList}=readNativePreviewModel(b3d);
  return {layout:readJointLayout(model,furnitureList!),b3d};
}
const profile=bearingProfile();
const front:BearingSite={panel:'deck',edge:'front',offsetMm:37};
const back:BearingSite={panel:'deck',edge:'back',offsetMm:37};
const place:Frame={origin:[594,135.5,57],rotation:[0,-Math.SQRT1_2,0,Math.SQRT1_2]};

test('определяет реальные стороны и оси четырёх опор с зеркальным X и записывает их отверстия в B3D',async()=>{
  const {layout,b3d}=await fixture();
  const cases:[string,BearingSite,BearingSite['edge'],Vec3,Vec3,number][]=[
    ['a',front,'left',[594,135.5,57],[-1,0,0],8],
    ['b',back,'right',[18,135.5,265],[1,0,0],8],
    ['c',{...front,edge:'left'},'front',[556,135.5,18],[0,0,1],7],
    ['d',{...front,edge:'right'},'back',[56,135.5,304],[0,0,-1],7],
  ];
  const mounts=cases.map(([host,site,side,origin,n,overlap])=>{
    const surface=bearingPlacement(layout,host,profile,site);
    surface.origin.forEach((v,i)=>expect(v).toBeCloseTo(origin[i],6));
    vector(surface.rotation,[0,0,1]).forEach((v,i)=>expect(v).toBeCloseTo(n[i],6));
    expect(vector(surface.rotation,[0,1,0])[1]).toBeCloseTo(1);
    const reading=measureBearing(layout,host,profile,'deck',surface);
    expect(reading).toMatchObject({panel:'deck',host,side,seated:true,gapMm:0,overlapMm:overlap,
      supportYmm:138,bottomYmm:138,shoulderClearanceMm:8-overlap,fromEdgesMm:{[site.edge]:37}});
    if(overlap===8)expect(reading.notes.join(' ')).toMatch(/запас|партии/u);
    return {bindings:{host},definition:bearingDefinition(),anchors:{surface}};
  });
  const result=installHardware(b3d,mounts);
  expect(result.axes).toBe(4);
  const audit=auditBoring(result.b3d);
  expect(audit).toMatchObject({coverage:'checked',matched:4});
  for(const [id,,,origin,normal] of cases){
    const channel=audit.holes.find(h=>h.sourceId===id)!;
    channel.entry.forEach((v,i)=>expect(v).toBeCloseTo(origin[i],6));
    channel.direction.forEach((v,i)=>expect(v).toBeCloseTo(-normal[i],6));
  }
});

test('пересчитывает отступы от самой плиты и её низа после смены глубины, высоты и профиля',async()=>{
  const {layout}=await fixture({front:41,bottom:212,depth:406,gap:3});
  const other=bearingProfile({heightMm:4,startMm:2,endMm:13,shoulderMm:.75});
  for(const host of ['a','b'])for(const [site,z] of [[front,78],[back,349]] as const){
    const surface=bearingPlacement(layout,host,other,site);
    expect(surface.origin[2]).toBeCloseTo(z);
    expect(surface.origin[1]).toBeCloseTo(208);
    expect(measureBearing(layout,host,other,'deck',surface)).toMatchObject({
      positionMm:z,seated:true,overlapMm:host==='a'?10:11,shoulderClearanceMm:host==='a'?2.25:.25});
  }
});

test('отличает щель от врезания, опору снаружи, на торце или за краем',async()=>{
  const {layout}=await fixture();
  const read=(origin:Vec3,rotation=place.rotation)=>measureBearing(layout,'a',profile,'deck',{origin,rotation});
  expect(read([594,134.375,57])).toMatchObject({seated:false,gapMm:1.125,overlapMm:8});
  expect(read([594,137,57])).toMatchObject({seated:false,gapMm:-1.5});
  const outside=read([612,135.5,57],[0,Math.SQRT1_2,0,Math.SQRT1_2]);
  expect(outside).toMatchObject({seated:false,overlapMm:0,shoulderClearanceMm:null});
  expect(outside.notes.join(' ')).toMatch(/сторон|наруж|направ/u);
  expect(read([594,135.5,20])).toMatchObject({seated:false,overlapMm:0,fromEdgesMm:{front:0}});
  expect(read([594,135.5,12])).toMatchObject({seated:false,overlapMm:0,fromEdgesMm:{front:-8}});
  expect(read([594,135.5,57],[0,Math.SQRT1_2,0,Math.SQRT1_2])).toMatchObject({seated:false});
  expect(read([592,135.5,57])).toMatchObject({seated:false});
});

test('различает столкновение буртика, отсутствие вылета и нулевое перекрытие на границе',async()=>{
  for(const [gap,overlap] of [[.5,8],[9,0],[11,0]]){
    const {layout}=await fixture({gap});
    expect(measureBearing(layout,'a',profile,'deck',place)).toMatchObject({
      seated:false,overlapMm:overlap,shoulderClearanceMm:gap-1});
    expect(()=>bearingPlacement(layout,'a',profile,front,3)).toThrow(/Стык 4/u);
  }
});

test('измеряет только материал под рабочей линией, включая внутренний круг и скругление',async()=>{
  const {layout}=await fixture({hole:true});
  const reading=measureBearing(layout,'a',profile,'deck',place);
  expect(reading.overlapMm).toBe(4);
  expect(reading.notes.join(' ')).toMatch(/вырез|отверст|прерыв/u);
  const rounded=await fixture({rounded:true});
  const edge=(z:number)=>measureBearing(rounded.layout,'a',profile,'deck',{...place,origin:[594,135.5,z]});
  expect(edge(21)).toMatchObject({seated:false,overlapMm:0});
  expect(edge(30).overlapMm).toBeCloseTo(Math.sqrt(300)-12,5);
  expect(()=>bearingPlacement(rounded.layout,'a',profile,{...front,offsetMm:1})).toThrow(StudioJointError);
  const hollow=await fixture({supportHole:true});
  expect(measureBearing(hollow.layout,'a',profile,'deck',place)).toMatchObject({seated:false});
});

test('не приписывает опору другой подвижной группе, не подбирает молча неподходящую ось или неизвестную плиту',async()=>{
  const {layout}=await fixture({moving:true});
  expect(()=>bearingPlacement(layout,'a',profile,front)).toThrow(/движ|ход|подвиж/u);
  const plain=(await fixture()).layout;
  for(const bad of [{...front,panel:'missing'},{...front,offsetMm:0},{...front,offsetMm:Infinity},
    {...front,edge:'right' as const},{...front,panel:'b'}])
    expect(()=>bearingPlacement(plain,'a',profile,bad)).toThrow(StudioJointError);
  expect(()=>measureBearing(plain,'a',profile,'deck',{origin:place.origin,rotation:[0,0,0,0]})).toThrow(StudioJointError);
});

test('сохраняет четыре независимых отступа и фактическую высоту каналов при смене геометрии',async()=>{
  const desired:[string,BearingSite['edge'],number][]=[
    ['a','front',25],['a','back',33],['b','front',41],['b','back',52]];
  for(const [z,d,y] of [[22,312,124],[33,445,177]]){
    const {layout,b3d}=await fixture({front:z,depth:d,bottom:y});
    const rows=desired.map(([host,edge,offsetMm],index)=>{
      const surface=bearingPlacement(layout,host,profile,{panel:'deck',edge,offsetMm},index);
      const old:Frame={...surface,origin:[surface.origin[0],surface.origin[1]-.82,surface.origin[2]]};
      expect(measureBearing(layout,host,profile,'deck',old)).toMatchObject({seated:false,gapMm:.82});
      expect(measureBearing(layout,host,profile,'deck',surface)).toMatchObject({
        seated:true,gapMm:0,fromEdgesMm:{[edge]:offsetMm}});
      return {bindings:{host},definition:bearingDefinition(),anchors:{surface}};
    });
    const mounted=installHardware(b3d,rows);
    const audit=auditBoring(mounted.b3d);
    expect(audit).toMatchObject({coverage:'checked',matched:4});
    for(const [host,edge,offset] of desired){
      const targetZ=edge==='front'?z+offset:d-20-offset;
      expect(audit.holes.filter(h=>h.sourceId===host&&Math.abs(h.entry[1]-(y-2.5))<1e-6&&
        Math.abs(h.entry[2]-targetZ)<1e-6)).toHaveLength(1);
    }
  }
});

test('не засчитывает карту с отсутствующей высотой или выступом поверх рабочей части',async()=>{
  const {layout}=await fixture({gap:4});
  for(const bad of [{heightMm:0},{shoulderMm:2},{endMm:1},{startMm:NaN}])
    expect(()=>bearingPlacement(layout,'a',bearingProfile(bad),front)).toThrow(StudioJointError);
});
