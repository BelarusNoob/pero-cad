import {Matrix4,Quaternion,Vector3} from 'three';
import {makeCompoundBrace} from './compound-brace.js';
import {line} from './contours.js';
import {freeSolidSchema,modelError,type FreeSolid,type MemberProfile,type Solid,type Vec2} from './spec.js';
import {framePoint} from './frames.js';

const axes={x:new Vector3(1,0,0),y:new Vector3(0,1,0),z:new Vector3(0,0,1)};
const epsilon=1e-8;

/** Сравниваем исходные поверхности до округления координат меша GLB до Float32.
 * Одной разделяющей плоскости достаточно для доказательства отсутствия общего объёма. */
export function profilesSeparated(a:Solid,b:Solid):boolean{
  const vertices=(part:Solid)=>{
    const shape=part.geometry;
    if(shape.kind!=='extrusion'||shape.contours.length!==1||part.b3dExtrusionCaps)return;
    const points:Vector3[]=[];
    for(const segment of shape.contours[0]){
      if(segment.type!=='line')return;
      points.push(new Vector3(...framePoint(part.frame,[...segment.start,0])));
    }
    const v=new Vector3(...framePoint(part.frame,[0,0,shape.height])).sub(new Vector3(...part.frame.origin));
    const axes=[v.clone(),...points.map((p,i)=>points[(i+1)%points.length].clone().sub(p).cross(v))];
    return {points:[...points,...points.map(p=>p.clone().add(v))],axes};
  };
  const first=vertices(a),second=vertices(b);
  if(!first||!second)return false;
  for(const axis of [...first.axes,...second.axes]){
    if(axis.length()<epsilon)continue;
    axis.normalize();
    const u=first.points.map(p=>axis.dot(p)),v=second.points.map(p=>axis.dot(p));
    if(Math.max(...u)<=Math.min(...v)+epsilon||Math.max(...v)<=Math.min(...u)+epsilon)return true;
  }
  return false;
}

type Ends=Map<string,{id:string;out:Vector3}[]>;
export function profileBodies(profiles:MemberProfile[]){
  const ends:Ends=new Map();
  for(const p of profiles)for(const end of ['from','to'] as const){
    if((end==='from'?p.fromCut:p.toCut)!=='auto')continue;
    const key=p[end].join(',');
    const list=ends.get(key)??[];
    const out=new Vector3(...p[end==='from'?'to':'from']).sub(new Vector3(...p[end])).normalize();
    list.push({id:p.id,out});
    ends.set(key,list);
  }
  return profiles.map(p=>profileSolid(p,ends));
}

/** Координаты концов задают ось. Плоскости среза проходят через заданные точки этой оси. */
export function profileSolid(source:MemberProfile,ends:Ends=new Map()):FreeSolid{
  const {id,name,from,to,width,depth,materialId,groupId,role,fromCut,toCut}=source;
  const endWidth=source.endWidth??width;
  const start=new Vector3(...from);
  const direction=new Vector3(...to).sub(start);
  const length=direction.length();
  const fail=(reason:string):never=>{throw modelError('MODEL_INVALID',name+' — '+reason);};
  if(length<.01||length>12000)fail('проверьте длину профиля между точками.');
  direction.normalize();
  const endsAt=[from,to];
  const cuts=[fromCut,toCut].map((axis,i)=>axis==='auto'?
    (endsAt[i][1]===0&&endsAt[1-i][1]>0?axes.y:direction):axis==='square'?direction:axes[axis]);
  const adjoining=endsAt.map((point,i)=>(i?toCut:fromCut)==='auto'?
    (ends.get(point.join(','))??[]).filter(p=>p.id!==id).map(p=>p.out):[]);
  if(cuts.some(n=>Math.abs(n.dot(direction))<epsilon))fail('плоскость реза параллельна оси профиля.');
  const implicit=[...cuts,...adjoining.flat()].map(n=>direction.clone().cross(n)).find(v=>v.length()>epsilon);
  const guide=Object.values(axes).reduce((a,b)=>Math.abs(a.dot(direction))<=Math.abs(b.dot(direction))?a:b);
  const normal=source.normal?new Vector3(...source.normal):implicit??direction.clone().cross(guide);
  if(!Number.isFinite(normal.length())||normal.length()<epsilon)fail('не задана нормаль к плоскости профиля.');
  normal.normalize();
  if(Math.abs(normal.dot(direction))>epsilon||cuts.some(n=>Math.abs(normal.dot(n))>epsilon))
    fail('резы и ось профиля должны лежать в одной рабочей плоскости.');
  const metadata={id,name,materialId,groupId,role};
  if(width===endWidth&&fromCut==='square'&&toCut==='square'){
    const bar=makeCompoundBrace({id,name,from,to,widthMm:width,stockDepthMm:depth,planeNormal:normal.toArray()});
    return freeSolidSchema.parse({...bar.solid,...metadata});
  }
  const across=normal.clone().cross(direction).normalize();
  const slopes=cuts.map(n=>-n.dot(across)/n.dot(direction));
  // Строим оба торца прямо по плоскостям сопряжения. У внешнего угла
  // дальняя кромка продолжается за точку оси, у развилки остаётся вершина.
  const endsShape=adjoining.map((group,i)=>{
    const here=direction.clone().multiplyScalar(i?-1:1);
    const coplanar=group.every(out=>Math.abs(out.dot(normal))<=epsilon);
    const ratios:number[]=[];
    if(coplanar)for(const out of group){
      const divider=here.clone().sub(out);
      const a=divider.dot(direction),b=divider.dot(across);
      if(Math.abs(a)<epsilon)fail('две ветви выходят из узла в одном направлении.');
      ratios.push(-b/a);
    }
    const floor=endsAt[i][1]===0&&endsAt[1-i][1]>0;
    if(!ratios.length||floor)ratios.push(slopes[i]);
    const lo=Math.min(...ratios),hi=Math.max(...ratios);
    const half=(i?endWidth:width)/2,origin=i?length:0;
    const bottom:Vec2=[origin-half*(i?hi:lo),-half];
    const top:Vec2=[origin+half*(i?lo:hi),half];
    const middle:Vec2[]=hi-lo>epsilon?[[origin,0]]:[];
    return {bottom,top,middle};
  });
  const [begin,end]=endsShape;
  if(end.bottom[0]<=begin.bottom[0]||end.top[0]<=begin.top[0])
    fail('резы пересекаются. Проверьте угол, длину и ширину торцов.');
  const points=[begin.bottom,end.bottom,...end.middle,end.top,begin.top,...begin.middle];
  const rotation=new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(direction,across,normal)).normalize();
  const [x,y,z]=start.addScaledVector(normal,-depth/2).toArray();
  return freeSolidSchema.parse({...metadata,x,y,z,rotation:rotation.toArray(),geometry:{
    kind:'extrusion',height:depth,contours:[points.map((p,i)=>line(p,points[(i+1)%points.length]))],
  }});
}
