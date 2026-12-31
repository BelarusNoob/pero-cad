import type {Scene,Vec3} from '../../packages/web-model/src/spec.js';

type Bounds=Scene['bounds'];

function valid(box:Bounds){
  if(!Array.isArray(box?.min)||!Array.isArray(box.max)||box.min.length!==3||box.max.length!==3)return false;
  for(let i=0;i<3;i++){
    const lo=box.min[i],hi=box.max[i];
    if(!Number.isFinite(lo)||!Number.isFinite(hi)||lo>=hi||!Number.isFinite((hi-lo)*1000))return false;
  }
  return true;
}

/** Импортёр уже перенёс границы каждой плиты в мировые оси B3D. */
export function panelBounds(scene:Scene):Bounds|undefined{
  const {panels,unresolvedB3dBendThickness}=scene;
  // Гнутая плита без известной толщины попала в просмотр как поверхность.
  // Объединение оставшихся плит в таком случае дало бы неполный размер.
  if(!Array.isArray(panels)||!panels.length||unresolvedB3dBendThickness)return;
  const min:Vec3=[Infinity,Infinity,Infinity],max:Vec3=[-Infinity,-Infinity,-Infinity];
  for(const panel of panels){
    if(!valid(panel))return;
    for(let i=0;i<3;i++){
      min[i]=Math.min(min[i],panel.min[i]);
      max[i]=Math.max(max[i],panel.max[i]);
    }
  }
  return {min,max};
}

function size({min,max}:Bounds){
  const mm=(axis:number)=>Math.round((max[axis]-min[axis])*1000)/1000;
  return {widthMm:mm(0),depthMm:mm(2),heightMm:mm(1)};
}

export function measuredSizes(scene:Scene){
  if(!valid(scene?.bounds))throw Error('Не удалось измерить общий габарит изделия.');
  const plates=panelBounds(scene);
  return {overall:size(scene.bounds),...(plates&&{panels:size(plates)})};
}
