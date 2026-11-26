import { rotateY, yawMatrix } from '@bazis/geometry';
import type { KitchenOverview, KitchenRun } from './kitchen-layout.js';

type BankPlan=KitchenOverview['plans'][number];
type Cabinet=KitchenRun['modules'][number];
export type KitchenStackPosition={tallRunId:string;lowerRunId:string;fromCornerFraction:number};
const mm=(n:number)=>Math.round(n*10)/10;
const length=(cabinets:readonly Cabinet[])=>cabinets.reduce((sum,cabinet)=>sum+cabinet.width,0);
const sections=(cabinet:Cabinet)=>cabinet.zones??[cabinet];
const canResize=(cabinet:Cabinet)=>sections(cabinet).every(item=>
  ['doors','open','appliance'].includes(item.kind)&&!item.drawers&&!item.handle&&item.front!=='glass'&&
  (!item.equipment||item.equipment.kind==='coffee-machine'&&item.equipment.width===undefined));

function limits(cabinet:Cabinet){
  if(!canResize(cabinet))return [cabinet.width,cabinet.width] as const;
  const actualUnits=sections(cabinet);
  const capacity=actualUnits.some(item=>item.equipment?.kind==='coffee-machine')?445:230;
  const min=Math.max(capacity,Math.max(...actualUnits.map(item=>(item.doors??1)*180)),cabinet.width*.66);
  return [Math.min(cabinet.width,min),cabinet.width*1.42] as const;
}

function bounds(cabinets:readonly Cabinet[]){
  return cabinets.reduce(([lo,hi],cabinet)=>{
    const [min,max]=limits(cabinet);return [lo+min,hi+max];
  },[0,0]);
}

function fitLengths(cabinets:readonly Cabinet[],wanted:number){
  const delta=wanted-length(cabinets),direction=Math.sign(delta);
  if(Math.abs(delta)<.06)return [...cabinets];
  const capacities=cabinets.map(cabinet=>{
    const [min,max]=limits(cabinet);
    return direction>0?max-cabinet.width:cabinet.width-min;
  });
  const capacity=capacities.reduce((sum,value)=>sum+value,0);
  if(capacity+.051<Math.abs(delta))return;
  const result=cabinets.map((cabinet,i)=>({...cabinet,width:mm(cabinet.width+delta*capacities[i]/capacity)}));
  const adjustable=capacities.indexOf(Math.max(...capacities));
  result[adjustable].width=mm(result[adjustable].width+wanted-length(result));
  return result;
}

function cornerAccessPenalty(cabinets:readonly Cabinet[],nearStart:boolean,cutoff:number,height:number){
  let start=0;
  let blocked=0;
  for(const cabinet of nearStart?cabinets:[...cabinets].reverse()){
    let base=0;
    for(const section of sections(cabinet)){
      if(start<cutoff&&base<height&&(section.kind==='pullout'||section.equipment?.slideOut))blocked++;
      base+=section.height??height;
    }
    start+=cabinet.width;
  }
  return blocked*1600;
}

/** Locate a physically identified pair without resizing its own cabinet or the other signed mechanisms. */
export function kitchenApplianceStackPlacements(input:KitchenRun,tall:BankPlan,lower:BankPlan,fromCornerFraction:number):KitchenRun[] {
  const total=length(input.modules);
  if(!Number.isFinite(fromCornerFraction)||fromCornerFraction<.08||fromCornerFraction>.92||
    (tall.yaw-lower.yaw)%180===0||!lower.length||!lower.depth)return [];
  const pairs=input.modules.filter(cabinet=>{
    const types=sections(cabinet).map(section=>section.equipment?.kind);
    return types.filter(kind=>kind==='oven').length===1&&types.filter(kind=>kind==='compact-device'||kind==='microwave').length===1;
  });
  if(pairs.length!==1)return [];
  const [pair]=pairs,rest=input.modules.filter(cabinet=>cabinet!==pair);
  const inTall=rotateY([1,0,0],yawMatrix(tall.yaw));
  const lowerMid=rotateY([lower.length/2,0,lower.depth/2],yawMatrix(lower.yaw))
    .map((value,i)=>value+lower.origin[i]-tall.origin[i]);
  const joins=lowerMid[0]*inTall[0]+lowerMid[2]*inTall[2];
  const nearStart=Math.abs(joins)<Math.abs(total-joins);
  const axis=nearStart?fromCornerFraction:1-fromCornerFraction;
  const glassFitting=30;
  const wanted=mm(glassFitting+axis*(total-2*glassFitting)-pair.width/2);
  const free=Math.max(180,lower.depth+28);
  const storage=rest.flatMap((cabinet,i)=>canResize(cabinet)?[i]:[]);
  const orders=[rest,...storage.flatMap(from=>{
    const retained=rest.filter((_,i)=>i!==from);
    return rest.flatMap((_,to)=>to===from?[]:[[...retained.slice(0,to),rest[from],...retained.slice(to)]]);
  }),...storage.flatMap(from=>storage.filter(to=>to>from).map(to=>rest.map((cabinet,i)=>i===from?rest[to]:i===to?rest[from]:cabinet)))];
  const candidates=new Map<string,{modules:Cabinet[];cost:number}>();
  for(const order of orders)for(let i=0;i<=order.length;i++){
    const originalBefore=order.slice(0,i),originalAfter=order.slice(i);
    const [minBefore,maxBefore]=bounds(originalBefore),[minAfter,maxAfter]=bounds(originalAfter);
    const min=Math.max(minBefore,total-pair.width-maxAfter),max=Math.min(maxBefore,total-pair.width-minAfter);
    if(min>max+.051)continue;
    const reached=mm(Math.max(min,Math.min(max,wanted))),error=Math.abs(reached-wanted);
    if(error>(total-2*glassFitting)*.024)continue;
    const before=fitLengths(originalBefore,reached),after=fitLengths(originalAfter,mm(total-reached-pair.width));
    if(!before||!after)continue;
    const result=[...before,pair,...after];
    const widthCost=Math.abs(length(originalBefore)-reached)+Math.abs(length(originalAfter)-(total-reached-pair.width));
    const orderCost=Math.abs(input.modules.indexOf(pair)-i)*15+(order===rest?0:100);
    const risk=cornerAccessPenalty(result,nearStart,free,(lower.height??900)+lower.origin[1]-tall.origin[1]);
    const key=result.map(cabinet=>cabinet.id+':'+cabinet.width).join('|');
    const cost=widthCost+orderCost+risk+error*7;
    if(!candidates.has(key)||candidates.get(key)!.cost>cost)candidates.set(key,{modules:result,cost});
  }
  return [...candidates.values()].sort((a,b)=>a.cost-b.cost).map(({modules})=>({...input,modules}));
}
