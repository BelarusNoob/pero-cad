import type {RunnerCard} from '../library/runner-catalog.js';
import {inspectDrawer,type DrawerSelection} from './drawer.js';
import type {Snapshot} from './workspace.js';
import {geometryFor} from './geometry.js';
import {runnerLayout,runnerTargets} from './runner-layout.js';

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

function rectangular(p:Part,k:number,segments:Part['segments']=p.segments){
  const {min,max}=p.bounds;
  if(!normal(p,k)||p.thickness===null||Math.abs(max[k]-min[k]-p.thickness)>eps||
     p.cuts.length||segments.length!==4)return false;
  // Контур уже в мировых осях. Проверяем четыре разные стороны одной пласти
  // независимо от порядка участков, направления обхода и назначения кромок.
  const u=(k+1)%3,v=(k+2)%3;
  const first=segments[0];
  if(first.type!=='line')return false;
  const plane=first.start[k];
  if(Math.min(Math.abs(plane-min[k]),Math.abs(plane-max[k]))>eps)return false;
  const sides=new Set<number>();
  for(const segment of segments){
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
// Только у неподвижного задника проёмы допустимы вне его опор. Проверяем
// окружности в мировой плоскости исходного контура. TFurnCut не является
// контуром и по-прежнему требует отдельного подтверждения в rectangular.
function backOutline(back:Part,fixed:Part[]){
  const outer=back.segments.filter(s=>s.type!=='circle');
  if(!rectangular(back,2,outer)||outer[0].type!=='line')return false;
  const plane=outer[0].start[2];
  const circles=back.segments.flatMap(s=>s.type==='circle'?[s]:[]);
  if(!circles.length)return true;
  const {min,max}=back.bounds;
  // У вкладного задника боковины опираются на торцы, у накладного — на
  // полосы пласти. Учитываем также торцы крышки и дна, если они подходят
  // к этой пласти. Проекцию берём только в месте фактического примыкания.
  const rests=fixed.filter(p=>p!==back&&
    (Math.abs(p.bounds.max[2]-min[2])<=eps||Math.abs(p.bounds.min[2]-max[2])<=eps)&&
    overlaps(p.bounds,0,min[0],max[0])&&overlaps(p.bounds,1,min[1],max[1]));
  for(const [i,{center:[x,y,z],radius}] of circles.entries()){
    if(![x,y,z,radius].every(Number.isFinite)||radius<=eps||Math.abs(z-plane)>eps||
       Math.min(x-min[0],max[0]-x,y-min[1],max[1]-y)<=radius+eps)return false;
    for(let j=0;j<i;j++){
      const other=circles[j];
      if(Math.hypot(x-other.center[0],y-other.center[1])<=radius+other.radius+eps)return false;
    }
    for(const {bounds:{min:a,max:b}} of rests){
      const dx=Math.max(0,a[0]-x,x-b[0]),dy=Math.max(0,a[1]-y,y-b[1]);
      if(Math.hypot(dx,dy)<=radius+eps)return false;
    }
  }
  return true;
}

function openingBounds(parts:Part[],left:Bounds,right:Bounds,facade:Bounds){
  const front=left.min[2],x=left.max[0],end=right.min[0];
  const middle=(facade.min[1]+facade.max[1])/2;
  const decks=parts.filter(p=>normal(p,1)&&spans(p.bounds,0,x,end)&&spans(p.bounds,2,front,front));
  const below=Math.max(...decks.map(p=>p.bounds.max[1]).filter(y=>y<=middle));
  const above=Math.min(...decks.map(p=>p.bounds.min[1]).filter(y=>y>=middle));
  if(!Number.isFinite(below)||!Number.isFinite(above))return;
  return {leftX:x,rightX:end,frontZ:front,bottomY:below,topY:above,
    facadeBottomY:facade.min[1],facadeTopY:facade.max[1]};
}

// Примыкание проверяется в файле двумя способами. Контуры и нормали подтверждают
// полную ширину опирания, пары в отчёте сеток — наличие обеих площадок контакта.
function backPlacementOf(left:Part,right:Part,back:Part,low:number,high:number,
  moving:Set<string>,report:ReturnType<typeof geometryFor>){
  const a=left.bounds,b=right.bounds,c=back.bounds;
  if(!rectangular(left,0)||!rectangular(right,0)||
     report.coverage!=='checked'||report.contacts?.coverage!=='checked'||
     [left,right,back].some(p=>moving.has(p.id)||!spans(p.bounds,1,low,high))||
     report.findings.some(f=>f.partIds.includes(back.id)))return 'unconfirmed';
  const pairs=report.contacts.pairs;
  const touch=(axis:'x'|'z')=>[left,right].every(p=>pairs.some(pair=>pair.axis===axis&&
    pair.partIds.includes(p.id)&&pair.partIds.includes(back.id)&&pair.areaMm2>0&&Math.abs(pair.gapMm)<=eps));
  if(Math.abs(c.min[0]-a.max[0])<=eps&&Math.abs(c.max[0]-b.min[0])<=eps&&
     [a,b].every(box=>spans(box,2,c.min[2],c.max[2]))&&touch('x'))return 'inset';
  if([a,b].every(box=>Math.abs(box.max[2]-c.min[2])<=eps)&&
     spans(c,0,a.min[0],b.max[0])&&touch('z'))return 'overlay';
  return 'unconfirmed';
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

function relevantChecks(report:ReturnType<typeof geometryFor>,ids:Set<string>,motionId:string|undefined,unknowns:string[]){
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
  const opening=l&&r&&facade?openingBounds(fixed,l.bounds,r.bounds,facade.bounds):undefined;
  const h=box.heightMm??drawer.parts.leftSide!.heightMm;
  const target=opening&&template.facadeInsetMm!==undefined
    ?runnerTargets({...template,facadeInsetMm:template.facadeInsetMm},{...opening,wallHeight:h}):undefined;
  const interval=target&&{low:target.workingBottomY,high:target.workingTopY};
  if(drawer.missingRoles.length)unknowns.push('Не определены детали '+drawer.missingRoles.map(k=>roleNames[k]).join(', ')+'.');
  if(!drawer.slide)unknowns.push('Не подтверждено движение ящика.');
  else if(!drawer.slide.alongFront)unknowns.push('Выдвижение не направлено вдоль оси −Z.');
  if(!interval)unknowns.push('Не определены рабочие границы сверху и снизу по фасаду и корпусу.');
  if(template.facadeInsetMm===undefined)unknowns.push('В паспорте не указан запас у краёв фасада.');
  if(drawer.opening.widthMm===null)unknowns.push('Не подтверждено общее сечение проёма.');
  if(!snapshot.artifact.readback.complete)unknowns.push('Часть параметров B3D не прочитана.');
  if(box.bottom!=='insetRear')unknowns.push('Положение дна для этого паспорта нужно проверить отдельно.');
  if(selection.front)unknowns.push('Паспорт не описывает установку с дополнительной передней стенкой.');
  const targets:[Part|undefined,number][]=[[l,0],[r,0],[left,0],[right,0],[back,2],[facade,2],[floor,1],[rear,2]];
  const bandedPanelIds=[...new Set(targets.flatMap(([p])=>p?.edges.length?[p.id]:[]))];
  const width=drawer.opening.widthMm;
  const matching=slides.find(s=>s.id===drawer.slide?.id);
  const own=new Set(matching?.movingIds??Object.values(selection));
  const geometry=geometryFor(snapshot.artifact);
  const review=relevantChecks(geometry,new Set([...own,...Object.values(selection)]),matching?.id,unknowns);
  const circularOpenings=back?.segments.filter(s=>s.type==='circle').length??0;
  const backShape=!!back&&backOutline(back,fixed);
  const backPlacement=l&&r&&back&&interval&&backShape
    ?backPlacementOf(l,r,back,interval.low,interval.high,moving,geometry):'unconfirmed';
  const backReady=backShape&&(!circularOpenings||backPlacement!=='unconfirmed');
  for(const [p,axis] of targets)if(p&&!(p===back?backReady:rectangular(p,axis)))
    unknowns.push(p===back&&circularOpenings
      ?'Проверьте круглые проёмы задника «'+p.id+'», его торцы и примыкание к опорам.'
      :'Проверьте контур, обработку и монтажную плоскость детали «'+p.id+'».');
  const backSupport=l&&r&&back?{thicknessMm:back.thickness,circularOpenings,
    leftBeyondMm:mm(l.bounds.max[2]-back.bounds.max[2]),
    rightBeyondMm:mm(r.bounds.max[2]-back.bounds.max[2])}:undefined;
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
  const y=target?.parts.leftSide.min[1]??null;
  let independentOpening=false;
  if(l&&r&&interval){
    const from=l.bounds.max[0],to=r.bounds.min[0],front=l.bounds.min[2];
    const coversBack=back&&spans(back.bounds,0,from,to)&&spans(back.bounds,1,interval.low,interval.high);
    if(back&&!coversBack)unknowns.push('Задняя стенка не перекрывает рабочую зону.');
    if(facade&&!spans(facade.bounds,0,from,to))unknowns.push('Фасад не перекрывает проём.');
    const supports=[l,r].every(p=>spans(p.bounds,1,interval.low,interval.high));
    if(!supports)unknowns.push('Опоры не перекрывают рабочую высоту.');
    const ambiguous=fixed.some(p=>p!==l&&p!==r&&overlaps(p.bounds,1,interval.low,interval.high)&&
        overlaps(p.bounds,2,front,front-template.meshMinZ)&&
        (Math.abs(p.bounds.max[0]-from)<=eps||Math.abs(p.bounds.min[0]-to)<=eps));
    if(ambiguous)unknowns.push('Возможны другие опоры в зоне установки.');
    // У ошибочно смещённого короба нет общего сечения с корпусом. Координаты
    // для исправления можно вывести отдельно из неподвижных граней.
    independentOpening=!!(sameFront&&from<to&&supports&&!ambiguous&&back&&coversBack&&
      rectangular(l,0)&&rectangular(r,0)&&backReady);
    if(width===null&&independentOpening)
      unknowns.push('Проверьте положение короба относительно опор. Предложенные координаты рассчитаны по корпусу.');
  }
  // Запас над стенкой должен оставаться свободным и под плитой, утопленной относительно фасада.
  const canMeasure=width!==null||independentOpening;
  const depthFor=(height:number)=>sameFront&&back&&y!==null&&canMeasure
    ?freeDepth(parts,own,l!,r!,back,y+template.meshMinY,y+Math.max(height,template.meshMaxY)+template.reservedAboveWallMm):null;
  const available=depthFor(h);
  const depth=available?.depth??null;
  const w=target&&canMeasure?mm(target.parts.rightSide.max[0]-target.parts.leftSide.min[0]):null;
  const inner=target&&canMeasure?mm(target.parts.bottom.max[0]-target.parts.bottom.min[0]):null;

  const z=target?.parts.leftSide.min[2]??null;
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
  const rearZ=target?.parts.rear.max[2]??null;
  const bottomY=target?.parts.bottom.min[1]??null;
  const leftX=target?.parts.bottom.min[0]??null;
  const heightLimit=target?.maxWallHeight??null;
  let layout=opening&&depth!==null?
    runnerLayout(template,{...opening,backZ:opening.frontZ+depth,wallHeight:h}):undefined;
  if(layout&&!layout.ok&&box.bottom==='insetRear'){
    blockers.push(...layout.blockers);
    // Предложение другой высоты не меняет ни фактические замеры, ни отказ.
    // Перепроверяем глубину в полосе нового борта, включая утопленные полки.
    if(opening&&target&&box.heightMm===undefined&&
      (h<target.minWallHeight-eps||h>target.maxWallHeight+eps)){
      const clearance=depthFor(target.maxWallHeight);
      if(clearance)layout=runnerLayout(template,{...opening,backZ:opening.frontZ+clearance.depth});
    }
  }else if(!layout&&width!==null&&width<=template.minWidthExclusiveMm+eps)
    blockers.push('Ширина проёма должна превышать '+template.minWidthExclusiveMm+' мм.');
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
  // Для вкладного задника требуется полное опирание по толщине. Более
  // глубокие боковины допустимы, фактическое заглубление остаётся в backSupport.
  const extension=backPlacement==='inset'?back!.thickness!:0;
  const required={
    supportThicknessMm:[...template.supportThicknessMm],facadeThicknessMm:template.facadeThicknessMm,
    leftRearExtensionMm:extension,rightRearExtensionMm:extension,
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
    minWallHeightMm:target?.minWallHeight??template.meshMaxY,maxWallHeightMm:heightLimit,
    bottomBottomYMm:bottomY,boxFrontZMm:z===null?null:mm(z),
    boxRearZMm:rearZ,travelMm:box.travelMm,
  };
  // Совпадающие имена полей означают замер и соответствующий ему размер по паспорту.
  for(const field of Object.keys(actual) as (keyof typeof actual)[]){
    if(backPlacement==='inset'&&(field==='leftRearExtensionMm'||field==='rightRearExtensionMm'))continue;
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
  if(circularOpenings&&backReady)
    notes.push('Круглые проёмы задника не задевают опоры. Наличие подвесов, их крепление и допустимую нагрузку нужно проверить отдельно.');
  if(backPlacement==='inset')
    notes.push('Вкладной задник корпуса примыкает к обеим опорам по толщине. Узел отличается от образца. Крепление задника требует отдельной проверки.');
  if(backPlacement==='unconfirmed'&&backSupport)
    notes.push('Не подтверждено полное опирание задника на обе боковины. Проверьте его крепление к боковинам или другим панелям.');
  if(differences.some(d=>d.field==='travelMm'))
    notes.push('Проверка движения текущего ящика не распространяется на новый ход. Проверьте траектории после пересчёта.');
  if(differences.some(d=>d.field==='leftRearExtensionMm'||d.field==='rightRearExtensionMm'))
    notes.push('Задние торцы опор отличаются от узла в образце. Проверьте примыкание к заднику перед изменением корпуса.');
  return {revisionId:snapshot.id,maker:template.maker,article:template.article,nominalMm:template.nominalMm,
    actual,required,differences,blockers,unknowns,review,notes,status,bandedPanelIds,backPlacement,backSupport,layout,
    releaseAllowed:false,drillingVerified:false};
}
