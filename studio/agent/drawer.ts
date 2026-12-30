import type {Snapshot} from './workspace.js';
import {geometryFor} from './geometry.js';

export type DrawerSelection={
  leftSide:string;rightSide:string;bottom?:string;rear?:string;front?:string;facade?:string;
  leftSupport?:string;rightSupport?:string;backSupport?:string;
};

type Role=keyof DrawerSelection;
type Part=Snapshot['artifact']['readback']['parts'][number];
type Bounds=Part['bounds'];
const mm=(v:number)=>Math.round(v*1000)/1000 || 0;
const size=(part:Bounds)=>({
  widthMm:mm(part.max[0]-part.min[0]),heightMm:mm(part.max[1]-part.min[1]),depthMm:mm(part.max[2]-part.min[2]),
});
const boxRoles:Role[]=['leftSide','rightSide','bottom','rear','front'];
const housing:Role[]=['leftSupport','rightSupport','backSupport'];
const roles:Role[]=[...boxRoles,'facade',...housing];

function envelope(parts:Part[]){
  const min:Bounds['min']=[Infinity,Infinity,Infinity],max:Bounds['max']=[-Infinity,-Infinity,-Infinity];
  for(const {bounds} of parts)for(let k=0;k<3;k++){
    min[k]=Math.min(min[k],bounds.min[k]);
    max[k]=Math.max(max[k],bounds.max[k]);
  }
  return {min,max};
}

function sharedSpan(bounds:Bounds[],axis:number){
  return Math.min(...bounds.map(b=>b.max[axis]))-Math.max(...bounds.map(b=>b.min[axis]));
}

// Боковой зазор — расстояние между габаритами, а не утверждение, что механизм встанет.
// Без общей зоны по высоте и глубине сравнивать выбранные опоры с коробом нельзя.
function opening(body:Bounds,selected:Partial<Record<Role,Part>>,notes:string[],axial:boolean){
  const {leftSupport:l,rightSupport:r,backSupport:back}=selected;
  const fits=(support:Part|undefined,wall:Bounds,axes:number[])=>support && axial &&
    axes.every(axis=>sharedSpan([support.bounds,wall],axis)>1e-6);
  const sides=[selected.leftSide!.bounds,selected.rightSide!.bounds];
  const a=fits(l,sides[0],[1,2])?l?.bounds:undefined;
  const b=fits(r,sides[1],[1,2])?r?.bounds:undefined;
  const c=fits(back,body,[0,1])?back?.bounds:undefined;
  if(axial && (l&&!a || r&&!b || back&&!c))
    notes.push('Одна из опор не перекрывает габарит короба. Проверьте выбранные детали.');
  // Дно и стенка спереди могут соединить габариты двух разнесённых бортов.
  // Для пары направляющих нужна одна и та же зона у всех четырёх стенок.
  const walls=a&&b?[a,b,...sides]:sides;
  const overlap=[1,2].every(axis=>sharedSpan(walls,axis)>1e-6);
  if(!overlap)notes.push('У выбранных стенок нет общей зоны по высоте или глубине.');
  const leftGapMm=a?mm(body.min[0]-a.max[0]):null;
  const rightGapMm=b?mm(b.min[0]-body.max[0]):null;
  const rearGapMm=c?mm(c.min[2]-body.max[2]):null;
  if([leftGapMm,rightGapMm,rearGapMm].some(g=>g!==null&&g<0))
    notes.push('Габарит короба выходит за пределы проёма. Проверьте выбор опор и пересечения деталей.');
  return {
    widthMm:a&&b&&overlap?mm(b.min[0]-a.max[0]):null,
    leftGapMm,rightGapMm,rearGapMm,
    commonDepthMm:a&&b&&overlap?mm(sharedSpan(walls,2)):null,
    commonHeightMm:a&&b&&overlap?mm(sharedSpan(walls,1)):null,
  };
}

function connections(artifact:Snapshot['artifact'],selected:Partial<Record<Role,Part>>,notes:string[]){
  const {contacts,findings}=geometryFor(artifact);
  const joints=[];
  const front=selected.front?'front':'facade';
  const inspect=(first:Role,second:Role)=>{
    const a=selected[first],b=selected[second];
    if(!a||!b)return;
    const matches=({partIds}:{partIds:string[]})=>partIds.includes(a.id)&&partIds.includes(b.id);
    const contact=contacts?.pairs.find(matches);
    const collision=findings.find(matches);
    const gap=Math.hypot(...[0,1,2].map(k=>Math.max(0,-sharedSpan([a.bounds,b.bounds],k))));
    const status=gap>1e-6?'gap':collision?'overlap':contact?'contact':'unknown';
    return {roles:[first,second],status,areaMm2:contact?mm(contact.areaMm2):null,
      gapMm:status==='gap'?mm(gap):status==='contact'?0:null,
      volumeMm3:collision?collision.volumeMm3:undefined};
  };
  const links:[Role,Role][]=[['bottom',front],['bottom','rear'],['front','facade']];
  for(const side of ['leftSide','rightSide'] as const)links.push(['bottom',side],['rear',side],[front,side]);
  for(const [a,b] of links){
    const joint=inspect(a,b);
    if(joint)joints.push(joint);
  }
  if(joints.some(j=>j.status==='gap'))notes.push('Возможен зазор в стыке. Приведено минимальное расстояние между габаритами.');
  if(joints.some(j=>j.status==='overlap'))notes.push('Обнаружено возможное пересечение деталей по сетке B3D.');
  if(joints.some(j=>j.status==='unknown'))notes.push('Плоское примыкание подтверждено не везде. Проверьте профили, пазы и неплоские стыки.');
  return joints;
}

/** Роли выбирает проектировщик. Все размеры и оси — после обратного чтения B3D,
 * в системе студии (+X вправо, +Y вверх, фасад обращён к −Z).
 */
export function inspectDrawer(snapshot:Snapshot,input:DrawerSelection){
  const {artifact}=snapshot;
  const {parts,slides,rotations}=artifact.readback;
  const byId=new Map(parts.map(p=>[p.id,p]));
  if(byId.size!==parts.length)throw Error('Идентификаторы деталей сборки повторяются.');
  const selected:Partial<Record<Role,Part>>={};
  const ids=new Set<string>();
  for(const role of roles){
    const id=input[role];
    if(id===undefined)continue;
    const part=byId.get(id);
    if(!part)throw Error('В текущей редакции нет детали для роли '+role+'.');
    if(ids.has(id))throw Error('Деталь повторяется в разных ролях. Укажите роль один раз.');
    ids.add(id);
    selected[role]=part;
  }
  const {leftSide:left,rightSide:right,bottom}=selected;
  if(!left||!right)throw Error('Укажите обе боковины ящика.');
  if(left.bounds.min[0]>=right.bounds.min[0])throw Error('Выберите боковины слева направо по оси X.');
  const body=envelope(boxRoles.flatMap(role=>selected[role]??[]));
  const slide=slides.find(s=>s.movingIds.includes(left.id));
  for(const role of roles){
    const part=selected[role];
    if(!part)continue;
    const groups=[...slides,...rotations].filter(g=>g.movingIds.includes(part.id));
    if(housing.includes(role)){
      if(groups.length)throw Error('Для измерения проёма нужны неподвижные детали корпуса.');
    }else if(slide?groups.length!==1||groups[0]!==slide:groups.length>0){
      throw Error('Выберите детали одного ящика с общим движением.');
    }
  }
  // Измеряем толщину по самой плите, а не по габариту X. Скруглённая
  // опора может оказаться выдавленной деталью с вертикальной осью.
  const info=(p:Part)=>({
    id:p.id,...size(p.bounds),thicknessMm:p.thickness===null?null:mm(p.thickness),
    normalToX:!p.turned&&!p.bend&&Math.abs(Math.abs(p.worldMatrixColumnMajor[8])-1)<1e-8,
    cutCount:p.cuts.length,
  });
  const dimensions:Partial<Record<Role,ReturnType<typeof info>>>={};
  for(const role of roles){
    const part=selected[role];
    if(part)dimensions[role]=info(part);
  }
  const missingRoles=roles.filter(role=>!selected[role] && role!=='front');
  const notes:string[]=[];
  if(missingRoles.length)notes.push('Размеры относятся только к выбранным деталям. Неуказанные роли могут отсутствовать в конструкции.');
  const axial=!slide || (Math.abs(slide.delta[0])<1e-6&&Math.abs(slide.delta[1])<1e-6&&slide.delta[2]<0);
  if(!slide)notes.push('Совместного выдвижения в файле нет.');
  if([left,right,selected.leftSupport,selected.rightSupport].some(p=>p&&!info(p).normalToX))
    notes.push('Зазоры определены по габаритам. У одной из боковин или опор не подтверждена монтажная плоскость YZ.');
  if(!axial)notes.push('Движение не направлено вперёд вдоль оси −Z. Зазоры для направляющих не рассчитаны.');
  const joints=connections(artifact,selected,notes);
  const aperture=opening(body,selected,notes,axial);
  notes.push('Анимация и геометрия выборок не подтверждают механизм, крепление и присадку. Сверьте монтаж и ход с паспортом направляющих.');
  return {
    id:snapshot.id,parts:dimensions,missingRoles,notes,
    box:{...size(body),innerWidthMm:mm(right.bounds.min[0]-left.bounds.max[0])},
    opening:aperture,
    slide:slide?{id:slide.id,travelMm:mm(Math.hypot(...slide.delta)),alongFront:axial,
      delta:slide.delta.map(mm),memberCount:slide.movingIds.length}:null,
    bottom:bottom?{thicknessMm:bottom.thickness,
      riseFromLeftMm:mm(bottom.bounds.min[1]-left.bounds.min[1]),
      riseFromRightMm:mm(bottom.bounds.min[1]-right.bounds.min[1])}:null,
    joints,
    assembly:{runnerVerified:false,drillingVerified:false},
  };
}
