import type {Vec3} from '../../packages/web-model/src/spec.js';
import type {RunnerCard} from '../library/runner-catalog.js';

export type RunnerOpening={
  leftX:number;rightX:number;frontZ:number;backZ:number;bottomY:number;topY:number;
  facadeBottomY:number;facadeTopY:number;wallHeight?:number;
};
type Part={min:Vec3;max:Vec3};
export type RunnerTargets={
  parts:{leftSide:Part;rightSide:Part;bottom:Part;rear:Part};
  facade:{frontZ:number;backZ:number};workingBottomY:number;workingTopY:number;
  minWallHeight:number;maxWallHeight:number;wallHeight:number;wallHeightProposed:boolean;
  travel:number;delta:Vec3;
};
export type RunnerLayout=({ok:true}&RunnerTargets|{ok:false;minWallHeight?:number;maxWallHeight?:number})&
  {blockers:string[];releaseAllowed:false};
type Card=Omit<RunnerCard,'facadeInsetMm'>&{facadeInsetMm?:number};

const eps=1e-6; // Только погрешность преобразования координат в B3D.
const mm=(v:number)=>Math.round(v*1e6)/1e6;
const point=(x:number,y:number,z:number):Vec3=>[mm(x),mm(y),mm(z)];

/** Геометрические цели до проверки глубины. Нужны для поиска препятствий
 * на высоте короба в assessRunner. Это не заключение о совместимости. */
export function runnerTargets(card:RunnerCard,input:Omit<RunnerOpening,'backZ'>&{backZ?:number}):RunnerTargets{
  const {box,facadeInsetMm}=card;
  const workingBottomY=mm(Math.max(input.bottomY,input.facadeBottomY+facadeInsetMm));
  const workingTopY=mm(Math.min(input.topY,input.facadeTopY-facadeInsetMm));
  const y=mm(workingBottomY+card.baseOffsetYMm);
  const maxWallHeight=mm(workingTopY-y-card.reservedAboveWallMm);
  const minWallHeight=mm(Math.max(card.meshMaxY,box.riseMm+box.bottomMm));
  const wallHeight=box.heightMm??input.wallHeight??maxWallHeight;
  const wallHeightProposed=box.heightMm===undefined&&input.wallHeight===undefined;
  const left=input.leftX+box.gapMm,right=input.rightX-box.gapMm;
  const innerLeft=left+box.wallMm,innerRight=right-box.wallMm;
  const z=input.frontZ-card.facadeOffsetZMm,end=z+box.depthMm;
  const rearFront=end-box.wallMm,floor=y+box.riseMm,top=y+wallHeight;
  return {workingBottomY,workingTopY,minWallHeight,maxWallHeight,wallHeight,wallHeightProposed,
    facade:{frontZ:mm(z-card.facadeThicknessMm),backZ:mm(z)},
    parts:{
      leftSide:{min:point(left,y,z),max:point(innerLeft,top,end)},
      rightSide:{min:point(innerRight,y,z),max:point(right,top,end)},
      bottom:{min:point(innerLeft,floor,z),max:point(innerRight,floor+box.bottomMm,rearFront)},
      rear:{min:point(innerLeft,floor,rearFront),max:point(innerRight,top,end)},
    },
    travel:box.travelMm,delta:[0,0,-box.travelMm]};
}

function failed(...blockers:string[]):RunnerLayout{
  return {ok:false,blockers,releaseAllowed:false};
}

/** X вправо, Y вверх, Z от фасада в глубину. backZ — ближайшая граница
 * обеих опор, задней стенки и других препятствий в рабочем сечении. */
export function runnerLayout(card:Card,input:RunnerOpening):RunnerLayout{
  const {box,facadeInsetMm}=card;
  if(facadeInsetMm===undefined)return failed('В паспорте не указан запас у краёв фасада.');
  if(!box||box.bottom!=='insetRear')return failed('В паспорте не подтверждена схема дна с вкладной задней стенкой.');
  const positive=[card.physicalDepthMm,card.facadeThicknessMm,box.depthMm,box.wallMm,box.bottomMm,box.travelMm];
  const nonnegative=[card.minWidthExclusiveMm,facadeInsetMm,card.reservedAboveWallMm,box.riseMm,box.gapMm];
  if(!positive.every(n=>Number.isFinite(n)&&n>eps)||!nonnegative.every(n=>Number.isFinite(n)&&n>=0)||
     ![card.baseOffsetYMm,card.facadeOffsetZMm,card.meshMinY,card.meshMaxY,card.meshMinZ].every(Number.isFinite)||
     card.meshMaxY<=card.meshMinY||card.meshMinZ>=0||box.heightMm!==undefined&&!Number.isFinite(box.heightMm))
    return failed('Неполные или противоречивые размеры в паспорте направляющих.');
  const {leftX,rightX,frontZ,backZ,bottomY,topY,facadeBottomY,facadeTopY,wallHeight}=input;
  if(![leftX,rightX,frontZ,backZ,bottomY,topY,facadeBottomY,facadeTopY].every(Number.isFinite)||
     wallHeight!==undefined&&!Number.isFinite(wallHeight))
    return failed('Укажите числовые координаты проёма и фасада в миллиметрах.');
  if(rightX<=leftX||backZ<=frontZ||topY<=bottomY||facadeTopY<=facadeBottomY)
    return failed('Проверьте границы проёма и фасада. Ширина, глубина и высота должны быть положительными.');

  const target=runnerTargets({...card,facadeInsetMm},input);
  const {minWallHeight,maxWallHeight,parts}=target;
  const blockers:string[]=[];
  const width=mm(rightX-leftX),depth=mm(backZ-frontZ);
  const requiredDepth=mm(Math.max(card.physicalDepthMm,-card.meshMinZ,box.depthMm-card.facadeOffsetZMm));
  if(![width,depth,requiredDepth,target.workingBottomY,target.workingTopY,minWallHeight,maxWallHeight,
       target.facade.frontZ,target.facade.backZ].every(Number.isFinite))
    return failed('Координаты слишком велики для точного расчёта в миллиметрах.');
  if(width<=card.minWidthExclusiveMm+eps)
    blockers.push('Ширина проёма '+width+' мм должна превышать '+card.minWidthExclusiveMm+' мм.');
  if(depth+eps<requiredDepth)
    blockers.push('До конца опоры или препятствия '+depth+' мм. Нужно не менее '+requiredDepth+' мм.');
  if(parts.bottom.max[0]-parts.bottom.min[0]<=eps)
    blockers.push('После вычета зазоров и двух боковин нет места по ширине для дна и задней стенки.');
  if(parts.bottom.max[2]-parts.bottom.min[2]<=eps||parts.leftSide.max[2]<=frontZ+eps)
    blockers.push('Проверьте глубину короба, толщину задней стенки и отступ фасада.');
  if(card.baseOffsetYMm+Math.min(0,card.meshMinY)<-eps)
    blockers.push('Нижняя часть профиля или борта выходит за рабочий проём.');
  if(maxWallHeight+eps<minWallHeight)
    blockers.push('Недостаточно высоты с учётом отступов фасада и запаса над профилем. Для борта нужно от '+minWallHeight+' мм, доступно '+maxWallHeight+' мм.');
  else if(target.wallHeight<minWallHeight-eps||target.wallHeight>maxWallHeight+eps)
    blockers.push('Высота борта '+target.wallHeight+' мм вне допустимого диапазона от '+minWallHeight+' до '+maxWallHeight+' мм.');
  if(box.heightMm!==undefined&&wallHeight!==undefined&&Math.abs(wallHeight-box.heightMm)>eps)
    blockers.push('Для выбранной направляющей нужна заданная паспортом высота борта '+box.heightMm+' мм.');
  if(!blockers.length&&Object.values(parts).some(({min,max})=>
    min.some((n,k)=>!Number.isFinite(max[k]-n)||max[k]-n<=eps)))
    return failed('Не удалось получить положительные размеры всех деталей короба.');
  if(blockers.length)return {ok:false,blockers,releaseAllowed:false,
    ...(maxWallHeight+eps>=minWallHeight&&{minWallHeight,maxWallHeight})};
  return {ok:true,...target,blockers,releaseAllowed:false};
}
