import type {Vec3} from '../../packages/web-model/src/spec.js';
import {auditBoring,type BoringHole} from './boring-audit.js';
import {dot,epsilon,minus,StudioJointError} from './joint-native-layout.js';

export type ExpectedHole={
  sourceId:string;entry:Vec3;direction:Vec3;depth:number;diameter:number;mode:number;
};
export type ExpectedOwner={index:number;fastId:number;holes:ExpectedHole[]};
type Match=Extract<BoringHole,{status:'matched'}>;

function gap(t:number,depth:number){return Math.max(0,-t,t-depth);}

// В одной плоской панели подтверждённые оси либо параллельны, либо перпендикулярны.
// Для перпендикулярных сверлений учитываем плоские концы цилиндров. Два канала
// одного владельца могут пересекаться по замыслу (чашка и шток).
function conflict(a:Match,b:Match){
  const u=a.direction,v=b.direction,s=minus(b.entry,a.entry);
  const c=dot(u,v),ra=a.diameterMm/2,rb=b.diameterMm/2;
  const x=dot(s,u);
  if(Math.abs(c)>1-1e-8){
    const end=x+c*b.depthMm;
    if(Math.max(x,end)<-epsilon||Math.min(x,end)>a.depthMm+epsilon)return false;
    return Math.hypot(...s.map((t,i)=>t-u[i]*x))<=ra+rb+epsilon;
  }
  if(Math.abs(c)>1e-7)return true;
  const y=-dot(s,v);
  const dx=gap(x,a.depthMm),dy=gap(y,b.depthMm);
  if(dx>rb+epsilon||dy>ra+epsilon)return false;
  const z=Math.hypot(...s.map((t,i)=>t-u[i]*x+v[i]*y));
  return z<=Math.sqrt(Math.max(0,ra*ra-dy*dy))+Math.sqrt(Math.max(0,rb*rb-dx*dx))+epsilon;
}

export function verifyJointBores(b3d:Buffer,expected:Map<number,ExpectedOwner>){
  const audit=auditBoring(b3d);
  const remaining=new Set(expected.keys());
  const byPanel=new Map<number,Match[]>();
  let axes=0,comparisons=0;
  for(const bore of audit.holes){
    const target=expected.get(bore.ownerId);
    if(bore.status!=='matched'){
      const detail=bore.status==='ambiguous'?'на входе несколько панелей':
        bore.status==='outside'?'отверстие не помещается в материал':'не подтверждены контур и глубина сверления';
      throw new StudioJointError(target?.index??0,'Проверьте присадку, '+detail+'.');
    }
    if(target){
      const h=target.holes[bore.holeIndex];
      if(!h||bore.fastId!==target.fastId||bore.sourceId!==h.sourceId||
        Math.hypot(...minus(bore.entry,h.entry))>epsilon||Math.hypot(...minus(bore.direction,h.direction))>epsilon||
        Math.abs(bore.depthMm-h.depth)>epsilon||Math.abs(bore.diameterMm-h.diameter)>epsilon||bore.drillMode!==h.mode)
        throw new StudioJointError(target.index,'Ось из записанного файла не совпала с панелью или картой отверстий.');
      // Учитываем кромку в ведомости входов наравне с другими узлами.
      // Для примерки сохраняем ось по карте. Технологию и глубину сверления
      // после облицовки из одной толщины ленты вывести нельзя.
      if(bore.holeIndex===target.holes.length-1)remaining.delete(bore.ownerId);
      axes++;
    }
    const items=byPanel.get(bore.panelId)??[];
    for(const other of items){
      const previous=expected.get(other.ownerId);
      if(other.ownerId===bore.ownerId||!target&&!previous)continue;
      const index=Math.max(target?.index??0,previous?.index??0);
      if(++comparisons>2_000_000)throw new StudioJointError(index,'Не удалось завершить сверку всех каналов.');
      if(conflict(bore,other)){
        const where=target&&previous?' со стыком '+(Math.min(target.index,previous.index)+1):' с уже установленным крепежом';
        throw new StudioJointError(index,'Пересечение отверстий'+where+'. Измените схему или расположение креплений.');
      }
    }
    items.push(bore);
    byPanel.set(bore.panelId,items);
  }
  if(audit.coverage!=='checked'||remaining.size)
    throw new StudioJointError(expected.get(remaining.values().next().value??-1)?.index??0,
      'Не подтверждены все адресаты присадки в сборке. Проверьте исходные отверстия и выбранные панели.');
  return axes;
}
