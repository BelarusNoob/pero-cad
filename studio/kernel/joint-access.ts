import {Box3,Ray,Vector3} from 'three';
import {projectedRange} from '../../packages/web-model/src/contours.js';
import {framePoint,identity,multiplyRotation,unitQuaternion} from '../../packages/web-model/src/frames.js';
import {nativeChild as child,nativeContour,nativeFrame,nativeProperties,nativeValue as value,readNativePreviewModel,
  type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {readB3dCatalogMeshGeometry,readB3dMeshGeometry,type B3dMeshGeometry} from '../../packages/web-model/src/b3d-triangle-mesh.js';
import type {Frame,Segment,Vec3} from '../../packages/web-model/src/spec.js';
import {closedOutline,signedClearance} from './contour-clearance.js';
import {auditBoring,type BoringHole} from './boring-audit.js';
import {epsilon,inverse,minus,vector} from './joint-native-layout.js';

export type JointAccessIssue={
  ownerId:number;panelId:number;sourceId:string;obstacleId:number;kind:'profile'|'panel'|'front';
  distanceMm:number;overlapMm:number|null;
  mateSourceId:string|null;obstacleSourceId:string|null;
  cup:{entry:Vec3;diameterMm:number;depthMm:number;outward:Vec3;axisBlocked:boolean|null};
};
export type JointAccessReport={
  coverage:'checked'|'partial'|'unavailable';examined:number;issues:JointAccessIssue[];notes:string[];
};
const unavailable=(note:string):JointAccessReport=>({coverage:'unavailable',examined:0,issues:[],notes:[note]});

// Длина проверочного отрезка задаёт охват диагностики в закрытой позе.
// Это не длина конкретной отвёртки и не разрешение на сборку.
const probeMm=40;
type Plate={id:number;sourceId:string|null;frame:Frame;min:Vec3;max:Vec3;rectangle:boolean;outline?:Segment[]};
type Profile={id:number;frame:Frame;bounds:Box3;geometry:B3dMeshGeometry};
const origin:Vec3=[0,0,0];
const toLocal=(frame:Frame,p:Vec3)=>vector(inverse(frame.rotation),minus(p,frame.origin));
const mm=(v:number)=>Math.round(v*1e6)/1e6||0;

function readObstacles(model:NativeNode,furnitureList?:NativeNode){
  const entries=new Map(furnitureList?.children.map(n=>[value(n,'FastID'),n]));
  const meshes=new Map<NativeNode,B3dMeshGeometry>();
  const plates:Plate[]=[],profiles:Profile[]=[];
  const budget={triangles:800000,edgeSegments:120000,bytes:88*1024*1024};
  let unsupported=false;
  function visit(n:NativeNode,parent:Frame){
    const type=value(n,'Type'),id=Number(value(n,'ID'));
    const local=nativeFrame(n);
    const frame={origin:framePoint(parent,local.origin),
      rotation:unitQuaternion(multiplyRotation(parent.rotation,local.rotation),'Поворот')};
    if(type===4002){
      const shape=nativeContour(n,'Contour',1024);
      const [x0,x1]=projectedRange(shape,[1,0]),[y0,y1]=projectedRange(shape,[0,1]);
      const plain=!child(n,'Bent')&&!['Cuts','Holes'].some(k=>child(n,k)?.children.length||child(n,k)?.value!==undefined);
      const rectangle=plain&&shape.length===4&&
        shape.every(s=>s.type==='line'&&(Math.abs(s.start[0]-s.end[0])<epsilon||Math.abs(s.start[1]-s.end[1])<epsilon));
      const outline=plain&&!rectangle&&closedOutline(shape)?shape:undefined;
      if(child(n,'Bent'))unsupported=true;
      const props=nativeProperties(n);
      const sourceId=props.get('PERO_ORIGIN_PART_ID')??props.get('PERO_PANEL_ID')??null;
      plates.push({id,sourceId,frame,min:[x0,y0,0],max:[x1,y1,Number(value(n,'Thick'))],rectangle,outline});
    }else if(type===10000){
      const geometry=readB3dMeshGeometry(n,frame,budget);
      profiles.push({id,frame,geometry,bounds:new Box3(new Vector3(...geometry.boundsMm.min),new Vector3(...geometry.boundsMm.max))});
    }else if(type===3001){
      const entry=entries.get(value(n,'FastID'));
      if(entry&&child(entry,'TriData')){
        // Геометрия записи общая, у каждого экземпляра своё положение.
        // Для лучей нужны только треугольники, вспомогательные рёбра не участвуют.
        const geometry=meshes.get(entry)??readB3dCatalogMeshGeometry(
          {...entry,children:entry.children.filter(c=>c.name!=='Edges')},budget,'10.13');
        meshes.set(entry,geometry);
        const box=new Box3(),{min,max}=geometry.boundsMm;
        for(const x of [min[0],max[0]])for(const y of [min[1],max[1]])for(const z of [min[2],max[2]])
          box.expandByPoint(new Vector3(...framePoint(frame,[x,y,z])));
        profiles.push({id,frame,geometry,bounds:box});
      }
    }else if(type!==1005&&type!==4001&&type!==8100){
      unsupported=true;
    }
    for(const nested of child(n,'Objs')?.children??[])visit(nested,frame);
  }
  for(const n of model.children)visit(n,{origin,rotation:identity});
  return {plates,profiles,unsupported};
}

// У прямоугольной плиты с осью по нормали к одной из граней достаточно
// пересечения двух интервалов вдоль оси и расстояния до прямоугольника
// поперёк неё. Касание границы без захода в материал не считаем перекрытием.
function plateHit(plate:Plate,entry:Vec3,out:Vec3,radius:number,front:boolean,work:{segments:number}){
  const {min,max,frame}=plate;
  const p=toLocal(frame,entry),d=vector(inverse(frame.rotation),out);
  const k=d.findIndex(v=>Math.abs(v)>1e-8);
  const faceOutline=k===2?plate.outline:undefined;
  if((!plate.rectangle&&!faceOutline)||k<0||d.some((v,i)=>i!==k&&Math.abs(v)>1e-8)){
    const bounds=new Box3(new Vector3(...min),new Vector3(...max));
    const ray=new Ray(new Vector3(...p),new Vector3(...d));
    const tip=ray.at(probeMm,new Vector3());
    // Неподтверждённый профиль у луча снижает охват, но не даёт ложного столкновения.
    if(front&&ray.intersectsBox(bounds))return 'unknown';
    const reach=new Box3().setFromPoints([ray.origin,tip]).expandByScalar(radius);
    return bounds.intersectsBox(reach)?'unknown':undefined;
  }
  const sign=d[k]>0?1:-1;
  const far=sign*((sign>0?max:min)[k]-p[k]);
  if(far<=epsilon)return;
  const near=Math.max(0,sign*((sign>0?min:max)[k]-p[k]));
  const gap=Math.hypot(...p.map((v,i)=>i===k?0:Math.max(min[i]-v,0,v-max[i])));
  if(gap>=radius-epsilon)return;
  if(faceOutline){
    // Габарит — только быстрый отсев. Для нормали к пласти проекция круга
    // неизменна на всей толщине, включая сквозные окна в контуре.
    if(!front&&near>=probeMm-epsilon)return;
    work.segments-=faceOutline.length;
    if(work.segments<0)return 'unknown';
    const margin=signedClearance([p[0],p[1]],faceOutline);
    if(Math.abs(margin)<=epsilon)return 'unknown';
    if(margin<=-radius+epsilon)return;
    return {near,gap:Math.max(0,-margin)};
  }
  return {near,gap};
}

function profileDistance(profile:Profile,ray:Ray,work:{triangles:number}){
  if(!ray.intersectsBox(profile.bounds))return Infinity;
  const {frame,geometry}=profile;
  const local=new Ray(new Vector3(...toLocal(frame,ray.origin.toArray())),
    new Vector3(...vector(inverse(frame.rotation),ray.direction.toArray())));
  const a=new Vector3(),b=new Vector3(),c=new Vector3(),hit=new Vector3();
  let closest=Infinity;
  for(const {positions} of geometry.primitives){
    work.triangles-=positions.length/9;
    if(work.triangles<0)throw Error();
    // Вершины сетки хранятся в метрах относительно локальной системы владельца.
    for(let i=0;i<positions.length;i+=9){
      a.fromArray(positions,i).multiplyScalar(1000);
      b.fromArray(positions,i+3).multiplyScalar(1000);
      c.fromArray(positions,i+6).multiplyScalar(1000);
      if(local.intersectTriangle(a,b,c,false,hit))closest=Math.min(closest,hit.distanceTo(local.origin));
    }
  }
  return closest;
}

// Учитываем все три сверления конкретного экземпляра. У разных экземпляров
// один и тот же FastID, а перекрывающая проход плита может быть третьей.
function mateSource(holes:readonly BoringHole[],panelId:number,sourceId:string){
  if(holes.length!==3||holes.some(h=>h.status!=='matched'))return null;
  const other=holes.filter(h=>h.panelId!==panelId);
  if(other.length!==1||!other[0].sourceId||other[0].sourceId===sourceId)return null;
  return other[0].sourceId;
}

function review(bytes:Buffer):JointAccessReport{
  const audit=auditBoring(bytes);
  if(audit.coverage==='unavailable')return unavailable('Нельзя подтвердить адреса присадки.');
  const {model,furnitureList}=readNativePreviewModel(bytes);
  const cups=new Map<number,number>();
  for(const entry of furnitureList?.children??[]){
    if(value(entry,'ParamType')===2)cups.set(Number(value(entry,'FastID')),child(entry,'Holes')?.children.length??0);
  }
  const byOwner=new Map<number,BoringHole[]>();
  for(const bore of audit.holes){
    if(cups.get(bore.fastId)!==3)continue;
    const holes=byOwner.get(bore.ownerId);
    if(holes)holes.push(bore);
    else byOwner.set(bore.ownerId,[bore]);
  }
  const {plates,profiles,unsupported}=readObstacles(model,furnitureList);
  const issues:JointAccessIssue[]=[];
  let examined=0,partial=unsupported||audit.coverage!=='checked';
  const work={triangles:8000000,pairs:2000000,segments:8000000};
  for(const bore of audit.holes){
    if(!cups.has(bore.fastId))continue;
    if(cups.get(bore.fastId)!==3){partial=true;continue;}
    if(bore.holeIndex!==1)continue;
    if(bore.status!=='matched'||bore.side!=='face'||!bore.sourceId||bore.through){partial=true;continue;}
    work.pairs-=plates.length+profiles.length;
    if(work.pairs<0)throw Error();
    examined++;
    const {entry,panelId,ownerId,sourceId}=bore;
    const key={ownerId,panelId,sourceId,mateSourceId:mateSource(byOwner.get(ownerId)??[],panelId,sourceId)};
    const out=bore.direction.map(v=>-v) as Vec3;
    const cup={entry:entry.map(mm) as Vec3,outward:out.map(mm) as Vec3,
      diameterMm:mm(bore.diameterMm),depthMm:mm(bore.depthMm)};
    const ray=new Ray(new Vector3(...entry),new Vector3(...out));
    // В студии взгляд спереди направлен вдоль +Z. Для видимости центра
    // проверяем всю линию взгляда, а не только первые 40 мм до чашки.
    let visible=!unsupported&&Math.hypot(out[0],out[1],out[2]+1)<=1e-8;
    // У наклонной чашки ось затяжки и направление взгляда различаются.
    if(out[2]<-1e-8&&!visible)partial=true;
    const radius=bore.diameterMm/2;
    for(const plate of plates){
      if(plate.id===panelId)continue;
      const hit=plateHit(plate,entry,out,radius,visible,work);
      if(!hit)continue;
      if(hit==='unknown'){partial=true;visible=false;continue;}
      if(hit.gap<=epsilon)visible=false;
      if(hit.near<probeMm-epsilon)issues.push({...key,kind:'panel',obstacleId:plate.id,
        obstacleSourceId:plate.sourceId,cup:{...cup,axisBlocked:hit.gap<=epsilon},
        distanceMm:mm(hit.near),overlapMm:mm(radius-hit.gap)});
    }
    for(const profile of profiles){
      const t=profileDistance(profile,ray,work);
      if(!Number.isFinite(t))continue;
      visible=false;
      if(t<probeMm-epsilon)issues.push({...key,kind:'profile',obstacleId:profile.id,
        obstacleSourceId:null,cup:{...cup,axisBlocked:true},distanceMm:mm(t),overlapMm:null});
    }
    if(visible)issues.push({...key,kind:'front',obstacleId:panelId,
      obstacleSourceId:null,cup:{...cup,axisBlocked:null},distanceMm:0,overlapMm:null});
  }
  if(!examined)return unavailable('Нет подтверждённых осей чашек эксцентриков.');
  const notes=['Закрытое положение. От чашки наружу проверены 40 мм. Для плит учитывается радиус чашки, для сеток только ось.',
    'Видимость оценена по центру спереди. Не проверены размеры инструмента и порядок затяжки.'];
  if(partial)notes.push('Часть каналов или препятствий не удалось проверить.');
  return {coverage:partial?'partial':'checked',examined,issues,notes};
}

/** Геометрическая диагностика доступа к эксцентрикам в записанном файле студии. */
export function reviewJointAccess(b3d:Buffer):JointAccessReport{
  try{return review(b3d);}
  catch{return unavailable('Не удалось закончить проверку доступа к чашкам.');}
}
