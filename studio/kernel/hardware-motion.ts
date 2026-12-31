import {Box3,type Matrix4} from 'three';
import {partMotion} from '../../packages/web-model/src/glb-artifact.js';
import type {B3dViewMesh} from '../../packages/web-model/src/b3d-view-mesh.js';
import type {Motion,MotionTrack,Scene,Vec3} from '../../packages/web-model/src/spec.js';
import {compareBodies,MotionLimit,motionBodies,overlaps,toleranceMm,withinSeat,
  type Collision,type MotionBody,type MotionBudget,type SeatChannel} from './hardware-motion-geometry.js';
import {motionPairs,type Owner} from './hardware-motion-pairs.js';

export type HardwareMotionMount={
  id:string;meshIds:readonly string[];panelIds:readonly string[];
  channels?:readonly SeatChannel[];
};
export type HardwareMotionFinding={
  partIds:[string,string];kind:'travel'|'closed'|'seat'|'mechanism';motionId?:string;
  fraction:number;volumeMm3?:number;intersection:'volume'|'crossing';beforeDrilling?:true;
};
export type HardwareMotionReview={
  coverage:'checked'|'partial'|'unavailable';examined:number;tested:number;notes:string[];
  parts:{id:string;name:string;sourceId?:string;kind:'panel'|'solid'|'hardware'}[];
  motions:{id:string;label:string;kind:string;tested:number;requiresOpen:string[]}[];
  findings:HardwareMotionFinding[];unverified:number;
};

type Part=HardwareMotionReview['parts'][number];
type Pose=Pick<Map<string,Matrix4>,'get'>;
const indices=[0,1,2] as const;
const finite=(v:Vec3)=>v.length===3&&v.every(Number.isFinite);
function at(p:MotionBody,pose:Pose){
  const matrix=pose.get(p.id);
  return matrix?p.box.clone().applyMatrix4(matrix):p.box;
}

// Для относительного сдвига известен весь интервал, в котором габариты
// пересекаются. Даже узкое препятствие тогда проверяется внутри интервала.
function samples(a:Box3,b:Box3,left?:MotionTrack,right?:MotionTrack){
  if(left?.type==='hinge'||right?.type==='hinge'){
    const degrees=(t?:MotionTrack)=>t?.type==='hinge'?Math.abs(t.angleDegrees):0;
    const steps=2*Math.ceil((degrees(left)+degrees(right))/4);
    return Array.from({length:steps},(_,i)=>(i+1)/steps);
  }
  let from=0,to=1,moving=false;
  const min=a.min.toArray(),max=a.max.toArray(),lo=b.min.toArray(),hi=b.max.toArray();
  for(const k of indices){
    const speed=(left?.offset[k]??0)-(right?.offset[k]??0);
    const low=lo[k]-max[k]+toleranceMm,high=hi[k]-min[k]-toleranceMm;
    if(!speed){
      if(low>=0||high<=0)return [];
      continue;
    }
    moving=true;
    const u=low/speed,v=high/speed;
    from=Math.max(from,Math.min(u,v));to=Math.min(to,Math.max(u,v));
    if(from>=to)return [];
  }
  if(!moving)return [];
  const fractions=Array.from({length:19},(_,i)=>from+(to-from)*(i+1)/20);
  if(to===1)fractions.push(1);
  return fractions;
}

function ownership(scene:Scene,parts:Map<string,Part>,mounts:readonly HardwareMotionMount[]){
  const kits=new Map<string,HardwareMotionMount>(),known=new Set<string>();
  for(const item of mounts){
    if(!item.id.trim()||known.has(item.id)||item.panelIds.some(id=>parts.get(id)?.kind!=='panel'))throw Error();
    known.add(item.id);
    for(const h of item.channels??[]){
      if(!item.panelIds.includes(h.panelId)||!finite(h.entry)||!finite(h.direction)||
        Math.abs(Math.hypot(...h.direction)-1)>1e-6||!Number.isFinite(h.diameterMm)||!(h.diameterMm>0)||
        !Number.isFinite(h.depthMm)||!(h.depthMm>0))throw Error();
    }
    for(const id of item.meshIds){
      if(parts.get(id)?.kind!=='hardware'||kits.has(id))throw Error();
      kits.set(id,item);
    }
  }
  const drivers=new Map<string,Owner>(),motions=scene.motions??[];
  const byId=new Map(motions.map(m=>[m.id,m]));
  if(byId.size!==motions.length)throw Error();
  for(const m of motions){
    if(!m.id.trim()||!m.tracks.length||(m.base!==0&&m.base!==1))throw Error();
    for(const track of m.tracks){
      if(!track.partIds.length)throw Error();
      for(const id of track.partIds){
        if(!parts.has(id)||drivers.has(id))throw Error();
        drivers.set(id,{motion:m,track});
      }
      if(track.type==='slide'){
        // В B3D дополнительная дорожка с полной компенсацией хода
        // оставляет часть направляющей на месте. Так же её показывает partMotion.
        if(!finite(track.offset)||!Math.hypot(...track.offset)&&
          (m.kind!=='drawer'||track===m.tracks[0]||m.tracks[0].type!=='slide'))throw Error();
      }else if(track.type!=='hinge'||!finite(track.axis)||!finite(track.pivot)||
        !(Math.abs(track.angleDegrees)>0&&Math.abs(track.angleDegrees)<=360)||
        Math.abs(Math.hypot(...track.axis)-1)>1e-6)throw Error();
    }
  }
  const chain=new Map<string,string[]>(),visiting=new Set<string>();
  function visit(m:Motion){
    if(visiting.has(m.id))throw Error();
    visiting.add(m.id);
    const open=new Set<string>();
    for(const id of m.requiresOpen??[]){
      const dep=byId.get(id);
      if(!dep)throw Error();
      if(!chain.has(id))visit(dep);
      for(const prerequisite of chain.get(id)!)open.add(prerequisite);
      open.add(id);
    }
    visiting.delete(m.id);
    chain.set(m.id,[...open]);
  }
  for(const m of motions)if(!chain.has(m.id))visit(m);
  return {drivers,chain,motions,kits};
}

function measure(scene:Scene,glb:Buffer,nativeMeshes:readonly B3dViewMesh[],mounts:readonly HardwareMotionMount[],
  result:HardwareMotionReview,notes:Set<string>){
  const parts=new Map<string,Part>();
  function add(p:Part){
    if(!p.id.trim()||parts.has(p.id))throw Error();
    parts.set(p.id,p);
  }
  for(const p of scene.previewParts??[])add({id:p.id,name:p.name,kind:'hardware'});
  for(const p of scene.panels)add({id:p.id,name:p.name,kind:'panel',sourceId:p.sourcePartId});
  for(const p of scene.solids??[])add({id:p.id,name:p.name,kind:'solid',sourceId:p.sourcePartId});
  const {drivers,chain,motions,kits}=ownership(scene,parts,mounts);
  const {shapes,limited}=motionBodies(scene,glb,nativeMeshes);
  const bodies=Array.from(parts.keys()).flatMap(id=>shapes.has(id)?[shapes.get(id)!]:[]);
  if(limited)notes.add('Достигнут предел проверки сеток. Часть поверхностей или объёмов не проверена.');
  if(scene.previewParts?.some(p=>p.primitive==='lines'))notes.add('Для части деталей записаны только линии. Их объём не проверен.');
  if(bodies.some(p=>!p.closed))notes.add('Часть сеток не образует подтверждённый замкнутый объём. Для них проверены только пересечения поверхностей.');
  if(scene.importWarnings?.length||scene.estimatedMotionIds?.length||scene.unresolvedB3dSectionFill||
    scene.unresolvedB3dBendThickness||scene.unresolvedB3dSweepBodies)
    notes.add('При чтении изделия часть формы или движения не подтверждена.');
  for(const m of motions)result.motions.push({id:m.id,label:m.label,kind:m.kind,tested:0,requiresOpen:chain.get(m.id)!});
  const budget:MotionBudget={facets:4_000_000,comparisons:8_000_000,volumes:768,volumeFacets:800_000};
  const seen=new Set<number>(),unknown=new Set<number>(),involved=new Set<string>();
  let scans=2_000_000,transforms=1_000_000,cacheEntries=40_000;
  const initial=new Map(motions.map(m=>[m.id,0])),closed=partMotion(scene,initial);
  // При проверке двери не пересчитываем каждую другую дверь в каждой
  // паре. partMotion по-прежнему задаёт и исходную, и фактическую позы.
  const paths=new Map(motions.map((m,index)=>{
    const requires=chain.get(m.id)!;
    const cache=new Map<number,Pose>();
    const size=m.tracks.reduce((n,t)=>n+t.partIds.length,0);
    const single={...scene,motions:[m]};
    let base:Pose|undefined;
    function start(){
      if(!requires.length)return closed;
      if(base)return base;
      if((transforms-=drivers.size)<0)throw new MotionLimit();
      const fractions=new Map(initial);
      for(const id of requires)fractions.set(id,1);
      return base=partMotion(scene,fractions);
    }
    function pose(fraction:number){
      const known=cache.get(fraction);
      if(known)return known;
      if((transforms-=size)<0)throw new MotionLimit();
      const current=partMotion(single,new Map([[m.id,fraction]])),rest=start();
      const value:Pose={get:id=>current.get(id)??rest.get(id)};
      if(cacheEntries>=size){cacheEntries-=size;cache.set(fraction,value);}
      return value;
    }
    return [m,{index,start,pose,requires}] as const;
  }));
  function record(key:number){
    unknown.add(key);
    result.unverified=unknown.size;
    notes.add('У части пар объём пересечения не определён.');
  }
  for(const [i,j] of motionPairs(bodies,drivers,kits)){
    if(--scans<0)throw new MotionLimit();
    const a=bodies[i],b=bodies[j],key=i*bodies.length+j;
    const x=drivers.get(a.id),y=drivers.get(b.id),kit=kits.get(a.id);
    const internal=!!kit&&kit===kits.get(b.id);
    const sameTrack=x?.track===y?.track;
    const channels=kit?.channels?.filter(h=>h.panelId===b.id)??[];
    function seated(matrices:Pose){
      if(!channels.length)return sameTrack&&kit?.panelIds.includes(b.id);
      return withinSeat(a,b,matrices.get(a.id),matrices.get(b.id),channels,budget);
    }
    function test(matrices:Pose,motionIndex?:number){
      const first=at(a,matrices),second=at(b,matrices);
      if(!overlaps(first,second))return null;
      if(!seen.has(key)){
        seen.add(key);result.examined++;
      }
      let hit:Collision|null|undefined;
      try{hit=compareBodies(a,b,matrices.get(a.id),matrices.get(b.id),budget);}
      catch(error){if(error instanceof MotionLimit)record(key);throw error;}
      result.tested++;
      if(motionIndex!==undefined)result.motions[motionIndex].tested++;
      if(hit===undefined||hit?.intersection==='crossing')record(key);
      return hit;
    }
    function report(hit:Collision,kind:HardwareMotionFinding['kind'],fraction:number,motionId?:string){
      for(const id of [a.id,b.id])if(!involved.has(id)){
        involved.add(id);result.parts.push(parts.get(id)!);
      }
      if(!kit||b.hardware&&!kits.has(b.id))notes.add('Для части пересечений не установлено, относятся ли детали к одному узлу или месту посадки.');
      if(result.findings.length>=10_000)throw new MotionLimit();
      const beforeDrilling=channels.length>0&&kind!=='seat';
      if(beforeDrilling)notes.add('Для отмеченных пар пересечение измерено до вычета сверлений. Полное попадание в каналы не подтверждено. Проверьте посадку.');
      result.findings.push({partIds:[a.id,b.id],kind,...(motionId&&{motionId}),fraction,...hit,
        ...(beforeDrilling&&{beforeDrilling:true})});
    }
    const start=test(closed);
    const inSeat=start&&seated(closed);
    if(start)report(start,internal?'mechanism':inSeat?'seat':'closed',0);
    if(sameTrack)continue;
    const relevant=new Set([x?.motion,y?.motion]);
    for(const m of relevant){
      if(!m)continue;
      const {index,start:initialPose,pose,requires}=paths.get(m)!;
      const base=initialPose();
      const left=x?.motion===m?x.track:undefined,right=y?.motion===m?y.track:undefined;
      let baseline=requires.length?test(base,index):inSeat?null:start;
      if(requires.length&&baseline){
        if(seated(base))baseline=null;
        else if(!start||inSeat)report(baseline,internal?'mechanism':'travel',0,m.id);
      }
      const positions=samples(at(a,base),at(b,base),left,right);
      for(const fraction of positions){
        if(--scans<0)throw new MotionLimit();
        const matrices=pose(fraction);
        const hit=test(matrices,index);
        // Новый вход после выхода из исходного контакта — отдельное событие.
        // Неизмеренный объём сам по себе не доказывает выход.
        if(hit===null||hit&&seated(matrices)){baseline=null;continue;}
        if(!hit)continue;
        if(!baseline||(hit.volumeMm3!==undefined&&baseline.volumeMm3!==undefined&&
          hit.volumeMm3>baseline.volumeMm3+Math.max(.001,baseline.volumeMm3*1e-5))){
          if(!internal||!start)report(hit,internal?'mechanism':'travel',fraction,m.id);
          break;
        }
      }
    }
  }
}

export function reviewHardwareMotion(scene:Scene,glb:Buffer,nativeMeshes:readonly B3dViewMesh[],
  mounts:readonly HardwareMotionMount[]=[]):HardwareMotionReview{
  const result:HardwareMotionReview={coverage:'checked',examined:0,tested:0,parts:[],motions:[],notes:[],findings:[],unverified:0};
  const notes=new Set<string>();
  try{
    measure(scene,glb,nativeMeshes,mounts,result,notes);
  }catch(error){
    if(error instanceof MotionLimit)notes.add('Достигнут предел проверки движения. Часть положений не исследована.');
    else return {coverage:'unavailable',examined:0,tested:0,parts:[],motions:[],findings:[],unverified:0,
      notes:['Не удалось сопоставить детали, фурнитуру и траектории этой сборки.']};
  }
  if(notes.size)result.coverage='partial';
  result.notes.push('Проверены отдельные положения при последовательном открывании механизмов. Свободный ход между ними не гарантирован.',...notes);
  return result;
}
