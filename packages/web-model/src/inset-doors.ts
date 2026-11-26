import { modelError, type Module } from './spec.js';

type Inset = NonNullable<Module['insetDoors']>;

/** Coordinates in the local cabinet frame. The door front lies at the front of the opening. */
export function insetDoorFit(dimensions: { width:number; height:number; plinth:number; doors:number },
  stock: number, faceDepth:number, fitting:Inset) {
  const { width, height, plinth, doors }=dimensions, { frameGap, meetingGap, trim }=fitting;
  const leafWidth=(width-2*(stock+frameGap)-(doors-1)*meetingGap)/doors;
  const bottom=plinth+stock+frameGap, top=height-stock-frameGap;
  const cant=trim?.width??0;
  // With a front-corner hinge, the rear free corner can briefly reach past
  // the closed free edge. Allow both adjoining doors to open independently.
  const sweep=Math.hypot(leafWidth,faceDepth)-leafWidth;
  if (leafWidth<=2*cant+4 || top-bottom<=2*cant+4 || doors>1 && meetingGap<2*sweep+.1)
    throw modelError('MODEL_INVALID','Вкладные двери не помещаются с заданным кантом и зазорами. Уточните ширину или зазоры.');
  return Array.from({length:doors},(_,index)=>{
    const left=stock+frameGap+index*(leafWidth+meetingGap);
    return {left,right:left+leafWidth,bottom,top};
  });
}
