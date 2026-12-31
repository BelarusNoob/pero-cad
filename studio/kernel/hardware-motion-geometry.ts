import {Box3,Matrix4,Quaternion,Vector3} from 'three';
import type {B3dViewMesh} from '../../packages/web-model/src/b3d-view-mesh.js';
import {glbParts,glbTriangles,readGlbArtifact,type GlbPart,type WorldTriangle} from '../../packages/web-model/src/glb-artifact.js';
import type {Scene,Vec3} from '../../packages/web-model/src/spec.js';
import {closedMeshIntersection,triangleIntersection} from './pivot-clearance.js';

export const toleranceMm=.00005;
export class MotionLimit extends Error{}
export type MotionBody={id:string;hardware:boolean;box:Box3;positions:Float64Array;closed:boolean};
export type Collision={intersection:'crossing'|'volume';volumeMm3?:number};
export type SeatChannel={panelId:string;entry:Vec3;direction:Vec3;diameterMm:number;depthMm:number};

function clip(points:Vec3[],axis:number,edge:number,sign:number){
  if(!points.length)return points;
  const polygon:Vec3[]=[];
  let a=points[points.length-1],s=sign*(a[axis]-edge);
  for(const b of points){
    const t=sign*(b[axis]-edge);
    if((s>=0)!==(t>=0))polygon.push(a.map((x,k)=>x+(b[k]-x)*s/(s-t)) as Vec3);
    if(t>=0)polygon.push(b);
    a=b;s=t;
  }
  return polygon;
}

function inside(p:Vec3,h:SeatChannel){
  const [u,v,w]=h.direction;
  const x=p[0]-h.entry[0],y=p[1]-h.entry[1],z=p[2]-h.entry[2],d=x*u+y*v+z*w;
  return d>=-toleranceMm&&d<=h.depthMm+toleranceMm&&
    Math.hypot(x-d*u,y-d*v,z-d*w)<=h.diameterMm/2+toleranceMm;
}

// В GLB нет каталоговых сверлений. Возвращаем поверхность в исходную
// систему плиты и отсекаем её по габариту заготовки. Цилиндр выпуклый:
// у каждого фрагмента ВСЕ точки должны лежать в одном канале этого узла.
// Габарит больше реального контура, поэтому при сомнении посадку не заявляем.
export function withinSeat(a:MotionBody,b:MotionBody,ma:Matrix4|undefined,mb:Matrix4|undefined,
  channels:readonly SeatChannel[],budget:MotionBudget){
  if(!channels.length)return false;
  if((budget.facets-=a.positions.length/9)<0)throw new MotionLimit();
  const relative=(mb?.clone().invert()??new Matrix4());
  if(ma)relative.multiply(ma);
  const local=apply(a.positions,relative);
  const min=b.box.min.toArray(),max=b.box.max.toArray();
  let witnessed=false;
  for(let i=0;i<local.length;i+=9){
    let shape:Vec3[]=face(local,i);
    for(let k=0;k<3&&shape.length;k++){
      shape=clip(shape,k,min[k]+toleranceMm,1);
      shape=clip(shape,k,max[k]-toleranceMm,-1);
    }
    if(!shape.length)continue;
    witnessed=true;
    if((budget.comparisons-=shape.length*channels.length)<0)throw new MotionLimit();
    if(!channels.some(h=>shape.every(p=>inside(p,h))))return false;
  }
  return witnessed;
}
export type MotionBudget={facets:number;comparisons:number;volumes:number;volumeFacets:number};

export function overlaps(a:Box3,b:Box3){
  // Плоская грань может насквозь пройти через другое тело.
  for(const k of ['x','y','z'] as const)
    if(a.max[k]-b.min[k]<=toleranceMm||b.max[k]-a.min[k]<=toleranceMm)return false;
  return true;
}

function apply(points:Float64Array,matrix?:Matrix4){
  if(!matrix)return points;
  const result=new Float64Array(points.length),v=new Vector3();
  for(let i=0;i<points.length;i+=3)v.fromArray(points,i).applyMatrix4(matrix).toArray(result,i);
  return result;
}

// Сверяем локальные вершины и систему координат именно этого экземпляра.
// Перенос в мировые координаты может случайно склеить почти совпадающие
// вершины, поэтому признак замкнутости устанавливаем до любого переноса.
function verifyNative(mesh:B3dViewMesh,world:Matrix4,local:Float64Array){
  const origin=new Vector3(...mesh.frame.origin).multiplyScalar(.001);
  const rotation=new Quaternion(...mesh.frame.rotation);
  const matrix=new Matrix4().compose(origin,rotation,new Vector3(1,1,1));
  if(!(Math.abs(rotation.length()-1)<1e-6)||matrix.elements.some((v,i)=>!(Math.abs(v-world.elements[i])<1e-10)))throw Error();
  let i=0;
  for(const {positions} of mesh.primitives){
    if(!positions.length||positions.length%9)throw Error();
    for(const n of positions)if(n*1000!==local[i++])throw Error();
  }
  if(i!==local.length)throw Error();
}

export function motionBodies(scene:Scene,glb:Buffer,nativeMeshes:readonly B3dViewMesh[]){
  if(glb.length<20)throw Error();
  if(glb.length>96*1024*1024||glb.readUInt32LE(12)>8*1024*1024)throw new MotionLimit();
  const asset=readGlbArtifact(glb);
  const native=new Map(nativeMeshes.map(p=>[p.id,p]));
  const views=scene.previewParts??[];
  const items=[...views,...scene.panels,...scene.solids??[]];
  const pending=new Map(items.map(p=>[p.id,p]));
  if(pending.size!==items.length||native.size!==nativeMeshes.length||native.size!==views.length||
    views.some(p=>!native.has(p.id)))throw Error();
  const result=new Map<string,MotionBody>(),topology=new Map<GlbPart['primitives'],boolean>();
  let triangles=480_000,limited=false;
  // Максимизируем число проверенных поверхностей в пределах памяти.
  // Большая сетка в начале файла не должна вытеснять тысячи малых.
  const entries=Array.from(glbParts(asset),part=>({part,cost:part.primitives.reduce((sum,p)=>
    sum+asset.doc.accessors[p.indices??p.attributes.POSITION].count,0)}));
  for(const {part} of entries.sort((a,b)=>a.cost-b.cost)){
    const id=part.id;
    if(!id?.trim())throw Error();
    const item=pending.get(id),mesh=native.get(id);
    if(!item||!pending.delete(id))throw Error();
    if('primitive'in item&&item.primitive==='lines'){
      if(!mesh||mesh.primitives.length||!mesh.edges.length||part.primitives.some(p=>p.mode!==1))throw Error();
      continue;
    }
    let size=0;
    for(const p of part.primitives){
      const count=asset.doc.accessors[p.indices??p.attributes.POSITION]?.count;
      if(!Number.isSafeInteger(count)||count<=0||count%3)throw Error();
      size+=count*3;
    }
    if(size/9>triangles){limited=true;continue;}
    triangles-=size/9;
    const local=new Float64Array(size);
    let offset=0;
    for(const triangle of glbTriangles(asset,{...part,world:new Matrix4()}))
      for(const point of triangle)for(const x of point)local[offset++]=x;
    if(offset!==size||!local.every(Number.isFinite))throw Error();
    if(mesh)verifyNative(mesh,part.world,local);
    const world=part.world.clone();
    for(let i=12;i<=14;i++)world.elements[i]*=1000;
    const positions=apply(local,world);
    if(!positions.every(Number.isFinite))throw Error();
    const box=new Box3().setFromArray(positions);
    if(!item.min.every(Number.isFinite)||!item.max.every(Number.isFinite))throw Error();
    // Габарит исходной заготовки может быть больше контура после обработки.
    if(!new Box3(new Vector3(...item.min),new Vector3(...item.max)).expandByScalar(.01).containsBox(box))throw Error();
    let closed=topology.get(part.primitives);
    if(closed===undefined){
      if(size>9*24_000)limited=true;
      closed=size<=9*24_000&&!!closedMeshIntersection(local,local);
      topology.set(part.primitives,closed);
    }
    result.set(id,{id,hardware:!!mesh,box,positions,closed});
  }
  if(pending.size)throw Error();
  return {shapes:result,limited};
}

function face(p:Float64Array,i:number):WorldTriangle{
  return [[p[i],p[i+1],p[i+2]],[p[i+3],p[i+4],p[i+5]],[p[i+6],p[i+7],p[i+8]]];
}

// Отбрасываем грани вне общей области, затем слои, разделённые вдоль
// длинной стороны. Две поверхности в одной плоскости ещё не доказывают помеху.
function candidates(p:Float64Array,area:Box3,axis:number){
  const min=area.min.toArray(),max=area.max.toArray();
  const rows:{start:number;end:number;i:number}[]=[];
  outer:for(let i=0;i<p.length;i+=9){
    for(let k=0;k<3;k++){
      const j=i+k;
      if(Math.max(p[j],p[j+3],p[j+6])<min[k]||Math.min(p[j],p[j+3],p[j+6])>max[k])continue outer;
    }
    const j=i+axis;
    rows.push({start:Math.min(p[j],p[j+3],p[j+6]),end:Math.max(p[j],p[j+3],p[j+6]),i});
  }
  return rows.sort((a,b)=>a.start-b.start);
}

function crosses(a:Float64Array,b:Float64Array,area:Box3,budget:MotionBudget){
  const sizes=area.getSize(new Vector3()).toArray(),axis=sizes.indexOf(Math.max(...sizes));
  const left=candidates(a,area,axis),right=candidates(b,area,axis);
  let first=0;
  for(const x of left){
    while(first<right.length&&right[first].end<x.start)first++;
    outer:for(let i=first;i<right.length&&right[i].start<=x.end;i++){
      if(--budget.comparisons<0)throw new MotionLimit();
      for(let k=0;k<3;k++){
        const u=x.i+k,v=right[i].i+k;
        if(Math.max(a[u],a[u+3],a[u+6])<Math.min(b[v],b[v+3],b[v+6])||
           Math.max(b[v],b[v+3],b[v+6])<Math.min(a[u],a[u+3],a[u+6]))continue outer;
      }
      if(triangleIntersection(face(a,x.i),face(b,right[i].i))==='cross')return true;
    }
  }
  return false;
}

// null — раздельные объёмы. undefined — доказать разделение не удалось.
// Поперечное пересечение открытых сеток даёт свидетельство без объёма.
export function compareBodies(a:MotionBody,b:MotionBody,ma:Matrix4|undefined,mb:Matrix4|undefined,
  budget:MotionBudget):Collision|null|undefined{
  const count=(a.positions.length+b.positions.length)/9;
  if((budget.facets-=count)<0)throw new MotionLimit();
  const left=apply(a.positions,ma),right=apply(b.positions,mb);
  const x=new Box3().setFromArray(left),y=new Box3().setFromArray(right);
  if(!overlaps(x,y))return null;
  if(a.closed&&b.closed){
    if(--budget.volumes<0||(budget.volumeFacets-=count)<0)throw new MotionLimit();
    const volumeMm3=closedMeshIntersection(left,right);
    if(volumeMm3!==undefined)return volumeMm3>0?{intersection:'volume',volumeMm3}:null;
  }
  if(crosses(left,right,x.intersect(y),budget))return {intersection:'crossing'};
}
