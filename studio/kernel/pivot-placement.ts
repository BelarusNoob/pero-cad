import {Matrix4,Quaternion,Vector3} from 'three';
import {projectedRange} from '../../packages/web-model/src/contours.js';
import {framePoint} from '../../packages/web-model/src/frames.js';
import {nativeChild,nativeContour,nativeValue,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import type {Frame,Vec3} from '../../packages/web-model/src/spec.js';
import type {HardwareDefinition} from '../library/hardware-catalog.js';
import type {HardwarePlacement} from './hardware-native.js';
import {epsilon,readJointLayout,StudioJointError,vector} from './joint-native-layout.js';

type Layout=ReturnType<typeof readJointLayout>;
export type PivotSite={panel:string;support:string;edge:'left'|'right';fromTopMm:number};
export type PivotMeasurements={
  edge:PivotSite['edge'];doorThicknessMm:number;supportThicknessMm:number;doorEdgeXmm:number;supportFrontZmm:number;
  axisXmm:number;axisZmm:number;angleDeg:number;fromTopMm:number;fromBottomMm:number;
  doorWidthMm:number;doorHeightMm:number;supportDepthMm:number;fromSupportTopMm:number;fromSupportBottomMm:number;
  sampledInterference?:{angleDeg:number;overlapMm:number};
};

const mm=(value:number)=>Math.round(value*1e6)/1e6||0;
const fmt=(n:number)=>String(mm(n)).replace('.',',');
const close=(a:number,b:number)=>Math.abs(a-b)<epsilon;
const point=(p:Vec3)=>new Vector3(...p);
const sideName=(edge:PivotSite['edge'])=>edge==='left'?'левая':'правая';

function surface(layout:Layout,id:string,role:string,index:number){
  const panel=layout.panels.get(id);
  if(!panel)throw new StudioJointError(index,'Не найдена панель для роли «'+role+'».');
  const {world,node}=panel;
  const measured=nativeValue(node,'Thick');
  if(typeof measured!=='number'||!Number.isFinite(measured)||measured<=0||nativeChild(node,'Bent')||nativeChild(node,'BentContour'))
    throw new StudioJointError(index,'Для панели «'+role+'» не подтверждена плоская монтажная поверхность.');
  const thickness=measured;
  const u=point(vector(world.rotation,[1,0,0])),v=point(vector(world.rotation,[0,1,0]));
  const normal=point(vector(world.rotation,[0,0,1]));
  const outline=nativeContour(node,'Contour',1024);
  function range(axis:Vector3){
    const [lo,hi]=projectedRange(outline,[u.dot(axis),v.dot(axis)]);
    const origin=axis.dot(point(world.origin)),delta=axis.dot(normal)*thickness;
    return [origin+lo+Math.min(0,delta),origin+hi+Math.max(0,delta)] as const;
  }
  return {panel,thickness,normal,range};
}
type Surface=ReturnType<typeof surface>;

// Нужна внутренняя пласть. Выбираем нормаль в сторону второй детали,
// не предполагая ни порядка обхода контура, ни стороны в нативном файле.
function inward(surface:Surface,other:Surface,index:number){
  const n=surface.normal;
  const [a,b]=surface.range(n),[c,d]=other.range(n);
  const delta=(c+d-a-b)/2;
  if(Math.abs(delta)<epsilon)throw new StudioJointError(index,'Неоднозначная сторона крепления. Сверьте положение фасада и опоры.');
  return n.clone().multiplyScalar(Math.sign(delta));
}

function measureAxis(animation:NativeNode,world:Frame,origin:Vector3,x:Vector3,y:Vector3,z:Vector3,index:number){
  function coordinate(key:string){
    const node=nativeChild(animation,key);
    const p=['x','y','z'].map(k=>nativeValue(node,k));
    if(!p.every(n=>typeof n==='number'&&Number.isFinite(n)))throw new StudioJointError(index,'Не заданы точки оси поворота.');
    return point(framePoint(world,p as Vec3));
  }
  const first=coordinate('AxisStart'),delta=coordinate('AxisEnd').sub(first);
  const limit=nativeValue(animation,'Limit');
  if(delta.length()<1e-8||typeof limit!=='number'||!Number.isFinite(limit)||!limit||Math.abs(limit)>360)
    throw new StudioJointError(index,'Проверьте длину оси и угол открывания фасада.');
  if(nativeValue(animation,'Shift')!==0)
    throw new StudioJointError(index,'Для проверки нужен явный нулевой сдвиг оси. Сверьте поворот двери.');
  const axis=delta.normalize();
  if(Math.abs(axis.dot(x))>epsilon||Math.abs(axis.dot(z))>epsilon)
    throw new StudioJointError(index,'Ось поворота не параллельна стыку фасада и опоры.');
  const angleDeg=limit*Math.sign(axis.dot(y));
  if(angleDeg<=0)
    throw new StudioJointError(index,'Фасад открывается внутрь на '+fmt(-angleDeg)+'°. Разверните направление поворота наружу.');
  const local=first.sub(origin);
  return {axisXmm:local.dot(x),axisZmm:local.dot(z),angleDeg};
}

// Сечения обеих плит в XZ. По каждой из четырёх осей считаем сумму
// полупроекций минус расстояние между центрами. Касание не является
// пересечением. Проверка с шагом не более 0,1° включает оба конца хода.
// Она не оценивает рычаги и не доказывает непрерывную кинематику.
function interference(m:PivotMeasurements){
  const dx=m.doorWidthMm/2,dz=m.doorThicknessMm/2;
  const sx=m.supportThicknessMm/2,sz=m.supportDepthMm/2;
  const u=m.doorEdgeXmm+dx-m.axisXmm,v=-dz-m.axisZmm;
  const count=Math.ceil(m.angleDeg*10);
  let largest=epsilon,angle=0;
  for(let i=0;i<=count;i++){
    const degrees=m.angleDeg*i/count;
    const c=Math.cos(degrees*Math.PI/180),s=Math.sin(degrees*Math.PI/180);
    const a=Math.abs(c),b=Math.abs(s);
    const x=m.axisXmm+c*u+s*v+sx;
    const z=m.axisZmm-s*u+c*v-m.supportFrontZmm-sz;
    const overlap=Math.min(
      sx+a*dx+b*dz-Math.abs(x),sz+b*dx+a*dz-Math.abs(z),
      dx+a*sx+b*sz-Math.abs(c*x-s*z),dz+b*sx+a*sz-Math.abs(s*x+c*z),
    );
    if(overlap>largest){largest=overlap;angle=degrees;}
  }
  return largest>epsilon?{angleDeg:mm(angle),overlapMm:mm(largest)}:undefined;
}

function measured(layout:Layout,site:PivotSite,index:number){
  const fail=(reason:string):never=>{throw new StudioJointError(index,reason);};
  const door=surface(layout,site.panel,'фасад',index),support=surface(layout,site.support,'опора',index);
  if(door.panel===support.panel||support.panel.motion)fail('Выберите неподвижную опору отдельно от фасада.');
  const move=door.panel.motion;
  const animation=nativeChild(move?.node,'Anim');
  if(!move||!animation||nativeValue(animation,'AnimType')!==1)
    return fail('У выбранного фасада нет поворота. Задайте вращение двери вокруг стороны навески.');
  if(Math.abs(door.normal.dot(support.normal))>epsilon)fail('Пласти двери и опоры должны быть перпендикулярны.');
  const x=inward(support,door,index),z=inward(door,support,index);
  const y=z.clone().cross(x).normalize();
  if(Math.abs(y.y)<epsilon)fail('У горизонтальной оси нет левой и правой стороны навески.');
  // В студии +X вправо, в выдаче БАЗИСа +X влево. Высота всегда от
  // верхней кромки, в том числе при перевёрнутой локальной оси Y.
  const edge=y.y<0?'left':'right';
  if(edge!==site.edge)fail('По положению опоры сторона навески '+sideName(edge)+', выбрана '+sideName(site.edge)+'.');
  const up=y.clone().multiplyScalar(Math.sign(y.y));
  const [doorLow,doorHigh]=door.range(up),[supportLow,supportHigh]=support.range(up);
  const {fromTopMm}=site;
  const height=doorHigh-fromTopMm;
  if(!Number.isFinite(fromTopMm)||fromTopMm<=0||height<=doorLow)
    fail('Отступ от верха фасада должен быть больше нуля и меньше '+fmt(doorHigh-doorLow)+' мм.');
  if(height<=supportLow||height>=supportHigh)
    fail('На высоте '+fmt(fromTopMm)+' мм от верха двери нет опоры. Её границы от '+
      fmt(doorHigh-supportHigh)+' до '+fmt(doorHigh-supportLow)+' мм.');
  const [left,right]=door.range(x),[,sidePlane]=support.range(x);
  const [front,back]=support.range(z),[,doorPlane]=door.range(z);
  const origin=x.clone().multiplyScalar(sidePlane).addScaledVector(z,doorPlane).addScaledVector(up,height);
  const axis=measureAxis(animation,move.world,origin,x,y,z,index);
  if(axis.axisXmm>=(left+right)/2-sidePlane)
    fail('Ось поворота ближе к противоположной стороне. От выбранного края до оси '+fmt(axis.axisXmm+sidePlane-left)+' мм.');
  const sizes:PivotMeasurements={edge,doorThicknessMm:mm(door.thickness),supportThicknessMm:mm(support.thickness),
    doorEdgeXmm:mm(left-sidePlane),supportFrontZmm:mm(front-doorPlane),
    axisXmm:mm(axis.axisXmm),axisZmm:mm(axis.axisZmm),angleDeg:mm(axis.angleDeg),
    fromTopMm:mm(fromTopMm),fromBottomMm:mm(height-doorLow),doorHeightMm:mm(doorHigh-doorLow),doorWidthMm:mm(right-left),
    supportDepthMm:mm(back-front),fromSupportTopMm:mm(supportHigh-height),fromSupportBottomMm:mm(height-supportLow)};
  const conflict=interference(sizes);
  if(conflict)sizes.sampledInterference=conflict;
  const rotation=new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x,y,z)).normalize().toArray() as Frame['rotation'];
  return {sizes,anchor:{origin:origin.toArray() as Vec3,rotation}};
}

export function pivotMeasurements(layout:Layout,site:PivotSite,index=0):PivotMeasurements{
  return measured(layout,site,index).sizes;
}

export function pivotPlacement(layout:Layout,definition:HardwareDefinition,site:PivotSite,index=0):HardwarePlacement{
  const {sizes:m,anchor}=measured(layout,site,index);
  if(!('pivot' in definition.fit))throw new StudioJointError(index,'Выберите узел для поворотного фасада.');
  const {pivot}=definition.fit;
  function compare(name:string,actual:number,expected:number){
    if(!close(actual,expected))throw new StudioJointError(index,name+' '+fmt(actual)+' мм, по карте '+fmt(expected)+
      ' мм. Разница '+fmt(Math.abs(actual-expected))+' мм. Сверьте геометрию или выберите другое исполнение.');
  }
  compare('Толщина фасада',m.doorThicknessMm,pivot.doorThicknessMm);
  compare('Толщина опоры',m.supportThicknessMm,pivot.supportThicknessMm);
  compare('Положение края фасада от внутренней пласти опоры в проём',m.doorEdgeXmm,pivot.doorEdgeXmm);
  compare('Отступ торца опоры от тыльной пласти двери вглубь',m.supportFrontZmm,pivot.supportFrontZmm);
  const hit=m.sampledInterference;
  if(hit)throw new StudioJointError(index,'При '+fmt(hit.angleDeg)+'° обнаружено пересечение габаритов двери и опоры на '+
    fmt(hit.overlapMm)+' мм. Проверьте зазор и положение оси открывания.');
  const sign=m.edge==='left'?-1:1;
  for(const p of definition.parts){
    if(p.type!==3001)continue;
    for(const [k,h] of p.record.Holes.entries()){
      const [x,y,z]=framePoint(p,[h.X,h.Y,h.Z]);
      const facade=p.targets[k]==='facade';
      const top=(facade?m.fromTopMm:m.fromSupportTopMm)-sign*y;
      const bottom=(facade?m.fromBottomMm:m.fromSupportBottomMm)+sign*y;
      const u=facade?x-m.doorEdgeXmm:z-m.supportFrontZmm;
      const width=facade?m.doorWidthMm:m.supportDepthMm;
      const margin=Math.min(top,bottom,u,width-u)-h.Radius;
      if(margin<=epsilon)throw new StudioJointError(index,'Недостаточно места для сверления Ø'+fmt(h.Radius*2)+' мм на '+
        (facade?'фасаде':'опоре')+'. Запас до края '+fmt(margin)+' мм. Измените отступ или исполнение.');
    }
  }
  return {definition,anchors:{surface:anchor},bindings:{
    fixed:site.support,host:site.support,moving:site.panel,facade:site.panel,
  }};
}
