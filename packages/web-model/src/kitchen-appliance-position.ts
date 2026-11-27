import { rotateY, yawMatrix } from '@bazis/geometry';
import { kitchenRunDefaults, type KitchenOverview, type KitchenRun } from './kitchen-layout.js';
import { material } from './spec.js';

type BankPlan=KitchenOverview['plans'][number];
type Cabinet=KitchenRun['modules'][number];
export type KitchenNichePosition={widthFraction:number;topBelowGlazing:number};
export type KitchenStackPosition={tallRunId:string;lowerRunId:string;fromCornerFraction:number;niche?:KitchenNichePosition;bottomBelowGlazing?:number};
const mm=(n:number)=>Math.round(n*10)/10;
const length=(cabinets:readonly Cabinet[])=>cabinets.reduce((sum,cabinet)=>sum+cabinet.width,0);
const sections=(cabinet:Cabinet)=>cabinet.zones??[cabinet];
const canResize=(cabinet:Cabinet)=>sections(cabinet).every(item=>
  ['doors','open','appliance'].includes(item.kind)&&!item.drawers&&!item.handle&&item.front!=='glass'&&
  (!item.equipment||item.equipment.kind==='coffee-machine'&&item.equipment.width===undefined));

function limits(cabinet:Cabinet,lockedId?:string){
  if(cabinet.id===lockedId||!canResize(cabinet))return [cabinet.width,cabinet.width] as const;
  const actualUnits=sections(cabinet);
  const capacity=actualUnits.some(item=>item.equipment?.kind==='coffee-machine')?445:230;
  const min=Math.max(capacity,Math.max(...actualUnits.map(item=>(item.doors??1)*180)),cabinet.width*.66);
  return [Math.min(cabinet.width,min),cabinet.width*1.42] as const;
}

function bounds(cabinets:readonly Cabinet[],lockedId?:string){
  return cabinets.reduce(([lo,hi],cabinet)=>{
    const [min,max]=limits(cabinet,lockedId);return [lo+min,hi+max];
  },[0,0]);
}

function fitLengths(cabinets:readonly Cabinet[],wanted:number,lockedId?:string){
  const delta=wanted-length(cabinets),direction=Math.sign(delta);
  if(Math.abs(delta)<.06)return [...cabinets];
  const capacities=cabinets.map(cabinet=>{
    const [min,max]=limits(cabinet,lockedId);
    return direction>0?max-cabinet.width:cabinet.width-min;
  });
  const capacity=capacities.reduce((sum,value)=>sum+value,0);
  if(capacity+.051<Math.abs(delta))return;
  const result=cabinets.map((cabinet,i)=>({...cabinet,width:mm(cabinet.width+delta*capacities[i]/capacity)}));
  const adjustable=capacities.indexOf(Math.max(...capacities));
  result[adjustable].width=mm(result[adjustable].width+wanted-length(result));
  return result;
}

function nearStartOfBank(tall:BankPlan,lower:BankPlan,total:number){
  const inTall=rotateY([1,0,0],yawMatrix(tall.yaw));
  const lowerMid=rotateY([(lower.length??0)/2,0,(lower.depth??0)/2],yawMatrix(lower.yaw))
    .map((value,i)=>value+lower.origin[i]-tall.origin[i]);
  const joined=lowerMid[0]*inTall[0]+lowerMid[2]*inTall[2];
  return Math.abs(joined)<Math.abs(total-joined);
}

/** A physically observed open bay gets its own clear aperture below a short working upper door. */
export function placeKitchenCornerNiche(row:KitchenRun,tall:BankPlan,lower:BankPlan,upper:BankPlan,niche:KitchenNichePosition){
  const total=length(row.modules),fullHeight=tall.height??2250;
  const base=mm((lower.height??900)+lower.origin[1]-tall.origin[1]+6);
  const top=mm(fullHeight-niche.topBelowGlazing*(upper.height??450));
  if(niche.widthFraction<.10||niche.widthFraction>.36||base<330||top-base<220||fullHeight-top<270)return;
  let width=mm(total*niche.widthFraction);
  const cornerClearance=(lower.depth??620)+16;
  if(cornerClearance-width>0&&cornerClearance-width<=55)width=cornerClearance;
  const possible=row.modules.filter(cabinet=>canResize(cabinet)&&!cabinet.zones&&!cabinet.equipment&&
    cabinet.front!=='lift'&&cabinet.shelves===undefined);
  let owner=possible.sort((a,b)=>Math.abs(a.width-width)-Math.abs(b.width-width))[0];
  const ids=new Set(row.modules.map(cabinet=>cabinet.id));
  const id=(label:string)=>{
    let value=label;
    for(let n=2;ids.has(value);n++)value=label+'-'+n;
    ids.add(value);return value;
  };
  const retained=row.modules.filter(cabinet=>cabinet!==owner),rest=owner?mm(owner.width-width):0;
  if(owner&&rest>=230){
    retained.push({...owner,id:id('photo-niche-storage'),name:'Пенал с глухим хранением у ниши',kind:'doors',width:rest,
      zones:undefined,doors:1,front:'slab',shelves:1});
  }
  let fitted=owner&&width>=316?fitLengths(retained,mm(total-width)):undefined;
  if(!fitted){
    // A topology observation can omit the opaque field beside an actually visible opening.
    const support=Math.max(320,Math.ceil(((lower.depth??620)-width+90)/50)*50);
    width=Math.max(330,mm((total+support)*niche.widthFraction/(1-niche.widthFraction)));
    if(cornerClearance-width>0&&cornerClearance-width<=55)width=cornerClearance;
    owner={id:id('photo-corner-niche'),name:'Пенал с видимой нишей',kind:'open',width};
    fitted=[...row.modules,{id:id('photo-niche-storage'),name:'Глухое поле между нишей и приборами',kind:'doors',
      width:support,doors:1,shelves:1,front:'slab'}];
  }
  const cabinet:Cabinet={...owner,kind:'open',width,height:fullHeight,doors:undefined,shelves:undefined,front:undefined,zones:[
    {id:'corner-low',name:'Глухая зона под нишей',kind:'doors',height:base,doors:1,front:'slab',shelves:0},
    {id:'corner-niche',name:'Открытая ниша у края пеналов',kind:'open',height:mm(top-base),shelves:0},
    {id:'corner-upper',name:'Короткий верхний фасад над нишей',kind:'doors',height:mm(fullHeight-top),doors:1,front:'slab',shelves:1},
  ]};
  const near=nearStartOfBank(tall,lower,total);
  return {row:{...row,modules:near?[cabinet,...fitted]:[...fitted,cabinet]},lockedId:cabinet.id};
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

/** Move the actual pair inside an estimated column above a verified closed lower field. */
export function fitKitchenStackElevation(row:KitchenRun,tall:BankPlan,upper:BankPlan,bottomBelowGlazing:number|undefined) {
  if(bottomBelowGlazing===undefined||!tall.height||!upper.height||bottomBelowGlazing<1||bottomBelowGlazing>4.5)return row;
  const plain=(zone:NonNullable<Cabinet['zones']>[number])=>zone.kind==='doors'&&zone.front!=='glass'&&zone.front!=='lift'&&
    !zone.equipment&&!zone.drawers&&!zone.drawerBox&&!zone.hardware?.length&&!zone.hanging;
  const matches=row.modules.filter(cabinet=>cabinet.zones?.some(zone=>zone.equipment?.kind==='oven')&&
    cabinet.zones.some(zone=>zone.equipment?.kind==='compact-device'||zone.equipment?.kind==='microwave'));
  if(matches.length!==1)return row;
  const [host]=matches,zones=host.zones!;
  const oven=zones.findIndex(zone=>zone.equipment?.kind==='oven'),low=zones[oven],high=zones[oven+1];
  if(oven!==0||!high||high.equipment?.kind!=='compact-device'&&high.equipment?.kind!=='microwave'||zones.slice(2).some(zone=>!plain(zone)))return row;
  const height=host.height??tall.height;
  const board=low.finishes?.boardMaterial??host.finishes?.boardMaterial??row.finishes?.boardMaterial??'board-light-laminate-18';
  const stock=material(board).thickness, plinth=row.plinth??kitchenRunDefaults.tall.plinth;
  const lower=mm(tall.height-bottomBelowGlazing*upper.height-stock);
  const above=mm(height-lower-low.height-high.height+plinth);
  const far=zones.slice(2),under=far.find(zone=>/(?:ниша|отсек)\p{L}*(?:\s*\/\s*отсек)?\s+под\s+техник/iu.test(zone.name));
  const retained=far.filter(zone=>zone!==under);
  const MIN_FIELD=140;
  if(lower<plinth+MIN_FIELD||above<Math.max(1,retained.length)*MIN_FIELD||zones.length>=8)return row;
  const used=new Set(zones.map(zone=>zone.id));
  const newId=(base:string)=>{let id=base;for(let n=2;used.has(id);n++)id=base+'-'+n;return id;};
  const lowerDoor=under?{...under,height:lower}:{id:newId('case-below'),name:'Глухое поле под приборами',
    height:lower,kind:'doors' as const,doors:1,front:'slab' as const};
  const aboveDoors=retained.length?retained.map(zone=>({...zone,height:mm(MIN_FIELD+(above-retained.length*MIN_FIELD)*zone.height/lengthOfZones(retained))})):
    [{id:newId('case-above'),name:'Глухое поле над приборами',height:above,kind:'doors' as const,doors:1,front:'slab' as const}];
  const next=[lowerDoor,{...low,height:low.height-plinth},high,...aboveDoors];
  if(next[1].height<100||next.length>8)return row;
  next[next.length-1].height=mm(next[next.length-1].height+height-lengthOfZones(next));
  return {...row,modules:row.modules.map(cabinet=>cabinet===host?{...host,zones:next}:cabinet)};
}

function lengthOfZones(zones:readonly {height:number}[]) {
  return zones.reduce((sum,zone)=>sum+zone.height,0);
}

/** Locate a physically identified pair without resizing its own cabinet or the other signed mechanisms. */
export function kitchenApplianceStackPlacements(input:KitchenRun,tall:BankPlan,lower:BankPlan,fromCornerFraction:number,lockedId?:string):KitchenRun[] {
  const total=length(input.modules);
  if(!Number.isFinite(fromCornerFraction)||fromCornerFraction<.08||fromCornerFraction>.92||
    (tall.yaw-lower.yaw)%180===0||!lower.length||!lower.depth)return [];
  const pairs=input.modules.filter(cabinet=>{
    const types=sections(cabinet).map(section=>section.equipment?.kind);
    return types.filter(kind=>kind==='oven').length===1&&types.filter(kind=>kind==='compact-device'||kind==='microwave').length===1;
  });
  if(pairs.length!==1)return [];
  const [pair]=pairs,rest=input.modules.filter(cabinet=>cabinet!==pair);
  const nearStart=nearStartOfBank(tall,lower,total);
  const axis=nearStart?fromCornerFraction:1-fromCornerFraction;
  // The observed position is measured across the exterior front, not across a
  // guessed opening inside its frame. It constrains the whole bank datum.
  const wanted=mm(axis*total-pair.width/2), tolerance=total*.024;
  const free=Math.max(180,lower.depth+28);
  const storage=rest.flatMap((cabinet,i)=>cabinet.id!==lockedId&&canResize(cabinet)?[i]:[]);
  const orders=[rest,...storage.flatMap(from=>{
    const retained=rest.filter((_,i)=>i!==from);
    return rest.flatMap((_,to)=>to===from?[]:[[...retained.slice(0,to),rest[from],...retained.slice(to)]]);
  }),...storage.flatMap(from=>storage.filter(to=>to>from).map(to=>rest.map((cabinet,i)=>i===from?rest[to]:i===to?rest[from]:cabinet)))];
  const candidates=new Map<string,{modules:Cabinet[];cost:number}>();
  for(const order of orders)for(let i=0;i<=order.length;i++){
    const originalBefore=order.slice(0,i),originalAfter=order.slice(i);
    const [minBefore,maxBefore]=bounds(originalBefore,lockedId),[minAfter,maxAfter]=bounds(originalAfter,lockedId);
    const min=Math.max(minBefore,total-pair.width-maxAfter,wanted-tolerance),
      max=Math.min(maxBefore,total-pair.width-minAfter,wanted+tolerance);
    if(min>max+.051)continue;
    // A position on either side of the closest fit can keep a neighbouring
    // slide clear. Keep each feasible fitting for actual motion validation.
    for(const reached of new Set([mm(Math.max(min,Math.min(max,wanted))),mm(min),mm(max)])){
      const before=fitLengths(originalBefore,reached,lockedId),after=fitLengths(originalAfter,mm(total-reached-pair.width),lockedId);
      if(!before||!after)continue;
      const result=[...before,pair,...after];
      if(lockedId&&result[nearStart?0:result.length-1].id!==lockedId)continue;
      const widthCost=Math.abs(length(originalBefore)-reached)+Math.abs(length(originalAfter)-(total-reached-pair.width));
      const orderCost=Math.abs(input.modules.indexOf(pair)-i)*15+(order===rest?0:100);
      const risk=cornerAccessPenalty(result,nearStart,free,(lower.height??900)+lower.origin[1]-tall.origin[1]);
      const key=result.map(cabinet=>cabinet.id+':'+cabinet.width).join('|');
      const cost=widthCost+orderCost+risk+Math.abs(reached-wanted)*7;
      if(!candidates.has(key)||candidates.get(key)!.cost>cost)candidates.set(key,{modules:result,cost});
    }
  }
  return [...candidates.values()].sort((a,b)=>a.cost-b.cost).map(({modules})=>({...input,modules}));
}
