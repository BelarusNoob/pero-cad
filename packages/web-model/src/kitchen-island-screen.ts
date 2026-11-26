import { createHash } from 'node:crypto';
import { rotateY, yawMatrix } from '@bazis/geometry';
import { rectangle } from './contours.js';
import type { KitchenScreenReading } from './kitchen-island-screen-optics.js';
import { compileScene } from './scene.js';
import { modelError, type ScenePanel, type Vec3, type WebSpec } from './spec.js';

type Bounds = Pick<ScenePanel,'min'|'max'>;
const intersects=(min:number,max:number,lo:number,hi:number)=>Math.min(max,hi)-Math.max(min,lo)>.2;
const clamp=(value:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,value));

/** Place an optically corroborated upright panel onto its own island, keeping the cooktop clear. */
export function installKitchenIslandScreen(spec:WebSpec,runId:string,reading:KitchenScreenReading):WebSpec {
  const modules=spec.modules.filter(module=>module.kitchenRow?.id===runId&&module.kitchenRow.kind==='island');
  const owners=new Set(modules.map(module=>module.id));
  const shared=spec.sharedRuns?.find(run=>run.kind==='countertop'&&run.moduleIds.some(id=>owners.has(id)));
  const scene=compileScene(spec);
  const top=scene.panels.find(part=>part.role==='countertop'&&(part.moduleId===shared?.id||owners.has(part.moduleId)));
  if(!top||!modules.length)throw modelError('MODEL_INVALID','У наблюдаемой вертикальной панели не найден опорный остров.');
  const yaw=modules[0].yaw,bank=yawMatrix(yaw),inverse={c:bank.c,s:-bank.s};
  const local=(part:Bounds)=>{
    const a=rotateY(part.min,inverse),b=rotateY(part.max,inverse);
    return [a.map((n,i)=>Math.min(n,b[i])),a.map((n,i)=>Math.max(n,b[i]))];
  };
  const [lo,hi]=local(top),length=hi[0]-lo[0],depth=hi[2]-lo[2];
  const mountHeight=top.max[1]-Math.min(...modules.map(module=>module.y));
  const height=Math.round(reading.heightInIsland?mountHeight*reading.heightInIsland:length*reading.widthInWorktop/reading.aspect);
  const width=Math.round(height*reading.aspect),thickness=18;
  if(width<200||height<125||width>length*.75||height>610||depth<180)
    throw modelError('MODEL_INVALID','Вертикальная панель по видимым пропорциям не помещается на столешнице острова.');
  const tallParts=spec.modules.filter(module=>module.kitchenRow?.kind==='tall');
  const tallCenter=tallParts.length?tallParts.reduce((sum,module)=>sum+rotateY([module.x,module.y,module.z],inverse)[0],0)/tallParts.length:
    (lo[0]+hi[0])/2;
  const fromNear=Math.abs(tallCenter-lo[0])<=Math.abs(tallCenter-hi[0]);
  const x=lo[0]+length*(fromNear?reading.fromTall:1-reading.fromTall),z=hi[2]-66;
  const obstacles=(scene.solids??[]).filter(part=>owners.has(part.moduleId)&&part.role==='appliance-envelope').map(local);
  const positions=[];
  for(const fraction of [0,-.05,.05,-.11,.11])for(const setback of [0,33,68,-22]){
    const left=clamp(x+length*fraction-width/2,lo[0]+24,hi[0]-width-24),back=z-setback;
    if(back<lo[2]+34||back+thickness>hi[2]-24)continue;
    if(obstacles.some(([a,b])=>intersects(left,left+width,a[0]-24,b[0]+24)&&intersects(back,back+thickness,a[2]-24,b[2]+24)))continue;
    positions.push({left,back,score:Math.abs(left+width/2-x)+Math.abs(back-z)});
  }
  const placement=positions.sort((a,b)=>a.score-b.score)[0];
  if(!placement)throw modelError('MODEL_INVALID','Наблюдаемая вертикальная панель пересекает варочную панель. Уточните её монтажное место.');
  const id='island-screen-'+createHash('sha256').update(runId).digest('hex').slice(0,12);
  const point=rotateY([placement.left,top.max[1],placement.back],bank) as Vec3;
  const angle=yaw*Math.PI/360;
  const next=structuredClone(spec);
  (next.groups??=[]).push({id,moduleId:modules[0].id,name:'Высокая панель над столешницей острова'});
  (next.solids??=[]).push({id:id+'-body',groupId:id,name:'Светлая вертикальная панель острова',role:'island-screen',
    materialId:'component-island-screen-light',x:point[0],y:point[1],z:point[2],rotation:[0,Math.sin(angle),0,Math.cos(angle)],
    geometry:{kind:'extrusion',contours:[rectangle(width,height)],height:thickness}});
  return next;
}
