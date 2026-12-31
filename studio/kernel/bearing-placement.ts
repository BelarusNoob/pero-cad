import {Matrix4,Quaternion,Vector3} from 'three';
import {projectedRange} from '../../packages/web-model/src/contours.js';
import {readPanelGeometry} from '../../packages/web-model/src/b3d-import-geometry.js';
import {nativeChild} from '../../packages/web-model/src/native-artifact.js';
import type {Frame,Segment,Vec2,Vec3} from '../../packages/web-model/src/spec.js';
import type {BearingProfile} from '../library/hardware-catalog.js';
import {clearance,closedOutline,signedClearance} from './contour-clearance.js';
import {epsilon,readJointLayout,StudioJointError,vector} from './joint-native-layout.js';

type Layout=ReturnType<typeof readJointLayout>;
type Edge='front'|'back'|'left'|'right';
export type BearingSite={panel:string;edge:Edge;offsetMm:number};
export type BearingReading={
  panel:string;host:string;side:Edge;positionMm:number;fromEdgesMm:Partial<Record<Edge,number>>;
  supportYmm:number;bottomYmm:number;gapMm:number;overlapMm:number;shoulderClearanceMm:number|null;
  seated:boolean;notes:string[];
};

const up=new Vector3(0,1,0);
const point=(p:Vec3)=>new Vector3(...p);
const mm=(v:number)=>Math.abs(v)<=epsilon?0:Math.round(v*1e6)/1e6;
const fmt=(v:number)=>String(mm(v)).replace('.',',');
const fail=(index:number,why:string):never=>{throw new StudioJointError(index,why);};

function plate(layout:Layout,id:string,index:number){
  const panel=layout.panels.get(id);
  if(!panel)return fail(index,'Не найдена плита для проверки опирания.');
  const {world,node}=panel;
  if(nativeChild(node,'Bent')||nativeChild(node,'BentContour'))return fail(index,'Нужна плоская опорная поверхность.');
  const read=()=>{
    try{
      return readPanelGeometry(node,world,{segments:1024,triangles:1_000_000,holeChecks:2_000_000,contourChecks:4_000_000},()=>'');
    }catch{return fail(index,'Не удалось подтвердить форму и обработку плиты под опорой.');}
  };
  const {shape,unsupportedCuts}=read();
  const outline=shape.contours?.flat(),frame=shape.frame;
  if(!frame||!outline?.length||!closedOutline(outline)||unsupportedCuts||shape.milling?.length)
    return fail(index,'Для проверки опирания не удалось точно восстановить поверхность плиты с выборками.');
  const u=point(vector(frame.rotation,[1,0,0])),v=point(vector(frame.rotation,[0,1,0]));
  const normal=point(vector(frame.rotation,[0,0,1])),origin=point(frame.origin);
  const local=(p:Vector3):Vec2=>[p.dot(u),p.dot(v)];
  function range(axis:Vector3){
    const [lo,hi]=projectedRange(outline!,local(axis));
    const offset=origin.dot(axis),extra=normal.dot(axis)*frame!.thickness;
    return [offset+lo+Math.min(0,extra),offset+hi+Math.max(0,extra)] as const;
  }
  function material(outward:Vector3){
    const face=outward.dot(normal)>0?'max':'min';
    const cuts=shape.holes.filter(h=>h.face===face||h.depth>=frame!.thickness-epsilon);
    return outline!.concat(cuts.map(h=>({type:'circle' as const,center:h.center,radius:h.diameter/2})));
  }
  return {panel,normal,origin,local,range,material};
}

function context(layout:Layout,host:string,profile:BearingProfile,targetId:string,index:number){
  const {heightMm,startMm,endMm,shoulderMm}=profile;
  if(![heightMm,startMm,endMm,shoulderMm].every(Number.isFinite)||startMm<0||endMm-startMm<=epsilon||
    heightMm<=0||shoulderMm<0||shoulderMm>startMm)return fail(index,'Сверьте размеры рабочего участка и выступа опоры.');
  const wall=plate(layout,host,index),target=plate(layout,targetId,index);
  if(wall.panel.motion!==target.panel.motion)return fail(index,'Плиты движутся независимо. Выберите опору и плиту с общим ходом.');
  if(Math.abs(wall.normal.y)>epsilon||Math.hypot(target.normal.x,target.normal.z)>epsilon)
    return fail(index,'Выберите вертикальную опору и горизонтальную плиту над ней.');
  const [a,b]=wall.range(wall.normal),[c,d]=target.range(wall.normal);
  const delta=(c+d-a-b)/2;
  if(Math.abs(delta)<epsilon)return fail(index,'Не определена внутренняя сторона опоры. Проверьте положение плит.');
  const inward=wall.normal.clone().multiplyScalar(Math.sign(delta));
  if(Math.abs(Math.abs(inward.x)-Math.abs(inward.z))<=epsilon)
    return fail(index,'У диагональной опоры не определено направление отсчёта от края.');
  // Глядя спереди, считаем от левого края против нативного X, от переднего — по Z.
  const lateral=Math.abs(inward.x)>Math.abs(inward.z);
  const side:Edge=lateral?(inward.x<0?'left':'right'):(inward.z>0?'front':'back');
  const along=up.clone().cross(inward).normalize();
  if(lateral?along.z<0:along.x>0)along.negate();
  const [lo,hi]=target.range(along);
  return {host,profile,wall,target,targetId,index,lateral,side,inward,along,lo,hi,
    bottom:target.range(up)[0],plane:wall.range(inward)[1]};
}

// Разрез поверхности вдоль оси. Точки раздела берём на самих отрезках,
// дугах и окружностях. На каждом открытом интервале наличие материала
// постоянно. Совпадение с границей контура не даёт опорной длины.
function section(outline:Segment[],start:Vec2,[dx,dy]:Vec2,profile:BearingProfile){
  const positions:number[]=[];
  const project=([x,y]:Vec2)=>[(x-start[0])*dx+(y-start[1])*dy,(y-start[1])*dx-(x-start[0])*dy];
  const at=(t:number):Vec2=>[start[0]+t*dx,start[1]+t*dy];
  for(const s of outline){
    if(s.type==='line'){
      const [a,u]=project(s.start),[b,v]=project(s.end);
      if(Math.abs(u)<=epsilon)positions.push(a);
      if(Math.abs(v)<=epsilon)positions.push(b);
      if(u*v<0)positions.push(a+(b-a)*u/(u-v));
      continue;
    }
    const [center,offset]=project(s.center);
    const r=s.type==='circle'?s.radius:Math.hypot(s.start[0]-s.center[0],s.start[1]-s.center[1]);
    if(Math.abs(offset)>r+epsilon)continue;
    const h=Math.sqrt(Math.max(0,r*r-offset*offset));
    for(const t of [center-h,center+h])if(s.type==='circle'||clearance(at(t),s)<=epsilon)positions.push(t);
  }
  positions.sort((a,b)=>a-b);
  let nearest:number|null=null,overlap=0,last:number|undefined,interrupted=false;
  for(let i=1;i<positions.length;i++){
    const a=positions[i-1],b=positions[i];
    if(b<=epsilon||b-a<=epsilon||signedClearance(at((a+b)/2),outline)<=epsilon)continue;
    nearest??=a;
    const lo=Math.max(a,profile.startMm),hi=Math.min(b,profile.endMm);
    if(hi-lo<=epsilon)continue;
    if(last!==undefined&&lo-last>epsilon)interrupted=true;
    overlap+=hi-lo;
    last=hi;
  }
  return {overlap,interrupted,shoulder:nearest===null?null:nearest-profile.shoulderMm};
}

function measure(c:ReturnType<typeof context>,surface:Frame):BearingReading{
  const {index,wall,target,inward,profile,side,along,lateral,bottom}=c;
  if(surface.origin.length!==3||surface.rotation.length!==4||!surface.origin.every(Number.isFinite)||
    !(Math.abs(Math.hypot(...surface.rotation)-1)<epsilon))
    return fail(index,'Не удалось определить положение и поворот опоры.');
  const origin=point(surface.origin),direction=point(vector(surface.rotation,[0,0,1]));
  if(point(vector(surface.rotation,[0,1,0])).distanceTo(up)>epsilon)
    return fail(index,'Для этого поворота не подтверждена высота рабочего участка. Направьте местную вертикаль вверх.');
  const position=origin.dot(along),start=mm(position-c.lo),end=mm(c.hi-position);
  const support=origin.y+profile.heightMm,gap=bottom-support;
  const {overlap,interrupted,shoulder}=section(target.material(up.clone().negate()),
    target.local(origin.clone().sub(target.origin)),target.local(direction),profile);
  const notes:string[]=[];
  if(direction.distanceTo(inward)>epsilon)notes.push('Опора направлена не к выбранной плите.');
  if(Math.abs(origin.dot(inward)-c.plane)>epsilon)notes.push('Место установки не на внутренней пласти опоры.');
  const anchor=wall.local(origin.clone().sub(wall.origin));
  if(signedClearance(anchor,wall.material(inward))<=epsilon)notes.push('В центре крепления нет материала опоры или он на краю.');
  if(Math.abs(gap)>epsilon)notes.push((gap>0?'Зазор до низа плиты ':'Рабочий участок выше низа плиты на ')+fmt(Math.abs(gap))+' мм.');
  if(shoulder!==null&&shoulder< -epsilon)notes.push('До выступа опоры не хватает '+fmt(-shoulder)+' мм.');
  if(overlap<=epsilon)notes.push('Под плитой нет рабочего участка. Проверьте отступ от края, вырезы и вылет опоры.');
  const seated=!notes.length;
  if(shoulder!==null&&Math.abs(shoulder)<=epsilon)notes.push('Запас до выступа нулевой. Проверьте допуски партии.');
  if(interrupted)notes.push('Вырез прерывает линию опирания. Указана суммарная длина по материалу.');
  return {panel:c.targetId,host:c.host,side,positionMm:mm(lateral?origin.z:origin.x),
    fromEdgesMm:lateral?{front:start,back:end}:{left:start,right:end},
    supportYmm:mm(support),bottomYmm:mm(bottom),gapMm:mm(gap),overlapMm:mm(overlap),
    shoulderClearanceMm:shoulder===null?null:mm(shoulder),seated,notes};
}

export function bearingPlacement(layout:Layout,host:string,profile:BearingProfile,bearing:BearingSite,index=0):Frame{
  const c=context(layout,host,profile,bearing.panel,index);
  const {edge,offsetMm}=bearing;
  if(!(c.lateral?['front','back']:['left','right']).includes(edge))
    return fail(index,c.lateral?'Укажите отступ от переднего или заднего края плиты.':'Укажите отступ от левого или правого края плиты.');
  if(!Number.isFinite(offsetMm)||offsetMm<=epsilon||offsetMm>=c.hi-c.lo-epsilon)
    return fail(index,'Отступ от края должен быть больше нуля и меньше '+fmt(c.hi-c.lo)+' мм.');
  const position=edge==='front'||edge==='left'?c.lo+offsetMm:c.hi-offsetMm;
  const origin=c.inward.clone().multiplyScalar(c.plane).addScaledVector(c.along,position).addScaledVector(up,c.bottom-profile.heightMm);
  const basis=new Matrix4().makeBasis(up.clone().cross(c.inward).normalize(),up,c.inward);
  const surface={origin:origin.toArray(),rotation:new Quaternion().setFromRotationMatrix(basis).normalize().toArray()} as Frame;
  const r=measure(c,surface);
  if(!r.seated)return fail(index,r.notes.join(' '));
  return surface;
}

export function measureBearing(layout:Layout,host:string,profile:BearingProfile,targetId:string,surface:Frame,index=0):BearingReading{
  return measure(context(layout,host,profile,targetId,index),surface);
}
