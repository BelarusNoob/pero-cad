import {Box3,Vector3,type Matrix4} from 'three';
import {partMotion,readGlbArtifact,glbParts} from '../../packages/web-model/src/glb-artifact.js';
import {createProductionPairEvaluator} from '../../packages/web-model/src/production-overlap.js';
import {importedMotionId} from '../../packages/web-model/src/imported-motion.js';
import type {Motion,MotionTrack,Scene,Vec3} from '../../packages/web-model/src/spec.js';

export type MotionReview={
  coverage:'checked'|'partial'|'unavailable';
  examined:number;
  notes:string[];
  motions:{id:string;label:string;kind:string;tested:number}[];
  findings:{motionId:string;partIds:[string,string];fraction:number;volumeMm3:number}[];
};

export function sourceMotionIds(scene:Scene):Map<string,string>{
  const ids=new Map((scene.groups??[]).map(g=>[importedMotionId(g.id),g.properties?.PERO_ORIGIN_GROUP_ID]));
  return new Map((scene.motions??[]).map(m=>[m.id,ids.get(m.id)??m.id]));
}

type Bounds={min:Vec3;max:Vec3};
const tolerance=1e-6;
const indices=[0,1,2] as const;

// Интервал пересечения двух параллельно перемещаемых габаритов по всем осям.
// Кандидат между соседними позами найдётся и при очень малой толщине препятствия.
function slideFractions(a:Bounds,b:Bounds,velocity:Vec3){
  let from=0,to=1;
  for(const k of indices){
    const lower=b.min[k]-a.max[k]+tolerance,upper=b.max[k]-a.min[k]-tolerance;
    if(!velocity[k]){
      if(lower>=0||upper<=0)return [];
      continue;
    }
    const p=lower/velocity[k],q=upper/velocity[k];
    from=Math.max(from,Math.min(p,q));
    to=Math.min(to,Math.max(p,q));
    if(from>=to)return [];
  }
  const middle=(from+to)/2;
  const samples=[middle];
  for(let i=1;i<20;i++)if(i!==10)samples.push(from+(to-from)*i/20);
  if(to===1)samples.push(1);
  return samples;
}

function at(part:Bounds,matrix?:Matrix4):Bounds{
  if(!matrix)return part;
  const box=new Box3(new Vector3(...part.min),new Vector3(...part.max)).applyMatrix4(matrix);
  return {min:box.min.toArray(),max:box.max.toArray()};
}
const overlaps=(a:Bounds,b:Bounds)=>indices.every(k=>Math.min(a.max[k],b.max[k])-Math.max(a.min[k],b.min[k])>tolerance);
type Part=Scene['panels'][number]|NonNullable<Scene['solids']>[number];

// Порядок ветвей в модели не определяет исходное положение механизмов.
// Сначала открываем всю цепочку предшественников, остальные механизмы закрыты.
function prerequisites(motions:Motion[]){
  const byId=new Map(motions.map(m=>[m.id,m]));
  const known=new Map<string,Set<string>>(),visiting=new Set<string>();
  function visit(m:Motion){
    if(visiting.has(m.id))throw Error();
    visiting.add(m.id);
    const required=new Set<string>();
    for(const id of m.requiresOpen??[]){
      const other=byId.get(id);
      if(!other)throw Error();
      if(!known.has(id))visit(other);
      required.add(id);
      for(const entry of known.get(id)!)required.add(entry);
    }
    visiting.delete(m.id);
    known.set(m.id,required);
  }
  for(const m of motions)if(!known.has(m.id))visit(m);
  return known;
}

function movement(scene:Scene,m:Motion,parts:Part[],required:Set<string>){
  const tracks=new Map<string,MotionTrack>();
  for(const t of m.tracks)for(const id of t.partIds)tracks.set(id,t);
  const fractions=new Map<string,number>((scene.motions??[]).map(t=>[t.id,required.has(t.id)?1:0]));
  const initial=partMotion(scene,fractions);
  const closed=new Map(parts.map(p=>[p.id,at(p,initial.get(p.id))]));
  const maxAngle=Math.max(...m.tracks.map(t=>t.type==='hinge'?Math.abs(t.angleDegrees):0));
  const steps=2*Math.ceil(maxAngle/4);
  const samples=new Map<number,Map<string,Bounds>>();
  const moving=parts.filter(p=>tracks.has(p.id));
  for(let i=1;i<=steps;i++){
    const pose=partMotion(scene,new Map(fractions).set(m.id,i/steps));
    const boxes=new Map<string,Bounds>();
    for(const p of moving)boxes.set(p.id,at(p,pose.get(p.id)));
    samples.set(i/steps,boxes);
  }
  function candidates(a:Part,b:Part){
    const first=tracks.get(a.id)!,second=tracks.get(b.id);
    if(first===second)return [];
    const lower=closed.get(a.id)!,upper=closed.get(b.id)!;
    if(first.type==='slide'&&second?.type!=='hinge'){
      const relative=first.offset.map((v,k)=>v-(second?.offset[k]??0)) as Vec3;
      return relative.some(v=>v!==0)?slideFractions(lower,upper,relative):[];
    }
    const result:number[]=[];
    for(const [fraction,boxes] of samples)
      if(overlaps(boxes.get(a.id)!,boxes.get(b.id)??upper))result.push(fraction);
    return result;
  }
  return {fractions,tracks,candidates,closed,steps};
}

// Расчёт при импорте выполняется автоматически. Останавливаем именно проверку,
// сохраняя уже найденные пересечения и саму сборку.
const maxScans=2_000_000,maxVolumes=512,maxTriangles=480_000;
function triangleCounts(glb:Buffer,parts:Part[]){
  if(glb.length<20||glb.length>64*1024*1024||glb.readUInt32LE(12)>8*1024*1024)throw Error();
  const asset=readGlbArtifact(glb);
  if(asset.doc.nodes.length>24_000)throw Error();
  const counts=new Map<string,number>();
  for(const entry of glbParts(asset)){
    if(!entry.id||counts.has(entry.id))throw Error();
    let triangles=0;
    for(const p of entry.primitives){
      const size=asset.doc.accessors[p.indices??p.attributes.POSITION]?.count;
      if(!Number.isSafeInteger(size)||size<=0||size%3)throw Error();
      triangles+=size/3;
    }
    counts.set(entry.id,triangles);
  }
  if(parts.some(p=>!counts.has(p.id)))throw Error();
  return counts;
}

function check(motions:Motion[],scene:Scene,glb:Buffer,result:MotionReview){
  const source=sourceMotionIds(scene);
  const parts=[...scene.panels,...scene.solids??[]];
  const byId=new Map(parts.map(p=>[p.id,p]));
  if(parts.length>4096||motions.length>100||byId.size!==parts.length||
     parts.some(p=>!p.sourcePartId?.trim()||indices.some(k=>!Number.isFinite(p.min[k])||
       !Number.isFinite(p.max[k])||p.min[k]>=p.max[k]))||
     new Set(parts.map(p=>p.sourcePartId)).size!==parts.length||
     new Set(source.values()).size!==motions.length)throw Error();
  const counts=triangleCounts(glb,parts),evaluate=createProductionPairEvaluator(scene,glb);
  const required=prerequisites(motions);
  const owners=new Set<string>();
  for(const m of motions){
    const id=source.get(m.id)!;
    if(!id.trim()||!m.tracks.length||(m.base!==0&&m.base!==1))throw Error();
    for(const track of m.tracks){
      if(!track.partIds.length)throw Error();
      for(const key of track.partIds){
        if(!byId.has(key)||owners.has(key))throw Error();
        owners.add(key);
      }
      if(track.type==='slide'){
        if(!track.offset.every(Number.isFinite)||!Math.hypot(...track.offset))throw Error();
      }else if(!track.pivot.every(Number.isFinite)||Math.abs(Math.hypot(...track.axis)-1)>1e-6||
        !track.axis.every(Number.isFinite)||!(Math.abs(track.angleDegrees)>0&&Math.abs(track.angleDegrees)<=360))throw Error();
    }
    result.motions.push({id,label:m.label,kind:m.kind,tested:0});
  }
  result.notes.push('Механизмы проверены по одному с учётом зависимостей. Объёмы сравниваются в отдельных положениях. Отсутствие замечаний не гарантирует свободу всего пути.');
  const notes=new Set<string>();
  if(scene.importWarnings?.length||scene.estimatedMotionIds?.length||scene.unresolvedB3dSectionFill||
    scene.unresolvedB3dSweepBodies||scene.previewParts?.length||scene.unresolvedB3dFasteners)
    notes.add('Часть геометрии или траекторий не подтверждена.');
  const limit='Достигнут предел проверки движения. Часть положений не исследована.';
  const skipped='Для части пар не удалось измерить пересечение объёмов.';
  let scans=0,volumes=0,triangles=0,poses=0;
  loop:for(const [index,m] of motions.entries()){
    const entry=result.motions[index];
    const angles=m.tracks.map(t=>t.type==='hinge'?Math.abs(t.angleDegrees):0);
    poses+=(2*Math.ceil(Math.max(...angles)/4)+1)*owners.size;
    if(poses>500_000){notes.add(limit);break;}
    const {fractions,tracks,candidates,closed,steps}=movement(scene,m,parts,required.get(m.id)!);
    for(const key of tracks.keys()){
      const a=byId.get(key)!;
      for(const b of parts){
        if(tracks.has(b.id)&&key>=b.id)continue;
        scans+=1+steps;
        if(scans>maxScans){notes.add(limit);break loop;}
        const samples=candidates(a,b);
        if(!samples.length)continue;
        let baseline=0;
        // Для пары со статическим наложением сохраняем хронологию. После
        // выхода из него повторное вхождение — самостоятельная помеха.
        if(overlaps(closed.get(a.id)!,closed.get(b.id)!)){
          samples.sort((x,y)=>x-y);
          samples.unshift(0);
        }
        const rotates=tracks.get(a.id)?.type==='hinge'||tracks.get(b.id)?.type==='hinge';
        let previous=0;
        for(const [sampleIndex,fraction] of samples.entries()){
          triangles+=counts.get(a.id)!+counts.get(b.id)!;
          if(++volumes>maxVolumes||triangles>maxTriangles){notes.add(limit);break loop;}
          if(!sampleIndex)result.examined++;
          // Для поворота позиции без наложения габаритов не дошли до измерителя.
          if(rotates&&fraction-previous>1/steps+tolerance)baseline=0;
          previous=fraction;
          const measured=evaluate(a.id,b.id,fractions.set(m.id,fraction));
          if(!measured){notes.add(skipped);break;}
          entry.tested++;
          if(!fraction||!measured.intersectionMm3){baseline=measured.intersectionMm3;continue;}
          if(measured.intersectionMm3>baseline+Math.max(.001,baseline*1e-5)){
            result.findings.push({motionId:entry.id,partIds:[a.sourcePartId!,b.sourcePartId!],fraction,volumeMm3:measured.intersectionMm3});
            break;
          }
        }
      }
    }
  }
  if(notes.size){
    result.coverage='partial';
    result.notes.push(...notes);
  }
}

export function reviewMotion(scene:Scene,glb:Buffer):MotionReview{
  const result:MotionReview={coverage:'checked',examined:0,notes:[],motions:[],findings:[]};
  if(!scene.motions?.length)return result;
  try{
    check(scene.motions,scene,glb,result);
    return result;
  }catch{
    return {coverage:'unavailable',examined:0,notes:['Не удалось сопоставить траектории с геометрией B3D.'],motions:[],findings:[]};
  }
}
