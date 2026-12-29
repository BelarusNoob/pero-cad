import { Quaternion, Vector3 } from 'three';
import type { KernelScene } from './runtime/result.js';

type Panel = KernelScene['panels'][number];
type XYZ = Panel['min'];
type UV = [number, number];
type Frame = NonNullable<Panel['frame']>;
const negative = (value:number) => value === 0 ? 0 : -value;
const direction = ([x,y,z]:XYZ):XYZ => [negative(x),y,z];

// Отражаем одновременно мировой X и локальный U, сохраняя правый базис.
// Для плиты начало новой рамки находится на прежнем правом краю.
// У тела вращения начало на оси, поэтому смещение не требуется.
function reflectFrame(frame:Pick<Frame,'rotation'|'origin'>,sum:number,width=0) {
  const [x,y,z,w] = frame.rotation;
  const edge = new Vector3(width,0,0).applyQuaternion(new Quaternion(x,y,z,w).normalize());
  const [a,b,c] = frame.origin;
  frame.origin = [sum-(a+edge.x),b+edge.y,c+edge.z];
  frame.rotation = [x,negative(y),negative(z),w];
}

function reflectPanel(panel:Panel,sum:number) {
  if(panel.plane==='yz') {
    // Здесь X определяет толщину. Локальные U и V остаются прежними.
    panel.holes=panel.holes.map(h=>({...h,face:h.face==='min'?'max':'min'}));
    return;
  }
  const {frame,bend}=panel;
  let width = frame?.width ?? (panel.max[0]-panel.min[0]);
  if(frame)reflectFrame(frame,sum,width);
  if(bend){
    // Дуга всегда идёт от +X к +Z, поэтому прежний конец становится началом.
    width=bend.outerRadius * Math.PI * bend.arcDegrees / 180;
    bend.center=[sum-bend.center[0],bend.center[1]];
    bend.startDegrees=180-bend.arcDegrees-bend.startDegrees;
  }
  const flip = ([u,v]:UV):UV=>[width-u,v];
  panel.holes=panel.holes.map(h=>({...h,center:flip(h.center)}));
  // Номер сегмента важен для кромки. Порядок обхода здесь не переупорядочиваем.
  for(const ring of panel.contours??[])for(const s of ring){
    if(s.type!=='circle'){
      s.start=flip(s.start);
      s.end=flip(s.end);
    }
    if(s.type!=='line')s.center=flip(s.center);
    if(s.type==='arc')s.clockwise=!s.clockwise;
  }
}

/** При взгляде со стороны фасада (−Z) у БАЗИСа и студии противоположные направления X. */
export function nativeFrame(scene:KernelScene):KernelScene {
  // Одинаковые детали могут ссылаться на один контур в памяти. Клонируем
  // отдельно, чтобы отражение второй детали не вернуло первую в исходный вид.
  const {panels,solids,groups,...metadata}=scene;
  const result:KernelScene={...structuredClone(metadata),panels:panels.map(p=>structuredClone(p))};
  if(solids)result.solids=solids.map(s=>structuredClone(s));
  if(groups)result.groups=groups.map(g=>structuredClone(g));
  const parts=[...result.panels,...result.solids??[]];
  let low=Infinity,high=-Infinity;
  for(const part of parts){
    low=Math.min(low,part.min[0]);
    high=Math.max(high,part.max[0]);
  }
  const sum=low+high;
  const point=([x,y,z]:XYZ):XYZ=>[sum-x,y,z];
  for(const part of parts){
    if('geometry' in part)reflectFrame(part.frame,sum);
    else reflectPanel(part,sum);
    const [x,y,z]=part.min;
    part.min=[sum-part.max[0],y,z];
    part.max=[sum-x,part.max[1],part.max[2]];
  }
  for(const {linearMotion,rotationMotion} of result.groups??[]){
    if(linearMotion){
      linearMotion.origin=point(linearMotion.origin);
      linearMotion.delta=direction(linearMotion.delta);
    }
    if(rotationMotion){
      rotationMotion.origin=point(rotationMotion.origin);
      rotationMotion.axis=direction(rotationMotion.axis);
      // Знак угла тоже меняется, иначе фасад будет открываться внутрь.
      rotationMotion.angleDegrees=-rotationMotion.angleDegrees;
    }
  }
  return result;
}
