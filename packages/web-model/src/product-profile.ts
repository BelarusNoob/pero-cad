import {Matrix4,Quaternion,Vector3} from 'three';
import {makeCompoundBrace} from './compound-brace.js';
import {line} from './contours.js';
import {freeSolidSchema,modelError,type FreeSolid,type MemberProfile,type Vec2} from './spec.js';

const axes={x:new Vector3(1,0,0),y:new Vector3(0,1,0),z:new Vector3(0,0,1)};
const epsilon=1e-8;

/** Координаты концов задают ось. Плоскости среза проходят через заданные точки этой оси. */
export function profileSolid(source:MemberProfile):FreeSolid{
  const {id,name,from,to,width,depth,materialId,groupId,role,fromCut,toCut}=source;
  const endWidth=source.endWidth??width;
  const start=new Vector3(...from);
  const direction=new Vector3(...to).sub(start);
  const length=direction.length();
  const fail=(reason:string):never=>{throw modelError('MODEL_INVALID',name+' — '+reason);};
  if(length<.01||length>12000)fail('проверьте длину профиля между точками.');
  direction.normalize();
  const cuts=[fromCut,toCut].map(axis=>axis==='square'?direction:axes[axis]);
  if(cuts.some(n=>Math.abs(n.dot(direction))<epsilon))fail('плоскость реза параллельна оси профиля.');
  const implicit=cuts.map(n=>direction.clone().cross(n)).find(v=>v.length()>epsilon);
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
  const points:Vec2[]=[
    [-width*slopes[0]/2,-width/2],[length-endWidth*slopes[1]/2,-endWidth/2],
    [length+endWidth*slopes[1]/2,endWidth/2],[width*slopes[0]/2,width/2],
  ];
  if(points[1][0]<=points[0][0]||points[2][0]<=points[3][0])
    fail('резы пересекаются. Проверьте угол, длину и ширину торцов.');
  const rotation=new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(direction,across,normal)).normalize();
  const [x,y,z]=start.addScaledVector(normal,-depth/2).toArray();
  return freeSolidSchema.parse({...metadata,x,y,z,rotation:rotation.toArray(),geometry:{
    kind:'extrusion',height:depth,contours:[points.map((p,i)=>line(p,points[(i+1)%points.length]))],
  }});
}
