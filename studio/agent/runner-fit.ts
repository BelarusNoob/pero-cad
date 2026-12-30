import type {RunnerCard} from '../library/runner-catalog.js';
import {inspectDrawer,type DrawerSelection} from './drawer.js';
import type {Snapshot} from './workspace.js';
import {geometryFor} from './geometry.js';

type Part=Snapshot['artifact']['readback']['parts'][number];
type Bounds=Part['bounds'];
type Difference={field:string;actualMm:number;expectedMm:number};
const eps=1e-6; // Только погрешность преобразования координат, не допуск на монтаж.
const mm=(value:number)=>Math.round(value*1e6)/1e6||0;
const spans=(b:Bounds,k:number,lo:number,hi:number)=>b.min[k]<=lo+eps&&b.max[k]>=hi-eps;
const overlaps=(b:Bounds,k:number,lo:number,hi:number)=>b.min[k]<hi-eps&&b.max[k]>lo+eps;
const normal=(p:Part,axis:number)=>!p.bend&&!p.turned&&Math.abs(Math.abs(p.worldMatrixColumnMajor[8+axis])-1)<1e-8;
const roleNames:Record<keyof DrawerSelection,string>={
  leftSide:'левая боковина',rightSide:'правая боковина',bottom:'дно',rear:'задник короба',facade:'фасад',
  leftSupport:'левая опора',rightSupport:'правая опора',backSupport:'задняя стенка корпуса',front:'передняя стенка',
};

function rectangular(p:Part,k:number){
  const {min,max}=p.bounds;
  if(!normal(p,k)||p.thickness===null||Math.abs(max[k]-min[k]-p.thickness)>eps||
     p.cuts.length||p.segments.length!==4)return false;
  // Контур уже в мировых осях. Проверяем четыре разные стороны одной пласти
  // независимо от порядка участков, направления обхода и назначения кромок.
  const u=(k+1)%3,v=(k+2)%3;
  const first=p.segments[0];
  if(first.type!=='line')return false;
  const plane=first.start[k];
  if(Math.min(Math.abs(plane-min[k]),Math.abs(plane-max[k]))>eps)return false;
  const sides=new Set<number>();
  for(const segment of p.segments){
    if(segment.type!=='line')return false;
    const {start:a,end:b}=segment;
    const along=Math.abs(a[u]-b[u])>eps?u:v;
    const across=along===u?v:u;
    if(Math.abs(a[k]-plane)>eps||Math.abs(b[k]-plane)>eps||
       Math.abs(a[across]-b[across])>eps||Math.abs(a[along]-b[along])<=eps||
       Math.abs(Math.min(a[along],b[along])-min[along])>eps||
       Math.abs(Math.max(a[along],b[along])-max[along])>eps)return false;
    if(Math.abs(a[across]-min[across])<=eps)sides.add(across);
    else if(Math.abs(a[across]-max[across])<=eps)sides.add(across+3);
    else return false;
  }
  return sides.size===4;
}
function workingInterval(parts:Part[],left:Bounds,right:Bounds,facade:Bounds,inset:number){
  const front=left.min[2],x=left.max[0],end=right.min[0];
  const middle=(facade.min[1]+facade.max[1])/2;
  const decks=parts.filter(p=>normal(p,1)&&spans(p.bounds,0,x,end)&&spans(p.bounds,2,front,front));
  const below=Math.max(...decks.map(p=>p.bounds.max[1]).filter(y=>y<=middle));
  const above=Math.min(...decks.map(p=>p.bounds.min[1]).filter(y=>y>=middle));
  return {low:Math.max(below,facade.min[1]+inset),high:Math.min(above,facade.max[1]-inset),
    confirmed:Number.isFinite(below)&&Number.isFinite(above)};
}

// Ищем препятствие в закрытом виде, включая нижнюю часть механизма и боковые зазоры.
// Учитываем и другие выдвижные группы. Свою исключаем только по реальному движению.
function freeDepth(parts:Part[],own:Set<string>,left:Part,right:Part,back:Part,low:number,high:number){
  const front=left.bounds.min[2],x=left.bounds.max[0],end=right.bounds.min[0];
  let rear=Math.min(back.bounds.min[2],left.bounds.max[2],right.bounds.max[2]);
  let obstacleId:string|null=null;
  for(const p of parts){
    const b=p.bounds;
    if(own.has(p.id)||p===left||p===right||p===back||!overlaps(b,0,x,end)||!overlaps(b,1,low,high))continue;
    if(b.max[2]>front+eps&&b.min[2]<rear-eps){
      rear=b.min[2];
      obstacleId=p.id;
    }
  }
  return {depth:mm(Math.max(0,rear-front)),obstacleId};
}

function relevantChecks(snapshot:Snapshot,ids:Set<string>,motionId:string|undefined,unknowns:string[]){
  const report=geometryFor(snapshot.artifact);
  const related=({partIds}:{partIds:string[]})=>partIds.some(id=>ids.has(id));
  const closed=report.findings.filter(related);
  const motion=report.motion?.findings.filter(f=>f.motionId===motionId||related(f))??[];
  if(closed.length||motion.length)
    unknowns.push('Проверьте пересечения ящика и опор по сетке B3D. У кривых поверхностей возможны погрешности.');
  if(report.coverage!=='checked'||report.contacts?.coverage!=='checked')
    unknowns.push('Пересечения или стыки в закрытом виде проверены не полностью.');
  if(report.motion?.coverage!=='checked'||!report.motion.motions.some(m=>m.id===motionId))
    unknowns.push('Проверка хода выбранного ящика неполна.');
  return {
    closed:{total:closed.length,findings:closed.slice(0,6)},
    motion:{total:motion.length,findings:motion.slice(0,6)},
  };
}

/** Сверка текущей редакции с паспортом без изменения программы, B3D и согласованных размеров.
 * В студии +Z направлено от зрителя в корпус. Координаты привязки измеряются от торца опор.
 */
export function assessRunner(snapshot:Snapshot,selection:DrawerSelection,
  template:Omit<RunnerCard,'facadeInsetMm'> & {facadeInsetMm?:number}){
  const drawer=inspectDrawer(snapshot,selection);
  const {parts,slides,rotations}=snapshot.artifact.readback;
  const byId=new Map(parts.map(p=>[p.id,p]));
  const part=(id:string|undefined)=>id?byId.get(id):undefined;
  const left=part(selection.leftSide)!,right=part(selection.rightSide)!;
  const l=part(selection.leftSupport),r=part(selection.rightSupport),back=part(selection.backSupport);
  const facade=part(selection.facade),floor=part(selection.bottom),rear=part(selection.rear);
  const moving=new Set([...slides,...rotations].flatMap(m=>m.movingIds));
  const fixed=parts.filter(p=>!moving.has(p.id));
  const {box}=template;
  const differences:Difference[]=[],blockers:string[]=[],unknowns:string[]=[];
  const interval=l&&r&&facade&&template.facadeInsetMm!==undefined
    ?workingInterval(fixed,l.bounds,r.bounds,facade.bounds,template.facadeInsetMm):null;
  if(drawer.missingRoles.length)unknowns.push('Не определены детали '+drawer.missingRoles.map(k=>roleNames[k]).join(', ')+'.');
  if(!drawer.slide)unknowns.push('Не подтверждено движение ящика.');
  else if(!drawer.slide.alongFront)unknowns.push('Выдвижение не направлено вдоль оси −Z.');
  if(!interval?.confirmed)unknowns.push('Не определены рабочие границы сверху и снизу по фасаду и корпусу.');
  if(template.facadeInsetMm===undefined)unknowns.push('В паспорте не указан запас у краёв фасада.');
  if(drawer.opening.widthMm===null)unknowns.push('Не подтверждено общее сечение проёма.');
  if(!snapshot.artifact.readback.complete)unknowns.push('Часть параметров B3D не прочитана.');
  if(box.bottom!=='insetRear')unknowns.push('Положение дна для этого паспорта нужно проверить отдельно.');
  if(selection.front)unknowns.push('Паспорт не описывает установку с дополнительной передней стенкой.');
  const targets:[Part|undefined,number][]=[[l,0],[r,0],[left,0],[right,0],[back,2],[facade,2],[floor,1],[rear,2]];
  const bandedPanelIds=[...new Set(targets.flatMap(([p])=>p?.edges.length?[p.id]:[]))];
  for(const [p,axis] of targets)if(p&&!rectangular(p,axis))
    unknowns.push('Проверьте контур, обработку и монтажную плоскость детали «'+p.id+'».');
  const width=drawer.opening.widthMm;
  const h=box.heightMm??drawer.parts.leftSide!.heightMm;
  const matching=slides.find(s=>s.id===drawer.slide?.id);
  const own=new Set(matching?.movingIds??Object.values(selection));
  const review=relevantChecks(snapshot,new Set([...own,...Object.values(selection)]),matching?.id,unknowns);
  if(facade&&matching){
    const members=new Set(Object.values(selection));
    for(const id of own){
      const extra=part(id);
      // Ручки и накладки целиком перед лицевой стороной не изменяют габарит короба.
      if(!members.has(id)&&(!extra||extra.bounds.max[2]>facade.bounds.min[2]+eps))
        unknowns.push('Не определена роль подвижной детали «'+id+'» внутри короба.');
    }
  }
  const sameFront=l&&r&&Math.abs(l.bounds.min[2]-r.bounds.min[2])<=eps;
  if(l&&r&&!sameFront)blockers.push('Передние торцы опор не совпадают.');
  const y=interval?interval.low+template.baseOffsetYMm:null;
  if(l&&r&&interval){
    const from=l.bounds.max[0],to=r.bounds.min[0],front=l.bounds.min[2];
    if(back&&(!spans(back.bounds,0,from,to)||!spans(back.bounds,1,interval.low,interval.high)))
      unknowns.push('Задняя стенка не перекрывает рабочую зону.');
    if(facade&&!spans(facade.bounds,0,from,to))unknowns.push('Фасад не перекрывает проём.');
    if(![l,r].every(p=>spans(p.bounds,1,interval.low,interval.high)))
      unknowns.push('Опоры не перекрывают рабочую высоту.');
    if(fixed.some(p=>p!==l&&p!==r&&overlaps(p.bounds,1,interval.low,interval.high)&&
        overlaps(p.bounds,2,front,front-template.meshMinZ)&&
        (Math.abs(p.bounds.max[0]-from)<=eps||Math.abs(p.bounds.min[0]-to)<=eps)))
      unknowns.push('Возможны другие опоры в зоне установки.');
  }
  // Запас над стенкой должен оставаться свободным и под плитой, утопленной относительно фасада.
  const available=sameFront&&back&&y!==null&&width!==null
    ?freeDepth(parts,own,l!,r!,back,y+template.meshMinY,y+Math.max(h,template.meshMaxY)+template.reservedAboveWallMm):null;
  const depth=available?.depth??null;
  const w=width===null?null:mm(width-2*box.gapMm);
  const inner=w===null?null:mm(w-2*box.wallMm);

  const z=l?l.bounds.min[2]-template.facadeOffsetZMm:null;
  if(l&&r&&sameFront&&z!==null&&y!==null&&facade){
    // Габаритная проверка от передних торцов внутрь корпуса не видит
    // пространство между внутренней плоскостью фасада и самими торцами.
    const start=Math.min(z,facade.bounds.max[2]);
    const obstruction=parts.find(p=>!own.has(p.id)&&p!==l&&p!==r&&
      overlaps(p.bounds,0,l.bounds.max[0],r.bounds.min[0])&&
      overlaps(p.bounds,1,y+template.meshMinY,y+Math.max(h,template.meshMaxY)+template.reservedAboveWallMm)&&
      overlaps(p.bounds,2,start,l.bounds.min[2]));
    if(obstruction)unknowns.push('Проверьте деталь «'+obstruction.id+'» в зазоре между фасадом и опорами.');
  }
  const rearZ=z===null?null:mm(z+box.depthMm);
  const bottomY=y===null?null:mm(y+box.riseMm);
  const leftX=l?mm(l.bounds.max[0]+box.gapMm+box.wallMm):null;
  const heightLimit=interval&&y!==null?mm(interval.high-y-template.reservedAboveWallMm):null;
  if(width!==null&&width<=template.minWidthExclusiveMm+eps)
    blockers.push('Ширина проёма должна превышать '+template.minWidthExclusiveMm+' мм.');
  if(depth!==null&&depth+eps<template.physicalDepthMm)
    blockers.push('До препятствия '+depth+' мм. Нужно не менее '+template.physicalDepthMm+' мм.');
  if(interval&&y!==null&&heightLimit!==null){
    if(y+template.meshMinY<interval.low-eps||heightLimit<template.meshMaxY-eps)
      blockers.push('Направляющие выходят за рабочие границы по высоте.');
    if(h<template.meshMaxY-eps||h>heightLimit+eps)
      blockers.push('Высота боковины не соответствует границам установки.');
  }
  for(const support of [l,r])if(support?.thickness!=null&&
      !template.supportThicknessMm.some(value=>Math.abs(value-support.thickness!)<=eps))
    blockers.push('Толщина опоры «'+support.id+'» вне проверенных вариантов.');

  const actual={
    leftSupportMm:l?.thickness??null,rightSupportMm:r?.thickness??null,
    leftSupportFrontZMm:l?mm(l.bounds.min[2]):null,rightSupportFrontZMm:r?mm(r.bounds.min[2]):null,
    leftRearExtensionMm:l&&back?mm(l.bounds.max[2]-back.bounds.min[2]):null,
    rightRearExtensionMm:r&&back?mm(r.bounds.max[2]-back.bounds.min[2]):null,
    facadeThicknessMm:facade?.thickness??null,
    rightFacadeOffsetMm:r&&facade?mm(r.bounds.min[2]-facade.bounds.max[2]):null,
    leftWallMm:left.thickness,rightWallMm:right.thickness,
    leftHeightMm:drawer.parts.leftSide!.heightMm,rightHeightMm:drawer.parts.rightSide!.heightMm,
    leftDepthMm:drawer.parts.leftSide!.depthMm,rightDepthMm:drawer.parts.rightSide!.depthMm,
    leftFrontZMm:mm(left.bounds.min[2]),rightFrontZMm:mm(right.bounds.min[2]),
    bottomMm:floor?.thickness??null,bottomDepthMm:drawer.parts.bottom?.depthMm??null,
    bottomWidthMm:drawer.parts.bottom?.widthMm??null,bottomLeftXMm:floor?mm(floor.bounds.min[0]):null,
    bottomBottomYMm:floor?mm(floor.bounds.min[1]):null,bottomFrontZMm:floor?mm(floor.bounds.min[2]):null,
    rearMm:rear?.thickness??null,rearWidthMm:drawer.parts.rear?.widthMm??null,
    rearLeftXMm:rear?mm(rear.bounds.min[0]):null,rearBottomYMm:rear?mm(rear.bounds.min[1]):null,
    rearTopYMm:rear?mm(rear.bounds.max[1]):null,rearBackZMm:rear?mm(rear.bounds.max[2]):null,
    openingWidthMm:width,freeDepthMm:depth,obstacleId:available?.obstacleId??null,boxWidthMm:drawer.box.widthMm,
    leftGapMm:width!==null&&l?mm(left.bounds.min[0]-l.bounds.max[0]):null,
    rightGapMm:width!==null&&r?mm(r.bounds.min[0]-right.bounds.max[0]):null,
    leftWallBottomYMm:mm(left.bounds.min[1]),rightWallBottomYMm:mm(right.bounds.min[1]),
    facadeOffsetMm:l&&facade?mm(l.bounds.min[2]-facade.bounds.max[2]):null,travelMm:drawer.slide?.travelMm??null,
  };
  const required={
    supportThicknessMm:[...template.supportThicknessMm],facadeThicknessMm:template.facadeThicknessMm,
    leftRearExtensionMm:0,rightRearExtensionMm:0,
    facadeOffsetMm:template.facadeOffsetZMm,rightFacadeOffsetMm:template.facadeOffsetZMm,
    leftWallMm:box.wallMm,rightWallMm:box.wallMm,leftHeightMm:h,rightHeightMm:h,
    leftDepthMm:box.depthMm,rightDepthMm:box.depthMm,leftGapMm:box.gapMm,rightGapMm:box.gapMm,
    leftFrontZMm:z===null?null:mm(z),rightFrontZMm:z===null?null:mm(z),
    leftWallBottomYMm:y===null?null:mm(y),rightWallBottomYMm:y===null?null:mm(y),
    bottomMm:box.bottomMm,bottom:box.bottom,riseMm:box.riseMm,bottomLeftXMm:leftX,bottomFrontZMm:z===null?null:mm(z),
    rearMm:box.wallMm,rearLeftXMm:leftX,rearBottomYMm:bottomY,rearTopYMm:y===null?null:mm(y+h),rearBackZMm:rearZ,
    minDepthMm:template.physicalDepthMm,minWidthExclusiveMm:template.minWidthExclusiveMm,
    boxWidthMm:w,bottomWidthMm:inner,rearWidthMm:inner,bottomDepthMm:mm(box.depthMm-box.wallMm),
    wallBottomYMm:y===null?null:mm(y),
    workingBottomYMm:interval?mm(interval.low):null,workingTopYMm:interval?mm(interval.high):null,
    minWallHeightMm:template.meshMaxY,maxWallHeightMm:heightLimit,
    bottomBottomYMm:bottomY,boxFrontZMm:z===null?null:mm(z),
    boxRearZMm:rearZ,travelMm:box.travelMm,
  };
  // Совпадающие имена полей означают замер и соответствующий ему размер по паспорту.
  for(const field of Object.keys(actual) as (keyof typeof actual)[]){
    const actualMm=actual[field];
    const expectedMm:unknown=Reflect.get(required,field);
    if(typeof actualMm==='number'&&typeof expectedMm==='number'&&Math.abs(actualMm-expectedMm)>eps)
      differences.push({field,actualMm,expectedMm});
  }
  const status=blockers.length?'blocked':unknowns.length?'incomplete':differences.length?'change':'candidate';
  const notes=[
    'Размеры по паспорту предназначены для примерки. Не меняйте согласованные параметры без подтверждения.',
    ...(template.notes??['Проверьте присадку, способ монтажа и регулировки по документации этого артикула.']),
  ];
  if(bandedPanelIds.length)
    notes.push('Размеры и зазоры проверены по номинальному контуру B3D. Для деталей с кромкой из bandedPanelIds уточните технологию обработки и проверьте итоговые размеры и зазоры после облицовки.');
  if(differences.some(d=>d.field==='travelMm'))
    notes.push('Проверка движения текущего ящика не распространяется на новый ход. Проверьте траектории после пересчёта.');
  if(differences.some(d=>d.field==='leftRearExtensionMm'||d.field==='rightRearExtensionMm'))
    notes.push('Задние торцы опор отличаются от узла в образце. Проверьте примыкание к заднику перед изменением корпуса.');
  return {revisionId:snapshot.id,maker:template.maker,article:template.article,nominalMm:template.nominalMm,
    actual,required,differences,blockers,unknowns,review,notes,status,bandedPanelIds,
    releaseAllowed:false,drillingVerified:false};
}
